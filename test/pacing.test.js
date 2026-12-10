import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import * as storage from 'node:fs/promises';
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import nock from 'nock';
import { Bot } from '../src/lib/bot.js';
import { BudgetExhaustedError, BudgetStateError, RequestBudget } from '../src/lib/budget.js';
import { RunControl, StopRequestedError } from '../src/lib/run-control.js';
import { VisaHttpClient } from '../src/lib/client.js';

const UNCHANGED = { date: '2027-03-04', time: '07:30', text: 'Consular Appointment: 4 March, 2027, 07:30' };
const config = { scheduleId: '1', facilityId: '89', facilityIds: ['89', '92', '94'], countryCode: 'ca' };

beforeEach(t => {
  t.mock.method(console, 'log', () => {});
});

// A bot over several consulates whose client answers from `datesBy` (facility -> dates)
function makeBot({ datesBy = {}, times = {}, overrides = {}, budget } = {}) {
  const bot = new Bot({ ...config, ...overrides }, { budget });
  const polled = [], timeLookups = [], booked = [];
  bot.client = {
    checkAvailableDate: async (h, s, facilityId) => { polled.push(facilityId); return datesBy[facilityId] || []; },
    checkAvailableTime: async (h, s, facilityId, date) => {
      timeLookups.push([facilityId, date]);
      return times[`${facilityId} ${date}`] ?? null;
    },
    remainingAttempts: async () => ({ kind: 'unlimited' }),
    currentAppointment: async () => {
      const last = booked.at(-1);
      return { consulate: last ? { date: last[3], time: last[4], text: `booked ${last[3]} ${last[4]}` } : UNCHANGED, asc: null };
    },
    book: async (...args) => { booked.push(args); return true; }
  };
  return { bot, polled, timeLookups, booked };
}

// Runs a promise that sleeps between consulates, moving the mocked clock until it settles
async function withClock(t, run) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let done = false, result, error;
  run().then(r => { result = r; }, e => { error = e; }).finally(() => { done = true; });
  for (let i = 0; i < 200 && !done; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    t.mock.timers.tick(1000);
  }
  t.mock.timers.reset();
  assert.ok(done, 'the round finished');
  if (error) throw error;
  return result;
}

test('pacing review: the round stops at the first consulate with dates in range, so booking is not delayed', async t => {
  const { bot, polled } = makeBot({ datesBy: { 89: ['2026-12-20', '2026-12-10', '2027-05-01'], 92: ['2026-12-01'], 94: [] } });
  bot.nextOrder = ['89', '92', '94'];
  const dates = await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));

  assert.deepEqual(polled, ['89'], 'the other consulates wait for the next round');
  assert.deepEqual(dates, ['2026-12-10', '2026-12-20']);
  assert.equal(bot.dateFacilities.get('2026-12-10'), '89');
  assert.equal(bot.emptyStreak, 0);
});

test('pacing review: a consulate with only out-of-range dates does not stop the round', async t => {
  const { bot, polled } = makeBot({ datesBy: { 89: ['2027-05-01'], 92: [], 94: ['2026-12-10', '2026-12-20'] } });
  bot.nextOrder = ['89', '92', '94'];
  const dates = await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));

  assert.deepEqual(polled, ['89', '92', '94']);
  assert.deepEqual(dates, ['2026-12-10', '2026-12-20']);
  assert.equal(bot.dateFacilities.get('2026-12-10'), '94');
});

test('pacing review: a date paused as unavailable does not stop the round', async t => {
  const { bot, polled } = makeBot({ datesBy: { 89: ['2026-12-01'], 92: ['2026-12-05'], 94: [] } });
  bot.nextOrder = ['89', '92', '94'];
  bot.unavailableDates.set('89 2026-12-01', Date.now() + 60_000);
  const dates = await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));

  assert.deepEqual(polled, ['89', '92']);
  assert.deepEqual(dates, ['2026-12-01', '2026-12-05']);
  assert.equal(bot.dateFacilities.get('2026-12-05'), '92');
});

test('pacing review: consulates are spaced at least five seconds apart within a round', async t => {
  const { bot } = makeBot();
  const at = [];
  bot.client.checkAvailableDate = async () => { at.push(Date.now()); return []; };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const round = bot.checkAvailableDates({}, '2027-03-04', null, null);
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    t.mock.timers.tick(1000);
  }
  await round;
  assert.equal(at.length, 3);
  for (let i = 1; i < at.length; i++) {
    assert.ok(at[i] - at[i - 1] >= 5000, `gap ${at[i] - at[i - 1]}ms`);
    assert.ok(at[i] - at[i - 1] <= 13000, `gap ${at[i] - at[i - 1]}ms`);
  }
});

