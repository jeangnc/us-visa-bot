import fs from 'fs';
import { fileURLToPath } from 'url';
import { log, sleep } from './utils.js';

const WINDOW_MS = 24 * 60 * 60 * 1000;
// REQUEST_BUDGET_FILE moves the count elsewhere; the tests use it so they never touch the real one
const STATE_FILE = process.env.REQUEST_BUDGET_FILE || new URL('../../.request-budget.json', import.meta.url);

// Raised by wait() when the request count can't be trusted; the bot stops instead of polling uncounted
export class BudgetError extends Error {}

const held = new Set();   // lock files this process holds
const shared = new Map(); // state file -> the instance this process uses for it
process.on('exit', () => {
  for (const lock of held) fs.rmSync(lock, { force: true });
});

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

const toPath = file => (file instanceof URL ? fileURLToPath(file) : file);

// Rolling 24h request counter, persisted so restarts don't reset it.
// Every request is recorded; only sign-in and availability checks wait for room.
// It fails closed: if the count can't be loaded, saved or held exclusively, wait() throws,
// while record() never throws, so checking a booking that was already sent is never interrupted.
// One process at a time may use a state file (a lock file next to it holds the owner's pid).
export class RequestBudget {
  constructor(cap, file = STATE_FILE) {
    this.cap = cap;
    this.file = toPath(file);
    this.lockFile = `${this.file}.lock`;
    this.failure = null;
    this.stamps = [];
    if (this._lock()) this.stamps = this._load();
  }

  // The instance for this state file in this process, so the bot's restarts share one count
  static shared(cap, file = STATE_FILE) {
    const path = toPath(file);
    let budget = shared.get(path);
    if (!budget) shared.set(path, budget = new RequestBudget(cap, path));
    budget.cap = cap;
    return budget;
  }

  used() {
    this._prune();
    return this.stamps.length;
  }

  // Blocks until n more requests fit under the cap
  async wait(n = 1) {
    if (this.failure) throw new BudgetError(`request budget unusable: ${this.failure}`);
    this._prune();
    while (this.stamps.length + n > this.cap) {
      const waitMs = this.stamps[0] + WINDOW_MS - Date.now() + 1000;
      log(`daily budget used (${this.stamps.length}/${this.cap}) — sleeping ${(waitMs / 3600000).toFixed(1)}h until slots free up`);
      await sleep(waitMs / 1000);
      this._prune();
    }
  }

  // Counts a request that was sent, without ever waiting or throwing (a booking in progress is never held up)
  record() {
    this.stamps.push(Date.now());
    // Once the count is in doubt, the file is left as it is rather than overwritten with a lower count
    if (!this.failure && held.has(this.lockFile)) this._save();
  }

  release() {
    if (held.delete(this.lockFile)) fs.rmSync(this.lockFile, { force: true });
    if (shared.get(this.file) === this) shared.delete(this.file);
  }

  _fail(reason) {
    if (!this.failure) log(`request budget: ${reason}`);
    this.failure ??= reason;
  }

  _lock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(this.lockFile, String(process.pid), { flag: 'wx' });
        held.add(this.lockFile);
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') {
          this._fail(`cannot create ${this.lockFile}: ${err.message}`);
          return false;
        }
      }
      let pid = NaN;
      try { pid = Number(fs.readFileSync(this.lockFile, 'utf8')); } catch { /* removed meanwhile: retry */ }
      if (Number.isInteger(pid) && pid > 0 && isRunning(pid)) {
        this._fail(`another bot (pid ${pid}) is using ${this.file}; stop it first`);
        return false;
      }
      fs.rmSync(this.lockFile, { force: true }); // left by a bot that is no longer running
    }
    this._fail(`cannot take over ${this.lockFile}`);
    return false;
  }

  _prune() {
    const cutoff = Date.now() - WINDOW_MS;
    while (this.stamps.length && this.stamps[0] < cutoff) this.stamps.shift();
  }

  // A missing file is a fresh start; anything unreadable or malformed is a failure, never an empty count
  _load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this._fail(`cannot read ${this.file}: ${err.message}`);
      return [];
    }
    let stamps;
    try {
      stamps = JSON.parse(text);
    } catch {
      this._fail(`${this.file} is not valid JSON; fix or delete it`);
      return [];
    }
    if (!Array.isArray(stamps) || !stamps.every(Number.isFinite)) {
      this._fail(`${this.file} does not hold a list of timestamps; fix or delete it`);
      return [];
    }
    return stamps.sort((a, b) => a - b);
  }

  // Written to a temporary file and renamed, so a crash never leaves half a file
  _save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.stamps));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      this._fail(`cannot save ${this.file}: ${err.message}`);
    }
  }
}
