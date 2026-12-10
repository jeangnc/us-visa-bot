import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, test } from 'node:test';
import nock from 'nock';
import { BookingSubmissionError, VisaHttpClient } from '../src/lib/client.js';
import { RequestBudget, BudgetExhaustedError } from '../src/lib/budget.js';
import { RunControl, StopRequestedError } from '../src/lib/run-control.js';
import { Bot } from '../src/lib/bot.js';

const origin = 'https://ais.usvisa-info.com';
const prefix = '/en-test/niv';
const headers = { Cookie: '_yatri_session=fake-session' };
const appointmentForm = `<meta name="csrf-token" content="booking-csrf-token">
  <form id="appointment-form">
    <input name="authenticity_token" value="booking-form-token">
    <select id="appointments_consulate_appointment_facility_id"></select>
    <input id="appointments_submit" value="Reschedule">
  </form>`;
let client;

beforeEach(t => {
  client = new VisaHttpClient('test', 'ci@example.invalid', 'fake-password');
  t.mock.method(console, 'log', () => {});
});

test('login sends the CSRF token and anonymous cookie, then retains the authenticated session', async () => {
  nock(origin)
    .get(`${prefix}/users/sign_in`)
    .reply(200, '<meta name="csrf-token" content="fake-csrf-token">', {
      'Set-Cookie': '_yatri_session=anonymous-session; Path=/; HttpOnly'
    })
    .post(`${prefix}/users/sign_in`, {
      utf8: '\u2713',
      'user[email]': 'ci@example.invalid',
      'user[password]': 'fake-password',
      policy_confirmed: '1',
      commit: 'Sign In'
    })
    .matchHeader('Cookie', '_yatri_session=anonymous-session')
    .matchHeader('X-CSRF-Token', 'fake-csrf-token')
    .reply(200, '', {
      'Set-Cookie': '_yatri_session=authenticated-session; Path=/; HttpOnly'
    });

  const session = await client.login();

  assert.equal(session.Cookie, '_yatri_session=authenticated-session');
  assert.equal(session['X-CSRF-Token'], 'fake-csrf-token');
});

test('queries availability for the configured schedule and facility using the session', async () => {
  nock(origin)
    .get(`${prefix}/schedule/123/appointment/days/456.json`)
    .query({ 'appointments[expedite]': 'false' })
    .matchHeader('Cookie', headers.Cookie)
    .matchHeader('Accept', 'application/json')
    .reply(200, [{ date: '2030-06-15' }, { date: '2030-06-01' }]);

  assert.deepEqual(await client.checkAvailableDate(headers, '123', '456'), ['2030-06-15', '2030-06-01']);
});

for (const [description, response, expected] of [
  ['prefers business times', { business_times: ['09:00', '10:00'], available_times: ['11:00'] }, '09:00'],
  ['falls back to available times', { business_times: [], available_times: ['11:00'] }, '11:00'],
  ['handles no available times', { business_times: [], available_times: [] }, undefined]
]) {
  test(`time selection ${description}`, async () => {
    nock(origin)
      .get(`${prefix}/schedule/123/appointment/times/456.json`)
      .query({ date: '2030-06-01', 'appointments[expedite]': 'false' })
      .reply(200, response);

    assert.equal(await client.checkAvailableTime(headers, '123', '456', '2030-06-01'), expected);
  });
}

