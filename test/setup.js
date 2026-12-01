import assert from 'node:assert/strict';
import { afterEach } from 'node:test';
import nock from 'nock';

nock.disableNetConnect();

afterEach(() => {
  const pendingRequests = nock.pendingMocks();
  nock.abortPendingRequests();
  nock.cleanAll();
  assert.deepEqual(pendingRequests, [], 'All expected HTTP requests must be made');
});
