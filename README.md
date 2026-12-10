# US Visa Bot 🤖

An automated bot that monitors and reschedules US visa interview appointments to get you an earlier date.

## Features

- 🔄 Continuously monitors available appointment slots — at one or several consulates
- 🛡️ Paced to avoid rate limits: random delays, a daily request budget and automatic backoff
- 📅 Automatically books earlier dates when found  
- 🎯 Configurable target, minimum and maximum date constraints
- 🗓️ Allowed weekdays, independently for the interview and ASC appointment
- 🪪 Books the ASC (biometrics/CASV) appointment together with the interview
- 👨‍👩‍👧 Supports group (family) schedules
- 🧮 Protects limited reschedule attempts (max date + stop on unconfirmed booking)
- 🚨 Exits successfully when target date is reached
- 📊 Detailed logging with timestamps
- 🔐 Secure authentication with environment variables

## How It Works

The bot logs into your account on https://ais.usvisa-info.com/ and checks available dates once per minute by default. It automatically tracks a rolling request allowance and pauses when it is used up. When it finds a date earlier than your current booking (and within your specified constraints), it reschedules your appointment.

## Prerequisites

- Node.js 22.20+ (CI tests the maintained Node.js 22, 24, and 26 LTS lines)
- A valid US visa interview appointment
- Access to https://ais.usvisa-info.com/

## Installation

1. Clone the repository:
```bash
git clone https://github.com/your-username/us-visa-bot.git
cd us-visa-bot
```

2. Install dependencies:
```bash
npm install
```

## Configuration

Create a `.env` file in the project root with your credentials:

```env
EMAIL=your.email@example.com
PASSWORD=your_password
COUNTRY_CODE=your_country_code
SCHEDULE_ID=your_schedule_id
FACILITY_ID=your_facility_id
ASC_FACILITY_ID=your_asc_facility_id   # only in countries with an ASC appointment
MAX_DATE=2026-11-30                    # optional
CONSULATE_WEEKDAYS=mon,wed             # optional, defaults to all
ASC_WEEKDAYS=all                       # optional, defaults to all
# No pacing settings are required: defaults are 60 seconds and 1,500 requests / 24 hours.
# STOP_AFTER_BOOKING=true               # optional: stop after one confirmed booking
```

See [.env.example](.env.example) for a commented template.

The template enables `STOP_AFTER_BOOKING=true` and `MAX_BOOKINGS=2`. With both set,
the bot stops after one confirmed booking; set `STOP_AFTER_BOOKING=false` to use
the two-booking limit. Omitting both settings retains unlimited confirmed bookings.

### Finding Your Configuration Values

