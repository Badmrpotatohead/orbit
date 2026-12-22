import test from 'node:test';
import assert from 'node:assert/strict';

import {
  actionableFingerprintSet,
  convergenceSettingsForTarget,
  findingFingerprint,
  runConvergenceGate,
  validateConvergenceDispatchTarget,
} from './convergence-gate.js';

function finding(id, overrides = {}) {
  return {
    id,
    title: `Regression ${id}`,
    surface: 'home',
    selector: `#${id}`,
    rule: 'visual',
    dispatchEligible: true,
    ...overrides,
  };
}

function verdict(ids, extra = {}) {
  const actionable = ids.map(id => typeof id === 'object' ? id : finding(id));
  return {
    ok: true,
    target: 'demo',
    overallVerdict: actionable.length ? 'fail' : 'pass',
    actionable,
    context: { quarantined: [], accepted: [], info: [], reachability: [], needsReferences: [] },
    warnings: [],
    envelopePath: `C:\\orbit\\sweep-reviews\\demo-${ids.length}.json`,
    ...extra,
  };
}

function config(mode = 'A', maxIterations = 3) {
  return {
    projects: {
      app: {
        path: 'C:\\Projects\\App',
        settings: {
          sweepConvergence: {
            targets: {
              demo: { mode, maxIterations },
            },
          },
        },
      },
    },
  };
}

function makeDeps({ reviewerSequence = [], reviewerThrow = null } = {}) {
  const calls = {
    createSandboxSession: [],
    queueConvergenceIteration: [],
    approvePrompt: [],
    waitForFix: [],
    runBuild: [],
    runReviewerCheck: [],
    persistConvergenceResult: [],
  };
  let sessionId = 40;
  let queueId = 100;
  let coordinatorId = 700;
  return {
    calls,
    deps: {
      async createSandboxSession(args) {
        calls.createSandboxSession.push(args);
        return { ok: true, session: { id: ++sessionId, project: args.project, name: args.name } };
      },
      async queueConvergenceIteration(args) {
        calls.queueConvergenceIteration.push(args);
        const coord = args.coordinatorId || coordinatorId++;
        return { coordinatorId: coord, subtaskId: queueId + 1000, queueId: ++queueId, phase: calls.queueConvergenceIteration.length };
      },
      async approvePrompt(id) {
        calls.approvePrompt.push(id);
        return { ok: true };
      },
      async waitForFix(args) {
        calls.waitForFix.push(args);
      },
      async runBuild(args) {
        calls.runBuild.push(args);
      },
      async runReviewerCheck(args) {
        calls.runReviewerCheck.push(args);
        if (reviewerThrow) throw reviewerThrow;
        return reviewerSequence.shift();
      },
      async persistConvergenceResult(result) {
        calls.persistConvergenceResult.push(result);
        return { id: calls.persistConvergenceResult.length };
      },
    },
  };
}

test('Mode A/default queues a pending approval sandbox fix and stops', async () => {
  const { deps, calls } = makeDeps();
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: verdict(['a']),
    config: { projects: { app: { path: 'C:\\Projects\\App', settings: {} } } },
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });

  assert.equal(result.mode, 'A');
  assert.equal(result.status, 'prepared');
  assert.equal(calls.queueConvergenceIteration.length, 1);
  assert.equal(calls.queueConvergenceIteration[0].status, 'pending_approval');
  assert.equal(calls.queueConvergenceIteration[0].sandboxSessionId, 41);
  assert.equal(calls.approvePrompt.length, 0);
  assert.equal(calls.runBuild.length, 0);
  assert.equal(calls.runReviewerCheck.length, 0);
});

test('Mode B regression to clean auto-approves one sandbox fix, builds, re-reviews, and persists human merge state', async () => {
  const { deps, calls } = makeDeps({ reviewerSequence: [verdict([])] });
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: verdict(['a']),
    config: config('B', 3),
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });

  assert.equal(result.mode, 'B');
  assert.equal(result.status, 'clean');
  assert.equal(result.iterations, 1);
  assert.equal(calls.queueConvergenceIteration.length, 1);
  assert.equal(calls.approvePrompt.length, 1);
  assert.equal(calls.runBuild.length, 1);
  assert.equal(calls.runReviewerCheck.length, 1);
  assert.equal(calls.persistConvergenceResult[0].status, 'clean');
  assert.equal(calls.persistConvergenceResult[0].pendingHumanMerge, true);
  assert.equal(result.queued[0].metadata.mode, 'B');
  assert.equal(result.queued[0].metadata.target, 'demo');
  assert.equal(result.queued[0].metadata.iteration, 1);
  assert.equal(result.queued[0].metadata.coordinatorId, result.queued[0].coordinatorId);
  assert.equal(result.queued[0].metadata.sandboxSessionId, result.queued[0].sandboxSessionId);
  assert.deepEqual(result.queued[0].metadata.actionableFingerprints, Array.from(actionableFingerprintSet(verdict(['a']))).sort());
});

