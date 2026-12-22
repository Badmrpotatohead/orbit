import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateCompletionLifecycleRow } from '../src/completion-lifecycle-policy.js';

test('PROMPT #5864: lifecycle reconciliation does not reap a pre-registration launch claim', () => {
  const decision = evaluateCompletionLifecycleRow({
    id: 9,
    status: 'launching',
    launch_attempt_id: 'launch-attempt-fixture',
    launch_stage: 'marker_scan',
    launch_stage_deadline_at: '2026-07-25T12:10:00.000Z',
    owner_pid: null,
    owner_session_id: null,
    state_deadline_at: null,
    report_seen_at: null,
    commit_verified_hash: null,
  }, {
    ownerAlive: false,
    nowMs: Date.parse('2026-07-25T12:00:00.000Z'),
  });

  assert.equal(decision.action, 'wait');
  assert.equal(decision.launchAttemptActive, true);
  assert.equal(decision.deadlinePassed, false);
});

test('PROMPT #5864: lifecycle reconciliation still recovers launching rows with no launch owner', () => {
  const decision = evaluateCompletionLifecycleRow({
    id: 10,
    status: 'launching',
    launch_attempt_id: null,
    owner_pid: null,
    owner_session_id: null,
    state_deadline_at: null,
    report_seen_at: null,
    commit_verified_hash: null,
  }, {
    ownerAlive: false,
    nowMs: Date.parse('2026-07-25T12:00:00.000Z'),
  });

  assert.equal(decision.action, 'enter-finalizing');
  assert.equal(decision.deadlinePassed, true);
});
