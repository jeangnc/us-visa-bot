import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { log } from './utils.js';

const WINDOW_MS = 24 * 60 * 60 * 1000;

export class BudgetStateError extends Error {}

export class BudgetExhaustedError extends Error {
  constructor(retryAt) {
    super(`Request allowance exhausted; monitoring paused until ${new Date(retryAt).toISOString()}`);
    this.retryAt = retryAt;
  }
}

export class RequestBudget {
  constructor(cap, { file, now = Date.now, storage = fs }) {
    if (!Number.isSafeInteger(cap) || cap <= 0) throw new RangeError('Request allowance must be a positive safe integer');
    this.cap = cap;
    this.file = file;
    this.now = now;
    this.storage = storage;
    this.requests = [];
    this.failure = null;
  }

  static async open(cap, options) {
    const budget = new RequestBudget(cap, options);
    let text;
    try {
      text = await budget.storage.readFile(budget.file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw new BudgetStateError('Cannot read request allowance state', { cause: error });
    }
    if (text !== undefined) {
      let state;
      try {
        state = JSON.parse(text);
      } catch (error) {
        throw new BudgetStateError('Request allowance state is corrupt; repair it before restarting', { cause: error });
      }
      const requests = Array.isArray(state) ? state : state?.version === 1 ? state.requests : null;
      if (!Array.isArray(requests) ||
          requests.some((time, i) => !Number.isSafeInteger(time) || time < 0 ||
            time > budget.now() || (i > 0 && time < requests[i - 1]))) {
        throw new BudgetStateError('Request allowance state is invalid; repair it before restarting');
      }
      budget.requests = requests;
    }
    budget.prune();
    await budget.save();
    return budget;
  }

  prune() {
    const cutoff = this.now() - WINDOW_MS;
    this.requests = this.requests.filter(time => time > cutoff);
  }

  used() {
    this.prune();
    return this.requests.length;
  }

  async save() {
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await this.storage.open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ version: 1, requests: this.requests }));
      await handle.sync();
      await handle.close();
      handle = null;
      await this.storage.rename(temporary, this.file);
    } catch (error) {
      this.failure = new BudgetStateError('Cannot persist request allowance; stop and repair local state before restarting', { cause: error });
      throw this.failure;
    } finally {
      if (handle) await handle.close();
      try {
        await this.storage.unlink(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT') log(`Could not remove temporary allowance state: ${error.message}`);
      }
    }
  }

  async admit({ critical = false } = {}) {
    if (this.failure && !critical) throw this.failure;
    this.prune();
    const now = this.now();
    if (this.requests.length && now < this.requests.at(-1)) {
      this.failure = new BudgetStateError('Clock moved behind recorded requests; repair the clock before restarting');
      if (!critical) throw this.failure;
    }
    if (!critical && this.requests.length >= this.cap) {
      throw new BudgetExhaustedError(this.requests[0] + WINDOW_MS);
    }
    this.requests.push(now);
    try {
      await this.save();
    } catch (error) {
      if (!critical) throw error;
      log(`${error.message}; finishing only booking verification or logout`);
    }
    if (this.requests.length > this.cap) {
      log(`Safety completion exceeded request allowance (${this.requests.length}/${this.cap}); no new monitoring work`);
    }
  }
}
