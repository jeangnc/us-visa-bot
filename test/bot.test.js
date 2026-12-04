import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Response } from 'node-fetch';
import { Bot, nextMaxDate } from '../src/lib/bot.js';
import { VisaHttpClient } from '../src/lib/client.js';
import { parseWeekdays } from '../src/lib/config.js';
import nodemailer from 'nodemailer';
import { notify } from '../src/lib/notify.js';

const config = { scheduleId: '1', facilityId: '56', ascFacilityId: '60', countryCode: 'br' };
const APPLIED = 'Consular Appointment: 10 November, 2026, 08:30 São Paulo - SP local time';
const UNCHANGED = 'Consular Appointment: 4 March, 2027, 07:30 São Paulo - SP local time';
const basicConfig = {
  countryCode: 'test',
  email: 'ci@example.invalid',
  password: 'fake-password',
  scheduleId: '123',
  facilityId: '456'
};
const headers = { Cookie: '_yatri_session=fake-session' };

function fixtureSlot(text) {
  if (!text) return null;
  const match = text.match(/(\d{1,2} [A-Za-z]+, \d{4}), (\d{2}:\d{2})/);
  if (!match) throw new Error('Invalid appointment test fixture');
  return {
    date: new Date(`${match[1]} 00:00:00 GMT`).toISOString().slice(0, 10),
    time: match[2],
    text
  };
}

function fixtureAppointment(consulate, asc = null) {
  return consulate ? { consulate: fixtureSlot(consulate), asc } : null;
}

beforeEach(t => {
  t.mock.method(console, 'log', () => {});
});

const attemptState = value => value === null
  ? { kind: 'unknown' }
  : value === Infinity ? { kind: 'unlimited' } : { kind: 'limited', remaining: value };

function makeBot({ dates = [], ascDates = ['2026-10-27'], previousAppointment = UNCHANGED, appointment = APPLIED, attempts = [3, 2], overrides = {} } = {}) {
  const bot = new Bot({ ...config, ...overrides });
  const booked = [];
  const left = attempts.map(attemptState);
  const previousAsc = bot.config.ascFacilityId
    ? fixtureSlot('ASC Appointment: 28 February, 2027, 07:15 Sao Paulo')
    : null;
  bot.client = {
    checkAvailableDate: async (h, s, facilityId) => (facilityId === config.ascFacilityId ? ascDates : dates),
    checkAvailableTime: async () => '08:30',
    remainingAttempts: async () => left.shift(),
    currentAppointment: async () => {
      if (booked.length === 0) return fixtureAppointment(previousAppointment, previousAsc);
      if (appointment instanceof Error) throw appointment;
      const selectedAsc = booked.at(-1)[5];
      const asc = appointment === previousAppointment ? previousAsc : selectedAsc && {
        date: selectedAsc.date,
        time: selectedAsc.time,
        text: `ASC Appointment (fixture): ${selectedAsc.date} ${selectedAsc.time}`
      };
      return fixtureAppointment(appointment, asc || null);
    },
    book: async (...args) => { booked.push(args); return true; }
  };
  return { bot, booked };
}

const stubExit = (t) => t.mock.method(process, 'exit', (code) => { throw new Error(`exit ${code}`); });

test('ceiling steps down by one calendar month', () => {
  assert.equal(nextMaxDate('2026-11-10'), '2026-10-10');
  assert.equal(nextMaxDate('2026-10-28'), '2026-09-28');
  assert.equal(nextMaxDate('2027-01-15'), '2026-12-15');
});

test('picks the earliest date that is before current and within the ceiling', async () => {
  const { bot } = makeBot({ dates: ['2027-01-05', '2026-11-10', '2026-10-29', '2027-03-10'] });
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04', undefined, '2026-11-30'), '2026-10-29');
});

test('ignores dates after the ceiling (January when only Oct/Nov count)', async () => {
  const { bot } = makeBot({ dates: ['2026-12-01', '2027-01-05'] });
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04', undefined, '2026-11-30'), null);
});

test('without a max date any earlier date counts', async () => {
  const { bot } = makeBot({ dates: ['2027-03-01'] });
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04', undefined, undefined), '2027-03-01');
});

test('without ASC_FACILITY_ID books the consulate only', async () => {
  const { bot, booked } = makeBot({ overrides: { ascFacilityId: undefined } });
  assert.equal(await bot.bookAppointment({}, '2026-11-10'), true);
  assert.equal(booked[0][5], null);
});

test('after booking November, another November date is ignored', async () => {
  const { bot } = makeBot({ dates: ['2026-11-05'] });
  assert.equal(await bot.checkAvailableDate({}, '2026-11-20', undefined, nextMaxDate('2026-11-20')), null);
});

test('refuses to book after the ceiling', async () => {
  const { bot, booked } = makeBot();
  assert.equal(await bot.bookAppointment({}, '2026-12-15', '2026-11-30'), false);
  assert.equal(booked.length, 0);
});

test('rejects impossible max dates instead of disabling either booking guard', async () => {
  for (const maxDate of ['2035-13-01', '2035-02-29', '2035-04-31']) {
    const { bot, booked } = makeBot({ dates: ['2036-02-01'] });
    await assert.rejects(bot.checkAvailableDate({}, '2036-03-04', undefined, maxDate), /Max date must be a valid YYYY-MM-DD date/);
    await assert.rejects(bot.bookAppointment({}, '2036-02-01', maxDate), /Max date must be a valid YYYY-MM-DD date/);
    assert.equal(booked.length, 0);
  }
});

