import assert from 'node:assert/strict';
import test from 'node:test';

import {
  heldRetryLaunchFailureReason,
  reachableCommitOutcome,
  specificCanonicalFailureReason,
} from '../src/finalization-outcome-policy.js';
import {
  pillKindForTerminalState,
  statusForTerminalState,
  TERMINAL_STATES,
} from '../src/terminal-reason.js';

const COMMIT = 'a'.repeat(40);
const REACHABLE_COMMIT = {
  hash: COMMIT,
  attributed: true,
  reachable: true,
  authoritativeRef: 'registered-primary-checkout:HEAD',
};

test('an exact canonical commit is integrated but not published when origin is behind', () => {
  const outcome = reachableCommitOutcome({
    candidateReason: {
      state: TERMINAL_STATES.SHIPPED,
      headline: 'Agent reported shipped',
      evidence: { source: 'agent-report' },
    },
    reachability: REACHABLE_COMMIT,
    bootIntegrity: { ok: true },
    published: {
      state: 'COMMITTED_NOT_PUSHED',
      upstream: { ref: 'origin/master' },
    },
    publishRequired: true,
  });

  assert.equal(outcome.state, TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED);
  assert.equal(outcome.canonicalStatus, 'integrated_not_published');
  assert.equal(outcome.reason.state, TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED);
  assert.match(outcome.reason.headline, /^Integrated, not published/);
  assert.equal(outcome.reason.evidence.canonicalVerdict.terminalState, TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED);
  assert.equal(outcome.reason.evidence.canonicalVerdict.publishState, 'COMMITTED_NOT_PUSHED');
});

test('a reachable commit with a dangling dependency is actionable partial, not failed', () => {
  const outcome = reachableCommitOutcome({
    candidateReason: { state: TERMINAL_STATES.SHIPPED },
    reachability: REACHABLE_COMMIT,
    bootIntegrity: {
      ok: false,
      reason: 'dangling local import: electron/main.js → ./generated.cjs (file not in commit)',
      blocked: [{ importer: 'electron/main.js', specifier: './generated.cjs' }],
    },
  });

  assert.equal(outcome.state, TERMINAL_STATES.COMMITTED_NEEDS_REPAIR);
  assert.equal(outcome.canonicalStatus, 'partial');
  assert.equal(statusForTerminalState(outcome.state), 'partial');
  assert.equal(pillKindForTerminalState(outcome.state), 'uncommitted');
  assert.equal(outcome.reason.evidence.commit, COMMIT);
  assert.match(outcome.reason.nextStep, /dangling local import/);
});

test('a failed recovery launch keeps safely parked work in COMMIT_HELD', () => {
  const parkedWork = {
    ref: 'refs/orbit/held/q10224/attempt-0',
    manifestPath: 'C:\\repo\\.orbit\\salvage\\commit-held\\q10224\\attempt-0.json',
    paths: ['src/server.js', 'src/config.js'],
  };
  const reason = heldRetryLaunchFailureReason({
    heldCommitRetry: { parkedWork },
  }, {
    launchAttemptId: 'attempt-3',
    failureStage: 'repository_snapshot',
    failureReason: 'No saved starting-state snapshot existed.',
    attempt: 3,
    maxAttempts: 3,
  });

  assert.equal(reason.state, TERMINAL_STATES.COMMIT_HELD);
  assert.equal(reason.evidence.parkedWork, parkedWork);
  assert.equal(reason.evidence.recoverable, true);
  assert.match(reason.headline, /still safely parked/i);
});

test('generic canonical failure copy preserves the concrete process exit', () => {
  const reason = specificCanonicalFailureReason({
    state: TERMINAL_STATES.FAILED,
    headline: 'Failed',
    evidence: { exitCode: 1, source: 'verdict-resolver' },
  });

  assert.equal(reason.state, TERMINAL_STATES.FAILED);
  assert.equal(reason.headline, 'Failed: exited 1');
  assert.equal(reason.evidence.exitCode, 1);
  assert.equal(reason.evidence.source, 'verdict-resolver');
});