test('pacing review: the booking goes to the consulate that offered the date', async t => {
  const { bot, booked } = makeBot({
    datesBy: { 89: ['2027-05-01'], 92: [], 94: ['2026-12-10'] },
    times: { '94 2026-12-10': '08:30' }
  });
  bot.nextOrder = ['89', '92', '94'];
  const dates = await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));
  assert.equal(await bot.bookEarliest({}, dates, null), '2026-12-10');
  assert.equal(booked.length, 1);
  assert.deepEqual(booked[0].slice(1, 5), ['1', '94', '2026-12-10', '08:30']);
});

test('pacing review: candidates from consulates keep the three-date limit and one submission', async t => {
  const { bot, timeLookups, booked } = makeBot({
    datesBy: { 89: [], 92: ['2026-12-01', '2026-12-03', '2026-12-02', '2026-12-04'], 94: ['2026-11-30'] },
    times: { '92 2026-12-04': '09:00' }
  });
  bot.nextOrder = ['89', '92', '94'];
  const dates = await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));
  assert.equal(await bot.bookEarliest({}, dates, null), null);
  assert.deepEqual(timeLookups, [['92', '2026-12-01'], ['92', '2026-12-02'], ['92', '2026-12-03']]);
  assert.equal(booked.length, 0, 'the fourth date is never tried in the same check');
});

test('pacing review: one consulate without dates does not count toward the empty-list pause', async t => {
  const { bot } = makeBot({ datesBy: { 89: [], 92: ['2027-06-01'], 94: [] } });
  for (let i = 0; i < 3; i++) await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));
  assert.equal(bot.emptyStreak, 0);
  assert.equal(bot.emptySince, null);
});

test('pacing review: a round where every consulate is empty counts once toward the pause', async t => {
  const { bot } = makeBot();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  for (let round = 1; round <= 3; round++) {
    const done = bot.checkAvailableDates({}, '2027-03-04', null, null);
    for (let i = 0; i < 40; i++) {
      for (let j = 0; j < 20; j++) await Promise.resolve();
      t.mock.timers.tick(1000);
    }
    await done;
    assert.equal(bot.emptyStreak, round, 'three empty consulates are one empty response');
    t.mock.timers.tick(150000);
  }
  assert.equal(bot.isLikelyRateLimited(), true, 'three empty rounds over five minutes still pause');
});

test('pacing review: a single consulate keeps the original one-request rounds', async () => {
  const { bot, polled } = makeBot({ datesBy: { 89: [] }, overrides: { facilityIds: ['89'] } });
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', null, null), []);
  assert.deepEqual(polled, ['89']);
  assert.equal(bot.emptyStreak, 1);
});

test('pacing review: the request count persists and ages out after 24 hours', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'visa-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'budget.json');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2035-01-01T00:00:00Z') });

  const budget = await RequestBudget.open(2, { file });
  await budget.admit();
  await budget.admit();
  const restarted = await RequestBudget.open(2, { file });
  assert.equal(restarted.used(), 2, 'a restart keeps the count');
  t.mock.timers.tick(24 * 3600 * 1000 + 1);
  assert.equal((await RequestBudget.open(2, { file })).used(), 0);
});

test('operations merge: upgrading the main ledger preserves its spent allowance', async t => {
  const file = await budgetFile(t);
  const stamps = [Date.now() - 1000, Date.now()];
  writeFileSync(file, JSON.stringify(stamps));
  const budget = await RequestBudget.open(2, { file });
  assert.equal(budget.used(), 2);
  await assert.rejects(budget.admit(), BudgetExhaustedError);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, requests: stamps });
});

test('operations merge: stopping prevents the next consulate request', async () => {
  const control = new RunControl({ directory: tmpdir() });
  const bot = new Bot(config, { control });
  const polled = [];
  bot.client.checkAvailableDate = async (_headers, _schedule, facility) => {
    polled.push(facility);
    control.requestStop();
    return [];
  };
  await assert.rejects(bot.checkAvailableDates({}, '2027-03-04', null, null), StopRequestedError);
  assert.equal(polled.length, 1);
});

async function budgetFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'visa-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'budget.json');
}

