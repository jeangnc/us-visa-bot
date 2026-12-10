# Contributing

## Booking business rules and review checklist

These are behavior requirements for contributors and human/AI reviewers, not optional refactoring preferences:

1. Validate real, zero-padded `YYYY-MM-DD` current, minimum, and maximum dates before login. `NaN` or JavaScript date normalization must never disable a boundary. A candidate is strictly before the current booking, at or after the minimum, and at or before the maximum.
2. `--max` / `MAX_DATE` is only a ceiling and stays unchanged after success. Monthly improvement is a separate `--month-step-down` opt-in, applied before the first booking and after each confirmed booking. Subtract a calendar month and clamp the day: March 1 -> February 1; March 31 -> February 28/29. The stricter explicit ceiling wins.
3. Expire the maximum after that date ends in the computer's local calendar, not UTC. Cover the UTC-3 evening and the following local midnight with a controlled clock.
4. Read the existing appointment before any booking POST. Missing confirmation markup must prevent submission, not be discovered after spending an attempt.
5. Confirm the selected consulate date/time and, when configured, the selected ASC date/time against the site's recognized appointment slots. A date-only or consulate-only match is not enough for a paired booking. Read both required existing slots before POST. A safe rejection requires both normalized appointment descriptions to remain unchanged plus either the same explicit remaining-attempt count or the recognized no-counter flow before and after submission.
6. Keep limited, unlimited/no-counter, and unreadable states distinct. Only a complete recognized appointment form without a remaining-attempt warning establishes the no-counter flow. Login pages, partial forms, malformed warnings, and unknown layouts remain unreadable.
7. After a proven unchanged rejection, enforce at least five minutes between booking POSTs. Availability may still be polled. Preserve this backoff and the effective date ceiling across retry/re-login restarts.
8. A failed POST or unreadable response is an uncertain outcome and must not trigger an automatic POST retry. Failure to save the diagnostic file is different: log it and continue verification. If verification is unreadable, stop.
9. Keep consulate and configured ASC appointments together. Missing ASC availability must not produce a partial submission; try the remaining returned ASC days before giving up.
10. Tests must be offline and contain no real account data. Synthetic HTML proves parser behavior, not live support in another country. Do not add a guessed fallback that interprets missing selectors as success.
11. Interview and ASC weekday restrictions are independent and optional. Compute the weekday from the site's `YYYY-MM-DD` calendar date in UTC, independently of the host timezone. Weekdays never relax other date boundaries or #56's booking safeguards. Recheck the interview weekday before time lookups/POST; skip forbidden ASC dates without time requests, and continue through later allowed dates when one has no times. Invalid weekday configuration must stop before login; restricted ASC weekdays without `ASC_FACILITY_ID` are invalid rather than silently ignored.
12. Count consecutive empty interview-date responses before applying date or weekday filters. Nonempty responses reset the count and its starting time even if every candidate is rejected; empty ASC availability does not increment it. Pause all network work for 3,600 seconds only when at least three empty responses span at least five minutes, then start a fresh authenticated session and count. Keep the count/time decision with `Bot.isLikelyRateLimited()`. Preserve the history across short session retries, clearing it only after nonempty availability or a completed one-hour cooldown. Repeated recovery must use a bounded command lifecycle, not recursive pending invocations, and preserve the current booking, effective maximum, and POST backoff.
13. Session/authentication failures must not produce immediate login bursts. Retry after 30 seconds and double consecutive failure delays up to five minutes. Reset the delay after a successful availability read, not merely a successful login. Socket failures retain the one-hour cooldown and uncertain booking submissions remain fatal. Verify timing and history preservation with offline controlled-clock regressions; count command entries rather than relying on a tolerance for Node's internal promise counts.
14. Interview fallback probes at most three distinct valid dates in returned earliest-first order. `bookAppointment` outcomes are `booked`, `unavailable`, or `stop`: only missing interview times or missing configured ASC availability permit fallback. Safety refusals, form failure, global POST backoff, and any submission end the scan. A scan may submit at most once; unknown outcomes must surface an error. Cache unavailable dates for five minutes, carry that cache across retry/re-login and midway-scan errors, and never let it bypass safety checks. Update current/target/month-step-down from the actual booked date; `--max` alone stays fixed. The candidate budget is not a guarantee of a total HTTP-request or safe live-rate limit.
15. Count only real confirmed bookings toward `STOP_AFTER_BOOKING` / `MAX_BOOKINGS`. Preserve the count across automatic session recovery; reset it only for a new manually started process. A dry-run `booked` outcome is not a real confirmation. The stricter configured limit wins.
16. Automatic defaults are 60 seconds between monitoring cycles and 1,500 actual HTTP attempts per rolling 24 hours. Preserve main's 60-second minimum: raise shorter polling settings to 60 and log the adjustment. Count failures and redirect hops at the transport, not estimated calls. Persist timestamp-only accounting atomically and reject corrupt/unwritable state. One process owns the checkout lock. Preserve the allowance across re-login/manual restarts; it is not a distributed account-wide quota.
17. Stop/budget exhaustion before POST must not submit or replay stale preparation. Once POST starts, complete its response and paired verification without budget waits, then stop new work. Logout also remains allowed and counted beyond the nominal cap. After a post-submission persistence error, report the failure, finish verification, exit nonzero, and retain a blocking lock until accounting is repaired.
18. All terminal booking paths must reach command cleanup without an automatic retry. Stop requests interrupt polling/backoff/budget waits, not submitted-booking verification. After ambiguous POST transport/body failure, still read the actual required slots without resubmitting: an exact paired match may confirm success, but an unchanged/missing/unreadable result stays fatal rather than qualifying for an automatic retry. Website responses/body reads time out after 60 seconds; logout and its same-origin sign-in-redirect check have one 60-second overall deadline. Missing cookies/HTTP errors/unexpected redirects cannot establish logout. Preserve a confirmed booking success message separately from logout failure; incomplete cleanup exits nonzero.