test('accepts a real leap day as the max date', async () => {
  const { bot } = makeBot({ dates: ['2028-03-01', '2028-02-29'] });
  assert.equal(await bot.checkAvailableDate({}, '2028-03-04', undefined, '2028-02-29'), '2028-02-29');
});

function runCommand(script, cwd, env = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { botCommand } from ${JSON.stringify(new URL('../src/commands/bot.js', import.meta.url).href)};
    import { Bot } from ${JSON.stringify(new URL('../src/lib/bot.js', import.meta.url).href)};
    import { VisaHttpClient } from ${JSON.stringify(new URL('../src/lib/client.js', import.meta.url).href)};
    import { Response } from ${JSON.stringify(import.meta.resolve('node-fetch'))};
    import nock from ${JSON.stringify(import.meta.resolve('nock'))};
    nock.disableNetConnect();
    const fixtureSlot = ${fixtureSlot.toString()};
    const fixtureAppointment = ${fixtureAppointment.toString()};
    ${script}
  `], {
    cwd,
    env: {
      ...process.env,
      EMAIL: 'offline@example.invalid',
      PASSWORD: 'not-a-real-password',
      COUNTRY_CODE: 'br',
      SCHEDULE_ID: '1',
      FACILITY_ID: '56',
      ASC_FACILITY_ID: '',
      MAX_DATE: '',
      CONSULATE_WEEKDAYS: 'all',
      ASC_WEEKDAYS: 'all',
      NOTIFY_EMAIL: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      ...env
    },
    encoding: 'utf8',
    timeout: 5000
  });
  assert.ifError(result.error);
  return result;
}

test('rejects invalid CLI and environment max dates before logging in', () => {
  for (const source of ['cli', 'env']) {
    const result = runCommand(`
      Bot.prototype.initialize = async () => {
        console.log('unexpected login');
        process.exit(0);
      };
      if (${JSON.stringify(source)} === 'env') process.env.MAX_DATE = '2035-02-29';
      await botCommand({ current: '2036-03-04', max: ${source === 'cli' ? "'2035-13-01'" : 'undefined'} });
    `);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Max date must be a valid YYYY-MM-DD date/);
    assert.doesNotMatch(result.stdout, /unexpected login/);
  }
});

test('never books without an ASC (CASV) slot', async () => {
  const { bot, booked } = makeBot({ ascDates: [] });
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), false);
  assert.equal(booked.length, 0);
});

test('tries another ASC day when the first day has no available time', async () => {
  const { bot, booked } = makeBot({ ascDates: ['2026-10-27', '2026-10-28'] });
  bot.client.checkAvailableTime = async (headers, schedule, facility, date) =>
    facility === config.ascFacilityId && date === '2026-10-27' ? undefined : '08:30';

  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), true);
  assert.deepEqual(booked[0][5], { facilityId: '60', date: '2026-10-28', time: '08:30' });
});

test('never submits when all ASC days have no available times', async () => {
  const { bot, booked } = makeBot({ ascDates: ['2026-10-27', '2026-10-28'] });
  bot.client.checkAvailableTime = async (headers, schedule, facility) =>
    facility === config.ascFacilityId ? undefined : '08:30';

  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), false);
  assert.equal(booked.length, 0);
});

test('books consulate and ASC together and confirms on the group page', async () => {
  const { bot, booked } = makeBot();
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), true);
  assert.deepEqual(booked[0].slice(1, 6), ['1', '56', '2026-11-10', '08:30', { facilityId: '60', date: '2026-10-27', time: '08:30' }]);
});

test('does not mistake 14 March for 4 March', async (t) => {
  stubExit(t);
  const unchanged = 'Consular Appointment: 14 March, 2027, 07:30';
  const { bot } = makeBot({ previousAppointment: unchanged, appointment: unchanged, attempts: [3, 3] });
  assert.equal(await bot.bookAppointment({}, '2027-03-04'), false);
});

test('keeps looking when the booking was not applied and no attempt was spent', async () => {
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 3] });
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), false);
});

test('stops when the booking was not applied but the attempt counter changed', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 2] });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
});

test('stops when the attempt counter cannot be read', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [null, null] });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
});

test('stops when the result cannot be verified', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: new Error('socket hang up') });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
});

const captureEmails = (bot) => {
  const sent = [];
  bot.notify = async (subject, text) => { sent.push({ subject, text }); return true; };
  return sent;
};
const ACCOUNT_URL = /https:\/\/ais\.usvisa-info\.com\/en-br\/niv\/schedule\/1\/continue_actions/;
const smtpConfig = {
  notifyEmail: 'to@example.invalid',
  smtp: { host: 'smtp.example.invalid', port: 587, user: 'from@example.invalid', pass: 'fake-app-password' }
};

test('email: a confirmed booking is emailed with the attempts left and the account link', async () => {
  const { bot } = makeBot();
  const sent = captureEmails(bot);
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), true);
  assert.deepEqual(sent.map(e => e.subject), ['Action required: visa appointment booked for 2026-11-10 08:30 + ASC 2026-10-27 08:30']);
  assert.match(sent[0].text, /attempts left: 2/);
  assert.match(sent[0].text, ACCOUNT_URL);
});

test('email: sent before stopping on an unconfirmed booking', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 2] });
  const sent = captureEmails(bot);
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
  assert.deepEqual(sent.map(e => e.subject), ['Action required: visa booking could not be confirmed']);
  assert.match(sent[0].text, ACCOUNT_URL);
});

test('email: sent before stopping when the result cannot be verified', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: new Error('socket hang up') });
  const sent = captureEmails(bot);
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
  assert.deepEqual(sent.map(e => e.subject), ['Action required: visa booking could not be confirmed']);
  assert.match(sent[0].text, /socket hang up/);
});

test('email: sent before stopping when the existing appointment cannot be read, and nothing is posted', async (t) => {
  stubExit(t);
  const { bot, booked } = makeBot({ previousAppointment: '' });
  const sent = captureEmails(bot);
  await assert.rejects(bot.bookAppointment({}, '2026-11-10'), /exit 1/);
  assert.equal(booked.length, 0);
  assert.deepEqual(sent.map(e => e.subject), ['Action required: visa bot stopped before booking']);
});

test('email: none when the slot was taken and no attempt was spent', async () => {
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 3] });
  const sent = captureEmails(bot);
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), false);
  assert.equal(sent.length, 0);
});

test('email: none for a dry run', async () => {
  const { bot } = makeBot();
  bot.dryRun = true;
  const sent = captureEmails(bot);
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), true);
  assert.equal(sent.length, 0);
});

test('email: skipped without contacting a server when SMTP is not configured', async (t) => {
  const createTransport = t.mock.method(nodemailer, 'createTransport', () => { throw new Error('must not be called'); });
  assert.equal(await notify(config, 'subject', 'text'), false);
  assert.equal(await notify({ ...smtpConfig, notifyEmail: undefined }, 'subject', 'text'), false);
  assert.equal(createTransport.mock.callCount(), 0);
});

test('email: sends through the configured SMTP account', async (t) => {
  const mails = [];
  const createTransport = t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async (mail) => { mails.push(mail); } }));
  assert.equal(await notify(smtpConfig, 'subject', 'text'), true);
  assert.deepEqual(createTransport.mock.calls[0].arguments[0], {
    host: 'smtp.example.invalid', port: 587, secure: false, auth: { user: 'from@example.invalid', pass: 'fake-app-password' }
  });
  assert.deepEqual(mails, [{ from: 'from@example.invalid', to: 'to@example.invalid', subject: 'subject', text: 'text' }]);
  await notify({ ...smtpConfig, smtp: { ...smtpConfig.smtp, port: 465 } }, 'subject', 'text');
  assert.equal(createTransport.mock.calls[1].arguments[0].secure, true);
});

test('email: a failed send is logged and never throws', async (t) => {
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async () => { throw new Error('auth failed'); } }));
  assert.equal(await notify(smtpConfig, 'subject', 'text'), false);
});

test('email: a failed send cannot turn a stop into a retry', async (t) => {
  stubExit(t);
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async () => { throw new Error('auth failed'); } }));
  const { bot, booked } = makeBot({ appointment: UNCHANGED, attempts: [3, 2], overrides: smtpConfig });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
  assert.equal(booked.length, 1);
});

test('email: sent before stopping when the max date has passed', () => {
  const result = runCommand(`
    VisaHttpClient.prototype.login = async () => ({});
    VisaHttpClient.prototype.checkAvailableDate = async () => { throw new Error('must not check'); };
    await botCommand({ current: '2036-03-04', max: '2020-01-01' });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /email not configured, skipping notification: Visa bot stopped: max date has passed/);
});

