// #5443b — manual verdicts vs the phantom-completion guard.
//
// Live failure (2026-07-18, q9577 / BLC #994): the operator's "Move to Shipped"
// was refused by canWriteCompletedStatus because the row carried no persisted
// run evidence (the very defect being repaired), the refusal was swallowed by
// the resolve-shipped route, and the dashboard reported success while the row
// stayed failed. These tests pin the corrected contract:
//   - manual rank passes the guard on any row that genuinely started
//   - never-started rows stay refused even for manual (phantom protection)
//   - machine sources without commit evidence stay refused
import test from 'node:test';
import assert from 'node:assert/strict';
import { canWriteCompletedStatus } from '../src/queue.js';

const startedRowNoEvidence = {
  started_at: '2026-07-18 04:48:22',
  reported_commit_hash: null,
  expected_outcome: 'commit',
};

test('#994 replay: manual source passes the guard on a started row with no persisted evidence', () => {
  assert.equal(canWriteCompletedStatus(startedRowNoEvidence, { source: 'manual' }), true);
});

test('manualOverride evidence flag alone also passes on a started row', () => {
  assert.equal(
    canWriteCompletedStatus(startedRowNoEvidence, {
      evidence: { writer: 'manual-resolve-shipped', manualOverride: true },
    }),
    true,
  );
});

test('manualOverride carried in terminalReason evidence passes on a started row', () => {
  assert.equal(
    canWriteCompletedStatus(startedRowNoEvidence, {
      terminalReason: { state: 'SHIPPED', evidence: { manualOverride: true } },
    }),
    true,
  );
});

test('phantom protection intact: never-started row is refused even for manual', () => {
  assert.equal(
    canWriteCompletedStatus({ started_at: null, reported_commit_hash: null }, { source: 'manual' }),
    false,
  );
});

test('machine source with no commit evidence is still refused on a started row', () => {
  assert.equal(canWriteCompletedStatus(startedRowNoEvidence, { source: 'agent_report' }), false);
});

test('machine source with commit evidence still passes (pre-existing contract)', () => {
  assert.equal(
    canWriteCompletedStatus(startedRowNoEvidence, {
      source: 'agent_report',
      evidence: { reportedCommit: '641ddacf' },
    }),
    true,
  );
});

test('q9597 replay: agent_report evidence under the `commit` key passes the guard', () => {
  // The shared apply routine passes { agentReport, commit } — the guard only
  // accepted `reportedCommit`, refusing three evidence-complete verdicts on
  // 2026-07-18. Both keys must be accepted.
  assert.equal(
    canWriteCompletedStatus(startedRowNoEvidence, {
      source: 'agent_report',
      evidence: { commit: '4c485f8e' },
    }),
    true,
  );
});