| Variable | Description | How to Find |
|----------|-------------|-------------|
| `EMAIL` | Your login email | Your credentials for ais.usvisa-info.com |
| `PASSWORD` | Your login password | Your credentials for ais.usvisa-info.com |
| `COUNTRY_CODE` | Your country code | Found in URL: `https://ais.usvisa-info.com/en-{COUNTRY_CODE}/` <br>Examples: `br` (Brazil), `fr` (France), `de` (Germany) |
| `SCHEDULE_ID` | Your appointment schedule ID | Found in URL when rescheduling: <br>`https://ais.usvisa-info.com/en-{COUNTRY_CODE}/niv/schedule/{SCHEDULE_ID}/continue_actions` |
| `FACILITY_ID` | Your consulate facility ID, or several separated by commas | See [Finding Your Facility IDs](#finding-your-facility-ids) <br>Examples: Paris = `44`, Sao Paulo = `56`; Canada: `89,92,94` (Calgary, Ottawa, Toronto). See [Several consulates](#several-consulates) |
| `ASC_FACILITY_ID` | Your ASC (biometrics, "CASV" in Brazil) facility ID | Optional. **Required in countries with a separate ASC appointment** (e.g. Brazil, Mexico, Colombia): without it the site drops your existing ASC appointment. See [Finding Your Facility IDs](#finding-your-facility-ids) |
| `MAX_DATE` | Latest acceptable interview date (YYYY-MM-DD) | Optional ceiling only; it does not enable monthly step-down. The `--max` flag overrides it |
| `CONSULATE_WEEKDAYS` | Allowed interview weekdays | Optional: comma-separated `mon,tue,wed,thu,fri,sat,sun` (case-insensitive), or `all` (default). Example: `mon,wed` |
| `ASC_WEEKDAYS` | Allowed ASC weekdays | Optional, same format as `CONSULATE_WEEKDAYS`; independent of the interview restriction. A restricted list requires `ASC_FACILITY_ID` |
| `REFRESH_DELAY` | Seconds between checks | Optional, defaults to `60`. A number or a range such as `60-90`; values below `60` are raised to `60` and logged, as on main |
| `DAILY_REQUEST_CAP` | Rolling 24-hour request allowance | Optional positive whole number, defaults to `1500`; tracked automatically and preserved across restarts |
| `STOP_AFTER_BOOKING` | Stop after one confirmed booking | Optional, defaults to `false`; accepts `true/false`, `yes/no`, or `1/0` |
| `MAX_BOOKINGS` | Confirmed bookings allowed during this run | Optional positive whole number; no count limit by default. `STOP_AFTER_BOOKING=true` takes precedence |

### Finding Your Facility IDs

1. Log in, open **Reschedule Appointment** and click **Continue** until you reach the page with the location and date fields. Opening this page does not use a reschedule attempt; **do not submit it**.
2. Open the browser DevTools console (F12) and run:
   ```js
   [...document.querySelectorAll('select[id$="facility_id"] option')].map(o=>`${o.parentElement.id} = ${o.value} (${o.text})`).join('\n')
   ```
3. The `consulate_appointment` line for your city is `FACILITY_ID`; the `asc_appointment` line (if any) is `ASC_FACILITY_ID`.

## Usage

Run the bot with your current appointment date:

```bash
npm start -- -c <current_date> [-t <target_date>] [-m <min_date>] [--max <max_date>] [--month-step-down] [--dry-run]
```

### Command Line Arguments

| Flag | Long Form | Required | Description |
|------|-----------|----------|-------------|
| `-c` | `--current` | ✅ | Your current booked interview date (YYYY-MM-DD) |
| `-t` | `--target` | ❌ | Target date to stop at - exits successfully when reached |
| `-m` | `--min` | ❌ | Minimum acceptable date - skips dates before this |
| | `--max` | ❌ | Maximum acceptable date - skips dates after this (overrides `MAX_DATE`) |
| | `--month-step-down` | ❌ | Require at least one calendar month of improvement, starting with the first booking |
| | `--dry-run` | ❌ | Go through the whole booking flow but only log what would be submitted |

### Examples

```bash
# Basic usage - reschedule to any earlier date
npm start -- -c 2023-06-15

# With target date - stop when you get June 1st or earlier  
npm start -- -c 2023-06-15 -t 2023-06-01

# With minimum date - only accept dates after May 1st
npm start -- -c 2023-06-15 -m 2023-05-01

# With both constraints - only book between May 1st and June 1st
npm start -- -c 2023-06-15 -t 2023-06-01 -m 2023-05-01

# Ceiling only - keep looking for any earlier date within May
npm start -- -c 2023-08-15 --max 2023-05-31

# Limited attempts - require a calendar month of improvement per booking
npm start -- -c 2027-08-15 --max 2027-05-31 --month-step-down

# Check your setup without booking anything
npm start -- -c 2023-06-15 --dry-run

# Get help
npm start -- --help
```

## Limited Reschedule Attempts

Some countries limit how many times you can reschedule (e.g. Brazil and Canada allow 3). Without constraints the bot would spend an attempt on any earlier date, even one only a day earlier.

Current (`-c`), minimum (`-m`), and maximum dates must be real `YYYY-MM-DD` calendar dates. Invalid input is rejected before login. The minimum and maximum are inclusive; a candidate must always be earlier than the current booking.

`MAX_DATE` / `--max` is only a ceiling. It does not change after booking and does not enable monthly step-down, including on accounts without a reschedule limit. It expires after the maximum date ends in the computer's local timezone, not at UTC midnight.

Enable **`--month-step-down`** separately to require at least one calendar month of improvement before the first booking and after every confirmed booking. It keeps the same day in the previous month, clamped to that month's last day: March 1 becomes February 1, March 31 becomes February 28 (29 in a leap year), and November 20 becomes October 20. When combined with `--max`, the earlier ceiling wins. The effective ceiling survives retry/re-login restarts.

Set `STOP_AFTER_BOOKING=true` to stop after the first real confirmed booking, or `MAX_BOOKINGS=2` to stop after two. The count survives automatic recovery/re-login but resets when you manually start a new process. Dry runs, rejected submissions, and uncertain outcomes do not count as confirmed bookings. These options do not replace the site's remaining-attempt limit or relax any date/weekday/confirmation rule.

Before any real POST, the bot must be able to read the existing appointment so it can compare the outcome. After submission:
- The actual consulate date and time must match the selected slot. When ASC is configured, its date and time must also match; a date-only or consulate-only match cannot confirm a paired booking.
- If the appointment is exactly unchanged and the remaining-attempt count is unchanged, monitoring continues, but another booking POST waits **at least five minutes**. The same applies when both reads identify the recognized no-counter scheduling form. The POST backoff survives retry/re-login restarts; availability polling continues.
- A missing or unreadable counter is **not** treated as an unlimited account. Only a complete recognized appointment form with no remaining-attempt warning establishes the no-counter flow.
- An unreadable or unexpected appointment, changed limit state, failed POST, or unreadable POST response stops the bot when the outcome is uncertain. Check the site before restarting.
- Failure to save the diagnostic HTML is logged, but verification still runs. A local file error alone cannot turn a confirmed booking into a retry.

### Confirmation layout support

The confirmation flow expects the English group-page link (`a[href*="/groups/"]`), `.consular-appt`, and, for configured ASC bookings, `.asc-appt`. Dates must use full English month names and 24-hour times. Both the selected consulate and configured ASC date/time are checked; conflicting appointment cards and unsuccessful HTTP responses cannot establish confirmation.

The ASC selector is also used by this [independent public implementation](https://github.com/Narias1999/visabot/blob/7d9e8c8c9501729a74949664b0964ddf0ff73fe8/src/getCurrentAppointmentDate.js). That corroborates the selector, not current live compatibility. Live evidence so far is limited to the Brazilian group layout described in the PR; offline fixtures do **not** establish support for other countries or account layouts.

If either required existing slot is missing or unreadable, the bot stops **before** submitting a paired booking. This conservative flow does not automate recovery of an already-missing ASC appointment without representative evidence of that account flow. Do not remove the guard or guess success when markup is missing. Other layouts need sanitized representative HTML and regression tests before claiming support.

### Allowed weekdays

`CONSULATE_WEEKDAYS` and `ASC_WEEKDAYS` accept English three-letter weekday names separated by commas. Case and surrounding spaces are ignored. Unset, empty, or `all` means unrestricted; invalid names, empty list items, and mixing `all` with a list stop the bot before login.

If `ASC_WEEKDAYS` is restricted, `ASC_FACILITY_ID` is required. The bot must not silently ignore an ASC weekday restriction because its facility was omitted.

The interview must satisfy both its weekday restriction and all current/minimum/maximum/month-step-down boundaries. The interview weekday is rechecked before time lookups or a booking POST.

For ASC, the bot skips disallowed dates without requesting their time slots and tries the remaining allowed dates in the order returned by the site. If the first allowed date has no times, it tries the next allowed date. If none has a time, nothing is submitted.

Weekdays refer to the calendar dates returned by the site, computed in UTC so a host timezone cannot turn a Monday into Sunday. This is separate from maximum-date expiration, which uses the computer's local calendar day.

## Rate Limiting (Soft Ban)

The site has no published rate limit, but too many requests or logins in a short time get the account temporarily throttled ("soft ban"):

- **Symptom:** the date list comes back empty (`no dates available`) even though dates existed minutes before. In the browser, the reschedule page shows a red message saying there are no appointments at the selected location *or the system is busy* (in Portuguese: "Não há agendamentos disponíveis no local selecionado ou o sistema está ocupado"). The account itself is not locked, and you can still log in.
- **Cause:** every run of the bot (including `--dry-run`) and every debugging script logs in again, and manual page refreshes also count. In our case, about 8 logins within 10 minutes (several dry runs and debugging scripts) triggered it right away. Polling alone also adds up: community reports mention empty lists after ~48 requests, or after ~3 hours of polling every 60 seconds.
- **Duration:** there is no official policy. Community reports consistently mention **about 5 hours**. Some tools simply sleep 5 hours when the list is empty, others retry after 1 hour.
- **Automatic recovery:** once at least three empty interview-date responses span at least five minutes, the bot pauses for one hour, then logs in again and starts a fresh count. Three rapid empty responses do not trigger the pause. A nonempty response resets both the streak and its time window even if its dates fail your filters. Empty lists can also mean genuine unavailability; this is a conservative polling policy, not proof of a ban or a guarantee of recovery.
- **During the pause:** no availability polling, booking, or login occurs until the full hour elapses. Restarting creates a fresh session without accumulating recursive command promises, and preserves the current booking, effective date ceiling, and POST backoff. Empty ASC availability does not count toward the interview-date streak.
- **Session failures:** short session/authentication retries preserve the empty-list count and starting time. Repeated failures wait 30, 60, 120, 240, then at most 300 seconds before retrying. The delay resets after a successful availability read, not merely after login. Socket errors still trigger the existing one-hour cooldown. A completed one-hour pause clears the old empty history.
- **What to do:** stop the bot (Ctrl+C), do not keep refreshing the site, open the reschedule page once after a few hours, and restart the bot only when dates show up again. Polling through the ban returns nothing and may extend it.
- **Prevention:** do not run several dry runs, restarts or debugging scripts back to back; test once and leave it running. Prefer a longer `REFRESH_DELAY`: a steady, slower poll over the whole day catches more cancellations than a fast burst followed by hours of soft ban.

Sources (community reports, not official): [gist comments on ban length and intervals](https://gist.github.com/Svision/04202d93fb32d14f00ac746879820722), [uxDaniel/visa_rescheduler#76](https://github.com/uxDaniel/visa_rescheduler/issues/76), [zangjiucheng/us_visa_scheduler](https://github.com/zangjiucheng/us_visa_scheduler).

### Automatic request controls

No manual pacing configuration is required. The defaults are one monitoring cycle every **60 seconds** and **1,500 HTTP attempts per rolling 24 hours**. These are local operating policies, not official website limits or a guarantee against blocking. Existing intervals below 60 seconds are raised to 60 seconds and logged, preserving the policy already on main.

An optional range such as `REFRESH_DELAY=60-90` chooses a new gap each monitoring cycle. It does not insert random delays between booking and confirmation steps.

The allowance counts actual HTTP attempts, including login, redirects, failures, booking, and verification. When it is exhausted before submission, the bot prints when monitoring can resume and re-establishes the session before preparing new work. It does not replay a prepared booking form after a long allowance wait.

Once a booking POST has started, its result and required consulate/ASC confirmation are completed without an allowance pause. Logout also remains permitted. These safety requests are counted and can exceed the nominal allowance; the bot logs the overrun and does not start new monitoring/booking work until allowance is available. A booking redirect that would repeat its POST is treated as an uncertain outcome, not resubmitted.

Request timestamps are saved in `.request-budget.json` in the checkout, without email, credentials, cookies, or appointment details. The allowance survives manual and automatic restarts. The timestamp-array format from earlier versions is validated and migrated without resetting recorded usage. It is not shared across other checkouts or machines, and it is not an account-wide or IP-wide quota.

Only one bot process may own `.bot-run.lock` in a checkout. The bot also reserves `.request-budget.json.lock` with its PID so earlier versions cannot spend the same allowance concurrently. A second process exits before login. Corrupt/unwritable accounting is never silently reset. If accounting fails after submission, verification still completes, the run exits nonzero, and both locks are retained to block an unsafe restart.

To repair state, first confirm the old process has stopped. Restore a trustworthy ledger backup where available. If recorded usage cannot be recovered, leave the bot stopped for a full 24 hours after its last possible request before replacing the ledger; only then remove the stale locks. Do not delete an active lock or reset the ledger to bypass the allowance.

### Graceful stopping

Ctrl+C / normal termination, reaching the target, an expired search window, or reaching the confirmed-booking limit stops new work. Polling, recovery, and allowance waits are interruptible. A stop before POST prevents submission; after POST, the bot finishes verification first, then attempts sign-out once and checks that the account page redirects to sign-in.

Each website response/body read has a 60-second timeout. Logout plus its verification has a separate **60-second total deadline**. If the POST response fails or cannot be read, the bot still reads the actual required appointments without resubmitting. Only an exact consulate/ASC match confirms success; an unchanged, missing, or unreadable result after that ambiguity remains fatal. A confirmed booking keeps its success message even if cleanup later reports `Logout NOT confirmed`; incomplete logout or accounting returns a nonzero exit status.

No fresh login is performed just to log out. Forced termination (for example Task Manager force-stop or SIGKILL) cannot guarantee cleanup and may leave a stale lock. Native signal delivery depends on the platform; the dashboard/background stop-file command is not part of this CLI change.

## How It Behaves

The bot will:
1. **Log in** to your account using provided credentials
2. **Check** each configured facility in a random order, with an interruptible 5-12 second gap between facilities, subject to the rolling request allowance
3. **Compare** found dates against your constraints:
   - Must be earlier than current date (`-c`)
   - Must be after minimum date (`-m`) if specified
   - Must be before maximum date (`--max` / `MAX_DATE`) if specified
   - Must fall on an allowed interview weekday (`CONSULATE_WEEKDAYS`) if specified
   - Will exit successfully if target date (`-t`) is reached
4. **Find a bookable slot**, trying up to three interview dates per check, earliest first. When an interview has no time or no ASC slot is available for a configured ASC facility, try the next date. ASC lookups remain scoped to the selected interview slot and its allowed weekdays. Stop after any booking submission or safety refusal; a check must never submit twice.
5. **Book** the appointment the same way the site does: confirm the scheduling limit warning, select every applicant of a group schedule, then submit
6. **Continue** monitoring until the target/confirmed-booking limit is reached or the run is stopped, then verify logout where a session is known

### Interview-date fallback

The bot considers up to three distinct valid interview dates per check, earliest first. It tries the next date only when the current date has no interview time or no ASC slot is available for the configured `ASC_FACILITY_ID`. An unset ASC facility retains the consulate-only flow; configuration absence is not an unavailable ASC slot. A safety refusal, unavailable booking form, or any submission ends that check; a scan never submits more than once. An uncertain submission still stops the bot rather than trying another date.

An unavailable date is cached for five minutes before its time/ASC lookups are repeated. The cache survives re-login and errors midway through a scan. Date and weekday safety checks still run before consulting the cache. This cooldown is distinct from the global five-minute POST backoff after a proven unchanged rejection.

The three-date budget limits candidate probes, not total HTTP requests: ASC search may need several allowed-day lookups. This is a conservative request bound, not an officially verified safe rate. During a candidate's cooldown the bot does not probe its time/ASC availability, so a newly opened slot on that date may wait up to five minutes to be noticed.

### Several consulates

Set `FACILITY_ID` to several IDs, such as `89,92,94`, to watch more than one consulate. Each check asks the consulates for dates one after another, in a new random order each time and a few seconds apart, and stops at the first consulate with dates in range so the booking isn't delayed; the others wait for the next check. A booked date can still be moved earlier by a later check. The same rules as for one consulate apply to the dates found: up to three candidates earliest first, and at most one booking submission per check. A round counts as an empty date list only when every consulate returned none, so a consulate that simply has no dates does not start the one-hour pause. Several consulates cannot be combined with `ASC_FACILITY_ID`, because an ASC facility belongs with one consulate; that configuration stops before signing in.

After a confirmed fallback booking, the current date, target check, and optional monthly step-down use the date actually booked. `--max` alone remains unchanged. The multi-date selection helper returns all valid dates; the existing single-date helper remains available for callers that only need the first.

## Output Examples

```
[2023-07-16T10:30:00.000Z] Initializing with current date 2023-08-15
[2023-07-16T10:30:00.000Z] Max date: 2023-07-31
[2023-07-16T10:30:00.000Z] Target date: 2023-07-01
[2023-07-16T10:30:01.000Z] Logging in
[2023-07-16T10:30:03.000Z] date 2023-09-01 is further than already booked (2023-08-15)
[2023-07-16T10:30:03.000Z] no good dates found after filtering
[2023-07-16T10:30:06.000Z] found 1 good dates: 2023-07-15, using earliest: 2023-07-15
[2023-07-16T10:30:06.000Z] booking 2023-07-15 09:00 + ASC 2023-07-10 08:30
[2023-07-16T10:30:07.000Z] group schedule, selecting applicants: 111, 222
[2023-07-16T10:30:08.000Z] booked 2023-07-15 09:00 + ASC 2023-07-10 08:30
[2023-07-16T10:30:08.000Z] Target date reached! Successfully booked appointment on 2023-07-15
```

## Live table in the terminal

Run the bot with its output going to `bot.log`, and watch it in a second terminal as a table — one row per round, one column per city:

```bash
node src/index.js -c 2027-03-01 -m 2026-11-20 >> bot.log 2>&1   # terminal 1: the bot
npm run watch                                                     # terminal 2: Ctrl-C quits the table, not the bot
```

```text
  TIME   │     CALGARY      │      OTTAWA      │     TORONTO      │ TOTAL │   NEXT
 14:31:07│ 2027-05-20 ×105  │      — none      │ 2027-06-25 ×33↑  │  138  │ 14:35:12
 14:35:24│ 2027-05-18 ×98↑  │      — none      │ 2027-06-25 ×31   │  129  │ 14:39:40
```

- Columns come from `FACILITY_ID`; ↑/↓ mark a city's earliest date moving earlier or later
- Sign-ins, backoffs and errors appear as coloured banners between rows
- A booking shows a big box and rings the terminal bell
- It replays recent history first, then follows new lines live. To watch another file: `npm run watch -- path/to/file.log`

## Safety Features

- ✅ **Read-only until booking** - Only books when better dates are found
- ✅ **Respects constraints** - Won't book outside your specified date range
- ✅ **Keeps your ASC appointment** - Never submits without an ASC slot when `ASC_FACILITY_ID` is set
- ✅ **Verified bookings** - Stops if the site does not confirm a booking, instead of retrying blindly
- ✅ **POST backoff** - Proven unchanged rejections wait at least five minutes before another booking submission
- ✅ **Graceful exit** - Stops automatically when target is reached
- ✅ **Rate-limit friendly** - A configurable wait between checks with a 60 s minimum, and a rolling 24 h request cap (`DAILY_REQUEST_CAP`) kept across restarts
- ✅ **Error recovery** - Backs off session failures and pauses for one hour after at least three empty date responses spanning five minutes
- ✅ **Secure credentials** - Uses environment variables for sensitive data

## Testing

```bash
npm test
```

The tests run offline against stubbed clients and HTTP fixtures, with unmocked requests blocked. Date/time boundary tests use controlled clocks and timezones; no real appointments or credentials are needed.

Operational tests cover confirmed limits, simulation exclusion, exact request accounting and redirect semantics, rolling-window persistence, corrupt/write-failed state, single-run ownership, interruptible waits, post-submission safety completion, logout confirmation/timeouts, and separate booking/cleanup exit results.

Fallback regressions cover multiple candidates, safety-stop outcomes, one POST per scan, the three-distinct-date budget, exact cache expiry, re-login preservation, and command-state updates after booking the second date.

The empty-list regressions run the real monitoring command with stubbed requests and controlled timers: they check both the count and five-minute window, all 3,600 seconds without requests, history across short retries, a fresh count after cooldown, exponential login backoff, and preserved booking constraints. A repeated-cooldown test counts command entries across twenty cooldowns instead of depending on Node's internal promise counts.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Run the checks in [CONTRIBUTING.md](CONTRIBUTING.md)
5. Submit a pull request

## License

This project is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE).

Commercial use is not permitted. You may use, modify, and distribute this
software for noncommercial purposes — personal use, research, education, and
use by nonprofit and government organizations. Selling it, offering it as a
paid service, or using it as part of a commercial offering requires a separate
license. Contact the copyright holder to discuss commercial terms.

## Disclaimer

This bot is for educational purposes. Use responsibly and in accordance with the terms of service of the visa appointment system. The authors are not responsible for any misuse or consequences.
