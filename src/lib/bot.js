import { VisaHttpClient } from './client.js';
import { WEEKDAYS } from './config.js';
import { log, sleep, parseDate, parseMaxDate } from './utils.js';
import { facilityName } from './facilities.js';
import { RequestBudget } from './budget.js';

// Based on https://github.com/jeangnc/us-visa-bot/issues/51: a hard ceiling so limited
// reschedule attempts are never spent on dates that are only slightly earlier
const toTs = (d) => parseDate(d);
const weekday = (d) => new Date(toTs(d)).getUTCDay();
const isAllowedDay = (d, weekdays) => !weekdays || weekdays.includes(weekday(d));
const BOOKING_BACKOFF_MS = 5 * 60 * 1000;
const EMPTY_LIST_LIMIT = 3;
const EMPTY_LIST_WINDOW_MS = 5 * 60 * 1000;
const MAX_CANDIDATES = 3;
const UNAVAILABLE_RETRY_MS = 5 * 60 * 1000;
const FACILITY_GAP_MIN = 5;  // seconds between consulates in one round, so requests aren't back to back
const FACILITY_GAP_MAX = 12;
// Unavailable dates are paused per consulate: a date without times at one can still have times at another
const pauseKey = (facilityId, date) => `${facilityId} ${date}`;

// A new random order of consulates every round, so the requests don't follow one pattern
function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const isReadableSlot = slot => typeof slot?.date === 'string' &&
  typeof slot?.time === 'string' && typeof slot?.text === 'string' && slot.text.length > 0;
const isReadableAppointment = (appointment, requireAsc) =>
  isReadableSlot(appointment?.consulate) && (!requireAsc || isReadableSlot(appointment?.asc));
const matchesSlot = (actual, expected) =>
  isReadableSlot(actual) && actual.date === expected.date && actual.time === expected.time;

// Subtract a calendar month, clamping days such as March 31 to February's last day.
export function nextMaxDate(date) {
  const d = new Date(toTs(date));
  const previousMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0));
  previousMonth.setUTCDate(Math.min(d.getUTCDate(), previousMonth.getUTCDate()));
  return previousMonth.toISOString().slice(0, 10);
}

export class Bot {
  constructor(config, options = {}) {
    this.config = config;
    this.dryRun = options.dryRun || false;
    this.bookingRetryAfter = options.bookingRetryAfter || 0;
    this.emptyStreak = options.emptyStreak || 0;
    this.emptySince = options.emptySince ?? null;
    this.unavailableDates = new Map(options.unavailableDates || []);
    this.client = new VisaHttpClient(this.config.countryCode, this.config.email, this.config.password);
    this.facilityIds = this.config.facilityIds || [this.config.facilityId];
    this.dateFacilities = new Map(); // date -> consulate it was offered at, from the latest round
    // Counts every request the client sends, booking included, in a rolling 24 hours
    this.budget = options.budget ?? (this.config.dailyRequestCap ? RequestBudget.shared(this.config.dailyRequestCap) : null);
    if (this.budget) this.client.onRequest = () => this.budget.record();
  }

  async initialize() {
    log('Initializing visa bot...');
    await this.budget?.wait(2); // sign-in page + form submit
    // A stop that arrives mid sign-in waits for it (signingIn), then signs that session out
    this.signingIn = this.client.login();
    try {
      this.session = await this.signingIn;
    } finally {
      this.signingIn = null;
    }
    return this.session;
  }

  // Signs the open session out and checks it worked. Returns { confirmed, detail }.
  async logout() {
    if (!this.session) return { confirmed: false, detail: 'no open session' };
    const session = this.session;
    this.session = null;
    return this.client.logout(session);
  }

  isLikelyRateLimited() {
    return this.emptyStreak >= EMPTY_LIST_LIMIT && this.emptySince !== null &&
      Date.now() - this.emptySince >= EMPTY_LIST_WINDOW_MS;
  }

  async checkAvailableDate(sessionHeaders, currentBookedDate, minDate, maxDate) {
    return (await this.checkAvailableDates(sessionHeaders, currentBookedDate, minDate, maxDate))[0] ?? null;
  }