for (const [name, content] of [
  ['invalid JSON', '[1735689600000,'],
  ['JSON that is not a list of timestamps', '{"stamps":[1]}'],
  ['a list with a non-number', '[1735689600000,"x"]']
]) {
  test(`pacing review: a budget file with ${name} stops checks instead of starting from zero`, async t => {
    const file = await budgetFile(t);
    writeFileSync(file, content);
    await assert.rejects(RequestBudget.open(500, { file }), BudgetStateError);
    assert.equal(readFileSync(file, 'utf8'), content, 'the unreadable file is left for the user to inspect');
  });
}

test('pacing review: a failed save stops later checks, keeps the last good file and permits safety completion', async t => {
  const file = await budgetFile(t);
  const budget = await RequestBudget.open(500, { file });
  await budget.admit();
  budget.storage = { ...storage, rename: async () => { throw new Error('disk full'); } };
  await budget.admit({ critical: true });
  await assert.rejects(budget.admit(), BudgetStateError);
  assert.deepEqual(fs.readdirSync(join(file, '..')).sort(), ['budget.json'], 'no temporary file is left behind');
  const reloaded = await RequestBudget.open(500, { file });
  assert.equal(reloaded.used(), 1, 'the reload sees the last complete save');
  await reloaded.admit();
});

test('pacing review: a second budget on the same file is refused, so two bots cannot spend one allowance', async t => {
  let control;
  t.after(() => control?.close());
  const file = await budgetFile(t);
  control = await RunControl.open({ directory: join(file, '..'), legacyFile: `${file}.lock` });
  assert.equal(Number(readFileSync(`${file}.lock`, 'utf8')), process.pid, 'older main processes recognize the live owner');
  const first = await RequestBudget.open(500, { file });
  await assert.rejects(RunControl.open({ directory: join(file, '..'), legacyFile: `${file}.lock` }), /Another bot/);
  await first.admit();
  await first.admit();
  assert.equal((await RequestBudget.open(500, { file })).used(), 2, 'only the owner wrote the file');
});

