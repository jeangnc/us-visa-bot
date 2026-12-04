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

Every booking/date/retry change should preserve these invariants and add a focused regression for the specific failure being changed. For the owner-review cases, run:

```bash
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="owner review:" "test/*.test.js"
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="weekday review:|slot confirmation:" "test/*.test.js"
node --import ./test/setup.js --test --test-timeout=30000 --test-name-pattern="empty-list review:" "test/*.test.js"
```

Also run the full relevant suites and lint before pushing. For new confirmation layouts, require sanitized representative HTML, a positive parsing test, and a missing-markup negative test. Never validate a change by making a real booking.

## Automated checks

[CI](.github/workflows/CI.yml) runs **only after manual authorization** by someone with write, maintain, or admin access. Pushes, PR updates, leaving Draft, and Dependabot updates do not start CI. There are no scheduled runs.

To authorize a run:

1. Make sure the PR is open, targets the default branch, and is **not Draft**.
2. Open **Actions > CI > Run workflow** and leave the default branch selected.
3. Enter the PR number and click **Run workflow**.

A short authorization job rejects Draft/closed PRs, invalid PR numbers, unauthorized users, and dispatches from a non-default branch before starting tests or auditing. It pins the current PR head SHA, so tests cannot silently switch to newer commits. The authorized run checks Node.js 22, 24, and 26 on Linux, plus Node.js 24 on Windows.

The **CI / authorized checks** commit status stays pending until every check succeeds. The publisher rechecks the PR before reporting success: if it becomes Draft, closes, changes target, or receives a new commit during CI, the original run cannot approve it. Moving a running PR to Draft does not immediately cancel already-started jobs; cancel the run in Actions to stop consuming minutes. New commits require a new manual authorization. Another manual run for the same PR cancels an older active run.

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
- The dependency audit checks the lockfile without installing packages. It fails on known high/critical vulnerabilities, including development dependencies. Registry failures also fail the check. Without scheduled runs, newly published advisories are not checked until someone authorizes another run.
- [Dependabot](.github/dependabot.yml) proposes weekly npm and pinned GitHub Actions updates, but does not automatically run CI. Tests and auditing have read-only repository permissions. Only the trusted authorization/publisher jobs can write commit statuses; they never execute PR code. Actions are commit-pinned and dependency installation disables lifecycle scripts. PR jobs do not share the default branch's npm cache.

**Repository administrator setup:** GitHub requires the workflow to exist on the default branch before manual dispatch is available. Review and validate the initial workflow PR locally; after it is merged, authorize the first run on an open, non-Draft PR. Then add a branch ruleset/protection rule requiring pull requests and the **CI / authorized checks** commit status before merging. Do not substitute a skipped workflow job for this status. Require an up-to-date branch, require review, and restrict bypasses. This manual workflow does not validate merge-queue commits. Adding a workflow alone does not prevent direct pushes or merges with failing/missing checks; these GitHub settings must be enabled separately.

CI reduces regression risk, but it does not validate the live embassy website, prove that a booking was accepted, or exercise the full long-running monitoring and retry loop. Website/API changes, operational failures, and account-specific requirements still need careful review. Never use real credentials or appointment data in test fixtures, CI secrets, or logs.