test('email: warns once after five failed checks in a row and once when checks work again', () => {
  const result = runCommand(`
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    let checks = 0;
    VisaHttpClient.prototype.login = async () => ({});
    VisaHttpClient.prototype.checkAvailableDate = async () => {
      checks++;
      if (checks <= 7) throw new Error('HTTP 503 ' + checks);
      if (checks === 10) process.exit(0);
      return [];
    };
    await botCommand({ current: '2036-03-04' });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const emails = result.stdout.match(/skipping notification: .*/g) || [];
  assert.deepEqual(emails, [
    'skipping notification: Warning: visa bot is failing to check appointments',
    'skipping notification: Resolved: visa bot is working again'
  ], result.stdout);
  const warned = result.stdout.indexOf('failing to check');
  assert.ok(result.stdout.indexOf('HTTP 503 4') < warned, 'no warning before the fifth failure');
  assert.ok(warned < result.stdout.indexOf('HTTP 503 5'), 'the warning comes with the fifth failure');
});

test('email: no warning for fewer than five failed checks in a row', () => {
  const result = runCommand(`
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    let checks = 0;
    VisaHttpClient.prototype.login = async () => ({});
    VisaHttpClient.prototype.checkAvailableDate = async () => {
      checks++;
      if (checks === 12) process.exit(0);
      if (checks % 5 !== 0) throw new Error('HTTP 503 ' + checks);
      return [];
    };
    await botCommand({ current: '2036-03-04' });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /skipping notification/);
});

test('email: sent before stopping on an uncertain booking submission', () => {
  const result = runCommand(`
    import { BookingSubmissionError } from ${JSON.stringify(new URL('../src/lib/client.js', import.meta.url).href)};
    VisaHttpClient.prototype.login = async () => ({});
    VisaHttpClient.prototype.checkAvailableDate = async () => ['2035-11-10'];
    VisaHttpClient.prototype.checkAvailableTime = async () => '08:30';
    VisaHttpClient.prototype.remainingAttempts = async () => ({ kind: 'limited', remaining: 3 });
    VisaHttpClient.prototype.currentAppointment = async () => fixtureAppointment('Consular Appointment: 4 March, 2036, 07:30');
    VisaHttpClient.prototype.book = async () => { throw new BookingSubmissionError('Booking submission outcome is uncertain (socket hang up).'); };
    await botCommand({ current: '2036-03-04' });
  `);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /email not configured, skipping notification: Action required: visa booking could not be confirmed/);
});