  // Checks each consulate in turn and returns the valid dates of the first one that has any,
  // earliest first: speed matters more than comparing cities, since a booked date can still be
  // moved earlier in a later round. The remaining consulates wait for the next round.
  // With several consulates, a round only counts as an empty date list when every consulate
  // returned none: one consulate without dates is normal, all of them at once is the soft-ban pattern.
  async checkAvailableDates(sessionHeaders, currentBookedDate, minDate, maxDate) {
    const currentTs = parseDate(currentBookedDate, 'Current date');
    const minTs = minDate ? parseDate(minDate, 'Minimum date') : null;
    const maxTs = maxDate ? parseMaxDate(maxDate) : null;
    const several = this.facilityIds.length > 1;
    const facilities = several ? this._facilityOrder() : this.facilityIds;
    if (several) log(`check order: ${this._facilityNames(facilities)}`);

    const goodDates = [], earliest = [];
    let anyDates = false;
    this.dateFacilities = new Map();
    for (const [i, facilityId] of facilities.entries()) {
      if (i > 0) {
        const gap = FACILITY_GAP_MIN + Math.random() * (FACILITY_GAP_MAX - FACILITY_GAP_MIN);
        log(`pause ${gap.toFixed(1)}s before ${facilityName(this.config.countryCode, facilityId)}(${facilityId})`);
        await sleep(gap);
      }
      await this.budget?.wait();
      const at = several ? `${facilityName(this.config.countryCode, facilityId)}(${facilityId}): ` : '';
      const dates = await this.client.checkAvailableDate(
        sessionHeaders,
        this.config.scheduleId,
        facilityId
      );

      const name = `${facilityName(this.config.countryCode, facilityId)}(${facilityId})`;
      if (!dates || dates.length === 0) {
        earliest.push(`${name}=—×0`);
        continue;
      }

      anyDates = true;
      earliest.push(`${name}=${[...dates].sort()[0]}×${dates.length}`);
      for (const date of dates) {
        const dateTs = toTs(date);

        if (dateTs >= currentTs) {
          log(`${at}date ${date} is further than already booked (${currentBookedDate})`);
          continue;
        }

        if (maxTs !== null && dateTs > maxTs) {
          log(`${at}date ${date} is after max date (${maxDate})`);
          continue;
        }

        if (minTs !== null && dateTs < minTs) {
          log(`${at}date ${date} is before minimum date (${minDate})`);
          continue;
        }

        if (!isAllowedDay(date, this.config.consulateWeekdays)) {
          log(`${at}date ${date} is a ${WEEKDAYS[weekday(date)]}, not an allowed interview weekday`);
          continue;
        }

        // A date offered at two consulates is booked at the first one where it isn't paused
        const offeredAt = this.dateFacilities.get(date);
        if (offeredAt === undefined) {
          this.dateFacilities.set(date, facilityId);
          goodDates.push(date);
        } else if (this._isPaused(offeredAt, date) && !this._isPaused(facilityId, date)) {
          this.dateFacilities.set(date, facilityId);
        }
      }

      // Paused dates don't end the round, or a stale date could keep it from the other consulates
      if (goodDates.some(d => !this._isPaused(this._facilityFor(d), d)) && i < facilities.length - 1) {
        log(`${at}has dates in range, the other consulates wait for the next round`);
        break;
      }
    }

    if (several) this.nextOrder = shuffled(this.facilityIds);
    // One line per round with each consulate's earliest date and count (read by npm run watch)
    log(`earliest per city: ${earliest.join('  ')}${this.budget ? `  [budget ${this.budget.used()}/${this.budget.cap}]` : ''}`);

    if (!anyDates) {
      if (this.emptyStreak === 0) this.emptySince = Date.now();
      this.emptyStreak += 1;
      log(`no dates available (${this.emptyStreak} in a row)`);
      return [];
    }

    this.emptyStreak = 0;
    this.emptySince = null;

    if (goodDates.length === 0) {
      log("no good dates found after filtering");
      return [];
    }

    goodDates.sort();
    log(`found ${goodDates.length} good dates: ${goodDates.map(d => several ? `${d} (${facilityName(this.config.countryCode, this.dateFacilities.get(d))})` : d).join(', ')}`);
    return goodDates;
  }

