# US Visa Bot 🤖

An automated bot that monitors and reschedules US visa interview appointments to get you an earlier date.

## Features

- 🔄 Continuously monitors available appointment slots
- 📅 Automatically books earlier dates when found  
- 🎯 Configurable target and minimum date constraints
- 🚨 Exits successfully when target date is reached
- 📊 Detailed logging with timestamps
- 🔐 Secure authentication with environment variables

## How It Works

The bot logs into your account on https://ais.usvisa-info.com/ and checks for available appointment dates every few seconds. When it finds a date earlier than your current booking (and within your specified constraints), it automatically reschedules your appointment.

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
REFRESH_DELAY=3
```

### Finding Your Configuration Values

| Variable | Description | How to Find |
|----------|-------------|-------------|
| `EMAIL` | Your login email | Your credentials for ais.usvisa-info.com |
| `PASSWORD` | Your login password | Your credentials for ais.usvisa-info.com |
| `COUNTRY_CODE` | Your country code | Found in URL: `https://ais.usvisa-info.com/en-{COUNTRY_CODE}/` <br>Examples: `br` (Brazil), `fr` (France), `de` (Germany) |
| `SCHEDULE_ID` | Your appointment schedule ID | Found in URL when rescheduling: <br>`https://ais.usvisa-info.com/en-{COUNTRY_CODE}/niv/schedule/{SCHEDULE_ID}/continue_actions` |
| `FACILITY_ID` | Your consulate facility ID | Found in network calls when selecting dates, or inspect the date selector dropdown <br>Example: Paris = `44` |
| `REFRESH_DELAY` | Seconds between checks | Optional, defaults to 3 seconds |

## Usage

Run the bot with your current appointment date:

```bash
node index.js -c <current_date> [-t <target_date>] [-m <min_date>]
```

### Command Line Arguments

| Flag | Long Form | Required | Description |
|------|-----------|----------|-------------|
| `-c` | `--current` | ✅ | Your current booked interview date (YYYY-MM-DD) |
| `-t` | `--target` | ❌ | Target date to stop at - exits successfully when reached |
| `-m` | `--min` | ❌ | Minimum acceptable date - skips dates before this |

### Examples

```bash
# Basic usage - reschedule to any earlier date
node index.js -c 2023-06-15

# With target date - stop when you get June 1st or earlier  
node index.js -c 2023-06-15 -t 2023-06-01

# With minimum date - only accept dates after May 1st
node index.js -c 2023-06-15 -m 2023-05-01

# With both constraints - only book between May 1st and June 1st
node index.js -c 2023-06-15 -t 2023-06-01 -m 2023-05-01

# Get help
node index.js --help
```

## How It Behaves

The bot will:
1. **Log in** to your account using provided credentials
2. **Check** for available dates every few seconds
3. **Compare** found dates against your constraints:
   - Must be earlier than current date (`-c`)
   - Must be after minimum date (`-m`) if specified
   - Will exit successfully if target date (`-t`) is reached
4. **Book** the appointment automatically if conditions are met
5. **Continue** monitoring until target is reached or manually stopped

## Output Examples

```
[2023-07-16T10:30:00.000Z] Initializing with current date 2023-08-15
[2023-07-16T10:30:00.000Z] Target date: 2023-07-01
[2023-07-16T10:30:00.000Z] Minimum date: 2023-06-01
[2023-07-16T10:30:01.000Z] Logging in
[2023-07-16T10:30:03.000Z] nearest date is further than already booked (2023-08-15 vs 2023-09-01)
[2023-07-16T10:30:06.000Z] booked time at 2023-07-15 09:00
[2023-07-16T10:30:06.000Z] Target date reached! Successfully booked appointment on 2023-07-15
```

## Safety Features

- ✅ **Read-only until booking** - Only books when better dates are found
- ✅ **Respects constraints** - Won't book outside your specified date range
- ✅ **Graceful exit** - Stops automatically when target is reached
- ✅ **Error recovery** - Automatically retries on network errors
- ✅ **Secure credentials** - Uses environment variables for sensitive data

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Run the checks below
5. Submit a pull request