Every booking/date/retry change should preserve these invariants and add a focused regression for the specific failure being changed. For the owner-review cases, run:

```bash
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="owner review:" "test/*.test.js"
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="weekday review:|slot confirmation:" "test/*.test.js"
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="empty-list review:" "test/*.test.js"
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="candidate review:" "test/*.test.js"
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="operations|budget:|run control:" "test/*.test.js"
```

Also run the full relevant suites and lint before pushing. For new confirmation layouts, require sanitized representative HTML, a positive parsing test, and a missing-markup negative test. Never validate a change by making a real booking.

## Automated checks

[CI](.github/workflows/CI.yml) runs automatically for **every non-Draft PR targeting `main`**, including human, Dependabot, and fork PRs. Opening or reopening a PR, pushing commits, and marking it ready for review request CI automatically. No PR number or **Run workflow** action is required. There are no push or scheduled runs.

Draft PRs skip every job before allocating runners. Converting a running PR to Draft cancels the previous run for that PR and skips the new run's jobs. New commits cancel stale runs for the same PR without affecting other PRs. Skipped Draft workflow entries may still appear in Actions.

### Approving runs from external contributors

GitHub may put a fork PR's automatically requested run into **Awaiting approval**, depending on the repository's Actions settings. A maintainer with write access can review the workflow changes and select **Approve workflows to run** on the PR. This authorizes an existing run; it is different from manually dispatching a workflow or approving the PR for merge. See [GitHub's approval instructions](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/approve-runs-from-forks).

A repository administrator configures which external contributors require approval under **Settings > Actions > General > Fork pull request workflows from outside collaborators**. For a first-time-contributor gate, select **Require approval for first-time contributors**. This workflow does not change that repository setting, cannot guarantee its current value, and does not add a gate to every internal PR.

### Checks and merge protection

The workflow tests the PR merge commit on Node.js 22, 24, and 26 on Linux, plus Node.js 24 on Windows. This includes workflow/action changes proposed by the PR, unlike running only the trusted base workflow. GitHub does not start `pull_request` workflows while the PR has merge conflicts; resolve or rebase those conflicts first.

The final native GitHub check is still named **CI / authorized checks** for compatibility with existing protection rules; the name no longer means manual authorization. It succeeds only if every matrix check and the dependency audit succeeded. Failed, cancelled, or skipped validation jobs cannot produce a successful final check on a non-Draft PR. New commits request new checks automatically.

Run the same checks locally:

```bash
npm ci --ignore-scripts
npm run lint
npm run test:ci
npm audit --package-lock-only --audit-level=high
```

- ESLint rejects JavaScript errors and warnings.
- Regression tests cover date boundaries and earliest-date selection, dry-run safety, missing time slots, booking request fields, session/CSRF handling, API/network errors, and CLI/configuration checks. Coverage is printed in the test output; it is not a completeness guarantee or a minimum-coverage gate.
- HTTP requests in the test runner are mocked, and unmocked connections are blocked. CLI subprocess checks use help, invalid configuration, or stubbed clients with unmocked connections blocked. Tests require no credentials and never book real appointments.
- The dependency audit checks the lockfile without installing packages. It fails on known high/critical vulnerabilities, including development dependencies. Registry failures also fail the check. Without scheduled runs, newly published advisories are checked on the next automatic or manually authorized run.
- [Dependabot](.github/dependabot.yml) proposes weekly npm and pinned GitHub Actions updates. They use the same automatic non-Draft checks as human PRs. Actions are commit-pinned and package-manager caching is disabled.

### Execution and cache safety

`npm ci --ignore-scripts` blocks installation lifecycle hooks only. Lint and test commands still execute PR scripts and updated packages. All jobs use a read-only repository token, pass no repository secrets to PR code, and disable persisted checkout credentials. Native checks remove the need for a privileged status-publisher job, a personal token, or `pull_request_target`. Keep runners isolated and ephemeral. Caching remains disabled; do not introduce shared trusted caches or secrets into PR execution.

**Repository administrator setup:** Configure a branch ruleset/protection rule requiring pull requests and the native **CI / authorized checks** check before merging. If the existing rule pins a status source, verify it accepts the GitHub Actions check after this migration. Require an up-to-date branch, require review, and restrict bypasses. Draft PRs cannot merge; marking them ready requests a fresh run. This workflow does not validate merge-queue commits. Adding a workflow alone does not prevent direct pushes or merges with failing/missing checks; these GitHub settings must be enabled separately.

CI reduces regression risk, but it does not validate the live embassy website, prove that a booking was accepted, or exercise the full long-running monitoring and retry loop. Website/API changes, operational failures, and account-specific requirements still need careful review. Never use real credentials or appointment data in test fixtures, CI secrets, or logs.
