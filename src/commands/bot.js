import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bot, BookingVerificationError, nextMaxDate } from '../lib/bot.js';
import { BookingSubmissionError } from '../lib/client.js';
import { BudgetExhaustedError, BudgetStateError, RequestBudget } from '../lib/budget.js';
import { RunControl, StopRequestedError } from '../lib/run-control.js';
import { getConfig, WEEKDAYS, MIN_REFRESH_DELAY } from '../lib/config.js';
import { log, isSocketHangupError, parseDate } from '../lib/utils.js';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const COOLDOWN = 3600;

export async function botCommand(options) {
  let control, budget, bot, sessionClient;
  let exitCode = 0;
  try {
    const config = getConfig();
    parseDate(options.current, 'Current date');
    if (options.min) parseDate(options.min, 'Minimum date');
    let maxDate = options.max || config.maxDate;
    if (maxDate) parseDate(maxDate, 'Max date');
    let currentBookedDate = options.current;
    let confirmedBookings = 0;
    let sessionAttempt = 0;
    let sessionRetryDelay = 30;
    const bookingLimit = config.stopAfterBooking ? 1 : config.maxBookings;
    if (options.monthStepDown) {
      const monthCeiling = nextMaxDate(currentBookedDate);
      if (!maxDate || monthCeiling < maxDate) maxDate = monthCeiling;
    }

    log(`Initializing with current date ${currentBookedDate}`);
    if (config.refreshDelay.raised) {
      log(`REFRESH_DELAY below the ${MIN_REFRESH_DELAY}s floor; waiting ${config.refreshDelay.min}-${config.refreshDelay.max}s between checks`);
    }
    if (maxDate) log(`Max date: ${maxDate}`);
    if (options.target) log(`Target date: ${options.target}`);
    if (options.min) log(`Minimum date: ${options.min}`);
    if (options.dryRun) log('[DRY RUN MODE] No real booking will be submitted or counted');
    if (bookingLimit) log(`Stop after ${bookingLimit} confirmed booking(s)`);
    if (config.consulateWeekdays || config.ascWeekdays) {
      const days = value => value ? value.map(d => WEEKDAYS[d]).join(', ') : 'all';
      log(`Weekdays: interview ${days(config.consulateWeekdays)}; ASC ${days(config.ascWeekdays)}`);
    }

    const file = options.stateDirectory
      ? join(options.stateDirectory, '.request-budget.json')
      : process.env.REQUEST_BUDGET_FILE ?? join(ROOT, '.request-budget.json');
    const directory = options.stateDirectory ?? dirname(file);
    control = await RunControl.open({ directory, legacyFile: `${file}.lock` });
    budget = await RequestBudget.open(config.dailyRequestCap, { file });

    sessions: while (!control.stopping) {
      bot = new Bot(config, { ...options, budget, control });
      try {
        log(`Session attempt ${++sessionAttempt}`);
        const sessionHeaders = await bot.initialize();
        if (bot.client.sessionHeaders) sessionClient = bot.client;
        while (!control.stopping) {
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          if (maxDate && new Date(maxDate + 'T00:00:00').getTime() < today.getTime()) {
            log(`Max date ${maxDate} has passed, nothing left to look for. Stopping.`);
            break sessions;
          }
          const availableDates = await bot.checkAvailableDates(sessionHeaders, currentBookedDate, options.min, maxDate);
          sessionRetryDelay = 30;
          if (bot.isLikelyRateLimited()) {
            log(`${bot.emptyStreak} empty date lists spanning at least 5 minutes; possible rate limiting. Trying again after ${COOLDOWN} seconds...`);
            await control.wait(COOLDOWN);
            options = { ...options, emptyStreak: 0, emptySince: null };
            continue sessions;
          }

          if (availableDates.length > 0) {
            const bookedDate = await bot.bookEarliest(sessionHeaders, availableDates, maxDate);
            options = {
              ...options, bookingRetryAfter: bot.bookingRetryAfter,
              unavailableDates: [...bot.unavailableDates]
            };
            if (bookedDate) {
              currentBookedDate = bookedDate;
              if (!options.dryRun) confirmedBookings++;
              if (options.monthStepDown) {
                maxDate = nextMaxDate(bookedDate);
                log(`Rescheduled to ${bookedDate}. From now on only dates up to ${maxDate} count.`);
              }
              options = { ...options, current: currentBookedDate, max: maxDate };
              if (budget.failure) throw budget.failure;
              if (bookingLimit && confirmedBookings >= bookingLimit) {
                log(`Confirmed booking limit reached (${confirmedBookings}/${bookingLimit}). Stopping.`);
                break sessions;
              }
              if (options.target && bookedDate <= options.target) {
                log(`Target date reached! ${options.dryRun ? 'Would book' : 'Successfully booked appointment'} on ${bookedDate}`);
                break sessions;
              }
            }
          }
          if (budget.failure) throw budget.failure;
          const { min, max } = config.refreshDelay;
          const delay = min + Math.floor(Math.random() * (max - min + 1));
          log(`sleeping ${delay.toFixed(1)}s`);
          await control.wait(delay);
        }
      } catch (error) {
        options = { ...options, unavailableDates: [...bot.unavailableDates] };
        if (error instanceof BookingSubmissionError || error instanceof BookingVerificationError || error instanceof BudgetStateError) {
          throw error;
        }
        if (error instanceof StopRequestedError || control.stopping) break sessions;
        if (error instanceof BudgetExhaustedError) {
          log(error.message);
          await control.wait(Math.max(0, error.retryAt - Date.now()) / 1000);
          continue;
        }
        if (isSocketHangupError(error)) {
          log(`Socket hangup error: ${error.message}. Trying again after ${COOLDOWN} seconds...`);
          await control.wait(COOLDOWN);
          options = { ...options, emptyStreak: 0, emptySince: null };
          sessionRetryDelay = 30;
        } else {
          options = { ...options, emptyStreak: bot.emptyStreak, emptySince: bot.emptySince };
          log(`Session/authentication error: ${error.message}. Trying again after ${sessionRetryDelay} seconds...`);
          await control.wait(sessionRetryDelay);
          sessionRetryDelay = Math.min(sessionRetryDelay * 2, 300);
        }
      }
    }
  } catch (error) {
    if (!(error instanceof StopRequestedError)) {
      console.error(error.message);
      exitCode = 1;
    }
  } finally {
    const logoutClient = bot?.client.sessionHeaders ? bot.client : sessionClient;
    if (logoutClient?.sessionHeaders) {
      try {
        const result = await logoutClient.logout();
        log(`Logout ${result.confirmed ? 'confirmed' : 'NOT confirmed'}: ${result.detail}`);
        if (!result.confirmed) exitCode = 1;
      } catch (error) {
        console.error(`Logout NOT confirmed: ${error.message}`);
        exitCode = 1;
      }
    }
    if (budget?.failure) exitCode = 1;
    if (control) {
      try {
        await control.close({ retainLock: Boolean(budget?.failure) });
      } catch (error) {
        console.error(`Run cleanup failed: ${error.message}`);
        exitCode = 1;
      }
    }
  }
  process.exitCode = exitCode;
}