### Automated checks

[CI](.github/workflows/CI.yml) runs **only after manual authorization** by
someone with write, maintain, or admin access. Pushes, PR updates, leaving Draft,
and Dependabot updates do not start CI. There are no scheduled runs.

To authorize a run:

1. Make sure the PR is open, targets the default branch, and is **not Draft**.
2. Open **Actions > CI > Run workflow** and leave the default branch selected.
3. Enter the PR number and click **Run workflow**.

A short authorization job rejects Draft/closed PRs, invalid PR numbers,
unauthorized users, and dispatches from a non-default branch before starting
tests or auditing. It pins the current PR head SHA, so tests cannot silently
switch to newer commits. The authorized run checks Node.js 22, 24, and 26 on
Linux, plus Node.js 24 on Windows.

The **CI / authorized checks** commit status stays pending until every check
succeeds. The publisher rechecks the PR before reporting success: if it becomes
Draft, closes, changes target, or receives a new commit during CI, the original
run cannot approve it. Moving a running PR to Draft does not immediately cancel
already-started jobs; cancel the run in Actions to stop consuming minutes.
New commits require a new manual authorization. Another manual run for the same
PR cancels an older active run.

Run the same checks locally:

```bash
npm ci --ignore-scripts
npm run lint
npm run test:ci
npm audit --package-lock-only --audit-level=high
```

- ESLint rejects JavaScript errors and warnings.
- Regression tests cover date boundaries and earliest-date selection, dry-run
  safety, missing time slots, booking request fields, session/CSRF handling,
  API/network errors, and CLI/configuration checks. Coverage is printed in the
  test output; it is not a completeness guarantee or a minimum-coverage gate.
- HTTP requests in the test runner are mocked, and unmocked connections are
  blocked. CLI subprocess checks use help or invalid configuration and do not
  start the bot. Tests require no credentials and never book real appointments.
- The dependency audit checks the lockfile without installing packages. It fails
  on known high/critical vulnerabilities, including development dependencies.
  Registry failures also fail the check. Without scheduled runs, newly published
  advisories are not checked until someone authorizes another run.
- [Dependabot](.github/dependabot.yml) proposes weekly npm and pinned GitHub
  Actions updates, but does not automatically run CI. Tests and auditing have
  read-only repository permissions. Only the trusted authorization/publisher
  jobs can write commit statuses; they never execute PR code. Actions are
  commit-pinned and dependency installation disables lifecycle scripts. PR
  jobs do not share the default branch's npm cache.

**Repository administrator setup:** GitHub requires the workflow to exist on the
default branch before manual dispatch is available. Review and validate the
initial workflow PR locally; after it is merged, authorize the first run on an
open, non-Draft PR. Then add a branch ruleset/protection rule requiring pull
requests and the **CI / authorized checks** commit status before merging. Do not
substitute a skipped workflow job for this status. Require an up-to-date branch,
require review, and restrict bypasses. This manual workflow does not validate
merge-queue commits. Adding a workflow alone does not prevent direct pushes or
merges with failing/missing checks; these GitHub settings must be enabled
separately.

CI reduces regression risk, but it does not validate the live embassy website,
prove that a booking was accepted, or exercise the full long-running monitoring
and retry loop. Website/API changes, operational failures, and account-specific
requirements still need careful review. Never use real credentials or
appointment data in test fixtures, CI secrets, or logs.

## License

This project is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE).

Commercial use is not permitted. You may use, modify, and distribute this
software for noncommercial purposes — personal use, research, education, and
use by nonprofit and government organizations. Selling it, offering it as a
paid service, or using it as part of a commercial offering requires a separate
license. Contact the copyright holder to discuss commercial terms.

## Disclaimer

This bot is for educational purposes. Use responsibly and in accordance with the terms of service of the visa appointment system. The authors are not responsible for any misuse or consequences.
