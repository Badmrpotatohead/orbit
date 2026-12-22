import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAuditFixStatus } from '../src/audit-fix-status.js';

const owned = { has_verified_owned_task_commit: 1, report_status: 'shipped' };

test('diagnosis audits expose the source fix state through the shared outcome resolver', () => {
  assert.deepEqual(resolveAuditFixStatus({ id: 1, expected_outcome: 'commit', status: 'running' }), {
    kind: 'diagnosis', label: 'Phase 1 · diagnosis · fix in progress', status: 'in-progress', sourceQueueId: 1,
  });

  const shipped = resolveAuditFixStatus({ id: 2, expected_outcome: 'commit', status: 'completed', commit_verified_hash: '1234567890abcdef', ...owned });
  assert.equal(shipped.label, 'Phase 1 · fix shipped · 12345678');
  assert.equal(shipped.shortHash, '12345678');

  assert.equal(resolveAuditFixStatus({ id: 3, expected_outcome: 'file_write', status: 'failed' }).label, 'Phase 1 · fix NOT committed');

  const standalone = resolveAuditFixStatus({ id: 4, expected_outcome: 'none', status: 'completed' });
  assert.deepEqual(standalone, { kind: 'standalone', label: 'Audit', status: 'audit', sourceQueueId: null });
});

test('partial diagnosis fixes with a verified commit await live acceptance', () => {
  const status = resolveAuditFixStatus({ id: 5, expected_outcome: 'deploy', status: 'partial', commit_verified_hash: 'abcdef1234567890', has_verified_owned_task_commit: 1 });
  assert.equal(status.label, 'Phase 1 · fix committed · awaiting live acceptance');
  assert.equal(status.shortHash, 'abcdef12');
});
