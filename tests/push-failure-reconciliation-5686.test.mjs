import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPushFailureReconciliationCandidate,
  isPushFailureRemotePromotion,
} from '../src/push-reconciliation.js';

const commit = '78c912351f235e9ff59d79a7886fcff05138b57a';

test('only failed rows with a recorded commit and push-specific failure qualify', () => {
  assert.equal(isPushFailureReconciliationCandidate({
    status: 'launch_failed',
    reported_commit_hash: commit,
    error: 'Auto-push failed for prompt #5674: Committed locally; push failed: publish target unresolved',
  }), true);
  assert.equal(isPushFailureReconciliationCandidate({
    status: 'failed',
    commit_verified_hash: commit,
    push_result: { attempted: true, exitCode: 1, reason: 'git push origin master failed' },
  }), true);
});

test('genuine failures without a local commit never qualify', () => {
  assert.equal(isPushFailureReconciliationCandidate({
    status: 'launch_failed',
    reported_commit_hash: null,
    error: 'Auto-push failed: publish target unresolved',
  }), false);
  assert.equal(isPushFailureReconciliationCandidate({
    status: 'failed',
    error: 'process exited before producing a commit',
  }), false);
});

test('non-push failures and already-successful rows remain out of scope', () => {
  assert.equal(isPushFailureReconciliationCandidate({
    status: 'failed',
    reported_commit_hash: commit,
    error: 'tests failed with exit code 1',
  }), false);
  assert.equal(isPushFailureReconciliationCandidate({
    status: 'completed',
    reported_commit_hash: commit,
    error: 'Auto-push failed: temporary failure',
  }), false);
});

test('canonical correction bypass is limited to non-manual push-failure rows with full commit evidence', () => {
  const valid = {
    canonicalSource: 'git_commit',
    canonicalVerdict: 'shipped',
    evidence: {
      remoteReverification: true,
      pushFailureReconciliation: true,
      commit,
    },
    before: { verdict: 'failed', status: 'launch_failed' },
    recordedSource: 'classifier',
  };
  assert.equal(isPushFailureRemotePromotion(valid), true);
  assert.equal(isPushFailureRemotePromotion({ ...valid, recordedSource: 'manual' }), false);
  assert.equal(isPushFailureRemotePromotion({ ...valid, evidence: { ...valid.evidence, commit: 'abc1234' } }), false);
  assert.equal(isPushFailureRemotePromotion({ ...valid, before: { verdict: 'failed', status: 'failed_setup' } }), false);
});
