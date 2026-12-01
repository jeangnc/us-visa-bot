import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import nock from 'nock';
import { VisaHttpClient } from '../src/lib/client.js';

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

    assert.equal(await client.currentAppointment(headers, '123'), '');
  });
}