  // The order picked at the end of the last round, unless the consulates changed since
  _facilityOrder() {
    const ids = this.facilityIds, planned = this.nextOrder;
    const same = planned?.length === ids.length && planned.every(f => ids.includes(f));
    return same ? planned : shuffled(ids);
  }

  _facilityFor(date) {
    return this.dateFacilities.get(date) ?? this.config.facilityId;
  }

  _isPaused(facilityId, date) {
    return this.unavailableDates.get(pauseKey(facilityId, date)) > Date.now();
  }

  _facilityNames(ids) {
    return ids.map(f => `${facilityName(this.config.countryCode, f)}(${f})`).join(', ');
  }

  // While this runs, `booking` is set: a stop request waits for the whole check, including
  // the reads before and after the POST, so an outcome is never left unverified
  async bookEarliest(sessionHeaders, dates, maxDate) {
    this.booking = true;
    try {
      return await this._bookEarliest(sessionHeaders, dates, maxDate);
    } finally {
      this.booking = false;
    }
  }

  async _bookEarliest(sessionHeaders, dates, maxDate) {
    for (const [pause, retryAt] of this.unavailableDates) {
      if (retryAt <= Date.now()) this.unavailableDates.delete(pause);
    }
    // Up to MAX_CANDIDATES dates are probed. A paused date still goes through the safety checks
    // in bookAppointment, but sends nothing, so it doesn't use up one of the probes.
    const candidates = [...new Set(dates)];
    let probes = 0;
    for (const [i, date] of candidates.entries()) {
      const paused = this._isPaused(this._facilityFor(date), date);
      const result = await this.bookAppointment(sessionHeaders, date, maxDate);
      switch (result) {
        case 'booked':
          return date;
        case 'stop':
          return null;
        case 'unavailable':
          if (!paused) probes += 1;
          if (probes === MAX_CANDIDATES) return null;
          if (i < candidates.length - 1) {
            log(`${date} cannot be booked right now, trying ${candidates[i + 1]}`);
          }
          break;
        default:
          throw new Error(`Unknown booking outcome: ${result}`);
      }
    }
    return null;
  }

