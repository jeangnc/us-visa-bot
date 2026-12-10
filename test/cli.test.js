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
  DAILY_REQUEST_CAP: ''
};

function runNode(args, env = {}) {
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: { ...process.env, ...emptyConfig, ...env },
    timeout: 15000
  });
  assert.ifError(result.error);
  return result;
}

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

const refreshDelays = {
  '': { min: 180, max: 300, raised: false },
  '240': { min: 240, max: 240, raised: false },
  '120-200': { min: 120, max: 200, raised: false },
  '10': { min: 60, max: 60, raised: true }
};

for (const [refreshDelay, expected] of Object.entries(refreshDelays)) {
  test(`configuration loads explicit values with ${refreshDelay ? `refresh delay ${refreshDelay}` : 'the default refresh delay'}`, () => {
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
      dailyRequestCap: 500
    });
  });
}
