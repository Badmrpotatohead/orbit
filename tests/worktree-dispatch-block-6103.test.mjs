import test from 'node:test';
import assert from 'node:assert/strict';
import { markRetryablePoolDispatchBlock } from '../src/worktree-dispatch-block.js';

test('a failed pool prerequisite is visibly blocked but remains pending across retries', () => {
  const row = { id: 6103, status: 'pending', metadata: {} };
  const updateStatus = (id, status, error) => { assert.equal(id, row.id); row.status = status; row.error = error; };
  const mergeMetadata = (id, patch) => { assert.equal(id, row.id); Object.assign(row.metadata, patch); };
  markRetryablePoolDispatchBlock({ row, detail: 'native ABI mismatch 137 != 130', consecutiveFailures: 1, updateStatus, mergeMetadata });
  markRetryablePoolDispatchBlock({ row, detail: 'native ABI mismatch 137 != 130', consecutiveFailures: 2, updateStatus, mergeMetadata });
  assert.equal(row.status, 'pending');
  assert.match(row.error, /^Blocked:.*ABI mismatch/);
  assert.equal(row.metadata.isolationDispatchBlock.state, 'blocked');
  assert.equal(row.metadata.isolationDispatchBlock.consecutiveFailures, 2);
});