  // Only 'unavailable' permits another candidate; submission or safety refusal ends the check.
  async bookAppointment(sessionHeaders, date, maxDate) {
    const { scheduleId, ascFacilityId } = this.config;
    const facilityId = this._facilityFor(date);
    const maxTs = maxDate ? parseMaxDate(maxDate) : null;

    if (Date.now() < this.bookingRetryAfter) {
      log(`booking submissions paused until ${new Date(this.bookingRetryAfter).toISOString()}`);
      return 'stop';
    }

    if (maxTs !== null && toTs(date) > maxTs) {
      log(`Refusing to book ${date} because it is after max date (${maxDate})`);
      return 'stop';
    }

    if (!isAllowedDay(date, this.config.consulateWeekdays)) {
      log(`Refusing to book ${date} because ${WEEKDAYS[weekday(date)]} is not an allowed interview weekday`);
      return 'stop';
    }

    const pause = pauseKey(facilityId, date);
    const retryAt = this.unavailableDates.get(pause);
    if (retryAt > Date.now()) {
      log(`unavailable date ${date} paused until ${new Date(retryAt).toISOString()}`);
      return 'unavailable';
    }
    this.unavailableDates.delete(pause);
    const time = await this.client.checkAvailableTime(sessionHeaders, scheduleId, facilityId, date);

    if (!time) {
      log(`no available time slots for date ${date}`);
      this.unavailableDates.set(pause, Date.now() + UNAVAILABLE_RETRY_MS);
      return 'unavailable';
    }

    const asc = ascFacilityId ? await this.findAscSlot(sessionHeaders, date, time) : null;

    if (ascFacilityId && !asc) {
      const nextRetry = Date.now() + UNAVAILABLE_RETRY_MS;
      this.unavailableDates.set(pause, nextRetry);
      log(`no ASC slot for interview ${date} ${time}; retry after ${new Date(nextRetry).toISOString()}`);
      return 'unavailable';
    }

    const where = this.facilityIds.length > 1 ? ` in ${facilityName(this.config.countryCode, facilityId)}` : '';
    const summary = `${date} ${time}${where}${asc ? ` + ASC ${asc.date} ${asc.time}` : ''}`;
    log(`booking ${summary}`);

    const appointmentBefore = this.dryRun ? null : await this.client.currentAppointment(sessionHeaders, scheduleId);
    if (!this.dryRun && !isReadableAppointment(appointmentBefore, Boolean(asc))) {
      log('Cannot read the existing appointment with this page layout; not posting. Check the site manually before restarting.');
      process.exit(1);
    }

    const attemptsBefore = this.dryRun ? null : await this.client.remainingAttempts(sessionHeaders, scheduleId);
    const submitted = await this.client.book(sessionHeaders, scheduleId, facilityId, date, time, asc, this.dryRun);

    if (!submitted) {
      return 'stop';
    }

    if (this.dryRun) {
      log(`[DRY RUN] booked ${summary}`);
      return 'booked';
    }

    // Confirm against what the site actually shows; stop whenever the outcome is unclear
    let appointment, attemptsAfter;
    try {
      appointment = await this.client.currentAppointment(sessionHeaders, scheduleId);
      attemptsAfter = await this.client.remainingAttempts(sessionHeaders, scheduleId);
    } catch (err) {
      log(`could not verify booking ${summary} (${err.message}). Check the site manually before restarting.`);
      process.exit(1);
    }

    if (isReadableAppointment(appointment, Boolean(asc)) &&
        matchesSlot(appointment.consulate, { date, time }) &&
        (!asc || matchesSlot(appointment.asc, asc))) {
      log(`booked ${summary} (attempts left: ${attemptsAfter.remaining ?? attemptsAfter.kind})`);
      return 'booked';
    }

    const sameLimit = attemptsBefore.kind === 'limited' &&
      attemptsAfter.kind === 'limited' && attemptsBefore.remaining === attemptsAfter.remaining;
    const noLimit = attemptsBefore.kind === 'unlimited' && attemptsAfter.kind === 'unlimited';
    const unchanged = isReadableAppointment(appointment, Boolean(asc)) &&
      appointment.consulate.text === appointmentBefore.consulate.text &&
      (appointment.asc?.text ?? null) === (appointmentBefore.asc?.text ?? null);
    if (!unchanged || (!sameLimit && !noLimit)) {
      log(`booking NOT confirmed for ${summary}: appointment changed or is unreadable, attempts ${JSON.stringify(attemptsBefore)} -> ${JSON.stringify(attemptsAfter)}. Check the site manually before restarting.`);
      process.exit(1);
    }

    this.bookingRetryAfter = Date.now() + BOOKING_BACKOFF_MS;
    log(`booking ${summary} was not applied: the appointment and limit state are unchanged. Booking submissions paused for at least 5 minutes.`);
    return 'stop';
  }

  // The ASC slot must be booked together, otherwise the site drops the existing ASC appointment
  async findAscSlot(sessionHeaders, date, time) {
    const { scheduleId, facilityId, ascFacilityId, ascWeekdays } = this.config;
    const query = `&consulate_id=${facilityId}&consulate_date=${date}&consulate_time=${time}`;
    const ascDates = await this.client.checkAvailableDate(sessionHeaders, scheduleId, ascFacilityId, query);

    if (!ascDates || ascDates.length === 0) {
      log(`no ASC dates available for consulate slot ${date} ${time}`);
      return null;
    }

    for (const ascDate of ascDates) {
      if (!isAllowedDay(ascDate, ascWeekdays)) {
        log(`ASC date ${ascDate} is a ${WEEKDAYS[weekday(ascDate)]}, not an allowed ASC weekday`);
        continue;
      }

      const ascTime = await this.client.checkAvailableTime(sessionHeaders, scheduleId, ascFacilityId, ascDate, query);

      if (!ascTime) {
        log(`no ASC time slots for ${ascDate}`);
        continue;
      }

      return { facilityId: ascFacilityId, date: ascDate, time: ascTime };
    }

    return null;
  }
}
