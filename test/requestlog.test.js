import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import nock from 'nock';
import { Bot } from '../src/lib/bot.js';
import { BookingSubmissionError, VisaHttpClient } from '../src/lib/client.js';
import { printable } from '../src/lib/utils.js';

const SITE = 'https://ais.usvisa-info.com';
const BASE = '/en-ca/niv';
const SESSION = { Cookie: '_yatri_session=OLD' };
let lines;

beforeEach(t => {
  lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
});

function client() {
  const c = new VisaHttpClient('ca', 'ci@example.invalid', 'fake');
  c.counted = 0;
  c.onRequest = () => { c.counted += 1; };
  return c;
}

const requestLines = () => lines.filter(l => l.includes('request: '));

// --- sign-out ---

test('request log review: sign-out is confirmed only when the account page redirects to sign-in', async () => {
  const c = client();
  nock(SITE)
    .get(`${BASE}/users/sign_out`).matchHeader('cookie', '_yatri_session=OLD')
    .reply(302, '', { 'Set-Cookie': '_yatri_session=NEW; path=/; HttpOnly', Location: `${BASE}/users/sign_in` })
    .get(`${BASE}/account`).matchHeader('cookie', '_yatri_session=NEW')
    .reply(302, '', { Location: `${SITE}${BASE}/users/sign_in` });

  assert.deepEqual(await c.logout(SESSION), { confirmed: true, detail: 'account page now redirects to sign-in' });
  assert.equal(c.counted, 2, 'both requests are counted in the budget');
  assert.match(requestLines()[0], /request: GET sign-out → 302 in \d+ms$/);
  assert.match(requestLines()[1], /request: GET account check → 302 in \d+ms$/);
});

test('request log review: without a new cookie the check reuses the session cookie', async () => {
  nock(SITE)
    .get(`${BASE}/users/sign_out`).reply(302, '', { Location: `${BASE}/users/sign_in` })
    .get(`${BASE}/account`).matchHeader('cookie', '_yatri_session=OLD')
    .reply(302, '', { Location: `${BASE}/users/sign_in` });
  assert.equal((await client().logout(SESSION)).confirmed, true);
});

for (const [name, status, location, detail] of [
  ['the account page still opens', 200, null, 'account page still answered 200'],
  ['it redirects to another site', 302, 'https://evil.example/en-ca/niv/users/sign_in', 'account page still answered 302 → /en-ca/niv/users/sign_in'],
  ['it redirects to another sign-in path', 302, `${BASE}/users/sign_in_help`, 'account page still answered 302 → /en-ca/niv/users/sign_in_help'],
  ['it redirects elsewhere on the site', 302, `${BASE}/groups/12345678`, 'account page still answered 302 → /en-ca/niv/groups/…']
]) {
  test(`request log review: sign-out is not confirmed when ${name}`, async () => {
    nock(SITE)
      .get(`${BASE}/users/sign_out`).reply(302, '', { Location: `${BASE}/users/sign_in` })
      .get(`${BASE}/account`).reply(status, '', location ? { Location: location } : {});
    assert.deepEqual(await client().logout(SESSION), { confirmed: false, detail });
  });
}

test('request log review: a failed sign-out answer skips the check', async () => {
  const c = client();
  nock(SITE).get(`${BASE}/users/sign_out`).reply(500, 'oops');
  assert.deepEqual(await c.logout(SESSION), { confirmed: false, detail: 'sign-out answered 500' });
  assert.equal(c.counted, 1);
});

test('request log review: a bot without an open session sends nothing to sign out', async () => {
  const bot = new Bot({ countryCode: 'ca', facilityId: '89', scheduleId: '1' });
  assert.deepEqual(await bot.logout(), { confirmed: false, detail: 'no open session' });
});

test('request log review: the session is kept from sign-in and cleared by sign-out', async t => {
  const bot = new Bot({ countryCode: 'ca', facilityId: '89', scheduleId: '1' });
  t.mock.method(bot.client, 'login', async () => SESSION);
  const logout = t.mock.method(bot.client, 'logout', async () => ({ confirmed: true, detail: 'ok' }));
  assert.equal(await bot.initialize(), SESSION);
  assert.equal(bot.session, SESSION);
  assert.equal(bot.signingIn, null);
  await bot.logout();
  assert.deepEqual(logout.mock.calls[0].arguments, [SESSION]);
  assert.equal(bot.session, null);
  assert.deepEqual(await bot.logout(), { confirmed: false, detail: 'no open session' }, 'signing out twice sends nothing');
  assert.equal(logout.mock.callCount(), 1);
});

