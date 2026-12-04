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
  NOTIFY_EMAIL: '',
  NOTIFY_FROM: '',
  SMTP_HOST: '',
  SMTP_PORT: '',
  SMTP_USER: '',
  SMTP_PASS: ''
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

for (const refreshDelay of ['', '10']) {
  test(`configuration loads explicit values with ${refreshDelay ? 'a custom' : 'the default'} refresh delay`, () => {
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
      ascFacilityId: '789',
      countryCode: 'test',
      maxDate: '2030-06-30',
      consulateWeekdays: [1, 3],
      ascWeekdays: [5],
      refreshDelay: refreshDelay ? 10 : 3,
      smtp: { host: 'smtp.gmail.com', port: 587 }
    });
  });
}

test('configuration loads optional email notification settings', () => {
  const result = runNode([
    '--input-type=module',
    '--eval',
    `import { getConfig } from ${JSON.stringify(configUrl.href)}; console.log(JSON.stringify(getConfig()));`
  ], {
    EMAIL: 'ci@example.invalid',
    PASSWORD: 'fake-password',
    SCHEDULE_ID: '123',
    FACILITY_ID: '456',
    COUNTRY_CODE: 'test',
    NOTIFY_EMAIL: 'to@example.invalid',
    NOTIFY_FROM: 'Visa Bot <from@example.invalid>',
    SMTP_HOST: 'smtp.example.invalid',
    SMTP_PORT: '465',
    SMTP_USER: 'from@example.invalid',
    SMTP_PASS: 'fake-app-password'
  });

  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.notifyEmail, 'to@example.invalid');
  assert.equal(config.notifyFrom, 'Visa Bot <from@example.invalid>');
  assert.deepEqual(config.smtp, {
    host: 'smtp.example.invalid',
    port: 465,
    user: 'from@example.invalid',
    pass: 'fake-app-password'
  });
});