test('pacing review: running and stale ledger locks both require the previous owner to be checked', async t => {
  const file = await budgetFile(t);
  const owner = await RunControl.open({ directory: join(file, '..'), legacyFile: `${file}.lock` });
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { RunControl } from ${JSON.stringify(new URL('../src/lib/run-control.js', import.meta.url).href)};
    await RunControl.open({ directory: ${JSON.stringify(join(file, '..'))}, legacyFile: ${JSON.stringify(`${file}.lock`)} })
      .then(() => { throw new Error('unexpected ownership'); }, err => console.log(err.message));
  `], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /Another bot/);
  await owner.close();

  const stopped = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(`${file}.lock`, String(stopped));
  await assert.rejects(RunControl.open({ directory: join(file, '..'), legacyFile: `${file}.lock` }), /request-budget lock/);
  assert.equal(readFileSync(`${file}.lock`, 'utf8'), String(stopped));
  assert.equal(existsSync(join(file, '..', '.bot-run.lock')), false, 'failed acquisition releases only its own new lock');
});

test('pacing review: the bot shares one budget across its restarts', async t => {
  const file = await budgetFile(t);
  const budget = await RequestBudget.open(500, { file });
  const a = makeBot({ budget }).bot;
  const b = makeBot({ budget }).bot;
  assert.equal(a.budget, b.budget);
  await budget.admit();
  assert.equal(b.budget.used(), 1);
});

test('pacing review: a full cap pauses monitoring admissions but never holds up safety completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'visa-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2035-01-01T00:00:00Z') });
  const budget = await RequestBudget.open(1, { file: join(dir, 'budget.json') });
  await budget.admit();
  await budget.admit({ critical: true });
  assert.equal(budget.used(), 2);
  await assert.rejects(budget.admit(), BudgetExhaustedError);
  t.mock.timers.tick(23 * 3600 * 1000);
  await assert.rejects(budget.admit(), BudgetExhaustedError);
  t.mock.timers.tick(3600 * 1000 + 1001);
  await budget.admit();
  assert.equal(budget.used(), 1);
});

test('pacing review: every request the client sends is counted, booking included', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'visa-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'budget.json');
  const bot = new Bot({ ...config, facilityIds: ['89'], email: 'ci@example.invalid', password: 'fake' }, { budget: await RequestBudget.open(500, { file }) });

  nock('https://ais.usvisa-info.com')
    .get('/en-ca/niv/schedule/1/appointment/days/89.json')
    .query(true)
    .reply(200, [{ date: '2027-01-01' }]);
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', null, null), ['2027-01-01']);
  assert.equal(bot.budget.used(), 1);
  assert.ok(existsSync(file));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).requests.length, 1);
});

test('pacing review: each redirect hop and failed attempt is counted, and a booking POST is sent once', async () => {
  const client = new VisaHttpClient('ca', 'ci@example.invalid', 'fake');
  let count = 0;
  client.onRequest = () => { count += 1; };
  const site = nock('https://ais.usvisa-info.com');

  site.get('/a').reply(302, '', { Location: '/b' }).get('/b').reply(302, '', { Location: '/c' }).get('/c').reply(200, 'ok');
  assert.equal((await client._anonymousRequest('https://ais.usvisa-info.com/a')).status, 200);
  assert.equal(count, 3, 'three HTTP requests, three entries');

  count = 0;
  site.post('/book').once().reply(302, '', { Location: '/done' }).get('/done').reply(200, 'ok');
  assert.equal((await client._submitFormWithRedirect('https://ais.usvisa-info.com/book', {}, { a: '1' })).status, 200);
  assert.equal(count, 2);
  assert.ok(site.isDone(), 'the POST was sent exactly once');

  count = 0;
  site.get('/down').replyWithError('socket hang up');
  await assert.rejects(client._anonymousRequest('https://ais.usvisa-info.com/down'));
  assert.equal(count, 1, 'a failed attempt still counts');
});

test('pacing review: a date paused at one consulate is still tried at another that offers it', async t => {
  const date = '2026-12-10';
  const { bot, timeLookups, booked } = makeBot({ datesBy: { 89: [date], 92: [], 94: [] }, times: {} });
  bot.nextOrder = ['89', '92', '94'];
  let dates = await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));
  assert.equal(await bot.bookEarliest({}, dates, null), null);
  assert.ok(bot._isPaused('89', date));
  assert.ok(!bot._isPaused('92', date), 'the pause belongs to Calgary only');

  const next = makeBot({ datesBy: { 89: [date], 92: [date], 94: [] }, times: { [`92 ${date}`]: '08:00' } });
  next.bot.unavailableDates = bot.unavailableDates;
  next.bot.nextOrder = ['89', '92', '94'];
  dates = await withClock(t, () => next.bot.checkAvailableDates({}, '2027-03-04', null, null));
  assert.equal(await next.bot.bookEarliest({}, dates, null), date);
  assert.deepEqual(next.timeLookups, [['92', date]], 'no time lookup at the paused consulate');
  assert.deepEqual(next.booked[0].slice(1, 5), ['1', '92', date, '08:00']);
  assert.deepEqual(timeLookups, [['89', date]]);
  assert.equal(booked.length, 0);
});

test('pacing review: paused dates do not use up the three probes before a bookable date at another consulate', async t => {
  const paused = ['2026-12-01', '2026-12-02', '2026-12-03'];
  const { bot, polled, timeLookups, booked } = makeBot({
    datesBy: { 89: paused, 92: ['2026-12-04'], 94: [] },
    times: { '92 2026-12-04': '09:00' }
  });
  for (const d of paused) bot.unavailableDates.set(`89 ${d}`, Date.now() + 60_000);
  bot.nextOrder = ['89', '92', '94'];
  const dates = await withClock(t, () => bot.checkAvailableDates({}, '2027-03-04', null, null));
  assert.deepEqual(polled, ['89', '92']);
  assert.equal(await bot.bookEarliest({}, dates, null), '2026-12-04');
  assert.deepEqual(timeLookups, [['92', '2026-12-04']]);
  assert.equal(booked.length, 1);
});

test('pacing review: paused dates are still refused by the safety checks before being skipped', async () => {
  const { bot, timeLookups } = makeBot({ datesBy: { 89: ['2026-12-01', '2026-12-02'] } });
  bot.unavailableDates.set('89 2026-12-01', Date.now() + 60_000);
  bot.bookingRetryAfter = Date.now() + 60_000;
  assert.equal(await bot.bookEarliest({}, ['2026-12-01', '2026-12-02'], null), null);
  assert.deepEqual(timeLookups, [], 'the POST backoff stops the check before any probe');
});

test('pacing review: an unusable request budget stops the bot instead of retrying the sign-in', () => {
  const src = path => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { botCommand } from ${src('commands/bot.js')};
    import { Bot } from ${src('lib/bot.js')};
    import { BudgetStateError } from ${src('lib/budget.js')};
    let logins = 0;
    Bot.prototype.initialize = async () => { logins++; throw new BudgetStateError('request budget unusable: test'); };
    process.on('exit', () => console.log('logins=' + logins));
    await botCommand({ current: '2027-03-04' });
  `], {
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      EMAIL: 'ci@example.invalid', PASSWORD: 'fake-password', SCHEDULE_ID: '1', COUNTRY_CODE: 'ca',
      FACILITY_ID: '89', ASC_FACILITY_ID: '', MAX_DATE: '', CONSULATE_WEEKDAYS: '', ASC_WEEKDAYS: '',
      REFRESH_DELAY: '', DAILY_REQUEST_CAP: ''
    }
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /request budget unusable: test/);
  assert.match(result.stdout, /logins=1/);
});