test('booking refreshes CSRF/session headers and posts the exact appointment fields', async t => {
  const cwd = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'us-visa-client-test-'));
  t.after(async () => {
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  });
  process.chdir(directory);

  nock(origin)
    .get(`${prefix}/schedule/123/appointment`)
    .query({ confirmed_limit_message: '1', commit: 'Continue' })
    .matchHeader('Cookie', headers.Cookie)
    .reply(200, appointmentForm, {
      'Set-Cookie': '_yatri_session=booking-session; Path=/; HttpOnly'
    })
    .post(`${prefix}/schedule/123/appointment`, {
      authenticity_token: 'booking-form-token',
      confirmed_limit_message: '1',
      use_consulate_appointment_capacity: 'true',
      'appointments[consulate_appointment][facility_id]': '456',
      'appointments[consulate_appointment][date]': '2030-06-01',
      'appointments[consulate_appointment][time]': '09:00',
      'appointments[asc_appointment][facility_id]': '',
      'appointments[asc_appointment][date]': '',
      'appointments[asc_appointment][time]': '',
      commit: 'Reschedule'
    })
    .matchHeader('Cookie', '_yatri_session=booking-session')
    .matchHeader('X-CSRF-Token', 'booking-csrf-token')
    .reply(302, '', { Location: `${prefix}/schedule/123/continue_actions` })
    .get(`${prefix}/schedule/123/continue_actions`)
    .reply(200, 'Appointment page');

  const submitted = await client.book(headers, '123', '456', '2030-06-01', '09:00');

  assert.equal(submitted, true);
});

test('dry-run reaches the appointment form without submitting a POST', async () => {
  nock(origin)
    .get(`${prefix}/schedule/123/appointment`)
    .query({ confirmed_limit_message: '1', commit: 'Continue' })
    .reply(200, appointmentForm, {
      'Set-Cookie': '_yatri_session=booking-session; Path=/; HttpOnly'
    });

  assert.equal(await client.book(headers, '123', '456', '2030-06-01', '09:00', null, true), true);
});

test('surfaces appointment API errors instead of treating them as empty availability', async () => {
  nock(origin)
    .get(`${prefix}/schedule/123/appointment/days/456.json`)
    .query(true)
    .reply(200, { error: 'Session expired' });

  await assert.rejects(client.checkAvailableDate(headers, '123', '456'), /Session expired/);
});

test('surfaces network failures instead of returning an available appointment', async () => {
  nock(origin)
    .get(`${prefix}/schedule/123/appointment/days/456.json`)
    .query(true)
    .replyWithError(Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }));

  await assert.rejects(client.checkAvailableDate(headers, '123', '456'), /Connection reset/);
});

test('the test harness blocks unmocked HTTP requests', async () => {
  await assert.rejects(
    client.checkAvailableDate(headers, 'unmocked', 'unmocked'),
    /Disallowed net connect/
  );
});

test('owner review: no-limit pages and unreadable counters have different states', async () => {
  nock(origin)
    .get(`${prefix}/schedule/123/appointment`)
    .reply(200, appointmentForm, { 'Set-Cookie': '_yatri_session=valid; Path=/' })
    .get(`${prefix}/schedule/123/appointment`)
    .reply(200, '<form id="sign-in-form">Sign in</form>', { 'Set-Cookie': '_yatri_session=expired; Path=/' });

  const withoutLimit = await client.remainingAttempts(headers, '123');
  const unreadable = await client.remainingAttempts(headers, '123');
  assert.deepEqual(withoutLimit, { kind: 'unlimited' });
  assert.deepEqual(unreadable, { kind: 'unknown' });
});

test('owner review: an HTTP error never establishes a no-limit account', async () => {
  nock(origin)
    .get(`${prefix}/schedule/123/appointment`)
    .reply(503, appointmentForm, { 'Set-Cookie': '_yatri_session=error; Path=/' });
  assert.deepEqual(await client.remainingAttempts(headers, '123'), { kind: 'unknown' });
});

for (const [body, expected] of [
  ['You have 3 remaining attempts', { kind: 'limited', remaining: 3 }],
  ['You have 0 remaining attempts', { kind: 'limited', remaining: 0 }],
  [appointmentForm + '<p>You have unknown remaining attempts</p>', { kind: 'unknown' }],
  ['<form id="appointment-form"><select id="appointments_consulate_appointment_facility_id"></select></form>', { kind: 'unknown' }]
]) {
  test(`owner review: recognizes attempt state ${JSON.stringify(expected)} without guessing`, async () => {
    nock(origin)
      .get(`${prefix}/schedule/123/appointment`)
      .reply(200, body, { 'Set-Cookie': '_yatri_session=state; Path=/' });
    assert.deepEqual(await client.remainingAttempts(headers, '123'), expected);
  });
}

