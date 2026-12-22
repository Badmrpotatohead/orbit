import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveCoordinatorParentState } from '../src/coordinator-parent-state.js';

test('all required children succeed -> parent derives completed gate', () => {
  const state = deriveCoordinatorParentState([
    { id: 1, phase: 1, title: 'Phase 1 — Foundation', status: 'completed' },
    { id: 2, phase: 2, title: 'Phase 2 — UI', status: 'completed' },
  ]);
  assert.equal(state.status, 'pending_gate2');
  assert.equal(state.label, 'Completed');
});

test('first child fails before dispatch -> parent derives blocked, not completed', () => {
  const state = deriveCoordinatorParentState([
    { id: 1, phase: 0, title: 'Phase 0 — Architecture Mapping', status: 'failed' },
    { id: 2, phase: 1, title: 'Phase 1 — Implementation', status: 'pending' },
  ]);
  assert.equal(state.status, 'blocked_by_failed_subtask');
  assert.match(state.reason, /Phase 0 .*Architecture Mapping failed/);
});

test('one required child fails after dispatch -> parent derives blocked, not completed', () => {
  const state = deriveCoordinatorParentState([
    { id: 1, phase: 1, title: 'Phase 1 — Foundation', status: 'completed' },
    { id: 2, phase: 1, title: 'Phase 1 — Data Adapter', status: 'failed' },
    { id: 3, phase: 2, title: 'Phase 2 — Downstream', status: 'pending' },
  ]);
  assert.equal(state.status, 'blocked_by_failed_subtask');
  assert.equal(state.failedSubtaskId, 2);
  assert.equal(state.failedPhase, 1);
});

test('retry failed child succeeds -> downstream phases can continue', () => {
  const beforeRetry = deriveCoordinatorParentState([
    { id: 1, phase: 1, title: 'Phase 1 — Recoverable Step', status: 'failed' },
    { id: 2, phase: 2, title: 'Phase 2 — Follow-on Step', status: 'pending' },
  ]);
  assert.equal(beforeRetry.status, 'blocked_by_failed_subtask');

  const retryRunning = deriveCoordinatorParentState([
    { id: 1, phase: 1, title: 'Phase 1 — Recoverable Step', status: 'running' },
    { id: 2, phase: 2, title: 'Phase 2 — Follow-on Step', status: 'pending' },
  ]);
  assert.equal(retryRunning.status, 'running');

  const afterRetry = deriveCoordinatorParentState([
    { id: 1, phase: 1, title: 'Phase 1 — Recoverable Step', status: 'completed' },
    { id: 2, phase: 2, title: 'Phase 2 — Follow-on Step', status: 'pending' },
  ]);
  assert.equal(afterRetry.status, 'running');
  assert.equal(afterRetry.label, 'Waiting on subtask');

  const complete = deriveCoordinatorParentState([
    { id: 1, phase: 1, title: 'Phase 1 — Recoverable Step', status: 'completed' },
    { id: 2, phase: 2, title: 'Phase 2 — Follow-on Step', status: 'completed' },
  ]);
  assert.equal(complete.status, 'pending_gate2');
});

test('child failure reason uses phase title, not only queue id', () => {
  const state = deriveCoordinatorParentState([
    { id: 10, phase: 3, title: 'Phase 3 — Polish Cards', status: 'failed' },
  ]);
  assert.match(state.reason, /Phase 3 .*Polish Cards failed/);
  assert.doesNotMatch(state.reason, /q10/);
});

test('optional failed children do not block required completion', () => {
  const state = deriveCoordinatorParentState([
    { id: 1, phase: 1, title: 'Required', status: 'completed' },
    { id: 2, phase: 1, title: 'Optional experiment', status: 'failed', optional: true },
  ]);
  assert.equal(state.status, 'pending_gate2');
});
