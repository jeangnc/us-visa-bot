import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nock from 'nock';
import { Bot } from '../src/lib/bot.js';
import { RequestBudget } from '../src/lib/budget.js';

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
  bot.unavailableDates.set('2026-12-01', Date.now() + 60_000);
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

  const budget = new RequestBudget(2, file);
  budget.record();
  budget.record();
  assert.equal(new RequestBudget(2, file).used(), 2, 'a restart keeps the count');
  t.mock.timers.tick(24 * 3600 * 1000 + 1);
  assert.equal(new RequestBudget(2, file).used(), 0);
});

test('pacing review: a full cap waits before checking but never holds up a booking in progress', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'visa-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2035-01-01T00:00:00Z') });
  const budget = new RequestBudget(1, join(dir, 'budget.json'));
  budget.record();

  budget.record(); // recording is never refused, even over the cap
  assert.equal(budget.used(), 2);

  let waited = false;
  budget.wait().then(() => { waited = true; });
  for (let j = 0; j < 20; j++) await Promise.resolve();
  t.mock.timers.tick(23 * 3600 * 1000);
  for (let j = 0; j < 20; j++) await Promise.resolve();
  assert.equal(waited, false, 'still waiting for the oldest requests to age out');
  t.mock.timers.tick(3600 * 1000 + 1001);
  for (let j = 0; j < 20; j++) await Promise.resolve();
  assert.equal(waited, true);
});

test('pacing review: every request the client sends is counted, booking included', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'visa-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'budget.json');
  const bot = new Bot({ ...config, facilityIds: ['89'], email: 'ci@example.invalid', password: 'fake' }, { budget: new RequestBudget(500, file) });

  nock('https://ais.usvisa-info.com')
    .get('/en-ca/niv/schedule/1/appointment/days/89.json')
    .query(true)
    .reply(200, [{ date: '2027-01-01' }]);
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', null, null), ['2027-01-01']);
  assert.equal(bot.budget.used(), 1);
  assert.ok(existsSync(file));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1);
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
  ['a request cap of zero', { DAILY_REQUEST_CAP: '0' }, /DAILY_REQUEST_CAP must be a whole number/],
  ['a fractional request cap', { DAILY_REQUEST_CAP: '1.5' }, /DAILY_REQUEST_CAP must be a whole number/]
]) {
  test(`pacing review: ${name} stops before login`, () => {
    const result = runConfig(env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
  });
}