for (const missing of ['group link', 'appointment element']) {
  test(`owner review: a missing ${missing} cannot confirm an appointment`, async () => {
    const scope = nock(origin)
      .get(`${prefix}/schedule/123/continue_actions`)
      .reply(200, missing === 'group link' ? '<p>Actions</p>' : '<a href="/en-test/niv/groups/1">Group</a>', {
        'Set-Cookie': '_yatri_session=actions; Path=/'
      });
    if (missing === 'appointment element') {
      scope.get(`${prefix}/groups/1`).reply(200, '<p>No matching appointment element</p>', {
        'Set-Cookie': '_yatri_session=group; Path=/'
      });
    }

    assert.equal(await client.currentAppointment(headers, '123'), null);
  });
}

const oldConsulate = 'Consular Appointment: 4 March, 2027, 07:30 Sao Paulo';
const oldAsc = 'ASC Appointment: 28 February, 2027, 07:15 Sao Paulo';
const selectedConsulate = 'Consular Appointment: 10 November, 2026, 08:30 Sao Paulo';
const selectedAsc = 'ASC Appointment: 27 October, 2026, 08:30 Sao Paulo';
const groupPage = (consulate, asc) =>
  `<p class="consular-appt">${consulate}</p>${asc === null ? '' : `<p class="asc-appt">${asc}</p>`}`;

function expectGroupPage(body, status = 200) {
  nock(origin)
    .get(`${prefix}/schedule/123/continue_actions`)
    .reply(200, '<a href="/en-test/niv/groups/1">Group</a>', {
      'Set-Cookie': '_yatri_session=actions; Path=/'
    })
    .get(`${prefix}/groups/1`)
    .matchHeader('Cookie', '_yatri_session=actions')
    .reply(status, body, { 'Set-Cookie': '_yatri_session=group; Path=/' });
}

function bookingWithRealConfirmation(t, stableCounter = false, ambiguousSubmission = false) {
  const bot = new Bot({
    countryCode: 'test', scheduleId: '123', facilityId: '456',
    ascFacilityId: '60', consulateWeekdays: [2], ascWeekdays: [2]
  });
  bot.client = client;
  t.mock.method(client, 'checkAvailableDate', async () => ['2026-10-27']);
  t.mock.method(client, 'checkAvailableTime', async () => '08:30');
  let submissions = 0;
  const book = t.mock.method(client, 'book', async () => {
    submissions++;
    if (ambiguousSubmission) throw new BookingSubmissionError('Ambiguous submitted response');
    return true;
  });
  t.mock.method(client, 'remainingAttempts', async () => ({
    kind: 'limited', remaining: stableCounter || submissions === 0 ? 3 : 2
  }));
  return { bot, book };
}

test('slot confirmation: reads both recognized appointment dates and times', async () => {
  expectGroupPage(groupPage(selectedConsulate, selectedAsc));
  assert.deepEqual(await client.currentAppointment(headers, '123'), {
    consulate: { date: '2026-11-10', time: '08:30', text: selectedConsulate },
    asc: { date: '2026-10-27', time: '08:30', text: selectedAsc }
  });
});

test('slot confirmation: failed actions pages stop before following a group link', async () => {
  nock(origin)
    .get(`${prefix}/schedule/123/continue_actions`)
    .reply(503, '<a href="/en-test/niv/groups/1">Group</a>', {
      'Set-Cookie': '_yatri_session=error; Path=/'
    });
  assert.equal(await client.currentAppointment(headers, '123'), null);
});

test('slot confirmation: HTTP error pages cannot establish a confirmed appointment', async () => {
  expectGroupPage(groupPage(selectedConsulate, selectedAsc), 503);
  assert.equal(await client.currentAppointment(headers, '123'), null);
});

