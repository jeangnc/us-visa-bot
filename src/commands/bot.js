import { Bot, nextMaxDate } from '../lib/bot.js';
import { BookingSubmissionError } from '../lib/client.js';
import { BudgetError } from '../lib/budget.js';
import { getConfig, WEEKDAYS, MIN_REFRESH_DELAY } from '../lib/config.js';
import { log, sleep, isSocketHangupError, parseDate } from '../lib/utils.js';

const COOLDOWN = 3600; // 1 hour in seconds
const SESSION_RETRY_DELAY = 30;
const MAX_SESSION_RETRY_DELAY = 300;

export async function botCommand(options) {
  let sessionRetryDelay = SESSION_RETRY_DELAY;
  while (true) {
    const config = getConfig();
    const bot = new Bot(config, {
      dryRun: options.dryRun,
      bookingRetryAfter: options.bookingRetryAfter,
      emptyStreak: options.emptyStreak,
      emptySince: options.emptySince,
      unavailableDates: options.unavailableDates
    });
    let currentBookedDate = options.current;
    const targetDate = options.target;
    const minDate = options.min;
    // options.max also carries a lowered ceiling across the retry restarts below
    let maxDate = options.max || config.maxDate;

    try {
      parseDate(currentBookedDate, 'Current date');
      if (minDate) parseDate(minDate, 'Minimum date');
      if (maxDate) parseDate(maxDate, 'Max date');
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }

    if (options.monthStepDown) {
      const monthCeiling = nextMaxDate(currentBookedDate);
      if (!maxDate || monthCeiling < maxDate) maxDate = monthCeiling;
    }

    log(`Initializing with current date ${currentBookedDate}`);

    if (maxDate) {
      log(`Max date: ${maxDate}`);
    }

    if (config.consulateWeekdays || config.ascWeekdays) {
      const days = weekdays => weekdays ? weekdays.map(d => WEEKDAYS[d]).join(', ') : 'all';
      log(`Weekdays: interview ${days(config.consulateWeekdays)}; ASC ${days(config.ascWeekdays)}`);
    }

    if (options.dryRun) {
      log(`[DRY RUN MODE] Bot will only log what would be booked without actually booking`);
    }

    if (targetDate) {
      log(`Target date: ${targetDate}`);
    }

    if (minDate) {
      log(`Minimum date: ${minDate}`);
    }

    if (config.refreshDelay.raised) {
      log(`REFRESH_DELAY below the ${MIN_REFRESH_DELAY}s floor; waiting ${config.refreshDelay.min}-${config.refreshDelay.max}s between checks`);
    }

    try {
      const sessionHeaders = await bot.initialize();

      while (true) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (maxDate && new Date(maxDate + 'T00:00:00').getTime() < today.getTime()) {
          log(`Max date ${maxDate} has passed, nothing left to look for. Stopping.`);
          process.exit(0);
        }

        const availableDates = await bot.checkAvailableDates(
          sessionHeaders,
          currentBookedDate,
          minDate,
          maxDate
        );
        sessionRetryDelay = SESSION_RETRY_DELAY;

        if (bot.isLikelyRateLimited()) {
          log(`${bot.emptyStreak} empty date lists spanning at least 5 minutes; possible rate limiting. Trying again after ${COOLDOWN} seconds...`);
          await sleep(COOLDOWN);
          options = { ...options, emptyStreak: 0, emptySince: null };
          break;
        }

        if (availableDates.length > 0) {
          const bookedDate = await bot.bookEarliest(sessionHeaders, availableDates, maxDate);
          options = {
            ...options, bookingRetryAfter: bot.bookingRetryAfter,
            unavailableDates: [...bot.unavailableDates]
          };

          if (bookedDate) {
            currentBookedDate = bookedDate;

            if (options.monthStepDown) {
              maxDate = nextMaxDate(bookedDate);
              log(`Rescheduled to ${bookedDate}. From now on only dates up to ${maxDate} count.`);
            }

            options = {
              ...options,
              current: currentBookedDate,
              max: maxDate
            };

            if (targetDate && bookedDate <= targetDate) {
              log(`Target date reached! Successfully booked appointment on ${bookedDate}`);
              process.exit(0);
            }
          }
        }

        // A random wait in the REFRESH_DELAY range, so checks don't land on a fixed beat
        const { min, max } = config.refreshDelay;
        const delay = min + Math.random() * (max - min);
        log(`sleeping ${delay.toFixed(1)}s`);
        await sleep(delay);
      }
    } catch (err) {
      options = { ...options, unavailableDates: [...bot.unavailableDates] };
      if (err instanceof BookingSubmissionError || err instanceof BudgetError) {
        log(err.message);
        process.exit(1);
      }

      if (isSocketHangupError(err)) {
        log(`Socket hangup error: ${err.message}. Trying again after ${COOLDOWN} seconds...`);
        await sleep(COOLDOWN);
        options = { ...options, emptyStreak: 0, emptySince: null };
        sessionRetryDelay = SESSION_RETRY_DELAY;
      } else {
        options = { ...options, emptyStreak: bot.emptyStreak, emptySince: bot.emptySince };
        log(`Session/authentication error: ${err.message}. Trying again after ${sessionRetryDelay} seconds...`);
        await sleep(sessionRetryDelay);
        sessionRetryDelay = Math.min(sessionRetryDelay * 2, MAX_SESSION_RETRY_DELAY);
      }
    }
  }
}
