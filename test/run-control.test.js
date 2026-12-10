import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { RunControl, StopRequestedError } from '../src/lib/run-control.js';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'visa-run-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('run control: rejects a second owner and releases only its own lock', async t => {
  const path = await directory(t);
  const events = new EventEmitter();
  const first = await RunControl.open({ directory: path, events });
  await assert.rejects(RunControl.open({ directory: path, events }), /Another bot/);
  assert.equal(events.listenerCount('SIGINT'), 1);
  await first.close();
  assert.equal(events.listenerCount('SIGINT'), 0);
  const next = await RunControl.open({ directory: path, events });
  await next.close();
});

test('run control: stop is idempotent and interrupts a long monitoring wait', async t => {
  t.mock.method(console, 'log', () => {});
  const events = new EventEmitter();
  const control = await RunControl.open({ directory: await directory(t), events });
  const waiting = control.wait(86400);
  events.emit('SIGINT');
  events.emit('SIGTERM');
  await assert.rejects(waiting, StopRequestedError);
  assert.throws(() => control.throwIfStopped(), StopRequestedError);
  await control.close();
});

test('run control: refuses to remove a lock whose ownership changed', async t => {
  const control = await RunControl.open({ directory: await directory(t), events: new EventEmitter() });
  await writeFile(control.file, '{"pid":1,"token":"other-owner"}');
  await assert.rejects(control.close(), /ownership changed/);
  assert.equal(JSON.parse(await readFile(control.file, 'utf8')).token, 'other-owner');
});

test('run control: incomplete accounting retains a blocking lock but removes signal listeners', async t => {
  t.mock.method(console, 'log', () => {});
  const path = await directory(t);
  const events = new EventEmitter();
  const control = await RunControl.open({ directory: path, events });
  await control.close({ retainLock: true });
  assert.equal(events.listenerCount('SIGINT'), 0);
  await assert.rejects(RunControl.open({ directory: path, events }), /Another bot/);
});