const page = (html, session) => new Response(
  `<html><head><meta name="csrf-token" content="tok-${session}"></head><body>${html}</body></html>`,
  { headers: { 'set-cookie': `_yatri_session=${session}; path=/` } }
);
const PICKER = '<input type="checkbox" name="applicants[]" value="111"><input type="checkbox" name="applicants[]" value="222">';
const FORM = `<form id="appointment-form"><input type="hidden" name="authenticity_token" value="form-tok">
  <select id="appointments_consulate_appointment_facility_id"></select>
  <input type="submit" name="commit" id="appointments_submit" value="Reschedule"></form>`;

function makeClient(pages) {
  const client = new VisaHttpClient('br', 'e', 'p');
  const calls = { gets: [], post: null };
  client._anonymousRequest = async (url, headers) => {
    calls.gets.push({ url, cookie: headers.Cookie });
    return page(pages[calls.gets.length - 1], `s${calls.gets.length}`);
  };
  client._submitFormWithRedirect = async (url, headers, data) => {
    calls.post = { headers, data };
    return new Response('<p>instructions</p>');
  };
  return { client, calls };
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'us-visa-bot-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

for (const failure of ['post', 'response']) {
  test(`stops without retrying when ${failure} fails after starting the booking POST`, async (t) => {
    const directory = await temporaryDirectory(t);
    const result = runCommand(`
      let posts = 0;
      // Make any unsafe retry observable without waiting for the cooldown.
      globalThis.setTimeout = (callback) => queueMicrotask(callback);
      VisaHttpClient.prototype.login = async () => {
        console.log('login');
        return {};
      };
      VisaHttpClient.prototype.checkAvailableDate = async () => [posts ? '2035-11-09' : '2035-11-10'];
      VisaHttpClient.prototype.checkAvailableTime = async () => '08:30';
      VisaHttpClient.prototype.remainingAttempts = async () => ({ kind: 'limited', remaining: 3 });
      VisaHttpClient.prototype.currentAppointment = async () => {
        if (posts === 0) return fixtureAppointment('Consular Appointment: 4 March, 2036, 07:30');
        console.log('unexpected confirmation');
        process.exit(0);
      };
      VisaHttpClient.prototype._anonymousRequest = async () => new Response(
        ${JSON.stringify(FORM)},
        { headers: { 'set-cookie': '_yatri_session=fake; path=/' } }
      );
      VisaHttpClient.prototype._submitFormWithRedirect = async () => {
        posts++;
        console.log('POST ' + posts);
        if (posts === 2) process.env.EMAIL = '';
        if (${JSON.stringify(failure)} === 'post') {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
        if (${JSON.stringify(failure)} === 'response') {
          return { text: async () => { throw new Error('incomplete response body'); } };
        }
        return new Response('<p>Booking applied</p>');
      };
      await botCommand({ current: '2036-03-04', max: '2035-11-30' });
    `, directory);

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal((result.stdout.match(/^POST /gm) || []).length, 1, result.stdout + result.stderr);
    assert.equal((result.stdout.match(/^login$/gm) || []).length, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /Check the site manually before restarting/);
    assert.doesNotMatch(result.stdout, /unexpected confirmation/);
  });
}

test('group booking walks limit warning -> applicant picker -> form, then posts exactly the form fields', async (t) => {
  const cwd = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'us-visa-bot-test-'));
  t.after(async () => {
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  });
  process.chdir(directory);
  const { client, calls } = makeClient([PICKER, FORM]);

  const ok = await client.book({ Cookie: '_yatri_session=s0' }, '9', '56', '2026-11-10', '08:30', { facilityId: '60', date: '2026-10-27', time: '07:15' });

  assert.equal(ok, true);
  assert.match(calls.gets[0].url, /\/schedule\/9\/appointment\?confirmed_limit_message=1&commit=Continue$/);
  assert.equal(calls.gets[1].cookie, '_yatri_session=s1');
  assert.match(decodeURIComponent(calls.gets[1].url), /\/schedule\/9\/appointment\?applicants\[\]=111&applicants\[\]=222&confirmed_limit_message=1&commit=Continue$/);
  assert.equal(calls.post.headers.Cookie, '_yatri_session=s2');
  assert.deepEqual(calls.post.data, {
    'authenticity_token': 'form-tok',
    'confirmed_limit_message': '1',
    'use_consulate_appointment_capacity': 'true',
    'appointments[consulate_appointment][facility_id]': '56',
    'appointments[consulate_appointment][date]': '2026-11-10',
    'appointments[consulate_appointment][time]': '08:30',
    'appointments[asc_appointment][facility_id]': '60',
    'appointments[asc_appointment][date]': '2026-10-27',
    'appointments[asc_appointment][time]': '07:15',
    'commit': 'Reschedule'
  });
});

test('never posts when the reschedule form is not reached', async () => {
  const { client, calls } = makeClient([PICKER, '<p>Sign in</p>']);
  const ok = await client.book({}, '9', '56', '2026-11-10', '08:30', { facilityId: '60', date: '2026-10-27', time: '07:15' });
  assert.equal(ok, false);
  assert.equal(calls.post, null);
});

