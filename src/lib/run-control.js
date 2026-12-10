import { open, readFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { log, sleep } from './utils.js';

export class StopRequestedError extends Error {}

export class RunControl {
  constructor({ directory, events = process, legacyFile = join(directory, '.request-budget.json.lock') }) {
    this.file = join(directory, '.bot-run.lock');
    this.legacyFile = legacyFile;
    this.token = randomUUID();
    this.events = events;
    this.abort = new AbortController();
    this.submitted = false;
    this.ownsLock = false;
    this.onStop = () => this.requestStop();
  }

  static async open(options) {
    const control = new RunControl(options);
    const acquired = [];
    for (const file of [control.file, control.legacyFile]) {
      let handle;
      try {
        handle = await open(file, 'wx', 0o600);
        acquired.push(file);
        await handle.writeFile(file === control.legacyFile
          ? String(process.pid)
          : JSON.stringify({ pid: process.pid, token: control.token }));
        await handle.sync();
      } catch (error) {
        await handle?.close();
        handle = null;
        for (const owned of acquired) await unlink(owned);
        if (error.code === 'EEXIST') {
          throw new Error('Another bot or a stale .bot-run.lock / request-budget lock exists. Confirm the previous process has stopped before repairing the lock.', { cause: error });
        }
        throw error;
      } finally {
        await handle?.close();
      }
    }
    control.ownsLock = true;
    control.events.on('SIGINT', control.onStop);
    control.events.on('SIGTERM', control.onStop);
    return control;
  }

  get stopping() {
    return this.abort.signal.aborted;
  }

  get signal() {
    return this.abort.signal;
  }

  requestStop() {
    if (this.stopping) return;
    log(this.submitted ? 'Stop requested; finishing booking verification before logout' : 'Stop requested; no new booking will be submitted');
    this.abort.abort(new StopRequestedError('Stop requested'));
  }

  throwIfStopped() {
    if (this.stopping) throw this.signal.reason;
  }

  wait(seconds) {
    return sleep(seconds, { signal: this.signal });
  }

  async close({ retainLock = false } = {}) {
    this.events.off('SIGINT', this.onStop);
    this.events.off('SIGTERM', this.onStop);
    if (!this.ownsLock) return;
    const owner = JSON.parse(await readFile(this.file, 'utf8'));
    const legacyOwner = await readFile(this.legacyFile, 'utf8');
    if (owner.token !== this.token || legacyOwner !== String(process.pid)) {
      throw new Error('Run lock ownership changed; refusing to remove it');
    }
    if (retainLock) {
      log('Request accounting is incomplete; run lock retained. Repair the allowance state before restarting.');
      this.ownsLock = false;
      return;
    }
    await unlink(this.file);
    await unlink(this.legacyFile);
    this.ownsLock = false;
  }
}
