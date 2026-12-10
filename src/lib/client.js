import fetch from "node-fetch";
import * as cheerio from 'cheerio';
import { writeFile } from 'node:fs/promises';
import { log, parseDate, printable } from './utils.js';
import { getBaseUri } from './config.js';
import { facilityName } from './facilities.js';

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'
];

// Common headers
const COMMON_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Cache-Control': 'no-store'
};

export class BookingSubmissionError extends Error {}

export class VisaHttpClient {
  constructor(countryCode, email, password) {
    this.baseUri = getBaseUri(countryCode);
    this.countryCode = countryCode;
    this.email = email;
    this.password = password;
  }

  // Public API methods
  async login() {
    log('Logging in');

    const anonymousHeaders = await this._anonymousRequest(`${this.baseUri}/users/sign_in`, {}, 'GET sign-in page')
      .then(response => this._extractHeaders(response));

    const loginData = {
      'utf8': '✓',
      'user[email]': this.email,
      'user[password]': this.password,
      'policy_confirmed': '1',
      'commit': 'Sign In'
    };

    return this._submitForm(`${this.baseUri}/users/sign_in`, anonymousHeaders, loginData, 'POST sign-in')
      .then(res => ({
        ...anonymousHeaders,
        'Cookie': this._extractRelevantCookies(res)
      }));
  }

  // `query` scopes ASC lookups to a consulate slot: &consulate_id=..&consulate_date=..&consulate_time=..
  async checkAvailableDate(headers, scheduleId, facilityId, query = '') {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/days/${facilityId}.json?appointments[expedite]=false${query}`;

    return this._jsonRequest(url, headers, `GET dates ${this._city(facilityId)}`, data => {
      if (!Array.isArray(data)) return null;
      const dates = data.map(item => item?.date).sort();
      return dates.length ? `${dates.length} dates, earliest ${dates[0]}` : '0 dates';
    })
      .then(data => data.map(item => item.date));
  }

  async checkAvailableTime(headers, scheduleId, facilityId, date, query = '') {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/times/${facilityId}.json?date=${date}&appointments[expedite]=false${query}`;

    return this._jsonRequest(url, headers, `GET times ${this._city(facilityId)} ${date}`, data => {
      const times = [...(data?.business_times || []), ...(data?.available_times || [])];
      return times.length ? `${times.length} times, first ${times[0]}` : '0 times';
    })
      .then(data => data['business_times'][0] || data['available_times'][0]);
  }

  // Only a complete, recognized form without a warning establishes the no-counter flow.
  async remainingAttempts(headers, scheduleId) {
    const response = await this._anonymousRequest(`${this.baseUri}/schedule/${scheduleId}/appointment`, headers, 'GET reschedule page (attempts left)');
    if (!response.ok) {
      log(`remaining-attempt counter is unreadable: HTTP ${response.status}`);
      return { kind: 'unknown' };
    }
    const { $ } = await this._loadPage(response);
    const text = $('body').text();
    const match = text.match(/You have (\d+) remaining attempt/);
    if (match) return { kind: 'limited', remaining: Number(match[1]) };

    const form = $('#appointment-form');
    if (!/remaining attempt/i.test(text) &&
        form.find('#appointments_consulate_appointment_facility_id').length &&
        form.find('input[name="authenticity_token"]').val() &&
        form.find('#appointments_submit').length) {
      return { kind: 'unlimited' };
    }

    log('remaining-attempt counter is unreadable on this page');
    return { kind: 'unknown' };
  }

  // Return recognized slots as ISO dates, 24-hour times, and normalized display text.
  async currentAppointment(headers, scheduleId) {
    const actionsResponse = await this._anonymousRequest(`${this.baseUri}/schedule/${scheduleId}/continue_actions`, headers, 'GET appointment actions');
    if (!actionsResponse.ok) {
      log(`appointment actions are unreadable: HTTP ${actionsResponse.status}`);
      return null;
    }
    const actions = await this._loadPage(actionsResponse);
    const groupHref = actions.$('a[href*="/groups/"]').attr('href');
    if (!groupHref) return null;

    const response = await this._anonymousRequest(new URL(groupHref, this.baseUri).href, actions.headers, 'GET appointment details');
    if (!response.ok) {
      log(`appointment details are unreadable: HTTP ${response.status}`);
      return null;
    }
    const { $ } = await this._loadPage(response);
    const consulate = this._appointmentSlot($, '.consular-appt');
    if (!consulate) return null;
    return { consulate, asc: this._appointmentSlot($, '.asc-appt') };
  }