test('slot confirmation: HTML line breaks preserve readable dates and times', async () => {
  expectGroupPage(
    '<p class="consular-appt"><strong>Consular Appointment:</strong><br>10 November, 2026, 08:30<br>Sao Paulo</p>' +
    '<p class="asc-appt"><strong>ASC Appointment:</strong><br>27 October, 2026, 08:30<br>Sao Paulo</p>'
  );
  assert.deepEqual(await client.currentAppointment(headers, '123'), {
    consulate: { date: '2026-11-10', time: '08:30', text: selectedConsulate },
    asc: { date: '2026-10-27', time: '08:30', text: selectedAsc }
  });
});

test('slot confirmation: a consulate-only layout has an explicit absent ASC slot', async () => {
  expectGroupPage(groupPage(selectedConsulate, null));
  const appointment = await client.currentAppointment(headers, '123');
  assert.deepEqual(appointment.consulate, { date: '2026-11-10', time: '08:30', text: selectedConsulate });
  assert.equal(appointment.asc, null);
});

for (const dateTime of [
  '31 February, 2027, 08:30',
  '4 March, 2027, 25:10',
  '4 Unknown, 2027, 07:30',
  '4 March, 2027, 07:30 PM'
]) {
  test(`slot confirmation: rejects unreadable calendar/time format ${dateTime}`, async () => {
    expectGroupPage(groupPage(`Consular Appointment: ${dateTime}`, selectedAsc));
    assert.equal(await client.currentAppointment(headers, '123'), null);
  });
}

test('slot confirmation: conflicting appointment cards are not reduced to the first match', async () => {
  expectGroupPage(groupPage(selectedConsulate, selectedAsc) +
        '<p class="consular-appt">Consular Appointment: 11 November, 2026, 08:30 Sao Paulo</p>');
  assert.equal(await client.currentAppointment(headers, '123'), null);
});

test('slot confirmation: identical group cards remain readable', async () => {
  expectGroupPage(groupPage(selectedConsulate, selectedAsc) + groupPage(selectedConsulate, selectedAsc));
  const appointment = await client.currentAppointment(headers, '123');
  assert.equal(appointment.consulate.date, '2026-11-10');
  assert.equal(appointment.asc.date, '2026-10-27');
});

for (const [description, consulate, asc] of [
  ['wrong consulate time', 'Consular Appointment: 10 November, 2026, 09:15 Sao Paulo', selectedAsc],
  ['missing ASC', selectedConsulate, null],
  ['wrong ASC date', selectedConsulate, 'ASC Appointment: 28 October, 2026, 08:30 Sao Paulo'],
  ['wrong ASC time', selectedConsulate, 'ASC Appointment: 27 October, 2026, 07:15 Sao Paulo']
]) {
  test(`slot confirmation: ${description} cannot be reported as a successful paired booking`, async t => {
    t.mock.method(process, 'exit', code => { throw new Error(`exit ${code}`); });
    const { bot, book } = bookingWithRealConfirmation(t);
    expectGroupPage(groupPage(oldConsulate, oldAsc));
    expectGroupPage(groupPage(consulate, asc));
    await assert.rejects(bot.bookAppointment(headers, '2026-11-10', '2026-11-30'), /Booking outcome is uncertain/);
    assert.equal(book.mock.callCount(), 1);
  });
}

test('slot confirmation: confirms the complete selected pair exactly once', async t => {
  const { bot, book } = bookingWithRealConfirmation(t);
  expectGroupPage(groupPage(oldConsulate, oldAsc));
  expectGroupPage(groupPage(selectedConsulate, selectedAsc));
  assert.equal(await bot.bookAppointment(headers, '2026-11-10', '2026-11-30'), 'booked');
  assert.equal(book.mock.callCount(), 1);
});

