# Repository instructions

Before editing or reviewing date selection, booking, confirmation, or retry behavior, read [the booking business rules and review checklist](CONTRIBUTING.md#booking-business-rules-and-review-checklist).

- Treat those rules as required behavior and check each affected invariant during review.
- Reproduce a reported bug with an offline test before changing production code. Preserve the test after the fix.
- Reuse the existing Node test runner, HTTP fixtures, and network-blocking setup. Never use real credentials, account pages, or appointment submissions to validate code.
- A passing synthetic fixture is not proof of live website or cross-country compatibility. State evidence limits explicitly.
- Do not silently couple `--max` to monthly step-down, relax an unreadable outcome into success, or remove POST backoff.
- Weekday restrictions are additional boundaries, never replacements for current/min/max or monthly improvement. Keep interview and ASC settings independent and calculate weekdays from the site's calendar date, not the host timezone.
- Skip forbidden ASC dates without time requests, but keep trying later allowed ASC dates when the first has no times. Never resolve a merge by restoring the old first-date-only search or dropping #56's confirmation/backoff guards.
- Run the affected tests and `npm run lint`. Report any pre-existing failures separately rather than weakening checks.
- CI requires manual authorization; do not dispatch it or change a PR's approval state as part of a code fix unless explicitly requested.