  // Returns true when the form was submitted (or would be, in dry-run); confirmation is up to the caller
  async book(headers, scheduleId, facilityId, date, time, asc = null, dryRun = false) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment`;

    // Same GET forms the browser walks: limit warning ("I understand") -> applicant picker -> reschedule form
    let page = await this._anonymousRequest(`${url}?confirmed_limit_message=1&commit=Continue`, headers, 'GET reschedule form')
      .then(response => this._loadPage(response));

    // Group schedules: select every applicant, "Continue" stores the selection in the session
    const applicants = page.$('input[name="applicants[]"]').map((_, el) => page.$(el).val()).get();
    if (applicants.length > 0) {
      log(`group schedule, selecting applicants: ${applicants.join(', ')}`);
      const query = new URLSearchParams([
        ...applicants.map(id => ['applicants[]', id]),
        ['confirmed_limit_message', '1'],
        ['commit', 'Continue']
      ]);
      page = await this._anonymousRequest(`${url}?${query}`, page.headers, 'GET reschedule form (applicants selected)')
        .then(response => this._loadPage(response));
    }

    if (page.$('#appointments_consulate_appointment_facility_id').length === 0) {
      log('reschedule form not reached, not posting');
      return false;
    }

    // Mirror the form exactly: its own token and the submit button value
    const bookingData = {
      'authenticity_token': page.$('#appointment-form input[name="authenticity_token"]').val() || page.headers['X-CSRF-Token'],
      'confirmed_limit_message': '1',
      'use_consulate_appointment_capacity': 'true',
      'appointments[consulate_appointment][facility_id]': facilityId,
      'appointments[consulate_appointment][date]': date,
      'appointments[consulate_appointment][time]': time,
      'appointments[asc_appointment][facility_id]': asc?.facilityId ?? '',
      'appointments[asc_appointment][date]': asc?.date ?? '',
      'appointments[asc_appointment][time]': asc?.time ?? '',
      'commit': page.$('#appointments_submit').val() || 'Reschedule'
    };

    if (dryRun) {
      const token = bookingData.authenticity_token ? '<ok>' : '<MISSING>';
      log(`[DRY RUN] would POST ${JSON.stringify({ ...bookingData, authenticity_token: token })}`);
      return true;
    }

    let res, html;
    try {
      res = await this._submitFormWithRedirect(url, page.headers, bookingData, `POST book ${this._city(facilityId)} ${date} ${printable(time)}`);
      html = await res.text();
    } catch (cause) {
      throw new BookingSubmissionError(
        `Booking submission outcome is uncertain (${cause.message}). Check the site manually before restarting.`,
        { cause }
      );
    }

    log(`booking response: ${res.status} ${res.url}`);
    try {
      await writeFile('last-booking-response.html', html);
      log('saved booking response to last-booking-response.html');
    } catch (err) {
      log(`could not save last-booking-response.html (${err.message}); continuing to booking verification`);
    }
    return true;
  }

  // Signs the session out, the same as the site's "Sign Out" link (a plain GET), then checks it:
  // with the cookie the site hands back, the account page must now redirect to this site's
  // sign-in page. Never waits on the request budget; both requests are still counted.
  async logout(headers) {
    const out = await this._timed('GET sign-out', fetch(`${this.baseUri}/users/sign_out`, {
      agent: this._countRequest,
      redirect: 'manual',
      headers: { ...headers, 'Accept': 'text/html' }
    }));
    out.body?.resume?.();
    if (out.status >= 400) return { confirmed: false, detail: `sign-out answered ${out.status}` };

    const cookie = out.headers.get('set-cookie') ? this._extractRelevantCookies(out) : headers?.Cookie;
    const check = await this._timed('GET account check', fetch(`${this.baseUri}/account`, {
      agent: this._countRequest,
      redirect: 'manual',
      headers: { ...headers, 'Cookie': cookie, 'Accept': 'text/html' }
    }));
    check.body?.resume?.();
    const location = check.headers.get('location') || '';
    let target = null;
    try { target = new URL(location, this.baseUri); } catch { /* not a usable address */ }
    const site = new URL(this.baseUri);
    if (check.status >= 300 && check.status < 400 && target?.origin === site.origin &&
        target.pathname === `${site.pathname}/users/sign_in`) {
      return { confirmed: true, detail: 'account page now redirects to sign-in' };
    }
    // Long numbers (schedule and applicant IDs) are masked; the rest is escaped
    const where = location ? ` → ${printable(location.replace(/^https?:\/\/[^/]+/, '').replace(/\d{6,}/g, '…'))}` : '';
    return { confirmed: false, detail: `account page still answered ${check.status}${where}` };
  }

  // Private request methods. Each passes _countRequest as the agent: node-fetch resolves a function
  // agent once per request it sends, redirect hops and failed attempts included, so onRequest sees
  // every HTTP request without the requests themselves changing (it returns no agent: the default one).
  _countRequest = () => {
    this.onRequest?.();
  };

  async _anonymousRequest(url, headers = {}, label = 'GET page') {
    return this._timed(label, fetch(url, {
      agent: this._countRequest,
      headers: {
        "User-Agent": "",
        "Accept": "*/*",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection": "keep-alive",
        ...headers
      }
    }));
  }

  // describe(body) adds what came back to the request's log line, e.g. "0 dates"
  async _jsonRequest(url, headers = {}, label = 'GET json', describe = null) {
    const res = await this._timed(label, fetch(url, {
      agent: this._countRequest,
      headers: {
        ...headers,
        "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest"
      },
      cache: "no-store"
    }), false);
    let body;
    try {
      body = await res.json();
    } catch (err) {
      log(`request: ${label} → ${res.status}, unreadable body (${printable(err.message)})${this._took(res)}`);
      throw err;
    }
    let what = null;
    try {
      what = body?.error ? `error: ${body.error}` : describe?.(body);
    } catch { /* an unexpected shape is left to _handleErrors and the caller */ }
    log(`request: ${label} → ${res.status}${this._took(res)}${what ? ` · ${printable(what)}` : ''}`);
    return this._handleErrors(body);
  }

  async _submitForm(url, headers = {}, formData = {}, label = 'POST form') {
    return this._timed(label, fetch(url, {
      agent: this._countRequest,
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body: new URLSearchParams(formData)
    }));
  }

  async _submitFormWithRedirect(url, headers = {}, formData = {}, label = 'POST form') {
    return this._timed(label, fetch(url, {
      agent: this._countRequest,
      method: "POST",
      redirect: "follow",
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(formData)
    }));
  }

  // One log line per request: what was asked (never the URL, which holds account IDs),
  // the HTTP status and how long the site took. Failures are logged and passed on unchanged.
  // JSON requests log once their body is read instead (logNow = false).
  async _timed(label, request, logNow = true) {
    const started = Date.now();
    let res;
    try {
      res = await request;
    } catch (err) {
      // node-fetch puts the full URL (with account IDs) in its messages: log the code, or the message without URLs
      const reason = err.code || String(err.message).replace(/https?:\/\/\S+/g, '…');
      log(`request: ${label} → failed after ${Date.now() - started}ms (${printable(reason)})`);
      throw err;
    }
    res.timing = { started };
    if (logNow) log(`request: ${label} → ${res.status}${this._took(res)}`);
    return res;
  }

  _took(res) {
    return `${res.redirected ? ' after redirect' : ''} in ${Date.now() - res.timing.started}ms`;
  }

  _city(facilityId) {
    return `${facilityName(this.countryCode, facilityId)}(${facilityId})`;
  }

  // Private utility methods
  async _extractHeaders(res) {
    return (await this._loadPage(res)).headers;
  }

  // Reads the body once and returns both the session headers and the parsed page
  async _loadPage(res) {
    const cookies = this._extractRelevantCookies(res);
    const html = await res.text();
    const $ = cheerio.load(html);
    const csrfToken = $('meta[name="csrf-token"]').attr('content');

    return {
      $,
      headers: {
        ...COMMON_HEADERS,
        "Cookie": cookies,
        "X-CSRF-Token": csrfToken,
        "Referer": this.baseUri,
        "Referrer-Policy": "strict-origin-when-cross-origin"
      }
    };
  }

  _appointmentSlot($, selector) {
    const elements = $(selector).toArray();
    if (elements.length === 0) return null;

    let result = null;
    for (const element of elements) {
      const card = $(element).clone();
      card.find('br').replaceWith(' ');
      const text = card.text().replace(/\s+/g, ' ').trim();
      const matches = [...text.matchAll(/\b(\d{1,2}) ([A-Za-z]+), (\d{4}), ((?:[01]\d|2[0-3]):[0-5]\d)(?=$|[\s,])(?!\s*[ap]\.?m\.?\b)/gi)];
      const match = matches[0];
      const month = match ? MONTHS.indexOf(match[2].toLowerCase()) : -1;
      if (matches.length !== 1 || month < 0) {
        log(`unreadable appointment date/time in ${selector}`);
        return null;
      }

      const date = `${match[3]}-${String(month + 1).padStart(2, '0')}-${match[1].padStart(2, '0')}`;
      try {
        parseDate(date, 'Appointment date');
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        log(err.message);
        return null;
      }

      const slot = { date, time: match[4], text };
      if (result && result.text !== slot.text) {
        log(`conflicting appointment cards in ${selector}`);
        return null;
      }
      result = slot;
    }
    return result;
  }

  _extractRelevantCookies(res) {
    const parsedCookies = this._parseCookies(res.headers.get('set-cookie'));
    return `_yatri_session=${parsedCookies['_yatri_session']}`;
  }

  _parseCookies(cookies) {
    const parsedCookies = {};

    cookies.split(';').map(c => c.trim()).forEach(c => {
      const [name, value] = c.split('=', 2);
      parsedCookies[name] = value;
    });

    return parsedCookies;
  }

  _handleErrors(response) {
    const errorMessage = response['error'];

    if (errorMessage) {
      throw new Error(errorMessage);
    }

    return response;
  }
}