test('slot confirmation: an unreadable existing ASC prevents a paired POST', async t => {
  t.mock.method(process, 'exit', code => { throw new Error(`exit ${code}`); });
  const { bot, book } = bookingWithRealConfirmation(t);
  expectGroupPage(groupPage(oldConsulate, null));
  await assert.rejects(bot.bookAppointment(headers, '2026-11-10', '2026-11-30'), /existing appointment/);
  assert.equal(book.mock.callCount(), 0);
});

test('slot confirmation: an ASC-only change is not an unchanged rejected booking', async t => {
  t.mock.method(process, 'exit', code => { throw new Error(`exit ${code}`); });
  const { bot } = bookingWithRealConfirmation(t, true);
  expectGroupPage(groupPage(oldConsulate, oldAsc));
  expectGroupPage(groupPage(oldConsulate, 'ASC Appointment: 1 March, 2027, 07:15 Sao Paulo'));
  await assert.rejects(bot.bookAppointment(headers, '2026-11-10', '2026-11-30'), /Booking outcome is uncertain/);
});

test('operations HTTP: redirect hops and failed attempts are each admitted exactly once', async () => {
  let attempts = 0;
  client.budget = { admit: async () => { attempts++; } };
  nock(origin).get('/start').reply(302, '', { Location: '/end' }).get('/end').reply(200, 'ok');
  assert.equal(await (await client._anonymousRequest(origin + '/start')).text(), 'ok');
  nock(origin).get('/broken').replyWithError('offline failure');
  await assert.rejects(client._anonymousRequest(origin + '/broken'), /offline failure/);
  assert.equal(attempts, 3);
});

for (const status of [302, 303, 307, 308]) {
  test(`operations HTTP: nonbooking POST redirect ${status} preserves expected method/body semantics`, async () => {
    const scope = nock(origin).post('/submit', { value: 'sample' }).reply(status, '', { Location: '/end' });
    if ([302, 303].includes(status)) scope.get('/end').reply(200, 'ok');
    else scope.post('/end', { value: 'sample' }).reply(200, 'ok');
    assert.equal((await client._submitForm(origin + '/submit', {}, { value: 'sample' })).status, 200);
  });
}

test('operations HTTP: cross-origin GET redirects strip session and authentication headers', async () => {
  nock(origin).get('/start').reply(302, '', { Location: 'https://other.invalid/end' });
  nock('https://other.invalid')
    .get('/end')
    .matchHeader('Cookie', value => !value)
    .matchHeader('Authorization', value => !value)
    .matchHeader('X-CSRF-Token', value => !value)
    .reply(200, 'ok');
  await client._anonymousRequest(origin + '/start', {
    Cookie: '_yatri_session=fake', Authorization: 'Bearer fake', 'X-CSRF-Token': 'fake'
  });
});

test('operations HTTP: a budget exhausted before POST does not become an uncertain submitted booking', async () => {
  let admissions = 0;
  client.control = new RunControl({ directory: tmpdir() });
  client.budget = { admit: async () => {
    if (++admissions === 2) throw new BudgetExhaustedError(Date.now() + 1000);
  } };
  nock(origin).get(`${prefix}/schedule/123/appointment`).query(true)
    .reply(200, appointmentForm, { 'Set-Cookie': '_yatri_session=form; Path=/' });
  await assert.rejects(client.book(headers, '123', '456', '2030-06-01', '09:00'), BudgetExhaustedError);
  assert.equal(client.control.submitted, false);
});

test('operations HTTP: a stop received before POST prevents submission', async () => {
  client.control = new RunControl({ directory: tmpdir() });
  client.budget = { admit: async () => client.control.requestStop() };
  await assert.rejects(client._submitFormWithRedirect(origin + '/appointment', {}, {}), StopRequestedError);
  assert.equal(client.control.submitted, false);
});

