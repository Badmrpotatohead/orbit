import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateParkedPtyTwoSignalGate,
  normalizeReportedCommit,
  verifyReportedCommitWinner,
} from '../src/pty-two-signal.js';

test('report before commit waits for commit verification', () => {
  assert.deepEqual(evaluateParkedPtyTwoSignalGate({
    reportSeen: true,
    reportedCommit: 'abc1234',
    commitVerified: false,
  }), { action: 'wait', reason: 'awaiting-commit-verification' });
});

test('commit before report waits for report', () => {
  assert.deepEqual(evaluateParkedPtyTwoSignalGate({
    reportSeen: false,
    reportedCommit: 'abc1234',
    commitVerified: true,
  }), { action: 'wait', reason: 'missing-report' });
});

test('both report and verified commit ship', () => {
  assert.deepEqual(evaluateParkedPtyTwoSignalGate({
    reportSeen: true,
    reportedCommit: 'abc1234',
    commitVerified: true,
  }), { action: 'ship', reason: 'both-signals' });
});

test('COMMIT none for expected_outcome none waits for quiescence', () => {
  assert.deepEqual(evaluateParkedPtyTwoSignalGate({
    expectedOutcome: 'none',
    reportSeen: true,
    reportedCommit: 'none',
    quiesced: false,
  }), { action: 'wait', reason: 'awaiting-quiescence' });
  assert.deepEqual(evaluateParkedPtyTwoSignalGate({
    expectedOutcome: 'none',
    reportSeen: true,
    reportedCommit: 'none',
    quiesced: true,
  }), { action: 'commitless-finalize', reason: 'commitless-expected' });
});

test('COMMIT none for commit-expecting prompt never ships', () => {
  assert.deepEqual(evaluateParkedPtyTwoSignalGate({
    expectedOutcome: 'commit',
    reportSeen: true,
    reportedCommit: 'none',
    quiesced: true,
  }), { action: 'wait', reason: 'commitless-not-allowed' });
});

test('duplicate tag selection requires exact reported winner', () => {
  const commits = [
    { hash: 'bbbbbbb2222222222222222222222222222222222', shortHash: 'bbbbbbb' },
    { hash: 'aaaaaaa1111111111111111111111111111111111', shortHash: 'aaaaaaa' },
  ];
  assert.equal(verifyReportedCommitWinner({
    reportedCommit: 'aaaaaaa',
    promptNumber: '3550',
    commits,
    shippedCommit: commits[1].hash,
  }).ok, true);
  assert.equal(verifyReportedCommitWinner({
    reportedCommit: 'bbbbbbb',
    promptNumber: '3550',
    commits,
    shippedCommit: commits[1].hash,
  }).reason, 'not-winning-commit');
});

test('reported commit winner must be reachable from active branch', () => {
  const commits = [
    { hash: 'eecf5a65a555aaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortHash: 'eecf5a6' },
  ];
  const verified = verifyReportedCommitWinner({
    reportedCommit: 'eecf5a6',
    promptNumber: '4532',
    commits,
    shippedCommit: commits[0].hash,
    isCommitReachable: () => false,
  });
  assert.equal(verified.ok, false);
  assert.equal(verified.reason, 'unreachable');
});

test('reported commit winner treats reachability check errors as unreachable', () => {
  const commits = [
    { hash: 'eecf5a65a555aaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortHash: 'eecf5a6' },
  ];
  const verified = verifyReportedCommitWinner({
    reportedCommit: 'eecf5a6',
    promptNumber: '4532',
    commits,
    shippedCommit: commits[0].hash,
    isCommitReachable: () => { throw new Error('git failed'); },
  });
  assert.equal(verified.ok, false);
  assert.equal(verified.reason, 'unreachable');
});

test('reported commit normalization distinguishes hashes from none', () => {
  assert.deepEqual(normalizeReportedCommit('none'), { kind: 'none', value: 'none' });
  assert.deepEqual(normalizeReportedCommit('ABC1234'), { kind: 'hash', value: 'abc1234' });
});