test('request log review: a failed sign-in leaves no session and no pending sign-in', async t => {
  const bot = new Bot({ countryCode: 'ca', facilityId: '89', scheduleId: '1' });
  t.mock.method(bot.client, 'login', async () => { throw new Error('denied'); });
  await assert.rejects(bot.initialize(), /denied/);
  assert.equal(bot.session, undefined);
  assert.equal(bot.signingIn, null);
});

test('request log review: a booking check is marked in progress until it ends, even when it fails', async t => {
  const bot = new Bot({ countryCode: 'ca', facilityId: '89', scheduleId: '1' });
  let during;
  t.mock.method(bot, '_bookEarliest', async () => { during = bot.booking; throw new Error('boom'); });
  await assert.rejects(bot.bookEarliest({}, ['2027-01-01']), /boom/);
  assert.equal(during, true);
  assert.equal(bot.booking, false);
});

// --- request log ---

test('request log review: each request logs what was asked, the status, the time and what came back', async () => {
  const c = client();
  nock(SITE)
    .get(`${BASE}/schedule/1234567/appointment/days/89.json`).query(true)
    .reply(200, [{ date: '2027-02-01' }, { date: '2027-01-15' }])
    .get(`${BASE}/schedule/1234567/appointment/times/89.json`).query(true)
    .reply(200, { business_times: [], available_times: [] });
  assert.deepEqual(await c.checkAvailableDate(SESSION, '1234567', '89'), ['2027-02-01', '2027-01-15']);
  assert.equal(await c.checkAvailableTime(SESSION, '1234567', '89', '2027-01-15'), undefined);
  const [dates, times] = requestLines();
  assert.match(dates, /request: GET dates Calgary\(89\) → 200 in \d+ms · 2 dates, earliest 2027-01-15$/);
  assert.match(times, /request: GET times Calgary\(89\) 2027-01-15 → 200 in \d+ms · 0 times$/);
  assert.ok(!lines.some(l => l.includes('1234567') || l.includes('schedule/')), 'URLs and schedule IDs stay out of the log');
});

test('request log review: text from the site is escaped so it cannot forge log lines', async () => {
  const c = client();
  const forged = 'denied\n[2035-01-01T00:00:00.000Z] booked 2035-01-02 08:00\u001b[2K';
  nock(SITE)
    .get(`${BASE}/schedule/1/appointment/days/89.json`).query(true).reply(200, { error: forged })
    .get(`${BASE}/schedule/1/appointment/times/89.json`).query(true)
    .reply(200, { business_times: ['08:00\r\n[fake] line'], available_times: [] });
  await assert.rejects(c.checkAvailableDate(SESSION, '1', '89'), /denied/);
  await c.checkAvailableTime(SESSION, '1', '89', '2027-01-15');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith(`· error: ${printable(forged)}`), lines[0]);
  assert.ok(lines[1].includes('first 08:00\\u000d\\u000a[fake] line'), lines[1]);
  for (const raw of ['\n', '\r', '\u001b']) assert.ok(!lines.join('').includes(raw));
});

test('request log review: failures, unreadable answers and redirects are logged and passed on unchanged', async () => {
  const c = client();
  nock(SITE)
    .get(`${BASE}/schedule/1234567/appointment/days/89.json`).query(true).replyWithError('socket hang up')
    .get(`${BASE}/schedule/1234567/appointment/days/92.json`).query(true).reply(200, '<html>maintenance</html>')
    .get(`${BASE}/users/sign_in`).reply(302, '', { Location: `${BASE}/users/sign_in?x=1` })
    .get(`${BASE}/users/sign_in`).query({ x: '1' }).reply(200, '<html></html>', { 'Set-Cookie': '_yatri_session=S; path=/' });
  await assert.rejects(c.checkAvailableDate(SESSION, '1234567', '89'), /socket hang up/);
  await assert.rejects(c.checkAvailableDate(SESSION, '1234567', '92'));
  await c._anonymousRequest(`${SITE}${BASE}/users/sign_in`, {}, 'GET sign-in page');
  const [failed, unreadable, redirected] = requestLines();
  assert.match(failed, /request: GET dates Calgary\(89\) → failed after \d+ms \(request to … failed, reason: socket hang up\)$/);
  assert.match(unreadable, /request: GET dates Ottawa\(92\) → 200, unreadable body \(.+\) in \d+ms$/);
  assert.match(redirected, /request: GET sign-in page → 200 after redirect in \d+ms$/);
  assert.equal(c.counted, 4, 'the budget still counts every hop');
  assert.ok(!lines.some(l => l.includes('1234567') || l.includes('http')), 'no URL or schedule ID is logged, even from a network error');
});