test('operations HTTP: submitted booking verification may exceed allowance but another booking cannot', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'visa-critical-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  client.budget = await RequestBudget.open(1, { file: join(directory, 'budget.json') });
  client.control = new RunControl({ directory });
  nock(origin).post('/appointment', {}).reply(200, 'accepted');
  await client._submitFormWithRedirect(origin + '/appointment', {}, {});
  assert.equal(client.control.submitted, true);
  expectGroupPage(groupPage(selectedConsulate, selectedAsc));
  assert.equal((await client.currentAppointment(headers, '123')).asc.date, '2026-10-27');
  assert.equal(client.budget.requests.length, 3);
  client.control.submitted = false;
  await assert.rejects(client._anonymousRequest(origin + '/new-work'), BudgetExhaustedError);
});

test('operations HTTP: booking redirects that would replay POST are fatal, not automatic resubmissions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'visa-redirect-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  client.control = new RunControl({ directory });
  let attempts = 0;
  client.budget = { admit: async () => { attempts++; } };
  nock(origin).get(`${prefix}/schedule/123/appointment`).query(true)
    .reply(200, appointmentForm, { 'Set-Cookie': '_yatri_session=form; Path=/' })
    .post(`${prefix}/schedule/123/appointment`)
    .reply(307, '', { Location: `${prefix}/schedule/123/appointment` });
  await assert.rejects(client.book(headers, '123', '456', '2030-06-01', '09:00'), BookingSubmissionError);
  assert.equal(attempts, 2, 'The form GET and one POST are the only allowed attempts');
});

test('operations logout: uses the returned cookie and proves same-origin sign-in redirect', async () => {
  client.sessionHeaders = { ...headers };
  nock(origin).get(`${prefix}/users/sign_out`)
    .reply(302, '', { Location: `${prefix}/users/sign_in`, 'Set-Cookie': '_yatri_session=ended; Path=/' })
    .get(`${prefix}/account`).matchHeader('Cookie', '_yatri_session=ended')
    .reply(302, '', { Location: `${prefix}/users/sign_in` });
  assert.equal((await client.logout()).confirmed, true);
  assert.equal(client.sessionHeaders, null);
});

test('operations logout: missing Set-Cookie preserves the known cookie for verification', async () => {
  client.sessionHeaders = { ...headers };
  nock(origin).get(`${prefix}/users/sign_out`).reply(200, 'out')
    .get(`${prefix}/account`).matchHeader('Cookie', headers.Cookie)
    .reply(302, '', { Location: `${prefix}/users/sign_in` });
  assert.equal((await client.logout()).confirmed, true);
});

for (const location of ['https://other.invalid/en-test/niv/users/sign_in', '/unexpected']) {
  test(`operations logout: rejects unrecognized confirmation redirect ${location}`, async () => {
    client.sessionHeaders = { ...headers };
    nock(origin).get(`${prefix}/users/sign_out`).reply(200, 'out')
      .get(`${prefix}/account`).reply(302, '', { Location: location });
    assert.equal((await client.logout()).confirmed, false);
  });
}

test('operations logout: failed sign-out is not confirmed or retried', async () => {
  client.sessionHeaders = { ...headers };
  nock(origin).get(`${prefix}/users/sign_out`).reply(503, 'unavailable');
  const result = await client.logout();
  assert.equal(result.confirmed, false);
  assert.match(result.detail, /503/);
});

test('operations HTTP: a hanging response hits the request deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const body = new PassThrough();
  body.write('partial response');
  t.after(() => body.destroy());
  const scope = nock(origin).get('/slow').reply(200, body);
  const requested = new Promise(resolve => scope.on('request', resolve));
  let settled = false;
  const result = client._anonymousRequest(origin + '/slow').then(
    () => { settled = true; return null; },
    error => { settled = true; return error; }
  );
  await requested;
  t.mock.timers.tick(59999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.equal((await result).code, 'ETIMEDOUT');
});

