# Repository instructions

Before editing or reviewing date selection, booking, confirmation, or retry behavior, read [the booking business rules and review checklist](CONTRIBUTING.md#booking-business-rules-and-review-checklist).

- Treat those rules as required behavior and check each affected invariant during review.
- For stacked PRs, identify the reviewed base/head commits and distinguish already-merged fixes from the new feature diff before proposing changes.
- Reproduce a reported bug with an offline test before changing production code. Preserve the test after the fix.
- Reuse the existing Node test runner, HTTP fixtures, and network-blocking setup. Never use real credentials, account pages, or appointment submissions to validate code.
- A passing synthetic fixture is not proof of live website or cross-country compatibility. State evidence limits explicitly.
- Do not silently couple `--max` to monthly step-down, relax an unreadable outcome into success, or remove POST backoff.
- Weekday restrictions are additional boundaries, never replacements for current/min/max or monthly improvement. Keep interview and ASC settings independent and calculate weekdays from the site's calendar date, not the host timezone.
- Skip forbidden ASC dates without time requests, but keep trying later allowed ASC dates when the first has no times. Never resolve a merge by restoring the old first-date-only search or dropping #56's confirmation/backoff guards.
- Restricted ASC weekdays require `ASC_FACILITY_ID`; invalid or silently ignored restrictions must fail before login.
- Verify the actual consulate date/time and configured ASC date/time together, including the pre-POST readability guard. Reject failed HTTP responses and missing, malformed, conflicting, or mismatched required slots; do not turn a date-only match into paired success.
- For cooldown/re-login changes, test the real command loop with controlled timers: require both three empty interview responses and a five-minute window, no requests throughout the full hour, a fresh count after cooldown, and preserved booking constraints/history across short retries. Filtered dates and ASC-only unavailability must not trigger the empty-interview policy.
- Keep repeated session recovery bounded; do not replace the retry loop with recursively pending `botCommand` calls. State the difference between a conservative polling policy and evidence of a live rate limit.
- Session/authentication retries must back off from 30 seconds up to five minutes. Reset the delay only after successful availability, preserve the empty-list history across short retries, and retain fatal handling for uncertain POST outcomes.
- For interview fallback, only `unavailable` permits the next candidate. Safety refusals and any submission must stop the scan, with at most one POST and three distinct candidate dates. Verify the command uses the actually booked date and carries unavailable-date cooldowns across re-login/errors without bypassing guards.
- Operational limits must count real confirmations, not dry runs, and survive automatic recovery. Count every HTTP attempt/redirect at the transport; never reset corrupt accounting or skip post-submission verification because the request allowance is exhausted.
- Stop before POST means no submission; stop after POST means finish paired verification before one bounded logout/check. Preserve confirmed booking success independently from cleanup failure, which exits nonzero. Retain the checkout lock when post-submission accounting is incomplete.
- Run the affected tests and `npm run lint`. Report any pre-existing failures separately rather than weakening checks.
- CI runs automatically for every non-Draft PR targeting main, subject to GitHub's native fork-run approval policy. Drafts skip all jobs. Do not approve workflow runs, manually rerun CI, or change a PR's approval state as part of a code fix unless explicitly requested.