async function command(t, setup, env = {}) {
  const path = await directory(t);
  const source = `
    import { botCommand } from ${JSON.stringify(new URL('../src/commands/bot.js', import.meta.url).href)};
    import { VisaHttpClient } from ${JSON.stringify(new URL('../src/lib/client.js', import.meta.url).href)};
    import nock from ${JSON.stringify(import.meta.resolve('nock'))};
    nock.disableNetConnect();
    const stateDirectory = ${JSON.stringify(path)};
    ${setup}
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: path,
    env: {
      ...process.env, EMAIL: 'offline@example.invalid', PASSWORD: 'fake',
      COUNTRY_CODE: 'test', SCHEDULE_ID: '123', FACILITY_ID: '456',
      ASC_FACILITY_ID: '', CONSULATE_WEEKDAYS: 'all', ASC_WEEKDAYS: 'all',
      REFRESH_DELAY: '30', MAX_DATE: '', MAX_BOOKINGS: '', STOP_AFTER_BOOKING: '', DAILY_REQUEST_CAP: '',
      ...env
    },
    encoding: 'utf8', timeout: 15000
  });
  assert.ifError(result.error);
  return result;
}

const fakeSession = `
  let posts = 0;
  let logins = 0;
  let waits = 0;
  VisaHttpClient.prototype.login = async function () {
    logins++;
    this.sessionHeaders = { Cookie: '_yatri_session=fake' };
    return this.sessionHeaders;
  };
  VisaHttpClient.prototype.logout = async function () {
    console.log('LOGOUT');
    this.sessionHeaders = null;
    return { confirmed: true, detail: 'offline logout' };
  };
  VisaHttpClient.prototype.checkAvailableTime = async () => '08:30';
  VisaHttpClient.prototype.remainingAttempts = async () => ({ kind: 'limited', remaining: 3 - posts });
  VisaHttpClient.prototype.currentAppointment = async () => {
    const date = posts === 0 ? '2036-03-04' : posts === 1 ? '2035-11-20' : '2035-10-10';
    return { consulate: { date, time: '08:30', text: date + ' 08:30' }, asc: null };
  };
  VisaHttpClient.prototype.book = async function () {
    this.control.submitted = true;
    console.log('POST ' + ++posts);
    return true;
  };
  globalThis.setTimeout = (callback, delay) => {
    if (++waits > 10) process.exit(0);
    console.log('WAIT ' + delay);
    queueMicrotask(callback);
    return 0;
  };
`;

test('operations: confirmed booking count survives a session retry and stops at the limit', async t => {
  const result = await command(t, fakeSession + `
    let reads = 0;
    VisaHttpClient.prototype.checkAvailableDate = async () => {
      if (++reads === 2) throw new Error('Session expired');
      return [posts ? '2035-10-10' : '2035-11-20'];
    };
    await botCommand({ current: '2036-03-04', stateDirectory });
    console.log('LOGINS ' + logins);
  `, { MAX_BOOKINGS: '2' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^POST /gm) || []).length, 2);
  assert.match(result.stdout, /limit reached \(2\/2\)/);
  assert.match(result.stdout, /LOGINS 2/);
  assert.equal((result.stdout.match(/^LOGOUT$/gm) || []).length, 1);
});

test('operations: stop-after-booking is stricter than a larger booking limit', async t => {
  const result = await command(t, fakeSession + `
    VisaHttpClient.prototype.checkAvailableDate = async () => ['2035-11-20'];
    await botCommand({ current: '2036-03-04', stateDirectory });
  `, { MAX_BOOKINGS: '3', STOP_AFTER_BOOKING: 'true' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^POST /gm) || []).length, 1);
  assert.match(result.stdout, /limit reached \(1\/1\)/);
});

test('operations: a stop during submitted booking still confirms before logout', async t => {
  const result = await command(t, fakeSession + `
    VisaHttpClient.prototype.checkAvailableDate = async () => ['2035-11-20'];
    VisaHttpClient.prototype.book = async function () {
      this.control.submitted = true;
      posts++;
      console.log('POST');
      process.emit('SIGINT');
      return true;
    };
    await botCommand({ current: '2036-03-04', stateDirectory });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /finishing booking verification/);
  assert.match(result.stdout, /booked 2035-11-20/);
  assert.ok(result.stdout.indexOf('booked 2035-11-20') < result.stdout.indexOf('LOGOUT'));
});

