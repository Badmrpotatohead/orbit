import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveDisplayedOutcome } from '../src/displayed-outcome.js';
import { resolveQueueFinalizationEvidence } from '../src/queue-finalization.js';
import { buildProjection, toViewEntry } from '../src/completion-projection.js';

const COMMIT = '4ba089d20cacd465dac9a22226cbebbfd655b6b9';
const FALLBACK_COMMIT = '8c437aa636a99fe5a2c927d46139332e7a98726b';
const FAILED_REASON = {
  state: 'FAILED',
  headline: 'Failed: post-commit console tail',
  evidence: { logTail: '[stdout] process exited after the commit landed' },
};

function liveShapedRow(overrides = {}) {
  return {
    id: 8919,
    project: 'imagestudio',
    root_queue_row_id: 8919,
    prompt_number: '437',
    status: 'completed',
    report_status: 'Shipped',
    commit_verified_hash: COMMIT,
    has_verified_owned_task_commit: 1,
    terminal_reason: JSON.stringify(FAILED_REASON),
    content: '[ImageStudio] Prompt #437 — Verified delivery',
    expected_outcome: 'commit',
    completed_at: '2026-07-12T16:10:53Z',
    ...overrides,
  };
}

test('#437 shape resolves to SHIPPED and retains FAILED as session diagnostics', () => {
  const resolved = resolveDisplayedOutcome({ row: liveShapedRow() });
  assert.equal(resolved.authoritativeShipped, true);
  assert.equal(resolved.state, 'SHIPPED');
  assert.equal(resolved.displayStatus, 'completed');
  assert.equal(resolved.terminalReason.headline, 'Shipped · 4ba089d2');
  assert.equal(resolved.terminalReason.sessionDiagnostics.state, 'FAILED');
  assert.match(resolved.terminalReason.sessionDiagnostics.evidence.logTail, /process exited/);
});
test('legacy shipped report resolves shipped while ownership only controls commit attribution', () => {
  const row = liveShapedRow({ has_verified_owned_task_commit: 0 });
  const unrelated = resolveDisplayedOutcome({
    row,
    ownership: {
      queue_row_id: 9999,
      root_queue_row_id: 9999,
      commit_hash: COMMIT,
      is_task_commit: 1,
    },
  });
  assert.equal(unrelated.authoritativeShipped, true);
  assert.equal(unrelated.state, 'SHIPPED');
  assert.equal(unrelated.verifiedOwnedTaskCommit, null);

  const lineageOwned = resolveDisplayedOutcome({
    row,
    ownership: {
      queue_row_id: 8920,
      root_queue_row_id: 8919,
      commit_hash: COMMIT,
      is_task_commit: 1,
    },
  });
  assert.equal(lineageOwned.authoritativeShipped, true);
});

test('genuine failure without a verified owned task commit stays failed', () => {
  const row = liveShapedRow({
    commit_verified_hash: null,
    has_verified_owned_task_commit: 0,
    report_status: null,
    status: 'failed',
  });
  const resolved = resolveDisplayedOutcome({ row });
  assert.equal(resolved.authoritativeShipped, false);
  assert.equal(resolved.state, 'FAILED');
  assert.equal(resolved.displayStatus, 'failed');
  assert.equal(resolved.headline, FAILED_REASON.headline);
});

