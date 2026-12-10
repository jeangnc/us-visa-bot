import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const workflow = readFileSync(new URL('../.github/workflows/CI.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pullRequests = [
  { number: 17, draft: false, user: { login: 'contributor' }, head: { repo: { full_name: 'example/visa-bot' } } },
  { number: 17, draft: false, user: { login: 'dependabot[bot]' }, head: { repo: { full_name: 'example/visa-bot' } } },
  { number: 17, draft: false, user: { login: 'external' }, head: { repo: { full_name: 'external/visa-bot' } } }
];

function jobEligibility(pullRequest, results = {}) {
  const jobs = workflow.split(/^jobs:\n/m)[1];
  assert.ok(jobs, 'CI jobs must exist');
  const eligibility = new Map();
  for (const section of jobs.split(/(?=^ {2}[\w-]+:\n)/m).filter(section => section.trim())) {
    const name = section.match(/^ {2}([\w-]+):\n/)?.[1];
    const condition = section.match(/^ {4}if: (?:>-\n\s*)?\$\{\{([\s\S]*?)\}\}/m)?.[1];
    assert.ok(condition, `Job ${name} must explicitly skip Draft PRs`);
    // Structural approximation only; this does not emulate GitHub equality or approval policies.
    eligibility.set(name, runInNewContext(condition, {
      github: { event: { pull_request: pullRequest } },
      needs: {
        checks: { result: results.checks ?? 'success' },
        dependencies: { result: results.dependencies ?? 'success' }
      },
      always: () => true
    }, { timeout: 100 }));
  }
  return eligibility;
}

function concurrencyGroup(pullRequest) {
  const group = workflow.match(/^concurrency:\n {2}group: (.*?)\n {2}cancel-in-progress:/ms)?.[1];
  assert.ok(group, 'A workflow concurrency group must exist');
  return group.replace(/^>-\n/, '').replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression) =>
    String(runInNewContext(expression, {
      github: { workflow: 'CI', event_name: 'pull_request', event: { pull_request: pullRequest }, run_id: 123 }
    }, { timeout: 100 }))
  ).trim();
}

test('PR events automatically request CI on opening, new commits, reopening, and leaving Draft', () => {
  assert.match(workflow, /^on:\n {2}pull_request:\n/m);
  const actions = workflow.match(/^ {4}types: \[([^\]]+)\]/m)?.[1].split(',').map(action => action.trim());
  for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
    assert.ok(actions?.includes(action), `${action} must request CI without a manual dispatch`);
  }
});

test('workflow structure (JavaScript approximation): all non-Draft PRs can run every CI job', () => {
  for (const pr of pullRequests) {
    const eligibility = jobEligibility(pr);
    for (const name of ['checks', 'dependencies', 'ci']) {
      assert.equal(eligibility.get(name), true, `${name} must run for ${pr.user.login}`);
    }
    assert.ok([...eligibility.values()].every(Boolean));
  }
});

test('workflow structure (JavaScript approximation): Draft PRs cannot allocate CI jobs', () => {
  for (const pr of pullRequests) {
    assert.ok([...jobEligibility({ ...pr, draft: true }).values()].every(eligible => eligible === false));
  }
});

test('workflow structure (JavaScript approximation): moving to Draft cancels the existing PR run only', () => {
  const actions = workflow.match(/^ {4}types: \[([^\]]+)\]/m)?.[1].split(',').map(action => action.trim());
  assert.ok(actions?.includes('converted_to_draft'), 'Moving to Draft must trigger cancellation');
  assert.match(workflow, /^ {2}cancel-in-progress: true$/m);
  for (const pr of pullRequests) {
    assert.equal(concurrencyGroup(pr), concurrencyGroup({ ...pr, draft: true }));
    assert.notEqual(concurrencyGroup(pr), concurrencyGroup({ ...pr, number: 18 }));
  }
});

test('workflow structure (JavaScript approximation): the final check runs after failed or skipped validation', () => {
  for (const result of ['failure', 'cancelled', 'skipped']) {
    for (const job of ['checks', 'dependencies']) {
      assert.equal(jobEligibility(pullRequests[0], { [job]: result }).get('ci'), true);
    }
  }
});
