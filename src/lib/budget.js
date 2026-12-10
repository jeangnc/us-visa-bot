import fs from 'fs';
import { log, sleep } from './utils.js';

const WINDOW_MS = 24 * 60 * 60 * 1000;
const STATE_FILE = new URL('../../.request-budget.json', import.meta.url);

// Rolling 24h request counter, persisted so restarts don't reset it.
// Every request is recorded; only sign-in and availability checks wait for room.
export class RequestBudget {
  constructor(cap, file = STATE_FILE) {
    this.cap = cap;
    this.file = file;
    this.stamps = this._load();
  }

  used() {
    this._prune();
    return this.stamps.length;
  }

  // Blocks until n more requests fit under the cap
  async wait(n = 1) {
    this._prune();
    while (this.stamps.length + n > this.cap) {
      const waitMs = this.stamps[0] + WINDOW_MS - Date.now() + 1000;
      log(`daily budget used (${this.stamps.length}/${this.cap}) — sleeping ${(waitMs / 3600000).toFixed(1)}h until slots free up`);
      await sleep(waitMs / 1000);
      this._prune();
    }
  }

  // Counts a request that was sent, without ever waiting (a booking in progress is never held up)
  record() {
    this.stamps.push(Date.now());
    this._save();
  }

  _prune() {
    const cutoff = Date.now() - WINDOW_MS;
    while (this.stamps.length && this.stamps[0] < cutoff) this.stamps.shift();
  }

  _load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')).filter(Number.isFinite).sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  _save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.stamps));
    } catch (err) {
      log(`budget save failed: ${err.message}`);
    }
  }
}
