import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { authorizeCi, completeCi } from '../.github/scripts/ci-policy.js';

function fixture() {
  const state = {
    actor: 'maintainer',
    pullRequestNumber: '17',
    headSha: 'a'.repeat(40),
    permission: 'write',
    context: {
      repo: { owner: 'example', repo: 'visa-bot' },
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/main',
      payload: { repository: { default_branch: 'main' } },
      serverUrl: 'https://github.com',
      runId: 123
    },
    pr: {
      state: 'open',
      draft: false,
      base: { ref: 'main' },
      head: { sha: 'a'.repeat(40) }
    },
    results: { checks: 'success', dependencies: 'success' }
  };
  state.github = {
    rest: {
      repos: {
        getCollaboratorPermissionLevel: mock.fn(async () => ({
          data: { permission: state.permission }
        })),
        createCommitStatus: mock.fn(async () => ({}))
      },
      pulls: { get: mock.fn(async () => ({ data: state.pr })) }
    }
  };
  return state;
}

test('manual authorization pins the PR head and marks only that commit pending', async () => {
  const state = fixture();

  assert.deepEqual(await authorizeCi(state), { number: 17, sha: state.headSha });
  assert.deepEqual(state.github.rest.repos.getCollaboratorPermissionLevel.mock.calls[0].arguments, [{
    owner: 'example', repo: 'visa-bot', username: 'maintainer'
  }]);
  const status = state.github.rest.repos.createCommitStatus.mock.calls[0].arguments[0];
  assert.equal(status.sha, state.headSha);
  assert.equal(status.state, 'pending');
  assert.equal(status.target_url, 'https://github.com/example/visa-bot/actions/runs/123');
});

for (const eventName of ['push', 'pull_request', 'schedule']) {
  test(`rejects automatic authorization from ${eventName}`, async () => {
    const state = fixture();
    state.context.eventName = eventName;

    await assert.rejects(authorizeCi(state), /manually.*default branch/);
    assert.equal(state.github.rest.pulls.get.mock.callCount(), 0);
    assert.equal(state.github.rest.repos.createCommitStatus.mock.callCount(), 0);
  });
}

test('rejects dispatch from a branch other than the trusted default branch', async () => {
  const state = fixture();
  state.context.ref = 'refs/heads/feature';

  await assert.rejects(authorizeCi(state), /default branch/);
  assert.equal(state.github.rest.pulls.get.mock.callCount(), 0);
});

test('rejects malformed pull request numbers before making GitHub requests', async () => {
  for (const pullRequestNumber of ['', '0', '-1', '1.5', 'not-a-number']) {
    const state = fixture();
    state.pullRequestNumber = pullRequestNumber;

    await assert.rejects(authorizeCi(state), /positive integer/);
    assert.equal(state.github.rest.repos.getCollaboratorPermissionLevel.mock.callCount(), 0);
  }
});

for (const permission of ['read', 'triage']) {
  test(`does not accept ${permission} permission as CI authorization`, async () => {
    const state = fixture();
    state.permission = permission;

    await assert.rejects(authorizeCi(state), /write permission/);
    assert.equal(state.github.rest.pulls.get.mock.callCount(), 0);
    assert.equal(state.github.rest.repos.createCommitStatus.mock.callCount(), 0);
  });
}

for (const change of [{ draft: true }, { state: 'closed' }, { base: { ref: 'release' } }]) {
  test(`does not authorize an ineligible PR: ${JSON.stringify(change)}`, async () => {
    const state = fixture();
    Object.assign(state.pr, change);

    await assert.rejects(authorizeCi(state), /Draft|default branch/);
    assert.equal(state.github.rest.repos.createCommitStatus.mock.callCount(), 0);
  });
}

test('authorization does not succeed when publishing the pending status fails', async () => {
  const state = fixture();
  state.github.rest.repos.createCommitStatus.mock.mockImplementation(async () => {
    throw new Error('GitHub status service unavailable');
  });

  await assert.rejects(authorizeCi(state), /status service unavailable/);
});

test('publishes success on the same authorized SHA only when all checks succeeded', async () => {
  const state = fixture();
  await authorizeCi(state);
  await completeCi(state);

  const statuses = state.github.rest.repos.createCommitStatus.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(statuses.map(status => status.state), ['pending', 'success']);
  assert.equal(statuses[0].sha, statuses[1].sha);
  assert.equal(statuses[0].context, statuses[1].context);
});

for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
  test(`does not publish success when a required job result is ${result}`, async () => {
    for (const job of ['checks', 'dependencies']) {
      const state = fixture();
      state.results[job] = result;

      await assert.rejects(completeCi(state), /did not succeed/);
      assert.equal(state.github.rest.repos.createCommitStatus.mock.calls[0].arguments[0].state, 'failure');
    }
  });
}

for (const change of [
  { draft: true },
  { state: 'closed' },
  { head: { sha: 'b'.repeat(40) } },
  { base: { ref: 'release' } }
]) {
  test(`invalidates the original commit when the PR changes during CI: ${JSON.stringify(change)}`, async () => {
    const state = fixture();
    Object.assign(state.pr, change);

    await assert.rejects(completeCi(state), /Draft|authorize a new CI run/);
    const status = state.github.rest.repos.createCommitStatus.mock.calls[0].arguments[0];
    assert.equal(status.state, 'failure');
    assert.equal(status.sha, state.headSha);
  });
}
