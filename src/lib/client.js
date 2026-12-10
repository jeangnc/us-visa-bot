import fetch, { Headers, Response } from "node-fetch";
import * as cheerio from 'cheerio';
import { writeFile } from 'node:fs/promises';
import { log, parseDate } from './utils.js';
import { getBaseUri } from './config.js';
import { BudgetExhaustedError, BudgetStateError } from './budget.js';
import { StopRequestedError } from './run-control.js';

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
  constructor(countryCode, email, password, { budget = null, control = null, timeoutMs = 60000 } = {}) {
    this.baseUri = getBaseUri(countryCode);
    this.email = email;
    this.password = password;
    this.budget = budget;
    this.control = control;
    this.timeoutMs = timeoutMs;
    this.sessionHeaders = null;
    this.lastCookie = null;
  }

  // Public API methods
  async login() {
    log('Logging in');

    const anonymousHeaders = await this._anonymousRequest(`${this.baseUri}/users/sign_in`)
      .then(response => this._extractHeaders(response));

    const loginData = {
      'utf8': '✓',
      'user[email]': this.email,
      'user[password]': this.password,
      'policy_confirmed': '1',
      'commit': 'Sign In'
    };

    const response = await this._submitForm(`${this.baseUri}/users/sign_in`, anonymousHeaders, loginData);
    if (!response.ok) throw new Error(`Login failed: HTTP ${response.status}`);
    this.sessionHeaders = {
      ...anonymousHeaders,
      Cookie: this._extractRelevantCookies(response, this.lastCookie ?? anonymousHeaders.Cookie)
    };
    log('Login completed; session cookie retained');
    return this.sessionHeaders;
  }

  // `query` scopes ASC lookups to a consulate slot: &consulate_id=..&consulate_date=..&consulate_time=..
  async checkAvailableDate(headers, scheduleId, facilityId, query = '') {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/days/${facilityId}.json?appointments[expedite]=false${query}`;

    return this._jsonRequest(url, headers)
      .then(data => data.map(item => item.date));
  }

  async checkAvailableTime(headers, scheduleId, facilityId, date, query = '') {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/times/${facilityId}.json?date=${date}&appointments[expedite]=false${query}`;

    return this._jsonRequest(url, headers)
      .then(data => data['business_times'][0] || data['available_times'][0]);
  }

  // Only a complete, recognized form without a warning establishes the no-counter flow.
  async remainingAttempts(headers, scheduleId) {
    const response = await this._anonymousRequest(`${this.baseUri}/schedule/${scheduleId}/appointment`, headers);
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
    const actionsResponse = await this._anonymousRequest(`${this.baseUri}/schedule/${scheduleId}/continue_actions`, headers);
    if (!actionsResponse.ok) {
      log(`appointment actions are unreadable: HTTP ${actionsResponse.status}`);
      return null;
    }
    const actions = await this._loadPage(actionsResponse);
    const groupHref = actions.$('a[href*="/groups/"]').attr('href');
    if (!groupHref) return null;

    const response = await this._anonymousRequest(new URL(groupHref, this.baseUri).href, actions.headers);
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
    let page = await this._anonymousRequest(`${url}?confirmed_limit_message=1&commit=Continue`, headers)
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
      page = await this._anonymousRequest(`${url}?${query}`, page.headers)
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
      res = await this._submitFormWithRedirect(url, page.headers, bookingData);
      html = await res.text();
    } catch (cause) {
      if (!this.control?.submitted &&
          (cause instanceof BudgetExhaustedError || cause instanceof BudgetStateError || cause instanceof StopRequestedError)) {
        throw cause;
      }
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

  async logout() {
    if (!this.sessionHeaders) return { confirmed: false, detail: 'No known authenticated session; logout not attempted' };
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 60000);
    try {
      const out = await this._request(`${this.baseUri}/users/sign_out`, {
        redirect: 'manual', headers: this.sessionHeaders, signal: deadline.signal
      }, { cleanup: true });
      if (!out.ok && !(out.status >= 300 && out.status < 400)) {
        return { confirmed: false, detail: `Sign-out answered HTTP ${out.status}` };
      }
      const check = await this._request(`${this.baseUri}/account`, {
        redirect: 'manual', headers: this.sessionHeaders, signal: deadline.signal
      }, { cleanup: true });
      const location = check.headers.get('location');
      const target = location && new URL(location, this.baseUri);
      const expected = new URL(`${this.baseUri}/users/sign_in`);
      const confirmed = check.status >= 300 && check.status < 400 &&
        target?.origin === expected.origin && target.pathname === expected.pathname;
      if (confirmed) this.sessionHeaders = null;
      return { confirmed, detail: confirmed ? 'Account redirects to sign-in' : `Account sign-out not confirmed (HTTP ${check.status})` };
    } catch (error) {
      return { confirmed: false, detail: `Logout check failed: ${error.message}` };
    } finally {
      clearTimeout(timer);
    }
  }

  async _request(url, options = {}, { bookingPost = false, cleanup = false } = {}) {
    let target = new URL(url);
    let method = options.method || 'GET';
    let body = options.body;
    const headers = new Headers(options.headers);
    if (this.sessionHeaders?.Cookie && headers.has('cookie')) headers.set('cookie', this.sessionHeaders.Cookie);
    const mode = options.redirect || 'follow';

    for (let hop = 0; hop <= 20; hop++) {
      const critical = cleanup || Boolean(this.control?.submitted);
      if (!critical) this.control?.throwIfStopped();
      await this.budget?.admit({ critical });
      if (!critical) this.control?.throwIfStopped();
      this.onRequest?.();
      if (bookingPost) this.control && (this.control.submitted = true);
      const timeout = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; timeout.abort(); }, this.timeoutMs);
      const signals = [timeout.signal, options.signal];
      if (!cleanup && !this.control?.submitted) signals.push(this.control?.signal);
      let response, bytes;
      try {
        response = await fetch(target.href, {
          ...options, method, body, headers, redirect: 'manual',
          signal: AbortSignal.any(signals.filter(Boolean))
        });
        bytes = await response.arrayBuffer();
      } catch (error) {
        if (timedOut) throw Object.assign(new Error('Website response timed out'), { code: 'ETIMEDOUT', cause: error });
        if (!cleanup && !this.control?.submitted && this.control?.stopping) throw this.control.signal.reason;
        throw error;
      } finally {
        clearTimeout(timer);
      }

      const cookie = this._responseCookie(response);
      if (cookie !== null) {
        headers.set('cookie', cookie);
        if (target.origin === new URL(this.baseUri).origin) {
          this.lastCookie = cookie;
          if (this.sessionHeaders) this.sessionHeaders.Cookie = cookie;
        }
      }
      const location = response.headers.get('location');
      const redirected = [301, 302, 303, 307, 308].includes(response.status) && location;
      if (!redirected || mode === 'manual') {
        return new Response(Buffer.from(bytes), {
          status: response.status, statusText: response.statusText,
          headers: response.headers, url: target.href
        });
      }
      if (mode === 'error') throw new Error('Unexpected redirect');
      if (hop === 20) throw new Error('Website redirect limit exceeded');
      if (bookingPost && [307, 308].includes(response.status)) {
        throw new Error('Booking POST redirect would repeat submission; check the site before restarting');
      }
      const next = new URL(location, target);
      if (!['http:', 'https:'].includes(next.protocol)) throw new Error('Unsupported website redirect protocol');
      if (response.status === 303 && method !== 'HEAD' || [301, 302].includes(response.status) && method === 'POST') {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
        headers.delete('content-length');
        bookingPost = false;
      }
      if (next.origin !== target.origin) {
        if (body !== undefined) throw new Error('Refusing to forward form data to another origin');
        for (const name of ['authorization', 'cookie', 'cookie2', 'x-csrf-token']) headers.delete(name);
      }
      target = next;
    }
    throw new Error('Website redirect limit exceeded');
  }

  // Private request methods
  async _anonymousRequest(url, headers = {}) {
    return this._request(url, {
      headers: {
        "User-Agent": "",
        "Accept": "*/*",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection": "keep-alive",
        ...headers
      }
    });
  }

  async _jsonRequest(url, headers = {}) {
    return this._request(url, {
      headers: {
        ...headers,
        "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest"
      },
      cache: "no-store"
    })
      .then(r => r.json())
      .then(r => this._handleErrors(r));
  }

  async _submitForm(url, headers = {}, formData = {}) {
    return this._request(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body: new URLSearchParams(formData)
    });
  }

  async _submitFormWithRedirect(url, headers = {}, formData = {}) {
    return this._request(url, {
      method: "POST",
      redirect: "follow",
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(formData)
    }, { bookingPost: true });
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

  _responseCookie(res) {
    for (const cookie of res.headers.raw()['set-cookie'] || []) {
      const match = cookie.match(/(?:^|;\s*)_yatri_session=([^;]*)/);
      if (match) return `_yatri_session=${match[1]}`;
    }
    return null;
  }

  _extractRelevantCookies(res, fallback = this.sessionHeaders?.Cookie ?? this.lastCookie) {
    const cookie = this._responseCookie(res) ?? fallback;
    if (!cookie) throw new Error('Session cookie is unreadable');
    return cookie;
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
