import { BookingSubmissionError, VisaHttpClient } from './client.js';
import { WEEKDAYS } from './config.js';
import { log, parseDate, parseMaxDate } from './utils.js';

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

const isReadableSlot = slot => typeof slot?.date === 'string' &&
  typeof slot?.time === 'string' && typeof slot?.text === 'string' && slot.text.length > 0;
const isReadableAppointment = (appointment, requireAsc) =>
  isReadableSlot(appointment?.consulate) && (!requireAsc || isReadableSlot(appointment?.asc));
const matchesSlot = (actual, expected) =>
  isReadableSlot(actual) && actual.date === expected.date && actual.time === expected.time;

export class BookingVerificationError extends Error {}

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
    this.control = options.control;
    this.client = new VisaHttpClient(this.config.countryCode, this.config.email, this.config.password, {
      budget: options.budget, control: options.control
    });
  }

  async initialize() {
    log('Initializing visa bot...');
    return await this.client.login();
  }

  isLikelyRateLimited() {
    return this.emptyStreak >= EMPTY_LIST_LIMIT && this.emptySince !== null &&
      Date.now() - this.emptySince >= EMPTY_LIST_WINDOW_MS;
  }

  async checkAvailableDate(sessionHeaders, currentBookedDate, minDate, maxDate) {
    return (await this.checkAvailableDates(sessionHeaders, currentBookedDate, minDate, maxDate))[0] ?? null;
  }

  async checkAvailableDates(sessionHeaders, currentBookedDate, minDate, maxDate) {
    const currentTs = parseDate(currentBookedDate, 'Current date');
    const minTs = minDate ? parseDate(minDate, 'Minimum date') : null;
    const maxTs = maxDate ? parseMaxDate(maxDate) : null;
    const dates = await this.client.checkAvailableDate(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId
    );

    if (!dates || dates.length === 0) {
      if (this.emptyStreak === 0) this.emptySince = Date.now();
      this.emptyStreak += 1;
      log(`no dates available (${this.emptyStreak} in a row)`);
      return [];
    }

    this.emptyStreak = 0;
    this.emptySince = null;
    const goodDates = dates.filter(date => {
      const dateTs = toTs(date);

      if (dateTs >= currentTs) {
        log(`date ${date} is further than already booked (${currentBookedDate})`);
        return false;
      }

      if (maxTs !== null && dateTs > maxTs) {
        log(`date ${date} is after max date (${maxDate})`);
        return false;
      }

      if (minTs !== null && dateTs < minTs) {
        log(`date ${date} is before minimum date (${minDate})`);
        return false;
      }

      if (!isAllowedDay(date, this.config.consulateWeekdays)) {
        log(`date ${date} is a ${WEEKDAYS[weekday(date)]}, not an allowed interview weekday`);
        return false;
      }

      return true;
    });

    if (goodDates.length === 0) {
      log("no good dates found after filtering");
      return [];
    }

    goodDates.sort();
    log(`found ${goodDates.length} good dates: ${goodDates.join(', ')}`);
    return goodDates;
  }

  async bookEarliest(sessionHeaders, dates, maxDate) {
    for (const [date, retryAt] of this.unavailableDates) {
      if (retryAt <= Date.now()) this.unavailableDates.delete(date);
    }
    const candidates = [...new Set(dates)].slice(0, MAX_CANDIDATES);
    for (const [i, date] of candidates.entries()) {
      const result = await this.bookAppointment(sessionHeaders, date, maxDate);
      switch (result) {
      case 'booked':
        return date;
      case 'stop':
        return null;
      case 'unavailable':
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
    try {
      const { scheduleId, facilityId, ascFacilityId } = this.config;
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

      const retryAt = this.unavailableDates.get(date);
      if (retryAt > Date.now()) {
        log(`unavailable date ${date} paused until ${new Date(retryAt).toISOString()}`);
        return 'unavailable';
      }
      this.unavailableDates.delete(date);
      const time = await this.client.checkAvailableTime(sessionHeaders, scheduleId, facilityId, date);

      if (!time) {
        log(`no available time slots for date ${date}`);
        this.unavailableDates.set(date, Date.now() + UNAVAILABLE_RETRY_MS);
        return 'unavailable';
      }

      const asc = ascFacilityId ? await this.findAscSlot(sessionHeaders, date, time) : null;

      if (ascFacilityId && !asc) {
        const nextRetry = Date.now() + UNAVAILABLE_RETRY_MS;
        this.unavailableDates.set(date, nextRetry);
        log(`no ASC slot for interview ${date} ${time}; retry after ${new Date(nextRetry).toISOString()}`);
        return 'unavailable';
      }

      const summary = `${date} ${time}${asc ? ` + ASC ${asc.date} ${asc.time}` : ''}`;
      log(`booking ${summary}`);

      const appointmentBefore = this.dryRun ? null : await this.client.currentAppointment(sessionHeaders, scheduleId);
      if (!this.dryRun && !isReadableAppointment(appointmentBefore, Boolean(asc))) {
        log('Cannot read the existing appointment with this page layout; not posting. Check the site manually before restarting.');
        throw new BookingVerificationError('Cannot read the existing appointment; no booking submitted');
      }

      const attemptsBefore = this.dryRun ? null : await this.client.remainingAttempts(sessionHeaders, scheduleId);
      let submitted, submissionError;
      try {
        submitted = await this.client.book(sessionHeaders, scheduleId, facilityId, date, time, asc, this.dryRun);
      } catch (error) {
        if (!(error instanceof BookingSubmissionError)) throw error;
        submissionError = error;
        log('Submitted response is ambiguous; reading actual appointments without resubmitting');
      }

      if (!submitted && !submissionError) {
        return 'stop';
      }

      if (this.dryRun) {
        if (submissionError) throw submissionError;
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
        throw new BookingVerificationError('Booking outcome is uncertain; check the site before restarting', { cause: err });
      }

      if (isReadableAppointment(appointment, Boolean(asc)) &&
        matchesSlot(appointment.consulate, { date, time }) &&
        (!asc || matchesSlot(appointment.asc, asc))) {
        log(`booked ${summary} (attempts left: ${attemptsAfter.remaining ?? attemptsAfter.kind})`);
        return 'booked';
      }

      if (submissionError) {
        log(`booking NOT confirmed for ${summary} after an ambiguous submitted response. Check the site manually before restarting.`);
        throw new BookingVerificationError('Booking outcome is uncertain; check the site before restarting', { cause: submissionError });
      }

      const sameLimit = attemptsBefore.kind === 'limited' &&
      attemptsAfter.kind === 'limited' && attemptsBefore.remaining === attemptsAfter.remaining;
      const noLimit = attemptsBefore.kind === 'unlimited' && attemptsAfter.kind === 'unlimited';
      const unchanged = isReadableAppointment(appointment, Boolean(asc)) &&
      appointment.consulate.text === appointmentBefore.consulate.text &&
      (appointment.asc?.text ?? null) === (appointmentBefore.asc?.text ?? null);
      if (!unchanged || (!sameLimit && !noLimit)) {
        log(`booking NOT confirmed for ${summary}: appointment changed or is unreadable, attempts ${JSON.stringify(attemptsBefore)} -> ${JSON.stringify(attemptsAfter)}. Check the site manually before restarting.`);
        throw new BookingVerificationError('Booking outcome is uncertain; check the site before restarting');
      }

      this.bookingRetryAfter = Date.now() + BOOKING_BACKOFF_MS;
      log(`booking ${summary} was not applied: the appointment and limit state are unchanged. Booking submissions paused for at least 5 minutes.`);
      return 'stop';
    } finally {
      if (this.control) this.control.submitted = false;
    }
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
