import dotenv from 'dotenv';

dotenv.config();

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function parseWeekdays(value, name) {
  if (!value || value.trim().toLowerCase() === 'all') return null;

  const days = value.split(',').map(d => d.trim().toLowerCase());
  if (days.some(d => !WEEKDAYS.includes(d))) {
    console.error(`${name} must be "all" or a comma-separated list of ${WEEKDAYS.join(', ')}; got "${value}"`);
    process.exit(1);
  }
  return days.map(d => WEEKDAYS.indexOf(d));
}

export function getConfig() {
  const config = {
    email: process.env.EMAIL,
    password: process.env.PASSWORD,
    scheduleId: process.env.SCHEDULE_ID,
    facilityId: process.env.FACILITY_ID,
    ascFacilityId: process.env.ASC_FACILITY_ID,
    countryCode: process.env.COUNTRY_CODE,
    maxDate: process.env.MAX_DATE,
    consulateWeekdays: parseWeekdays(process.env.CONSULATE_WEEKDAYS, 'CONSULATE_WEEKDAYS'),
    ascWeekdays: parseWeekdays(process.env.ASC_WEEKDAYS, 'ASC_WEEKDAYS'),
    refreshDelay: Number(process.env.REFRESH_DELAY || 3),
    notifyEmail: process.env.NOTIFY_EMAIL || undefined,
    notifyFrom: process.env.NOTIFY_FROM || undefined,
    smtp: {
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 587),
      user: process.env.SMTP_USER || undefined,
      pass: process.env.SMTP_PASS || undefined
    }
  };

  validateConfig(config);
  return config;
}

function validateConfig(config) {
  if (config.ascWeekdays && !config.ascFacilityId) {
    console.error('ASC_FACILITY_ID is required when ASC_WEEKDAYS restricts days');
    process.exit(1);
  }

  const required = ['email', 'password', 'scheduleId', 'facilityId', 'countryCode'];
  const missing = required.filter(key => !config[key]);

  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.map(k => k.replace(/[A-Z]/g, c => '_' + c).toUpperCase()).join(', ')}`);
    process.exit(1);
  }
}

export function getAppointmentUrl(config) {
  return `${getBaseUri(config.countryCode)}/schedule/${config.scheduleId}/continue_actions`;
}

export function getBaseUri(countryCode) {
  return `https://ais.usvisa-info.com/en-${countryCode}/niv`;
}
