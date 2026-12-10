import dotenv from 'dotenv';

dotenv.config();

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function parseRefreshDelay(value) {
  const text = String(value ?? '').trim() || '60';
  const match = text.match(/^(\d+)(?:-(\d+))?$/);
  const min = match && Number(match[1]);
  const max = match && Number(match[2] ?? match[1]);
  if (!match || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) ||
      min < 30 || max < min || max * 1000 > 2147483647) {
    throw new RangeError('REFRESH_DELAY must be seconds (at least 30) or a range such as 60-90');
  }
  return { min, max };
}

function positiveInteger(value, name) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const result = Number(text);
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(result)) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return result;
}

function boolean(value, name) {
  const text = String(value ?? '').trim().toLowerCase();
  if (['', 'false', '0', 'no'].includes(text)) return false;
  if (['true', '1', 'yes'].includes(text)) return true;
  throw new RangeError(`${name} must be true or false`);
}

export const shown = value => JSON.stringify(String(value))
  .replace(/[\u007f-\u009f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function parseWeekdays(value, name) {
  if (!value || value.trim().toLowerCase() === 'all') return null;

  const days = value.split(',').map(d => d.trim().toLowerCase());
  if (days.some(d => !WEEKDAYS.includes(d))) {
    console.error(`${name} must be "all" or a comma-separated list of ${WEEKDAYS.join(', ')}; got ${shown(value)}`);
    process.exit(1);
  }
  return days.map(d => WEEKDAYS.indexOf(d));
}

// One consulate ID, or several separated by commas
function parseFacilityIds(value) {
  const ids = String(value || '').split(',').map(id => id.trim()).filter(Boolean);
  if (ids.some(id => !/^\d+$/.test(id))) {
    console.error(`FACILITY_ID must be one or more numeric IDs separated by commas; got ${shown(value)}`);
    process.exit(1);
  }
  return [...new Set(ids)];
}

export function getConfig() {
  const facilityIds = parseFacilityIds(process.env.FACILITY_ID);
  const config = {
    email: process.env.EMAIL,
    password: process.env.PASSWORD,
    scheduleId: process.env.SCHEDULE_ID,
    facilityId: facilityIds[0],
    facilityIds,
    ascFacilityId: process.env.ASC_FACILITY_ID,
    countryCode: process.env.COUNTRY_CODE,
    maxDate: process.env.MAX_DATE,
    consulateWeekdays: parseWeekdays(process.env.CONSULATE_WEEKDAYS, 'CONSULATE_WEEKDAYS'),
    ascWeekdays: parseWeekdays(process.env.ASC_WEEKDAYS, 'ASC_WEEKDAYS'),
    refreshDelay: parseRefreshDelay(process.env.REFRESH_DELAY),
    stopAfterBooking: boolean(process.env.STOP_AFTER_BOOKING, 'STOP_AFTER_BOOKING'),
    maxBookings: positiveInteger(process.env.MAX_BOOKINGS, 'MAX_BOOKINGS'),
    dailyRequestCap: positiveInteger(process.env.DAILY_REQUEST_CAP, 'DAILY_REQUEST_CAP') ?? 1500
  };

  validateConfig(config);
  return config;
}

function validateConfig(config) {
  if (config.ascWeekdays && !config.ascFacilityId) {
    console.error('ASC_FACILITY_ID is required when ASC_WEEKDAYS restricts days');
    process.exit(1);
  }

  // An ASC facility belongs with one consulate; pairing it with several is not supported
  if (config.ascFacilityId && config.facilityIds.length > 1) {
    console.error('ASC_FACILITY_ID works with a single FACILITY_ID; watching several consulates is not supported with an ASC appointment');
    process.exit(1);
  }

  const required = ['email', 'password', 'scheduleId', 'facilityId', 'countryCode'];
  const missing = required.filter(key => !config[key]);

  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.map(k => k.replace(/[A-Z]/g, c => '_' + c).toUpperCase()).join(', ')}`);
    process.exit(1);
  }
}

export function getBaseUri(countryCode) {
  return `https://ais.usvisa-info.com/en-${countryCode}/niv`;
}
