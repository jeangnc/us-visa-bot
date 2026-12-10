import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const entryPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const configUrl = new URL('../src/lib/config.js', import.meta.url);
const emptyConfig = {
  EMAIL: '',
  PASSWORD: '',
  SCHEDULE_ID: '',
  FACILITY_ID: '',
  ASC_FACILITY_ID: '',
  COUNTRY_CODE: '',
  MAX_DATE: '',
  CONSULATE_WEEKDAYS: '',
  ASC_WEEKDAYS: '',
  REFRESH_DELAY: '',
  STOP_AFTER_BOOKING: '',
  MAX_BOOKINGS: '',
  DAILY_REQUEST_CAP: ''
};

function runNode(args, env = {}) {
  const blocker = 'data:text/javascript,' + encodeURIComponent(
    `import nock from ${JSON.stringify(import.meta.resolve('nock'))};
     nock.disableNetConnect();
     nock.emitter.on('no match', () => { console.log('UNEXPECTED WEBSITE REQUEST'); process.exit(0); });`
  );
  const result = spawnSync(process.execPath, ['--import', blocker, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...emptyConfig, ...env },
    timeout: 15000
  });
  assert.ifError(result.error);
  return result;
}

for (const [name, value] of [
  ['REFRESH_DELAY', '90-60'], ['REFRESH_DELAY', 'Infinity'],
  ['REFRESH_DELAY', '9999999999999'], ['STOP_AFTER_BOOKING', 'treu'],
  ['MAX_BOOKINGS', '0'], ['MAX_BOOKINGS', '1.5'], ['DAILY_REQUEST_CAP', '-1']
]) {
  test(`operations config: rejects invalid ${name}=${value} before login`, () => {
    const result = runNode([entryPath, '--current', '2036-03-04'], {
      EMAIL: 'ci@example.invalid', PASSWORD: 'fake-password',
      COUNTRY_CODE: 'test', SCHEDULE_ID: '123', FACILITY_ID: '456',
      [name]: value
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp(name));
    assert.doesNotMatch(result.stdout, /Logging in/);
  });
}

test('operations config: accepts a random polling range and explicit limits', () => {
  const result = runNode([
    '--input-type=module', '--eval',
    `import {getConfig} from ${JSON.stringify(configUrl.href)}; console.log(JSON.stringify(getConfig()));`
  ], {
    EMAIL: 'ci@example.invalid', PASSWORD: 'fake-password', COUNTRY_CODE: 'test',
    SCHEDULE_ID: '123', FACILITY_ID: '456', REFRESH_DELAY: '60-90',
    STOP_AFTER_BOOKING: 'YES', MAX_BOOKINGS: '2', DAILY_REQUEST_CAP: '500'
  });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.deepEqual(config.refreshDelay, { min: 60, max: 90, raised: false });
  assert.equal(config.stopAfterBooking, true);
  assert.equal(config.maxBookings, 2);
  assert.equal(config.dailyRequestCap, 500);
});

for (const args of [[], ['bot']]) {
  test(`CLI help works without credentials (${args[0] || 'default command'})`, () => {
    const result = runNode([entryPath, ...args, '--help']);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--current/);
    assert.match(result.stdout, /--dry-run/);
    assert.match(result.stdout, /--month-step-down/);
  });

  test(`CLI rejects a missing current date (${args[0] || 'default command'})`, () => {
    const result = runNode([entryPath, ...args]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /required option.*--current/);
  });
}

test('CLI stops before starting the bot when required configuration is missing', () => {
  const result = runNode([entryPath, '--current', '2030-07-01']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing required environment variables/);
  assert.doesNotMatch(result.stdout, /Logging in/);
});

for (const [refreshDelay, expected] of Object.entries({
  '': { min: 60, max: 60, raised: false },
  '29': { min: 60, max: 60, raised: true },
  '5-20': { min: 60, max: 60, raised: true },
  '45-90': { min: 60, max: 90, raised: true }
})) {
  test(`configuration preserves the upstream polling floor with ${refreshDelay || 'the default'} refresh delay`, () => {
    const result = runNode([
      '--input-type=module',
      '--eval',
      `import { getConfig } from ${JSON.stringify(configUrl.href)}; console.log(JSON.stringify(getConfig()));`
    ], {
      EMAIL: 'ci@example.invalid',
      PASSWORD: 'fake-password',
      SCHEDULE_ID: '123',
      FACILITY_ID: '456',
      ASC_FACILITY_ID: '789',
      COUNTRY_CODE: 'test',
      MAX_DATE: '2030-06-30',
      CONSULATE_WEEKDAYS: 'Mon,wed',
      ASC_WEEKDAYS: 'fri',
      REFRESH_DELAY: refreshDelay
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      email: 'ci@example.invalid',
      password: 'fake-password',
      scheduleId: '123',
      facilityId: '456',
      facilityIds: ['456'],
      ascFacilityId: '789',
      countryCode: 'test',
      maxDate: '2030-06-30',
      consulateWeekdays: [1, 3],
      ascWeekdays: [5],
      refreshDelay: expected,
      stopAfterBooking: false,
      maxBookings: null,
      dailyRequestCap: 1500
    });
  });
}