test('#5217 primary card resolves a verified-owned shipped fallback from the same root lineage', () => {
  const primary = liveShapedRow({
    id: 9237,
    project: 'orbit',
    root_queue_row_id: 9237,
    status: 'partial',
    report_status: null,
    commit_verified_hash: null,
    has_verified_owned_task_commit: 0,
  });
  const fallback = {
    id: 9242,
    project: 'orbit',
    root_queue_row_id: 9237,
    parent_queue_row_id: 9237,
    is_fallback: 1,
    fallback_attempt: 1,
    status: 'completed',
    report_status: 'shipped',
    commit_verified_hash: FALLBACK_COMMIT,
    has_verified_owned_task_commit: 1,
    model: 'claude-opus-4-8',
  };

  const resolved = resolveDisplayedOutcome({ row: primary, lineageRows: [primary, fallback] });
  assert.equal(resolved.authoritativeShipped, true);
  assert.equal(resolved.displayStatus, 'completed');
  assert.equal(resolved.retryable, false);
  assert.equal(resolved.verifiedOwnedTaskCommit, FALLBACK_COMMIT);
  assert.equal(resolved.authoritativeQueueRowId, 9242);
  assert.equal(resolved.authoritativeModel, 'claude-opus-4-8');
  assert.equal(resolved.headline, 'Shipped · 8c437aa6');

  const finalization = resolveQueueFinalizationEvidence({
    row: primary,
    lineageRows: [primary, fallback],
    retryable: true,
  });
  assert.equal(finalization.displayStatus, 'completed');
  assert.equal(finalization.retryable, false);
});

test('#5217 legacy shipped fallback resolves shipped without fabricating ownership', () => {
  const primary = liveShapedRow({
    id: 9237,
    project: 'orbit',
    root_queue_row_id: 9237,
    status: 'partial',
    report_status: null,
    commit_verified_hash: null,
    has_verified_owned_task_commit: 0,
    terminal_reason: JSON.stringify({ state: 'PARTIAL', headline: 'Primary attempt failed' }),
  });
  const unownedFallback = {
    id: 9242,
    project: 'orbit',
    root_queue_row_id: 9237,
    fallback_attempt: 1,
    status: 'partial',
    report_status: 'shipped',
    commit_verified_hash: FALLBACK_COMMIT,
    has_verified_owned_task_commit: 0,
  };

  const resolved = resolveDisplayedOutcome({ row: primary, lineageRows: [primary, unownedFallback] });
  assert.equal(resolved.authoritativeShipped, true);
  assert.equal(resolved.displayStatus, 'completed');
  assert.equal(resolved.verifiedOwnedTaskCommit, null);
  assert.equal(resolved.retryable, false);

  const differentRoot = { ...unownedFallback, root_queue_row_id: 9999, has_verified_owned_task_commit: 1 };
  const crossLineage = resolveDisplayedOutcome({ row: primary, lineageRows: [differentRoot] });
  assert.equal(crossLineage.authoritativeShipped, false);
  assert.equal(crossLineage.retryable, true);
});

test('projection includes a verified-owned shipped row even when git slice omits its commit', () => {
  const entries = buildProjection({ commits: [], promptRows: [liveShapedRow()], slug: 'imagestudio' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'completed');
  assert.equal(entries[0].finalState, 'SHIPPED');
  assert.equal(entries[0].commit, COMMIT);
  assert.equal(entries[0].terminalReason.state, 'SHIPPED');
  assert.equal(entries[0].terminalReason.sessionDiagnostics.state, 'FAILED');

  const card = toViewEntry(entries[0]);
  assert.equal(card.status, '✅ Shipped');
  assert.equal(card.finalState, 'SHIPPED');
});

test('/recheck-shaped finalization supersedes stale failure idempotently', () => {
  const row = liveShapedRow();
  const first = resolveQueueFinalizationEvidence({
    row,
    status: row.status,
    terminalReason: FAILED_REASON,
    report: { status: 'Shipped', verifiedCommit: COMMIT },
    hasVerifiedOwnedTaskCommit: true,
    source: 'recheck',
  });
  const second = resolveQueueFinalizationEvidence({
    row: { ...row, terminal_reason: JSON.stringify(first.terminalReason) },
    status: first.status,
    terminalReason: first.terminalReason,
    report: { status: 'Shipped', verifiedCommit: COMMIT },
    hasVerifiedOwnedTaskCommit: true,
    source: 'recheck',
  });
  assert.equal(first.finalState, 'SHIPPED');
  assert.equal(second.finalState, 'SHIPPED');
  assert.deepEqual(second.terminalReason.sessionDiagnostics, FAILED_REASON);
  assert.equal(second.terminalReason.evidence.commit, COMMIT);
});