test('operations HTTP: login retains session cookies that arrived on a redirect hop', async () => {
  nock(origin).get(`${prefix}/users/sign_in`)
    .reply(302, '', { Location: `${prefix}/login-page`, 'Set-Cookie': '_yatri_session=anonymous; Path=/' })
    .get(`${prefix}/login-page`).matchHeader('Cookie', '_yatri_session=anonymous')
    .reply(200, '<meta name="csrf-token" content="fake-token">')
    .post(`${prefix}/users/sign_in`).matchHeader('Cookie', '_yatri_session=anonymous')
    .reply(302, '', { Location: `${prefix}/account`, 'Set-Cookie': '_yatri_session=authenticated; Path=/' })
    .get(`${prefix}/account`).matchHeader('Cookie', '_yatri_session=authenticated')
    .reply(200, 'account');
  assert.equal((await client.login()).Cookie, '_yatri_session=authenticated');
});

test('operations logout: a stopping run with exhausted allowance can still verify logout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'visa-logout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  client.budget = await RequestBudget.open(1, { file: join(directory, 'budget.json') });
  await client.budget.admit();
  client.control = new RunControl({ directory });
  client.control.requestStop();
  client.sessionHeaders = { ...headers };
  nock(origin).get(`${prefix}/users/sign_out`).reply(200, 'out')
    .get(`${prefix}/account`).reply(302, '', { Location: `${prefix}/users/sign_in` });
  assert.equal((await client.logout()).confirmed, true);
  assert.equal(client.budget.requests.length, 3);
});

test('operations logout: the entire sequence has one sixty-second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  client.sessionHeaders = { ...headers };
  const body = new PassThrough();
  body.write('partial response');
  t.after(() => body.destroy());
  const scope = nock(origin).get(`${prefix}/users/sign_out`).reply(200, body);
  const requested = new Promise(resolve => scope.on('request', resolve));
  let settled = false;
  const result = client.logout().then(outcome => { settled = true; return outcome; });
  await requested;
  t.mock.timers.tick(59999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  const outcome = await result;
  assert.equal(outcome.confirmed, false);
  assert.match(outcome.detail, /failed/);
});

test('review proof: ambiguous submitted response still verifies the actual selected pair once', async t => {
  const { bot, book } = bookingWithRealConfirmation(t, false, true);
  expectGroupPage(groupPage(oldConsulate, oldAsc));
  expectGroupPage(groupPage(selectedConsulate, selectedAsc));
  assert.equal(await bot.bookAppointment(headers, '2026-11-10'), 'booked');
  assert.equal(book.mock.callCount(), 1);
});

test('review proof: an ambiguous response with unchanged appointments stays fatal without resubmission', async t => {
  const { bot, book } = bookingWithRealConfirmation(t, true, true);
  expectGroupPage(groupPage(oldConsulate, oldAsc));
  expectGroupPage(groupPage(oldConsulate, oldAsc));
  await assert.rejects(bot.bookAppointment(headers, '2026-11-10'), /Booking outcome is uncertain/);
  assert.equal(book.mock.callCount(), 1);
});

test('review proof: a stop after POST starts does not abort its response read', async () => {
  client.control = new RunControl({ directory: tmpdir() });
  nock(origin).post('/submitted', {}).reply(() => {
    client.control.requestStop();
    return [200, 'response still readable'];
  });
  const response = await client._submitFormWithRedirect(origin + '/submitted', {}, {});
  assert.equal(await response.text(), 'response still readable');
});

test('review proof: successful login emits a completion event without account or cookie data', async t => {
  const events = t.mock.method(console, 'log', () => {});
  nock(origin).get(`${prefix}/users/sign_in`)
    .reply(200, '<meta name="csrf-token" content="fake">', cookieHeaders())
    .post(`${prefix}/users/sign_in`).reply(200, 'account', cookieHeaders());
  await client.login();
  const completed = events.mock.calls.map(call => call.arguments.join(' ')).filter(text => text.includes('Login completed'));
  assert.equal(completed.length, 1);
  assert.doesNotMatch(completed[0], /ci@example|fake-password|_yatri_session|fake-session/);
});

function cookieHeaders() {
  return { 'Set-Cookie': '_yatri_session=fake-session; Path=/' };
}