function runConfig(env) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval',
    `import { getConfig } from ${JSON.stringify(new URL('../src/lib/config.js', import.meta.url).href)}; console.log(JSON.stringify(getConfig()));`], {
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      EMAIL: 'ci@example.invalid', PASSWORD: 'fake-password', SCHEDULE_ID: '123', COUNTRY_CODE: 'ca',
      FACILITY_ID: '89', ASC_FACILITY_ID: '', MAX_DATE: '', CONSULATE_WEEKDAYS: '', ASC_WEEKDAYS: '',
      REFRESH_DELAY: '', DAILY_REQUEST_CAP: '',
      ...env
    }
  });
}

test('pacing review: several consulate IDs are read in order, trimmed and without repeats', () => {
  const result = runConfig({ FACILITY_ID: ' 89, 92 ,94,92' });
  assert.equal(result.status, 0, result.stderr);
  const cfg = JSON.parse(result.stdout);
  assert.deepEqual(cfg.facilityIds, ['89', '92', '94']);
  assert.equal(cfg.facilityId, '89');
});

for (const [name, env, message] of [
  ['several consulates with an ASC facility', { FACILITY_ID: '89,92', ASC_FACILITY_ID: '60' }, /ASC_FACILITY_ID works with a single FACILITY_ID/],
  ['a non-numeric consulate ID', { FACILITY_ID: '89,Toronto' }, /FACILITY_ID must be one or more numeric IDs/],
  ['a refresh range that runs backwards', { REFRESH_DELAY: '300-100' }, /REFRESH_DELAY must be seconds/],
  ['a refresh delay that is not a number', { REFRESH_DELAY: 'often' }, /REFRESH_DELAY must be seconds/],
  ['a request cap of zero', { DAILY_REQUEST_CAP: '0' }, /DAILY_REQUEST_CAP must be a positive safe integer/],
  ['a fractional request cap', { DAILY_REQUEST_CAP: '1.5' }, /DAILY_REQUEST_CAP must be a positive safe integer/]
]) {
  test(`pacing review: ${name} stops before login`, () => {
    const result = runConfig(env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
  });
}

test('pacing review: an invalid setting is echoed on one line with control characters escaped', () => {
  const result = runConfig({ FACILITY_ID: '89\n[2035-01-01T00:00:00.000Z] booked 2035-01-02 08:00\u001b[2K\u009b' });
  assert.equal(result.status, 1);
  const lines = result.stderr.split('\n').filter(line => /FACILITY_ID|2035/.test(line));
  assert.equal(lines.length, 1, 'the forged log line stays inside the error message');
  assert.match(lines[0], /^FACILITY_ID must be .*got "89\\n\[2035.*\\u001b\[2K\\u009b"$/);
  for (const raw of ['\u001b', '\u009b', '\r']) assert.ok(!result.stderr.includes(raw), 'no raw control character reaches the terminal');
});

test('pacing review: the live table replays only the end of a large log', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'visa-watch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'bot.log');
  const round = date => `[2035-01-01T00:00:00.000Z] earliest per city: Calgary(89)=${date}×1\n`;
  const filler = '[2035-01-01T00:00:00.000Z] sleeping 60.0s' + ' '.repeat(80) + '\n';
  writeFileSync(log, round('2035-01-01') + filler.repeat(8000) + round('2035-09-09'));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/watch.js', import.meta.url)), log], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, FACILITY_ID: '89', COUNTRY_CODE: 'ca' }
  });
  assert.match(result.stdout, /2035-09-09/, 'the latest round is shown');
  assert.doesNotMatch(result.stdout, /2035-01-01 ×/, 'a round from the start of the log is not replayed');
});
