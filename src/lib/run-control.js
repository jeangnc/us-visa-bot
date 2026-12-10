import { open, readFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { log, sleep } from './utils.js';

export class StopRequestedError extends Error {}

export class RunControl {
  constructor({ directory, events = process }) {
    this.file = join(directory, '.bot-run.lock');
    this.token = randomUUID();
    this.events = events;
    this.abort = new AbortController();
    this.submitted = false;
    this.ownsLock = false;
    this.onStop = () => this.requestStop();
  }

  static async open(options) {
    const control = new RunControl(options);
    let handle;
    try {
      handle = await open(control.file, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error('Another bot or a stale .bot-run.lock exists. Confirm the previous process has stopped before repairing the lock.', { cause: error });
      }
      throw error;
    }
    control.ownsLock = true;
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token: control.token }));
      await handle.sync();
    } catch (error) {
      await handle.close();
      await unlink(control.file);
      throw error;
    }
    await handle.close();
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
    if (owner.token !== this.token) throw new Error('Run lock ownership changed; refusing to remove it');
    if (retainLock) {
      log('Request accounting is incomplete; run lock retained. Repair the allowance state before restarting.');
      this.ownsLock = false;
      return;
    }
    await unlink(this.file);
    this.ownsLock = false;
  }
}
