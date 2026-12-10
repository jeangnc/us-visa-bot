import { Bot, nextMaxDate } from '../lib/bot.js';
import { BookingSubmissionError } from '../lib/client.js';
import { BudgetError } from '../lib/budget.js';
import { getConfig, WEEKDAYS, MIN_REFRESH_DELAY } from '../lib/config.js';
import { log, sleep, isSocketHangupError, parseDate, printable, onStopRequest } from '../lib/utils.js';

const COOLDOWN = 3600; // 1 hour in seconds
const SESSION_RETRY_DELAY = 30;
const MAX_SESSION_RETRY_DELAY = 300;
const SIGN_OUT_TIMEOUT = 20; // seconds the sign-out may take before the bot exits anyway

let activeBot = null; // the bot whose session is open or opening
let stopping = false;
let stopHandlersInstalled = false;

// Once a stop is requested the loop starts nothing new; shutdown() ends the process
const parkIfStopping = () => (stopping ? new Promise(() => {}) : null);

// Ctrl-C, a kill signal or the stop file sign out of the site before exiting.
// A booking check in progress finishes first, including its verification; stopping
// again during it exits at once and says the outcome must be checked by hand.
async function shutdown() {
  const bot = activeBot;
  if (stopping) {
    if (bot?.booking) {
      log('stopped during a booking: its outcome is unknown, check your appointment on the site');
      process.exit(1);
    }
    return;
  }
  stopping = true;

  if (bot?.booking) {
    log('stop requested during a booking: finishing it first (stop again to quit now)');
    while (bot.booking) await sleep(0.5);
  }

  await signOutAndExit(bot, 0, 'stop requested');
}

// Signs the bot's session out (waiting for a sign-in in progress), then exits with `code`.
// Used by a stop request and by the bot finishing on its own (target reached, max date passed).
async function signOutAndExit(bot, code, why) {
  stopping = true;
  if (bot) {
    try {
      const result = await Promise.race([
        (async () => {
          await bot.signingIn?.catch(() => {});
          if (!bot.session) return null;
          log(`${why}: signing out`);
          return bot.logout();
        })(),
        sleep(SIGN_OUT_TIMEOUT).then(() => { throw new Error(`no answer within ${SIGN_OUT_TIMEOUT}s`); })
      ]);
      if (result) log(result.confirmed ? `sign-out confirmed: ${result.detail}` : `sign-out NOT confirmed: ${result.detail}`);
    } catch (err) {
      log(`sign-out failed: ${printable(err.message)}`);
    }
  }
  log('bot stopped');
  process.exit(code);
}

function installStopHandlers() {
  if (stopHandlersInstalled) return;
  stopHandlersInstalled = true;
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  onStopRequest(shutdown);
}

export async function botCommand(options) {
  installStopHandlers();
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
      await parkIfStopping();
      activeBot = bot;
      const sessionHeaders = await bot.initialize();

      while (true) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (maxDate && new Date(maxDate + 'T00:00:00').getTime() < today.getTime()) {
          log(`Max date ${maxDate} has passed, nothing left to look for. Stopping.`);
          await signOutAndExit(bot, 0, 'finished');
        }

        await parkIfStopping();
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
          // Synchronous from this check to bookEarliest() setting bot.booking: a stop either
          // lands before (and no booking starts) or sees the booking and waits for it
          if (stopping) await parkIfStopping();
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
              await signOutAndExit(bot, 0, 'finished');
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
      if (activeBot === bot) activeBot = null; // the session is dead or blocked: nothing to sign out of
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