test('max iterations bound stops after configured N when regressions keep improving but remain', async () => {
  const { deps, calls } = makeDeps({ reviewerSequence: [verdict(['a', 'b']), verdict(['a'])] });
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: verdict(['a', 'b', 'c']),
    config: config('B', 2),
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });

  assert.equal(result.status, 'bound_hit');
  assert.equal(result.reason, 'max_iterations');
  assert.equal(result.iterations, 2);
  assert.equal(calls.queueConvergenceIteration.length, 2);
  assert.equal(calls.persistConvergenceResult[0].status, 'bound_hit');
  assert.equal(calls.persistConvergenceResult[0].reason, 'max_iterations');
});

test('no-progress bound uses fingerprint sets rather than raw object identity', async () => {
  const current = verdict(['a']);
  const sameFingerprintDifferentObject = verdict([finding('ignored', { title: 'Regression a', selector: '#a' })]);
  const { deps } = makeDeps({ reviewerSequence: [sameFingerprintDifferentObject] });
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: current,
    config: config('B', 3),
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });

  assert.equal(findingFingerprint(current.actionable[0]), findingFingerprint(sameFingerprintDifferentObject.actionable[0]));
  assert.equal(result.status, 'bound_hit');
  assert.equal(result.reason, 'no_progress');
});

test('oscillation bound stops when a resolved fingerprint reappears', async () => {
  const { deps } = makeDeps({ reviewerSequence: [verdict(['b']), verdict(['a'])] });
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: verdict(['a', 'b']),
    config: config('B', 4),
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });

  assert.equal(result.status, 'bound_hit');
  assert.equal(result.reason, 'oscillation');
  assert.deepEqual(result.convergenceResult.details.reappearedFingerprints, Array.from(actionableFingerprintSet(verdict(['a']))).sort());
});

test('reviewer operational error stops the loop and dispatches no further fixes', async () => {
  const { deps, calls } = makeDeps({ reviewerThrow: new Error('review failed') });
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: verdict(['a']),
    config: config('B', 3),
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });

  assert.equal(result.status, 'bound_hit');
  assert.equal(result.reason, 'reviewer_error');
  assert.equal(calls.queueConvergenceIteration.length, 1);
  assert.equal(calls.persistConvergenceResult[0].reason, 'reviewer_error');
});

test('initial reviewer non-verdict persists reviewer_error and never dispatches', async () => {
  const { deps, calls } = makeDeps();
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: { ok: false, error: { kind: 'timeout', message: 'timed out' }, envelopePath: null, target: 'demo' },
    config: config('B', 3),
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });

  assert.equal(result.status, 'bound_hit');
  assert.equal(result.reason, 'reviewer_error');
  assert.equal(calls.queueConvergenceIteration.length, 0);
});

test('guards refuse sweep slug/path and non-dispatchEligible findings never start a loop', async () => {
  assert.equal(validateConvergenceDispatchTarget({ projectSlug: 'sweep', projectPath: 'C:\\Sivants Projects\\Sweep' }).ok, false);
  assert.equal(validateConvergenceDispatchTarget({
    projectSlug: 'app',
    projectPath: 'C:\\Sivants Projects\\Sweep',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
  }).ok, false);

  const { deps, calls } = makeDeps();
  const result = await runConvergenceGate({
    projectSlug: 'app',
    initialVerdict: verdict([finding('a', { dispatchEligible: false })]),
    config: config('B', 3),
    projectPath: 'C:\\Projects\\App',
    sweepRepoPath: 'C:\\Sivants Projects\\Sweep',
    deps,
  });
  assert.equal(result.status, 'clean');
  assert.equal(calls.queueConvergenceIteration.length, 0);
});

test('settings are per target and default to Mode A when unset', () => {
  assert.deepEqual(convergenceSettingsForTarget({ projects: { app: { settings: {} } } }, 'app', 'demo'), {
    mode: 'A',
    maxIterations: 3,
    target: 'demo',
    source: 'default',
  });
  assert.equal(convergenceSettingsForTarget(config('B', 5), 'app', 'demo').mode, 'B');
  assert.equal(convergenceSettingsForTarget(config('B', 5), 'app', 'demo').maxIterations, 5);
  assert.equal(convergenceSettingsForTarget(config('B', 5), 'app', 'other').mode, 'A');
});
