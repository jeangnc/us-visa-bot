import fetch from "node-fetch";
import * as cheerio from 'cheerio';
import { writeFile } from 'node:fs/promises';
import { log, parseDate } from './utils.js';
import { getBaseUri } from './config.js';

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
    this.email = email;
    this.password = password;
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

    return this._submitForm(`${this.baseUri}/users/sign_in`, anonymousHeaders, loginData)
      .then(res => ({
        ...anonymousHeaders,
        'Cookie': this._extractRelevantCookies(res)
      }));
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

  // Private request methods. Each passes _countRequest as the agent: node-fetch resolves a function
  // agent once per request it sends, redirect hops and failed attempts included, so onRequest sees
  // every HTTP request without the requests themselves changing (it returns no agent: the default one).
  _countRequest = () => {
    this.onRequest?.();
  };

  async _anonymousRequest(url, headers = {}) {
    return fetch(url, {
      agent: this._countRequest,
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
    return fetch(url, {
      agent: this._countRequest,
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
    return fetch(url, {
      agent: this._countRequest,
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body: new URLSearchParams(formData)
    });
  }

  async _submitFormWithRedirect(url, headers = {}, formData = {}) {
    return fetch(url, {
      agent: this._countRequest,
      method: "POST",
      redirect: "follow",
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(formData)
    });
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
