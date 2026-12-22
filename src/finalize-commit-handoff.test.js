// Run: node --test src/finalize-commit-handoff.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { persistFinalizeCommitHandoff } from './finalize-commit-handoff.js';

const REACHABLE_HASH = '1111111122222222333333334444444455555555';
const FABRICATED_HASH = 'aaaaaaaa11111111222222223333333344444444';

function makeSignals() {
  const calls = {
    reports: [],
    verified: [],
    logs: [],
  };
  return {
    calls,
    setReportSignal: (id, payload) => calls.reports.push({ id, payload }),
    setCommitVerifiedSignal: (id, payload) => calls.verified.push({ id, payload }),
    log: (message) => calls.logs.push(message),
  };
}

test('finalize handoff persists commit_verified_hash for a reachable reported commit', () => {
  const signals = makeSignals();

  const result = persistFinalizeCommitHandoff({
    queueRowId: 4618,
    commitHash: REACHABLE_HASH,
    status: 'completed',
    summary: 'shipped',
    isCommitReachable: (hash) => hash === REACHABLE_HASH,
    setReportSignal: signals.setReportSignal,
    setCommitVerifiedSignal: signals.setCommitVerifiedSignal,
    log: signals.log,
  });

  assert.deepEqual(result, { reported: true, verified: true });
  assert.equal(signals.calls.reports[0].payload.commitHash, REACHABLE_HASH);
  assert.equal(signals.calls.verified[0].payload.commitHash, REACHABLE_HASH);
});

test('finalize handoff does not persist commit_verified_hash for an unreachable reported commit', () => {
  const signals = makeSignals();

  const result = persistFinalizeCommitHandoff({
    queueRowId: 4618,
    commitHash: FABRICATED_HASH,
    status: 'completed',
    summary: 'reported but not reachable',
    isCommitReachable: () => false,
    setReportSignal: signals.setReportSignal,
    setCommitVerifiedSignal: signals.setCommitVerifiedSignal,
    log: signals.log,
  });

  assert.deepEqual(result, { reported: true, verified: false });
  assert.equal(signals.calls.reports[0].payload.commitHash, FABRICATED_HASH);
  assert.equal(signals.calls.verified.length, 0);
});

test('finalize handoff catches reachability errors without aborting reported commit persistence', () => {
  const signals = makeSignals();

  assert.doesNotThrow(() => {
    const result = persistFinalizeCommitHandoff({
      queueRowId: 4618,
      commitHash: REACHABLE_HASH,
      status: 'completed',
      summary: 'reachability threw',
      isCommitReachable: () => {
        throw new Error('git unavailable');
      },
      setReportSignal: signals.setReportSignal,
      setCommitVerifiedSignal: signals.setCommitVerifiedSignal,
      log: signals.log,
    });
    assert.deepEqual(result, { reported: true, verified: false });
  });

  assert.equal(signals.calls.reports[0].payload.commitHash, REACHABLE_HASH);
  assert.equal(signals.calls.verified.length, 0);
  assert.match(signals.calls.logs.join('\n'), /git unavailable/);
});
