import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMMITLESS_EXPECTED_OUTCOMES,
  attributeAtProcessExit,
  firstAttributableCommit,
  isCommitlessExpectedOutcome,
  isRetiredLifecycleStatus,
} from '../src/exit-attribution.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const policy = require('../src/modules/pipeline-action-policy.cjs');

test('exit attribution ships only when a commit is attributable', () => {
  const shipped = attributeAtProcessExit({ attributedCommit: 'fe0b17aa2ebb513555c02880cf5fb6854563f296' });
  assert.equal(shipped.waitingState, null);
  assert.equal(shipped.verdict, 'shipped');
  assert.equal(shipped.terminalReason.evidence.commit, 'fe0b17aa2ebb513555c02880cf5fb6854563f296');

  const none = attributeAtProcessExit({ expectedOutcome: 'commit' });
  assert.equal(none.waitingState, null);
  assert.equal(none.verdict, 'failed');
  assert.equal(none.terminalReason.evidence.noCommitReason, 'no-attributable-commit-at-exit');
  assert.notEqual(none.verdict, 'shipped');
});

// RULING (#39a, 8/22): this pin used to assert that a commitless contract is a
// terminal FAILURE. Live evidence retired it -- three audit prompts in the
// closing canary round were failed for honouring their own declaration, and the
// evidence string they carried, `no-attributable-commit-at-exit:none`, was proof
// that settlement had read the contract and failed it anyway. A declared
// commitless outcome is now honoured. The cases below pin the boundary so this
// cannot be widened into "a missing commit never fails".
test('a declared commitless contract is honoured rather than failed for having no commit', () => {
  const audit = attributeAtProcessExit({ expectedOutcome: 'none', observedVerdict: 'shipped' });
  assert.equal(audit.verdict, 'shipped');
  assert.equal(audit.terminalReason.state, 'SHIPPED');
  assert.equal(audit.terminalReason.evidence.noCommitRequired, true);
  assert.equal(audit.terminalReason.evidence.expectedOutcome, 'none');
  assert.equal(audit.terminalReason.evidence.commit, null);
  assert.match(audit.terminalReason.headline, /No commit was required/);
  assert.equal(audit.source, 'agent_report',
    'with no commit to derive from, the agent report is the honest provenance');
});

test('a commitless contract still reports the outcome the agent actually observed', () => {
  // Honouring the contract must not mean assuming success.
  for (const [observed, state] of [['failed', 'FAILED'], ['partial', 'PARTIAL'], ['shipped', 'SHIPPED']]) {
    const result = attributeAtProcessExit({ expectedOutcome: 'none', observedVerdict: observed });
    assert.equal(result.verdict, observed);
    assert.equal(result.terminalReason.state, state);
  }
});

test('read-only is the only other commitless contract, and the vocabulary has one definition', () => {
  assert.deepEqual([...COMMITLESS_EXPECTED_OUTCOMES], ['none', 'read-only']);
  for (const outcome of ['none', 'read-only', 'None', '  READ-ONLY  ']) {
    assert.equal(isCommitlessExpectedOutcome(outcome), true, `${outcome} is commitless`);
  }
  for (const outcome of ['commit', 'file_write', 'db_change', 'deploy', '', null, undefined, 'nonesuch']) {
    assert.equal(isCommitlessExpectedOutcome(outcome), false, `${outcome} is NOT commitless`);
  }
});

test('contracts that DO expect an artifact still fail when no commit is attributable', () => {
  // This function cannot see whether a file was written, a row changed or a
  // deploy happened, so it must not claim success for those contracts. Only an
  // explicitly commitless declaration is excused.
  for (const outcome of ['commit', 'file_write', 'db_change', 'deploy']) {
    const result = attributeAtProcessExit({ expectedOutcome: outcome, observedVerdict: 'shipped' });
    assert.equal(result.verdict, 'failed', `${outcome} must still fail without a commit`);
    assert.equal(result.terminalReason.state, 'ATTRIBUTION_NONE');
    assert.ok(result.terminalReason.evidence.noCommitReason);
  }
});

test('an undeclared outcome defaults to commit, so nothing becomes commitless by accident', () => {
  const result = attributeAtProcessExit({ observedVerdict: 'shipped' });
  assert.equal(result.verdict, 'failed');
  assert.equal(result.terminalReason.evidence.expectedOutcome, 'commit');
});

test('an attributable commit still wins outright, even under a commitless contract', () => {
  const result = attributeAtProcessExit({
    attributedCommit: 'fe0b17aa2ebb513555c02880cf5fb6854563f296',
    expectedOutcome: 'none',
    observedVerdict: 'shipped',
  });
  assert.equal(result.source, 'git_commit');
  assert.equal(result.terminalReason.evidence.commit, 'fe0b17aa2ebb513555c02880cf5fb6854563f296');
  assert.notEqual(result.terminalReason.evidence.noCommitRequired, true);
});

test('the removed lifecycle values are recognized only for legacy repair', () => {
  assert.equal(isRetiredLifecycleStatus('finalizing'), true);
  assert.equal(isRetiredLifecycleStatus('finalizing_blocked'), true);
  assert.equal(isRetiredLifecycleStatus('evidence_incomplete'), true);
  assert.equal(isRetiredLifecycleStatus('completed'), false);
});

test('#6394 shape: shipped verdict on a blocked row is still resolvable', () => {
  const result = policy.evaluatePipelineAction('mark-shipped', {
    id: 10628,
    queueRowId: 10628,
    status: 'finalizing_blocked',
    verdict: 'shipped',
    reportStatus: 'Shipped',
    report_status: 'Shipped',
  });
  assert.equal(result.allowed, true);
  assert.equal(result.confirmationRequired, true);
});

test('firstAttributableCommit ignores non-hashes', () => {
  assert.equal(firstAttributableCommit('none', '', '7525ded2be66cda7be26947f3beddee8b5e5f0d9'), '7525ded2be66cda7be26947f3beddee8b5e5f0d9');
});