test('initialization returns the authenticated session', async t => {
  const bot = new Bot(basicConfig);
  const login = t.mock.method(bot.client, 'login', async () => headers);

  assert.deepEqual(await bot.initialize(), headers);
  assert.equal(login.mock.callCount(), 1);
});

test('selects the earliest date within the minimum and current appointment boundaries', async t => {
  const bot = new Bot(basicConfig);
  const checkDates = t.mock.method(bot.client, 'checkAvailableDate', async () => [
    '2030-06-15', '2030-05-01', '2030-06-01', '2030-07-01', '2030-08-01'
  ]);

  assert.equal(await bot.checkAvailableDate(headers, '2030-07-01', '2030-06-01'), '2030-06-01');
  assert.deepEqual(checkDates.mock.calls[0].arguments, [headers, '123', '456']);
});

test('selects an earlier date without a minimum constraint', async t => {
  const bot = new Bot(basicConfig);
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
    const bot = new Bot(basicConfig);
    t.mock.method(bot.client, 'checkAvailableDate', async () => dates);

    assert.equal(await bot.checkAvailableDate(headers, '2030-07-01', '2030-06-01'), null);
  });
}

test('dry-run delegates with the simulation flag without reading the attempt counter', async t => {
  const bot = new Bot(basicConfig, { dryRun: true });
  const checkTime = t.mock.method(bot.client, 'checkAvailableTime', async () => '09:00');
  const book = t.mock.method(bot.client, 'book', async () => true);
  const attempts = t.mock.method(bot.client, 'remainingAttempts', async () => {
    assert.fail('Dry-run must not read the attempt counter');
  });

  assert.equal(await bot.bookAppointment(headers, '2030-06-01'), true);
  assert.deepEqual(checkTime.mock.calls[0].arguments, [headers, '123', '456', '2030-06-01']);
  assert.equal(book.mock.callCount(), 1);
  assert.deepEqual(book.mock.calls[0].arguments, [headers, '123', '456', '2030-06-01', '09:00', null, true]);
  assert.equal(attempts.mock.callCount(), 0);
});

for (const dryRun of [false, true]) {
  test(`does not book when no time is available (dry-run: ${dryRun})`, async t => {
    const bot = new Bot(basicConfig, { dryRun });
    t.mock.method(bot.client, 'checkAvailableTime', async () => undefined);
    const book = t.mock.method(bot.client, 'book', async () => {
      assert.fail('An appointment without a time must not be submitted');
    });

    assert.equal(await bot.bookAppointment(headers, '2030-06-01'), false);
    assert.equal(book.mock.callCount(), 0);
  });
}

test('submits the selected date, time, facility, and session exactly once', async t => {
  const bot = new Bot(basicConfig);
  t.mock.method(bot.client, 'checkAvailableTime', async () => '09:00');
  const attempts = [3, 2];
  t.mock.method(bot.client, 'remainingAttempts', async () => attemptState(attempts.shift()));
  t.mock.method(bot.client, 'currentAppointment', async () => fixtureAppointment('Consular Appointment: 1 June, 2030, 09:00'));
  const book = t.mock.method(bot.client, 'book', async () => true);

  assert.equal(await bot.bookAppointment(headers, '2030-06-01'), true);
  assert.equal(book.mock.callCount(), 1);
  assert.deepEqual(book.mock.calls[0].arguments, [headers, '123', '456', '2030-06-01', '09:00', null, false]);
});

test('does not report booking success when the client rejects the submission', async t => {
  const bot = new Bot(basicConfig);
  t.mock.method(bot.client, 'checkAvailableTime', async () => '09:00');
  t.mock.method(bot.client, 'currentAppointment', async () => fixtureAppointment(UNCHANGED));
  t.mock.method(bot.client, 'remainingAttempts', async () => attemptState(3));
  t.mock.method(bot.client, 'book', async () => {
    throw new Error('Booking request failed');
  });

  await assert.rejects(bot.bookAppointment(headers, '2030-06-01'), /Booking request failed/);
});

test('owner review: invalid current dates cannot admit a later appointment', async () => {
  for (const current of ['03/04/2027', '2027-03-4', '2027-02-29']) {
    const { bot } = makeBot({ dates: ['2027-06-01'] });
    await assert.rejects(bot.checkAvailableDate({}, current), /Current date must be a valid YYYY-MM-DD date/);
  }
});

test('owner review: invalid minimum dates cannot silently remove the lower boundary', async () => {
  const { bot } = makeBot({ dates: ['2026-01-01'] });
  await assert.rejects(bot.checkAvailableDate({}, '2027-03-04', '2026-5-01'), /Minimum date must be a valid YYYY-MM-DD date/);
});

test('owner review: current and minimum dates are validated before login', () => {
  for (const options of [
    { current: '03/04/2027' },
    { current: '2027-03-4' },
    { current: '2027-03-04', min: '2026-5-01' }
  ]) {
    const result = runCommand(`
      Bot.prototype.initialize = async () => {
        console.log('unexpected login');
        process.exit(0);
      };
      await botCommand(${JSON.stringify(options)});
    `);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /date must be a valid YYYY-MM-DD date/);
    assert.doesNotMatch(result.stdout, /unexpected login/);
  }
});

test('owner review: monthly improvement subtracts a clamped calendar month', () => {
  assert.equal(nextMaxDate('2027-03-01'), '2027-02-01');
  assert.equal(nextMaxDate('2027-03-31'), '2027-02-28');
  assert.equal(nextMaxDate('2028-03-31'), '2028-02-29');
  assert.equal(nextMaxDate('2027-01-15'), '2026-12-15');
});

