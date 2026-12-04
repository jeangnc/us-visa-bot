import { VisaHttpClient } from './client.js';
import { WEEKDAYS, getAppointmentUrl } from './config.js';
import { notify } from './notify.js';
import { log, parseDate, parseMaxDate } from './utils.js';

// Based on https://github.com/jeangnc/us-visa-bot/issues/51: a hard ceiling so limited
// reschedule attempts are never spent on dates that are only slightly earlier
const toTs = (d) => parseDate(d);
const weekday = (d) => new Date(toTs(d)).getUTCDay();
const isAllowedDay = (d, weekdays) => !weekdays || weekdays.includes(weekday(d));
const BOOKING_BACKOFF_MS = 5 * 60 * 1000;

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
    this.client = new VisaHttpClient(this.config.countryCode, this.config.email, this.config.password);
    // Replaceable in tests, like client
    this.notify = (subject, text) => notify(this.config, subject, text);
  }

  // Emails before a stop that needs the user to look at the site; a failed email never prevents the stop
  async notifyCheckSite(subject, reason) {
    await this.notify(
      subject,
      `${reason}\n\nThe bot stopped. Check your appointment before restarting: ${getAppointmentUrl(this.config)}`
    );
  }

  async initialize() {
    log('Initializing visa bot...');
    return await this.client.login();
  }

  async checkAvailableDate(sessionHeaders, currentBookedDate, minDate, maxDate) {
    const currentTs = parseDate(currentBookedDate, 'Current date');
    const minTs = minDate ? parseDate(minDate, 'Minimum date') : null;
    const maxTs = maxDate ? parseMaxDate(maxDate) : null;
    const dates = await this.client.checkAvailableDate(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId
    );

    if (!dates || dates.length === 0) {
      log("no dates available");
      return null;
    }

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
      return null;
    }

    // Sort dates and return the earliest one
    goodDates.sort();
    const earliestDate = goodDates[0];

    log(`found ${goodDates.length} good dates: ${goodDates.join(', ')}, using earliest: ${earliestDate}`);
    return earliestDate;
  }

  // Returns false when nothing was submitted; exits when a submitted booking isn't confirmed
  async bookAppointment(sessionHeaders, date, maxDate) {
    const { scheduleId, facilityId, ascFacilityId } = this.config;
    const maxTs = maxDate ? parseMaxDate(maxDate) : null;

    if (Date.now() < this.bookingRetryAfter) {
      log(`booking submissions paused until ${new Date(this.bookingRetryAfter).toISOString()}`);
      return false;
    }

    if (maxTs !== null && toTs(date) > maxTs) {
      log(`Refusing to book ${date} because it is after max date (${maxDate})`);
      return false;
    }

    if (!isAllowedDay(date, this.config.consulateWeekdays)) {
      log(`Refusing to book ${date} because ${WEEKDAYS[weekday(date)]} is not an allowed interview weekday`);
      return false;
    }

    const time = await this.client.checkAvailableTime(sessionHeaders, scheduleId, facilityId, date);

    if (!time) {
      log(`no available time slots for date ${date}`);
      return false;
    }

    const asc = ascFacilityId ? await this.findAscSlot(sessionHeaders, date, time) : null;

    if (ascFacilityId && !asc) {
      return false;
    }

    const summary = `${date} ${time}${asc ? ` + ASC ${asc.date} ${asc.time}` : ''}`;
    log(`booking ${summary}`);

    const appointmentBefore = this.dryRun ? null : await this.client.currentAppointment(sessionHeaders, scheduleId);
    if (!this.dryRun && !isReadableAppointment(appointmentBefore, Boolean(asc))) {
      log('Cannot read the existing appointment with this page layout; not posting. Check the site manually before restarting.');
      await this.notifyCheckSite(
        'Action required: visa bot stopped before booking',
        `The bot found ${summary} but could not read your existing appointment, so it did not submit anything.`
      );
      process.exit(1);
    }

    const attemptsBefore = this.dryRun ? null : await this.client.remainingAttempts(sessionHeaders, scheduleId);
    const submitted = await this.client.book(sessionHeaders, scheduleId, facilityId, date, time, asc, this.dryRun);

    if (!submitted) {
      return false;
    }

    if (this.dryRun) {
      log(`[DRY RUN] booked ${summary}`);
      return true;
    }

    // Confirm against what the site actually shows; stop whenever the outcome is unclear
    let appointment, attemptsAfter;
    try {
      appointment = await this.client.currentAppointment(sessionHeaders, scheduleId);
      attemptsAfter = await this.client.remainingAttempts(sessionHeaders, scheduleId);
    } catch (err) {
      log(`could not verify booking ${summary} (${err.message}). Check the site manually before restarting.`);
      await this.notifyCheckSite(
        'Action required: visa booking could not be confirmed',
        `The bot submitted ${summary} but could not read the result (${err.message}).`
      );
      process.exit(1);
    }

    if (isReadableAppointment(appointment, Boolean(asc)) &&
        matchesSlot(appointment.consulate, { date, time }) &&
        (!asc || matchesSlot(appointment.asc, asc))) {
      const attemptsLeft = attemptsAfter.remaining ?? attemptsAfter.kind;
      log(`booked ${summary} (attempts left: ${attemptsLeft})`);
      await this.notify(
        `Action required: visa appointment booked for ${summary}`,
        `The bot booked ${summary} and the site confirms it.\nReschedule attempts left: ${attemptsLeft}\n\n` +
        `Check it and print the confirmation: ${getAppointmentUrl(this.config)}`
      );
      return true;
    }

    const sameLimit = attemptsBefore.kind === 'limited' &&
      attemptsAfter.kind === 'limited' && attemptsBefore.remaining === attemptsAfter.remaining;
    const noLimit = attemptsBefore.kind === 'unlimited' && attemptsAfter.kind === 'unlimited';
    const unchanged = isReadableAppointment(appointment, Boolean(asc)) &&
      appointment.consulate.text === appointmentBefore.consulate.text &&
      (appointment.asc?.text ?? null) === (appointmentBefore.asc?.text ?? null);
    if (!unchanged || (!sameLimit && !noLimit)) {
      log(`booking NOT confirmed for ${summary}: appointment changed or is unreadable, attempts ${JSON.stringify(attemptsBefore)} -> ${JSON.stringify(attemptsAfter)}. Check the site manually before restarting.`);
      await this.notifyCheckSite(
        'Action required: visa booking could not be confirmed',
        `The bot submitted ${summary}, but the site does not show it and the appointment or attempt counter changed or could not be read.`
      );
      process.exit(1);
    }

    this.bookingRetryAfter = Date.now() + BOOKING_BACKOFF_MS;
    log(`booking ${summary} was not applied: the appointment and limit state are unchanged. Booking submissions paused for at least 5 minutes.`);
    return false;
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