test('request log review: a failed booking POST is logged and still reported as an uncertain outcome', async () => {
  const c = client();
  const form = `<form id="appointment-form"><input name="authenticity_token" value="tok">
    <select id="appointments_consulate_appointment_facility_id"></select><input id="appointments_submit" value="Reschedule"></form>`;
  nock(SITE)
    .get(`${BASE}/schedule/1/appointment`).query(true).reply(200, form, { 'Set-Cookie': '_yatri_session=S; path=/' })
    .post(`${BASE}/schedule/1/appointment`).replyWithError('socket hang up');
  await assert.rejects(c.book(SESSION, '1', '89', '2027-01-15', '08:00'), BookingSubmissionError);
  assert.match(requestLines()[0], /request: GET reschedule form → 200 in \d+ms$/);
  assert.match(requestLines()[1], /request: POST book Calgary\(89\) 2027-01-15 08:00 → failed after \d+ms \(request to … failed, reason: socket hang up\)$/);
});

test('request log review: the pause between consulates is logged', async t => {
  const bot = new Bot({ countryCode: 'ca', facilityId: '89', facilityIds: ['89', '92'], scheduleId: '1' });
  bot.client = { checkAvailableDate: async () => [] };
  bot.nextOrder = ['89', '92'];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let done = false;
  bot.checkAvailableDates({}, '2027-03-04', null, null).then(() => { done = true; });
  for (let i = 0; i < 20 && !done; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    t.mock.timers.tick(1000);
  }
  t.mock.timers.reset();
  assert.ok(done);
  assert.ok(lines.some(l => /pause \d+\.\ds before Ottawa\(92\)$/.test(l)), lines.join('\n'));
});

// --- stopping (a real bot process; the site is stubbed, the stop file is a throwaway) ---

const src = path => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);
const ENV = {
  ...process.env,
  EMAIL: 'ci@example.invalid', PASSWORD: 'fake-password', SCHEDULE_ID: '1', COUNTRY_CODE: 'ca',
  FACILITY_ID: '89', ASC_FACILITY_ID: '', MAX_DATE: '', CONSULATE_WEEKDAYS: '', ASC_WEEKDAYS: '',
  REFRESH_DELAY: '', DAILY_REQUEST_CAP: ''
};
const script = (body, options = `{ current: '2027-03-04' }`) => `
  import { writeFileSync } from 'node:fs';
  import { botCommand } from ${src('commands/bot.js')};
  import { Bot } from ${src('lib/bot.js')};
  import { VisaHttpClient } from ${src('lib/client.js')};
  const stop = () => writeFileSync(process.env.STOP_REQUEST_FILE, '');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const say = text => console.log('TEST ' + text);
  VisaHttpClient.prototype.logout = async () => { say('logout sent'); return { confirmed: true, detail: 'stub' }; };
  Bot.prototype.initialize = async function () { this.session = { Cookie: 's' }; return this.session; };
  ${body}
  await botCommand(${options});
`;
function runBot(body, options) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script(body, options)], { encoding: 'utf8', timeout: 20000, env: ENV });
  assert.ifError(result.error);
  return result;
}
const order = (out, ...marks) => {
  const at = marks.map(m => out.indexOf(m));
  assert.ok(at.every(i => i >= 0), `missing one of ${marks.join(' | ')}:\n${out}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, `out of order:\n${out}`);
};

test('request log review: a stop while waiting signs out, confirms it and exits cleanly', () => {
  const result = runBot(`Bot.prototype.checkAvailableDates = async () => { setTimeout(stop, 100); return []; };`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  order(result.stdout, 'stop requested: signing out', 'TEST logout sent', 'sign-out confirmed: stub', 'bot stopped');
});

for (const [name, logout, expected] of [
  ['an unconfirmed sign-out is reported', `async () => ({ confirmed: false, detail: 'account page still answered 200' })`, 'sign-out NOT confirmed: account page still answered 200'],
  ['a failed sign-out is reported', `async () => { throw new Error('socket hang up\\n[fake] line'); }`, 'sign-out failed: socket hang up\\u000a[fake] line']
]) {
  test(`request log review: ${name} and the bot still stops`, () => {
    const result = runBot(`
      VisaHttpClient.prototype.logout = ${logout};
      Bot.prototype.checkAvailableDates = async () => { setTimeout(stop, 100); return []; };
    `);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    order(result.stdout, 'stop requested: signing out', expected, 'bot stopped');
  });
}

test('request log review: a stop during a booking waits for it, verification included, then signs out', () => {
  const result = runBot(`
    Bot.prototype.checkAvailableDates = async () => ['2027-01-15'];
    Bot.prototype._bookEarliest = async () => { say('booking started'); stop(); await wait(1800); say('booking verified'); return null; };
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  order(result.stdout, 'TEST booking started', 'stop requested during a booking', 'TEST booking verified', 'stop requested: signing out', 'bot stopped');
});

