# Contributing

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
