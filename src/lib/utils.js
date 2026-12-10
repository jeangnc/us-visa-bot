import fs from 'fs';
import { fileURLToPath } from 'url';

export function sleep(seconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, seconds * 1000);
  });
}

export function log(message) {
  console.log(`[${new Date().toISOString()}]`, message);
}

export function parseDate(date, label = 'Date') {
  const timestamp = Date.parse(date + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(timestamp) ||
      new Date(timestamp).toISOString().slice(0, 10) !== date) {
    throw new RangeError(`${label} must be a valid YYYY-MM-DD date, got "${date}"`);
  }
  return timestamp;
}

export function parseMaxDate(date) {
  return parseDate(date, 'Max date');
}

export function isSocketHangupError(err) {
  return err.code === 'ECONNRESET' || 
         err.code === 'ENOTFOUND' || 
         err.code === 'ETIMEDOUT' ||
         err.message.includes('socket hang up') ||
         err.message.includes('network') ||
         err.message.includes('connection');
}

// Text from the site or the network, with line breaks and control characters escaped,
// so it can't forge or rewrite log lines
export function printable(text) {
  return String(text).replace(/[^\u0020-\u007e\u00a0-\u2027\u202a-\uffff]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// A graceful-stop request. Windows has no catchable kill signal, so a stop can also be
// asked for by creating this file. STOP_REQUEST_FILE moves it; the tests use that so
// they never touch the real one.
export const STOP_FILE = process.env.STOP_REQUEST_FILE || fileURLToPath(new URL('../../.stop-request', import.meta.url));

// Calls handler once the stop file appears (checked every second); a file left over
// from an earlier run is removed first. Returns a function that stops watching.
export function onStopRequest(handler, file = STOP_FILE) {
  fs.rmSync(file, { force: true });
  const timer = setInterval(() => {
    if (!fs.existsSync(file)) return;
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      log(`could not remove ${file} (${printable(err.message)}); stopping anyway`);
    }
    handler();
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}