test('owner review: the maximum date remains valid until local midnight in Brazil', () => {
  const result = runCommand(`
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-04-01T02:30:00Z') });
    Bot.prototype.initialize = async () => ({});
    Bot.prototype.checkAvailableDate = async () => {
      console.log('availability checked');
      process.exit(0);
    };
    await botCommand({ current: '2027-06-01', max: '2027-03-31' });
  `, undefined, { TZ: 'America/Sao_Paulo' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /availability checked/);
  assert.doesNotMatch(result.stdout, /has passed/);
});

test('owner review: max alone remains a ceiling after a successful booking', () => {
  const result = runCommand(`
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2035-11-15T12:00:00Z') });
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    let checks = 0;
    Bot.prototype.initialize = async () => ({});
    Bot.prototype.checkAvailableDate = async (session, current, min, max) => {
      checks++;
      console.log('ceiling ' + max);
      if (checks === 2) process.exit(0);
      return '2035-11-20';
    };
    Bot.prototype.bookAppointment = async () => true;
    await botCommand({ current: '2036-03-04', max: '2035-11-30' });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/ceiling 2035-11-30/g) || []).length, 2, result.stdout + result.stderr);
});

test('owner review: a rejected slot is not immediately submitted again', async () => {
  const { bot, booked } = makeBot({
    appointment: UNCHANGED,
    attempts: [3, 3, 3, 3],
    overrides: { ascFacilityId: undefined }
  });
  assert.equal(await bot.bookAppointment({}, '2026-11-10'), false);
  assert.equal(await bot.bookAppointment({}, '2026-11-10'), false);
  assert.equal(booked.length, 1);
});

test('owner review: unreadable confirmation markup prevents a POST', async t => {
  stubExit(t);
  const { bot, booked } = makeBot({ previousAppointment: '' });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10'), /exit 1/);
  assert.equal(booked.length, 0);
});

test('owner review: saving diagnostics cannot prevent confirmation of an accepted POST', async t => {
  const directory = await temporaryDirectory(t);
  await mkdir(join(directory, 'last-booking-response.html'));
  const result = runCommand(`
    let posts = 0;
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    VisaHttpClient.prototype.login = async () => ({});
    VisaHttpClient.prototype.checkAvailableDate = async () => ['2035-11-10'];
    VisaHttpClient.prototype.checkAvailableTime = async () => '08:30';
    VisaHttpClient.prototype.remainingAttempts = async () => ({ kind: 'limited', remaining: 3 });
    VisaHttpClient.prototype.currentAppointment = async () => {
      console.log('confirmation read');
      return fixtureAppointment(posts
        ? 'Consular Appointment: 10 November, 2035, 08:30'
        : 'Consular Appointment: 4 March, 2036, 07:30');
    };
    VisaHttpClient.prototype._anonymousRequest = async () => new Response(
      ${JSON.stringify(FORM)},
      { headers: { 'set-cookie': '_yatri_session=fake; path=/' } }
    );
    VisaHttpClient.prototype._submitFormWithRedirect = async () => {
      posts++;
      console.log('POST ' + posts);
      if (posts === 2) process.env.EMAIL = '';
      return new Response('<p>Booking applied</p>');
    };
    await botCommand({ current: '2036-03-04', max: '2035-11-30', target: '2035-11-10' });
  `, directory);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^POST /gm) || []).length, 1, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^confirmation read$/gm) || []).length, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /Target date reached/);
});

test('owner review: unlimited unchanged appointments keep monitoring', async () => {
  const { bot, booked } = makeBot({ appointment: UNCHANGED, attempts: [Infinity, Infinity] });
  assert.equal(await bot.bookAppointment({}, '2026-11-10'), false);
  assert.equal(booked.length, 1);
});

test('owner review: unexpected appointment changes never qualify for a safe retry', async t => {
  stubExit(t);
  const { bot } = makeBot({ appointment: 'Consular Appointment: 5 March, 2027, 07:30', attempts: [3, 3] });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10'), /exit 1/);
});

test('owner review: the booking backoff lasts at least five minutes', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { bot, booked } = makeBot({ appointment: UNCHANGED, attempts: [3, 3, 3, 3] });

  assert.equal(await bot.bookAppointment({}, '2026-11-10'), false);
  now += 5 * 60 * 1000 - 1;
  assert.equal(await bot.bookAppointment({}, '2026-11-10'), false);
  assert.equal(booked.length, 1);
  now++;
  assert.equal(await bot.bookAppointment({}, '2026-11-10'), false);
  assert.equal(booked.length, 2);
});

test('owner review: booking backoff survives a retry and re-login', () => {
  const result = runCommand(`
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2035-01-01T12:00:00Z') });
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    let checks = 0;
    VisaHttpClient.prototype.login = async () => {
      console.log('login');
      return {};
    };
    VisaHttpClient.prototype.checkAvailableDate = async () => {
      checks++;
      if (checks === 2) throw new Error('Session expired');
      if (checks === 4) process.exit(0);
      return ['2035-11-10'];
    };
    VisaHttpClient.prototype.checkAvailableTime = async () => '08:30';
    VisaHttpClient.prototype.remainingAttempts = async () => ({ kind: 'limited', remaining: 3 });
    VisaHttpClient.prototype.currentAppointment = async () => fixtureAppointment('Consular Appointment: 4 March, 2036, 07:30');
    VisaHttpClient.prototype.book = async () => {
      console.log('POST');
      return true;
    };
    await botCommand({ current: '2036-03-04', max: '2035-11-30' });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^POST$/gm) || []).length, 1, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^login$/gm) || []).length, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /booking submissions paused until/);
});