test('request log review: dates that arrive after a stop are not booked', () => {
  const result = runBot(`
    Bot.prototype.checkAvailableDates = async () => { stop(); await wait(1800); return ['2027-01-15']; };
    Bot.prototype._bookEarliest = async () => { say('BOOKING STARTED'); return null; };
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(!result.stdout.includes('BOOKING STARTED'), result.stdout);
  order(result.stdout, 'stop requested: signing out', 'bot stopped');
});

test('request log review: a stop during sign-in waits for it and signs that session out', () => {
  const result = runBot(`
    Bot.prototype.initialize = async function () {
      stop();
      this.signingIn = wait(1800).then(() => ({ Cookie: 's' }));
      this.session = await this.signingIn;
      this.signingIn = null;
      say('signed in');
      return this.session;
    };
    Bot.prototype.checkAvailableDates = async () => { say('CHECKED'); return []; };
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  order(result.stdout, 'TEST signed in', 'stop requested: signing out', 'TEST logout sent', 'bot stopped');
  assert.ok(!result.stdout.includes('CHECKED'), 'no check starts after the stop');
});

test('request log review: stopping again during a booking exits at once and says to check the site', () => {
  const result = runBot(`
    Bot.prototype.checkAvailableDates = async () => ['2027-01-15'];
    Bot.prototype._bookEarliest = async () => { stop(); await wait(1500); stop(); await wait(10000); return null; };
  `);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  order(result.stdout, 'stop requested during a booking', 'stopped during a booking: its outcome is unknown');
  assert.ok(!result.stdout.includes('TEST logout sent'));
});

test('request log review: reaching the target date signs out before exiting', () => {
  const result = runBot(`
    Bot.prototype.checkAvailableDates = async () => ['2027-01-15'];
    Bot.prototype._bookEarliest = async () => '2027-01-15';
  `, `{ current: '2027-03-04', target: '2027-02-01' }`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  order(result.stdout, 'Target date reached', 'finished: signing out', 'sign-out confirmed: stub', 'bot stopped');
});

test('request log review: a session lost to an error is not signed out on stop', () => {
  const result = runBot(`Bot.prototype.checkAvailableDates = async () => { setTimeout(stop, 100); throw new Error('session expired'); };`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(!result.stdout.includes('signing out'), result.stdout);
  order(result.stdout, 'Session/authentication error', 'bot stopped');
});

test('request log review: SIGTERM signs out too', { skip: process.platform === 'win32' && 'Windows cannot deliver a catchable SIGTERM; the stop file covers it' }, async () => {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script(`
    Bot.prototype.checkAvailableDates = async () => { say('ready'); return []; };
  `)], { env: ENV });
  let out = '';
  child.stdout.on('data', chunk => {
    out += chunk;
    if (out.includes('TEST ready')) child.kill('SIGTERM');
  });
  const code = await new Promise(resolve => child.on('exit', resolve));
  assert.equal(code, 0, out);
  order(out, 'TEST ready', 'stop requested: signing out', 'sign-out confirmed: stub', 'bot stopped');
});

test('request log review: the stop file is the throwaway one in tests', () => {
  assert.ok(process.env.STOP_REQUEST_FILE);
  assert.notEqual(process.env.STOP_REQUEST_FILE, fileURLToPath(new URL('../.stop-request', import.meta.url)));
});
