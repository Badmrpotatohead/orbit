import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideAbandonedIntegration, summarizeSweep, isActionable, SWEEP_DECISIONS,
} from '../src/abandoned-integration-sweep.js';

const OWN = { runBranch: 'run/q10730', baselineCommit: 'a31f0206a', canonicalRef: 'refs/heads/master' };
const CLEAN = { exists: true, unintegratedCommits: ['8265ff32c'], conflicts: false };
const decide = (row, ownership = OWN, branchFacts = CLEAN) =>
  decideAbandonedIntegration({ row, ownership, branchFacts });

test('the measured #6507 case integrates: terminal, commit on branch, never integrated', () => {
  const r = decide({ status: 'partial', run_commit_hash: '8265ff32c', integrated_commit_hash: null });
  assert.equal(r.decision, SWEEP_DECISIONS.INTEGRATE);
  assert.deepEqual(r.commits, ['8265ff32c']);
  assert.ok(isActionable(r.decision));
});

test('a failed row with work on its branch integrates too — the label is the bug, not the filter', () => {
  // #1165 read 'failed' and held real work. Filtering on 'partial' alone would
  // have skipped it, so status is used ONLY to prove the run is over.
  assert.equal(decide({ status: 'failed', integrated_commit_hash: null }).decision, SWEEP_DECISIONS.INTEGRATE);
});

for (const status of ['running', 'launching', 'awaiting_input', 'needs_input', 'cancel_requested', 'pending', 'pending_approval', 'waiting']) {
  test(`never touches a live row: ${status}`, () => {
    const r = decide({ status, integrated_commit_hash: null });
    assert.equal(r.decision, SWEEP_DECISIONS.SKIP_ACTIVE);
    assert.equal(isActionable(r.decision), false);
  });
}

for (const status of ['cancelled', 'superseded']) {
  test(`never resurrects a deliberate stop: ${status}`, () => {
    assert.equal(decide({ status, integrated_commit_hash: null }).decision, SWEEP_DECISIONS.SKIP_DELIBERATE);
  });
}

test("'cleared_error' is a deliberate stop — clearing is hygiene, not a verdict on the work", () => {
  // 'Clear All Failed' is a bulk hygiene action — 'make this list go away' —
  // not a considered per-row judgement that the work should be destroyed.
  // Auto-merging code an operator visibly dismissed is the single behaviour
  // that would destroy trust in an unattended sweep. Nothing is lost by
  // refusing: the work stays on its run branch and can be landed deliberately,
  // while the cost of wrongly landing is unwanted code on the canonical branch.
  const r = decide({ status: 'cleared_error', run_commit_hash: '8265ff32c', integrated_commit_hash: null });
  assert.equal(r.decision, SWEEP_DECISIONS.SKIP_DELIBERATE);
  assert.equal(isActionable(r.decision), false);
});

test('an already-integrated row is left alone (no double-apply)', () => {
  assert.equal(decide({ status: 'completed', integrated_commit_hash: 'deadbeef' }).decision,
    SWEEP_DECISIONS.SKIP_ALREADY_INTEGRATED);
});

test('a conflicting branch is surfaced, never force-integrated', () => {
  const r = decide({ status: 'partial' }, OWN, { exists: true, unintegratedCommits: ['abc1234'], conflicts: true });
  assert.equal(r.decision, SWEEP_DECISIONS.REVIEW_CONFLICT);
  assert.equal(isActionable(r.decision), false);
});

test('UNKNOWN cleanliness is treated as dirty — the caller must actually test the merge', () => {
  for (const conflicts of [undefined, null]) {
    const r = decide({ status: 'partial' }, OWN, { exists: true, unintegratedCommits: ['abc1234'], conflicts });
    assert.equal(r.decision, SWEEP_DECISIONS.REVIEW_CONFLICT,
      'an untested merge must never be actionable');
  }
});

test('two branches claiming one row is ambiguous, not a guess', () => {
  const r = decide({ status: 'partial' }, OWN, {
    exists: true, unintegratedCommits: ['abc1234'], conflicts: false,
    candidateBranches: ['run/q10730', 'orbit/agy/q10730-tok'],
  });
  assert.equal(r.decision, SWEEP_DECISIONS.REVIEW_AMBIGUOUS);
});

