const statusContext = 'CI / authorized checks';

function pullNumber(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error('Provide a positive integer pull request number.');
  }
  return number;
}

function statusRequest(context, sha, state, description) {
  return {
    ...context.repo,
    sha,
    state,
    context: statusContext,
    description,
    target_url: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`
  };
}

export async function authorizeCi({ github, context, actor, pullRequestNumber }) {
  const defaultBranch = context.payload.repository.default_branch;
  if (context.eventName !== 'workflow_dispatch' || context.ref !== `refs/heads/${defaultBranch}`) {
    throw new Error('Run CI manually from the repository default branch.');
  }

  const number = pullNumber(pullRequestNumber);
  const { data: collaborator } = await github.rest.repos.getCollaboratorPermissionLevel({
    ...context.repo,
    username: actor
  });
  if (!['write', 'maintain', 'admin'].includes(collaborator.permission)) {
    throw new Error('CI authorization requires repository write permission.');
  }

  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  if (pr.state !== 'open' || pr.draft) {
    throw new Error('CI cannot run for a closed or Draft pull request.');
  }
  if (pr.base.ref !== defaultBranch) {
    throw new Error('The pull request must target the repository default branch.');
  }

  const sha = pr.head.sha;
  await github.rest.repos.createCommitStatus(statusRequest(
    context, sha, 'pending', 'Authorized; waiting for all CI checks.'
  ));
  return { number, sha };
}

export async function completeCi({ github, context, pullRequestNumber, headSha, results }) {
  const number = pullNumber(pullRequestNumber);
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  let description = 'All authorized CI checks passed.';
  let state = 'success';

  if (pr.state !== 'open' || pr.draft) {
    state = 'failure';
    description = 'PR is closed or Draft; CI approval is invalid.';
  } else if (pr.head.sha !== headSha || pr.base.ref !== context.payload.repository.default_branch) {
    state = 'failure';
    description = 'PR changed; authorize a new CI run.';
  } else if (results.checks !== 'success' || results.dependencies !== 'success') {
    state = 'failure';
    description = 'One or more authorized CI jobs did not succeed.';
  }

  await github.rest.repos.createCommitStatus(statusRequest(context, headSha, state, description));
  if (state !== 'success') {
    throw new Error(description);
  }
}