test('operations: confirmed booking remains successful while failed logout sets error exit status', async t => {
  const result = await command(t, fakeSession + `
    VisaHttpClient.prototype.checkAvailableDate = async () => ['2035-11-20'];
    VisaHttpClient.prototype.logout = async () => ({ confirmed: false, detail: 'not confirmed' });
    await botCommand({ current: '2036-03-04', stateDirectory });
  `, { STOP_AFTER_BOOKING: 'true' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /booked 2035-11-20/);
  assert.match(result.stdout, /Logout NOT confirmed/);
});

test('operations: a dry run never consumes the confirmed-booking limit', async t => {
  const result = await command(t, fakeSession + `
    let reads = 0;
    VisaHttpClient.prototype.checkAvailableDate = async () => {
      if (++reads === 2) { process.emit('SIGINT'); return []; }
      return ['2035-11-20'];
    };
    VisaHttpClient.prototype.book = async (...args) => {
      if (!args.at(-1)) throw new Error('Dry run flag missing');
      return true;
    };
    await botCommand({ current: '2036-03-04', dryRun: true, stateDirectory });
  `, { STOP_AFTER_BOOKING: 'true' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /limit reached|^POST /m);
  assert.match(result.stdout, /DRY RUN/);
});

test('operations: polling chooses both endpoints of the configured range', async t => {
  const result = await command(t, fakeSession + `
    let reads = 0;
    VisaHttpClient.prototype.checkAvailableDate = async () => {
      reads++;
      Math.random = () => reads === 1 ? 0 : 0.999999;
      if (reads === 3) process.emit('SIGTERM');
      return ['2037-01-01'];
    };
    await botCommand({ current: '2036-03-04', stateDirectory });
  `, { REFRESH_DELAY: '60-90' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual([...result.stdout.matchAll(/^WAIT (\d+)$/gm)].map(match => Number(match[1])), [60000, 90000]);
});

test('operations: corrupt saved allowance blocks login and still releases the run lock', async t => {
  const result = await command(t, `
    import { writeFile, access } from 'node:fs/promises';
    await writeFile(stateDirectory + '/.request-budget.json', 'corrupt');
    VisaHttpClient.prototype.login = async () => { console.log('UNEXPECTED LOGIN'); return {}; };
    VisaHttpClient.prototype.checkAvailableDate = async () => { process.emit('SIGINT'); return []; };
    await botCommand({ current: '2036-03-04', stateDirectory });
    try { await access(stateDirectory + '/.bot-run.lock'); console.log('LOCK LEAKED'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  `);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /corrupt/);
  assert.doesNotMatch(result.stdout, /UNEXPECTED LOGIN|LOCK LEAKED/);
});

test('operations: stopping an allowance wait causes no request or fresh login', async t => {
  const result = await command(t, `
    import { writeFile } from 'node:fs/promises';
    await writeFile(stateDirectory + '/.request-budget.json', JSON.stringify({ version: 1, requests: [Date.now()] }));
    VisaHttpClient.prototype.login = async function () {
      console.log('LOGIN ENTRY');
      return this._anonymousRequest('https://ais.usvisa-info.com/no-request');
    };
    let waits = 0;
    globalThis.setTimeout = callback => {
      if (++waits > 3) process.exit(0);
      process.emit('SIGINT'); queueMicrotask(callback); return 0;
    };
    await botCommand({ current: '2036-03-04', stateDirectory });
    console.log('RUN COMPLETED');
  `, { DAILY_REQUEST_CAP: '1' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^LOGIN ENTRY$/gm) || []).length, 1);
  assert.match(result.stdout, /allowance exhausted/);
  assert.match(result.stdout, /RUN COMPLETED/);
  assert.doesNotMatch(result.stdout, /Session\/authentication error|Logout confirmed/);
});

test('operations: an accounting failure after submission finishes verification and blocks a restart', async t => {
  const result = await command(t, fakeSession + `
    import { RequestBudget } from ${JSON.stringify(new URL('../src/lib/budget.js', import.meta.url).href)};
    const load = RequestBudget.open;
    RequestBudget.open = async (...args) => {
      const budget = await load(...args);
      budget.storage = { ...budget.storage, rename: async () => { throw new Error('Disk unavailable'); } };
      return budget;
    };
    VisaHttpClient.prototype.checkAvailableDate = async () => ['2035-11-20'];
    VisaHttpClient.prototype.book = async function () {
      this.control.submitted = true;
      posts++;
      await this.budget.admit({ critical: true });
      return true;
    };
    await botCommand({ current: '2036-03-04', stateDirectory });
    await botCommand({ current: '2036-03-04', stateDirectory });
    console.log('LOGINS ' + logins);
  `);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /booked 2035-11-20/);
  assert.match(result.stdout, /run lock retained/);
  assert.match(result.stderr, /Another bot/);
  assert.match(result.stdout, /LOGINS 1/);
});

test('operations: a failed replacement login does not lose the last known session during cleanup', async t => {
  const result = await command(t, fakeSession + `
    VisaHttpClient.prototype.login = async function () {
      if (++logins === 2) throw new Error('Replacement login failed');
      this.sessionHeaders = { Cookie: '_yatri_session=last-known' };
      return this.sessionHeaders;
    };
    VisaHttpClient.prototype.checkAvailableDate = async () => { throw new Error('Session error'); };
    globalThis.setTimeout = callback => {
      if (logins >= 2) process.emit('SIGINT');
      queueMicrotask(callback);
      return 0;
    };
    await botCommand({ current: '2036-03-04', stateDirectory });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^LOGOUT$/gm) || []).length, 1, result.stdout + result.stderr);
});