test('a recorded commit whose branch vanished is reported, not silently skipped', () => {
  const r = decide({ status: 'partial', run_commit_hash: '8265ff32c' }, OWN, { exists: false });
  assert.equal(r.decision, SWEEP_DECISIONS.REVIEW_BRANCH_MISSING);
  assert.match(r.reason, /no longer exists/);
});

test('no branch and no recorded commit is simply nothing to do', () => {
  assert.equal(decide({ status: 'failed' }, OWN, { exists: false }).decision, SWEEP_DECISIONS.SKIP_NO_WORK);
});

test('a branch holding nothing master lacks is not work', () => {
  const r = decide({ status: 'partial' }, OWN, { exists: true, unintegratedCommits: [], conflicts: false });
  assert.equal(r.decision, SWEEP_DECISIONS.SKIP_NO_WORK);
});

test('missing lifecycle ownership cannot be integrated from', () => {
  assert.equal(decide({ status: 'partial' }, { runBranch: 'run/q1' }).decision, SWEEP_DECISIONS.SKIP_NO_OWNERSHIP);
  assert.equal(decide({ status: 'partial' }, null).decision, SWEEP_DECISIONS.SKIP_NO_OWNERSHIP);
});

test('exactly one decision is actionable; every ambiguous path is inert', () => {
  const all = Object.values(SWEEP_DECISIONS);
  assert.deepEqual(all.filter(isActionable), [SWEEP_DECISIONS.INTEGRATE]);
});

test('summary separates what would be acted on from what needs a human', () => {
  const s = summarizeSweep([
    { decision: SWEEP_DECISIONS.INTEGRATE }, { decision: SWEEP_DECISIONS.INTEGRATE },
    { decision: SWEEP_DECISIONS.REVIEW_CONFLICT }, { decision: SWEEP_DECISIONS.SKIP_ACTIVE },
  ]);
  assert.equal(s.actionable, 2);
  assert.equal(s.needsReview, 1);
  assert.equal(s.counts[SWEEP_DECISIONS.INTEGRATE], 2);
});

test('a stale row whose work is already on master is NOT reported as lost', () => {
  // Measured: #6505 recorded de0d5586c, its branch was gone, and the patch was
  // already on master under a different hash from a hand recovery. Reporting
  // that as missing work is a false alarm.
  const r = decide(
    { status: 'partial', run_commit_hash: 'de0d5586c', integrated_commit_hash: null },
    OWN,
    { exists: false, recordedCommitIntegrated: true },
  );
  assert.equal(r.decision, SWEEP_DECISIONS.SKIP_ROW_STALE);
  assert.equal(isActionable(r.decision), false);
  assert.match(r.reason, /never recorded it/);
});

test('a missing branch whose work is NOT on master is still reported as lost', () => {
  const r = decide(
    { status: 'partial', run_commit_hash: 'abc1234', integrated_commit_hash: null },
    OWN,
    { exists: false, recordedCommitIntegrated: false },
  );
  assert.equal(r.decision, SWEEP_DECISIONS.REVIEW_BRANCH_MISSING);
});

test('stale-row wins over branch state — it is decided before the branch is consulted', () => {
  const r = decide(
    { status: 'failed', run_commit_hash: 'de0d5586c' },
    OWN,
    { exists: true, unintegratedCommits: ['de0d5586c'], conflicts: false, recordedCommitIntegrated: true },
  );
  assert.equal(r.decision, SWEEP_DECISIONS.SKIP_ROW_STALE, 'must not re-integrate work already on master');
});

test("'retrying' is LIVE, not terminal — a scheduled retry must not be integrated under", () => {
  // #1166 sat in 'retrying' with a real commit on its branch. The attempt that
  // just ended is over, but another is scheduled; taking its work now risks
  // applying something the next attempt redoes.
  const r = decide({ status: 'retrying', integrated_commit_hash: null });
  assert.equal(r.decision, SWEEP_DECISIONS.SKIP_ACTIVE);
  assert.equal(isActionable(r.decision), false);
});
