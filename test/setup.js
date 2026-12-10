import assert from 'node:assert/strict';
import { afterEach } from 'node:test';
import nock from 'nock';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Bots started by the tests, here and in child processes, count requests in a throwaway file
const budgetDir = mkdtempSync(join(tmpdir(), 'visa-budget-'));
process.env.REQUEST_BUDGET_FILE = join(budgetDir, 'request-budget.json');
process.on('exit', () => rmSync(budgetDir, { recursive: true, force: true }));

nock.disableNetConnect();

afterEach(() => {
  const pendingRequests = nock.pendingMocks();
  nock.abortPendingRequests();
  nock.cleanAll();
  assert.deepEqual(pendingRequests, [], 'All expected HTTP requests must be made');
});
