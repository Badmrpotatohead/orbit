import test from 'node:test';
import assert from 'node:assert/strict';
import { isCodexPtyCleanLaunchBailRetryEligible } from '../src/server.js';

test('Codex clean launch-bail retry predicate is conservative', () => {
  const eligible = {
    exitCode: 0,
    signal: null,
    firstTurnDetected: false,
    sessionJsonlSource: 'none',
    markerExit: 0,
    headUnchanged: true,
    reportedCommitHash: null,
  };

  assert.equal(isCodexPtyCleanLaunchBailRetryEligible(eligible), true);
  assert.equal(isCodexPtyCleanLaunchBailRetryEligible({ ...eligible, reportedCommitHash: 'abc123' }), false);
  assert.equal(isCodexPtyCleanLaunchBailRetryEligible({ ...eligible, sessionJsonlSource: 'anchor' }), false);
  assert.equal(isCodexPtyCleanLaunchBailRetryEligible({ ...eligible, firstTurnDetected: true }), false);
  assert.equal(isCodexPtyCleanLaunchBailRetryEligible({ ...eligible, signal: 'SIGTERM' }), false);
});