test('owner review: explicit monthly step-down applies after each confirmed booking', () => {
  const result = runCommand(`
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2035-01-01T12:00:00Z') });
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    let checks = 0;
    Bot.prototype.initialize = async () => ({});
    Bot.prototype.checkAvailableDate = async (session, current, min, max) => {
      console.log('ceiling ' + max);
      if (++checks === 2) process.exit(0);
      return '2035-11-20';
    };
    Bot.prototype.bookAppointment = async () => true;
    await botCommand({ current: '2036-03-04', max: '2035-11-30', monthStepDown: true });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ceiling 2035-11-30/);
  assert.match(result.stdout, /ceiling 2035-10-20/);
});

test('owner review: monthly improvement also constrains the first booking without max', () => {
  const result = runCommand(`
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2035-01-01T12:00:00Z') });
    Bot.prototype.initialize = async () => ({});
    Bot.prototype.checkAvailableDate = async (session, current, min, max) => {
      console.log('ceiling ' + max);
      process.exit(0);
    };
    await botCommand({ current: '2036-03-04', monthStepDown: true });
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ceiling 2036-02-04/);
});

test('owner review: maximum date expires after local midnight, not before it', () => {
  const result = runCommand(`
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-04-01T03:00:00Z') });
    Bot.prototype.initialize = async () => ({});
    Bot.prototype.checkAvailableDate = async () => {
      console.log('unexpected poll');
      process.exit(1);
    };
    await botCommand({ current: '2027-06-01', max: '2027-03-31' });
  `, undefined, { TZ: 'America/Sao_Paulo' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /has passed/);
  assert.doesNotMatch(result.stdout, /unexpected poll/);
});

test('owner review: unreadable post-booking state stays fatal even when saving diagnostics fails', async t => {
  const directory = await temporaryDirectory(t);
  await mkdir(join(directory, 'last-booking-response.html'));
  const result = runCommand(`
    let posts = 0;
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    VisaHttpClient.prototype.login = async () => ({});
    VisaHttpClient.prototype.checkAvailableDate = async () => ['2035-11-10'];
    VisaHttpClient.prototype.checkAvailableTime = async () => '08:30';
    VisaHttpClient.prototype.remainingAttempts = async () => ({ kind: 'limited', remaining: 3 });
    VisaHttpClient.prototype.currentAppointment = async () =>
      fixtureAppointment(posts ? '' : 'Consular Appointment: 4 March, 2036, 07:30');
    VisaHttpClient.prototype._anonymousRequest = async () => new Response(
      ${JSON.stringify(FORM)},
      { headers: { 'set-cookie': '_yatri_session=fake; path=/' } }
    );
    VisaHttpClient.prototype._submitFormWithRedirect = async () => {
      posts++;
      console.log('POST ' + posts);
      if (posts === 2) process.env.EMAIL = '';
      return new Response('<p>Booking response</p>');
    };
    await botCommand({ current: '2036-03-04' });
  `, directory);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal((result.stdout.match(/^POST /gm) || []).length, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /could not save last-booking-response.html/);
  assert.match(result.stdout, /booking NOT confirmed/);
});

test('weekday review: parses optional, case-insensitive weekday lists', t => {
  assert.deepEqual(parseWeekdays('mon,wed', 'CONSULATE_WEEKDAYS'), [1, 3]);
  assert.deepEqual(parseWeekdays(' Mon , WED ', 'CONSULATE_WEEKDAYS'), [1, 3]);
  assert.equal(parseWeekdays('all', 'ASC_WEEKDAYS'), null);
  assert.equal(parseWeekdays(' ALL ', 'ASC_WEEKDAYS'), null);
  assert.equal(parseWeekdays(undefined, 'ASC_WEEKDAYS'), null);
  assert.equal(parseWeekdays('', 'ASC_WEEKDAYS'), null);
  stubExit(t);
  const error = t.mock.method(console, 'error', () => {});
  for (const value of ['seg,qua', 'mon,', 'all,mon', ' ', '7']) {
    assert.throws(() => parseWeekdays(value, 'CONSULATE_WEEKDAYS'), /exit 1/);
    assert.match(error.mock.calls.at(-1).arguments[0], /CONSULATE_WEEKDAYS must be/);
  }
});

test('weekday review: Sunday is a real restriction rather than an unrestricted zero value', async () => {
  const { bot } = makeBot({ dates: ['2027-01-04', '2027-01-03'], overrides: { consulateWeekdays: [0] } });
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04'), '2027-01-03');
  bot.client.checkAvailableDate = async () => ['2027-01-04'];
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04'), null);
});

test('weekday review: chooses the earliest allowed interview weekday', async () => {
  const { bot } = makeBot({
    dates: ['2026-10-27', '2026-10-28', '2026-11-02'],
    overrides: { consulateWeekdays: [1, 3] }
  });
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04', undefined, '2026-11-30'), '2026-10-28');
});

test('weekday review: all or unset interview weekdays preserve unrestricted selection', async () => {
  for (const consulateWeekdays of [null, undefined]) {
    const { bot } = makeBot({ dates: ['2026-10-27'], overrides: { consulateWeekdays } });
    assert.equal(await bot.checkAvailableDate({}, '2027-03-04'), '2026-10-27');
  }
});

test('weekday review: weekday restrictions cannot override minimum or maximum dates', async () => {
  const { bot } = makeBot({
    dates: ['2026-10-27', '2026-10-28', '2026-11-02'],
    overrides: { consulateWeekdays: [1, 3] }
  });
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04', '2026-10-29', '2026-11-30'), '2026-11-02');
  assert.equal(await bot.checkAvailableDate({}, '2027-03-04', '2026-10-29', '2026-11-01'), null);
});

test('weekday review: forbidden interview weekdays stop before time lookups or POST', async t => {
  const { bot, booked } = makeBot({ overrides: { consulateWeekdays: [1, 3] } });
  const times = t.mock.method(bot.client, 'checkAvailableTime', async () => '08:30');
  assert.equal(await bot.bookAppointment({}, '2026-10-27', '2026-11-30'), false);
  assert.equal(times.mock.callCount(), 0);
  assert.equal(booked.length, 0);
});

test('weekday review: interview and ASC weekday restrictions are independent', async () => {
  const { bot, booked } = makeBot({
    ascDates: ['2026-10-24', '2026-10-26'],
    appointment: 'Consular Appointment: 28 October, 2026, 08:30',
    overrides: { consulateWeekdays: [3], ascWeekdays: [1] }
  });
  assert.equal(await bot.bookAppointment({}, '2026-10-28', '2026-11-30'), true);
  assert.equal(booked[0][5].date, '2026-10-26');
});

test('weekday review: tries later allowed ASC days when the first has no times', async () => {
  const { bot, booked } = makeBot({
    ascDates: ['2026-10-24', '2026-10-26', '2026-10-27'],
    appointment: 'Consular Appointment: 28 October, 2026, 08:30',
    overrides: { consulateWeekdays: [3], ascWeekdays: [1, 2] }
  });
  const ascQueries = [];
  bot.client.checkAvailableTime = async (session, schedule, facility, date) => {
    if (facility !== config.ascFacilityId) return '08:30';
    ascQueries.push(date);
    return date === '2026-10-26' ? undefined : '07:15';
  };
  assert.equal(await bot.bookAppointment({}, '2026-10-28', '2026-11-30'), true);
  assert.deepEqual(ascQueries, ['2026-10-26', '2026-10-27']);
  assert.deepEqual(booked[0][5], { facilityId: '60', date: '2026-10-27', time: '07:15' });
});

test('weekday review: no allowed ASC day means no ASC time lookup and no partial POST', async t => {
  const { bot, booked } = makeBot({ ascDates: ['2026-10-24'], overrides: { ascWeekdays: [1, 2, 3, 4, 5] } });
  const times = t.mock.method(bot.client, 'checkAvailableTime', async () => '08:30');
  assert.equal(await bot.bookAppointment({}, '2026-10-28', '2026-11-30'), false);
  assert.equal(times.mock.calls.filter(call => call.arguments[2] === config.ascFacilityId).length, 0);
  assert.equal(booked.length, 0);
});

test('weekday review: never falls back to a forbidden ASC day with available times', async () => {
  const { bot, booked } = makeBot({
    ascDates: ['2026-10-24', '2026-10-26', '2026-10-27'],
    overrides: { ascWeekdays: [1, 2] }
  });
  const ascQueries = [];
  bot.client.checkAvailableTime = async (session, schedule, facility, date) => {
    if (facility !== config.ascFacilityId) return '08:30';
    ascQueries.push(date);
    return date === '2026-10-24' ? '07:15' : undefined;
  };
  assert.equal(await bot.bookAppointment({}, '2026-10-28', '2026-11-30'), false);
  assert.deepEqual(ascQueries, ['2026-10-26', '2026-10-27']);
  assert.equal(booked.length, 0);
});

for (const variable of ['CONSULATE_WEEKDAYS', 'ASC_WEEKDAYS']) {
  test(`weekday review: invalid ${variable} stops before login`, () => {
    const result = runCommand(`
      Bot.prototype.initialize = async () => {
        console.log('unexpected login');
        process.exit(0);
      };
      await botCommand({ current: '2036-03-04' });
    `, undefined, { [variable]: 'seg,qua' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp(`${variable} must be`));
    assert.doesNotMatch(result.stdout, /unexpected login/);
  });
}

for (const timezone of ['America/Sao_Paulo', 'Pacific/Kiritimati']) {
  test(`weekday review: calendar weekday selection is timezone-independent in ${timezone}`, () => {
    const result = runCommand(`
      import { getConfig } from ${JSON.stringify(new URL('../src/lib/config.js', import.meta.url).href)};
      const bot = new Bot(getConfig());
      bot.client.checkAvailableDate = async () => ['2027-01-03', '2027-01-04'];
      console.log('selected ' + await bot.checkAvailableDate({}, '2027-03-04'));
    `, undefined, { TZ: timezone, CONSULATE_WEEKDAYS: 'mon' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /selected 2027-01-04/);
  });
}

test('weekday review: restricted ASC weekdays require an ASC facility before login', () => {
  const result = runCommand(`
    Bot.prototype.initialize = async () => {
      console.log('unexpected login');
      process.exit(0);
    };
    await botCommand({ current: '2036-03-04' });
  `, undefined, { ASC_WEEKDAYS: 'mon', ASC_FACILITY_ID: '' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /ASC_FACILITY_ID is required/);
  assert.doesNotMatch(result.stdout, /unexpected login/);
});
