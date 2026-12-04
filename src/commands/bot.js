import { Bot, nextMaxDate } from '../lib/bot.js';
import { BookingSubmissionError } from '../lib/client.js';
import { getConfig, WEEKDAYS } from '../lib/config.js';
import { log, sleep, isSocketHangupError, parseDate } from '../lib/utils.js';

const COOLDOWN = 3600; // 1 hour in seconds
const FAILURE_ALERT_THRESHOLD = 5; // consecutive failed checks before emailing that the bot is stuck

// Module level so it survives the retry/re-login recursion below
const failures = { consecutive: 0, alerted: false };

export async function botCommand(options) {
  const config = getConfig();
  const bot = new Bot(config, { dryRun: options.dryRun, bookingRetryAfter: options.bookingRetryAfter });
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

  try {
    const sessionHeaders = await bot.initialize();

    while (true) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (maxDate && new Date(maxDate + 'T00:00:00').getTime() < today.getTime()) {
        log(`Max date ${maxDate} has passed, nothing left to look for. Stopping.`);
        await bot.notify('Visa bot stopped: max date has passed', `Max date ${maxDate} has passed, so there is nothing left to look for.`);
        process.exit(0);
      }

      const availableDate = await bot.checkAvailableDate(
        sessionHeaders,
        currentBookedDate,
        minDate,
        maxDate
      );

      failures.consecutive = 0;
      if (failures.alerted) {
        failures.alerted = false;
        await bot.notify('Resolved: visa bot is working again', 'The bot is checking for appointments normally again.');
      }

      if (availableDate) {
        const booked = await bot.bookAppointment(sessionHeaders, availableDate, maxDate);
        options = { ...options, bookingRetryAfter: bot.bookingRetryAfter };

        if (booked) {
          currentBookedDate = availableDate;

          if (options.monthStepDown) {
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
      await bot.notifyCheckSite('Action required: visa booking could not be confirmed', err.message);
      process.exit(1);
    }

    failures.consecutive++;
    if (failures.consecutive >= FAILURE_ALERT_THRESHOLD && !failures.alerted) {
      failures.alerted = true;
      await bot.notify(
        'Warning: visa bot is failing to check appointments',
        `The last ${failures.consecutive} attempts failed. Latest error: ${err.message}\n\n` +
        'It keeps retrying. Check the login details in .env, or whether the site changed or is blocking you.'
      );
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
