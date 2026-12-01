import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Bot } from '../src/lib/bot.js';

const config = {
  countryCode: 'test',
  email: 'ci@example.invalid',
  password: 'fake-password',
  scheduleId: '123',
  facilityId: '456'
};
const headers = { Cookie: '_yatri_session=fake-session' };

beforeEach(t => {
  t.mock.method(console, 'log', () => {});
});

test('initialization returns the authenticated session', async t => {
  const bot = new Bot(config);
  const login = t.mock.method(bot.client, 'login', async () => headers);

  assert.deepEqual(await bot.initialize(), headers);
  assert.equal(login.mock.callCount(), 1);
});

test('selects the earliest date within the minimum and current appointment boundaries', async t => {
  const bot = new Bot(config);
  const checkDates = t.mock.method(bot.client, 'checkAvailableDate', async () => [
    '2030-06-15', '2030-05-01', '2030-06-01', '2030-07-01', '2030-08-01'
  ]);

  assert.equal(await bot.checkAvailableDate(headers, '2030-07-01', '2030-06-01'), '2030-06-01');
  assert.deepEqual(checkDates.mock.calls[0].arguments, [headers, '123', '456']);
});

test('selects an earlier date without a minimum constraint', async t => {
  const bot = new Bot(config);
  t.mock.method(bot.client, 'checkAvailableDate', async () => ['2030-06-15', '2030-05-01']);

  assert.equal(await bot.checkAvailableDate(headers, '2030-07-01'), '2030-05-01');
});

for (const [description, dates] of [
  ['missing availability', null],
  ['empty availability', []],
  ['only the current or later dates', ['2030-07-01', '2030-08-01']],
  ['only dates before the minimum', ['2030-05-31']]
]) {
  test(`does not select a date with ${description}`, async t => {
    const bot = new Bot(config);
    t.mock.method(bot.client, 'checkAvailableDate', async () => dates);

    assert.equal(await bot.checkAvailableDate(headers, '2030-07-01', '2030-06-01'), null);
  });
}

test('dry-run checks availability but never submits a booking', async t => {
  const bot = new Bot(config, { dryRun: true });
  const checkTime = t.mock.method(bot.client, 'checkAvailableTime', async () => '09:00');
  const book = t.mock.method(bot.client, 'book', async () => {
    assert.fail('Dry-run must not submit a booking');
  });

  assert.equal(await bot.bookAppointment(headers, '2030-06-01'), true);
  assert.deepEqual(checkTime.mock.calls[0].arguments, [headers, '123', '456', '2030-06-01']);
  assert.equal(book.mock.callCount(), 0);
});

for (const dryRun of [false, true]) {
  test(`does not book when no time is available (dry-run: ${dryRun})`, async t => {
    const bot = new Bot(config, { dryRun });
    t.mock.method(bot.client, 'checkAvailableTime', async () => undefined);
    const book = t.mock.method(bot.client, 'book', async () => {
      assert.fail('An appointment without a time must not be submitted');
    });

    assert.equal(await bot.bookAppointment(headers, '2030-06-01'), false);
    assert.equal(book.mock.callCount(), 0);
  });
}

test('submits the selected date, time, facility, and session exactly once', async t => {
  const bot = new Bot(config);
  t.mock.method(bot.client, 'checkAvailableTime', async () => '09:00');
  const book = t.mock.method(bot.client, 'book', async () => {});

  assert.equal(await bot.bookAppointment(headers, '2030-06-01'), true);
  assert.equal(book.mock.callCount(), 1);
  assert.deepEqual(book.mock.calls[0].arguments, [headers, '123', '456', '2030-06-01', '09:00']);
});

test('does not report booking success when the client rejects the submission', async t => {
  const bot = new Bot(config);
  t.mock.method(bot.client, 'checkAvailableTime', async () => '09:00');
  t.mock.method(bot.client, 'book', async () => {
    throw new Error('Booking request failed');
  });

  await assert.rejects(bot.bookAppointment(headers, '2030-06-01'), /Booking request failed/);
});
