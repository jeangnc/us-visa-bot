import { Bot, nextMaxDate } from '../lib/bot.js';
import { BookingSubmissionError } from '../lib/client.js';
import { getConfig } from '../lib/config.js';
import { log, sleep, isSocketHangupError, parseMaxDate } from '../lib/utils.js';

const COOLDOWN = 3600; // 1 hour in seconds

export async function botCommand(options) {
  const config = getConfig();
  const bot = new Bot(config, { dryRun: options.dryRun });
  let currentBookedDate = options.current;
  const targetDate = options.target;
  const minDate = options.min;
  // options.max also carries a lowered ceiling across the retry restarts below
  let maxDate = options.max || config.maxDate;

  if (maxDate) {
    try {
      parseMaxDate(maxDate);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  }

  log(`Initializing with current date ${currentBookedDate}`);

  if (maxDate) {
    log(`Max date: ${maxDate}`);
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

  try {
    const sessionHeaders = await bot.initialize();

    while (true) {
      if (maxDate && maxDate < new Date().toISOString().slice(0, 10)) {
        log(`Max date ${maxDate} has passed, nothing left to look for. Stopping.`);
        process.exit(0);
      }

      const availableDate = await bot.checkAvailableDate(
        sessionHeaders,
        currentBookedDate,
        minDate,
        maxDate
      );

      if (availableDate) {
        const booked = await bot.bookAppointment(sessionHeaders, availableDate, maxDate);

        if (booked) {
          // Update current date; with a max date, only a whole month earlier is worth another attempt
          currentBookedDate = availableDate;

          if (maxDate) {
            maxDate = nextMaxDate(availableDate);
            log(`Rescheduled to ${availableDate}. From now on only dates up to ${maxDate} count.`);
          }

          options = {
            ...options,
            current: currentBookedDate,
            max: maxDate
          };

          if (targetDate && availableDate <= targetDate) {
            log(`Target date reached! Successfully booked appointment on ${availableDate}`);
            process.exit(0);
          }
        }
      }

      await sleep(config.refreshDelay);
    }
  } catch (err) {
    if (err instanceof BookingSubmissionError) {
      log(err.message);
      process.exit(1);
    }

    if (isSocketHangupError(err)) {
      log(`Socket hangup error: ${err.message}. Trying again after ${COOLDOWN} seconds...`);
      await sleep(COOLDOWN);
    } else {
      log(`Session/authentication error: ${err.message}. Retrying immediately...`);
    }
    return botCommand(options);
  }
}
