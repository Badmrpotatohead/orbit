import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  DEPENDENCY_BASELINE_WAIT_CODE,
  dependencyBaselineBlockerFromError,
  dependencyBaselineWaitUserMessage,
  planDependencyBaselineHistoryReconciliation,
  recheckDependencyBaselineWait,
} from '../src/dependency-baseline-wait.js';
import { runAutoRelaunchRecoveryCycle } from '../src/auto-relaunch-recovery.js';
import { createRetrySuccessorWithDb } from '../src/retry-successor.js';
import { preRegistrationLaunchFailureUserMessage } from '../src/queue-finalization.js';

const root = resolve('.');
function baselineError(reason = 'final pre-claim ancestry re-assertion failed') {
  const error = new Error(`Dependency baseline blocked: missing #119 commit abc123; ${reason}`);
  error.code = DEPENDENCY_BASELINE_WAIT_CODE;
  error.dependencies = [{ label: '#119', project: 'orbit', promptNumber: '119', queueRowId: 948, commit: 'abc123', identity: 'identity-a' }];
  error.missingDependencies = error.dependencies;
  error.baselineCommit = 'def456';
  error.upstreamRef = 'refs/remotes/origin/master';
  error.upstreamCommit = 'def456';
  return error;
}

function waitingRow(id, blocker, status = 'waiting') {
  return {
    id,
    project: 'orbit',
    status,
    owner_pid: null,
    launch_attempt_id: null,
    metadata: JSON.stringify({
      dependencyBaselineWait: blocker,
      launchPreparation: { stage: 'claim-context', registered: false, reason: blocker.reason },
    }),
  };
}

test('typed dependency baseline evidence identifies registration stage and automatic exit', async () => {
  const blocker = dependencyBaselineBlockerFromError(baselineError());
  assert.equal(blocker.code, DEPENDENCY_BASELINE_WAIT_CODE);
  assert.equal(blocker.registered, false);
  assert.equal(blocker.lifecycleStage, 'claim-context');
  assert.deepEqual(blocker.missingDependencies.map(item => item.label), ['#119']);
  // 2026-09-12: the message names the missing commit and the upstream it has not
  // reached (dependency-wait-names-origin.test.mjs covers the wording).
  assert.match(dependencyBaselineWaitUserMessage(blocker), /no agent has been started/);
  assert.match(dependencyBaselineWaitUserMessage(blocker), /starts automatically/);
  assert.match(dependencyBaselineWaitUserMessage(blocker), /origin\/master/);

  let releases = 0;
  let refreshes = 0;
  const unchanged = await recheckDependencyBaselineWait({
    row: waitingRow(120, blocker),
    resolve: async () => { throw baselineError(); },
    release: () => { releases += 1; },
    refresh: (_row, _next, detail) => { refreshes += 1; assert.equal(detail.unchanged, true); },
  });
  assert.equal(unchanged.state, 'waiting');
  assert.equal(unchanged.unchanged, true);
  assert.equal(releases, 0);
  assert.equal(refreshes, 1);

  const ready = await recheckDependencyBaselineWait({
    row: waitingRow(120, blocker),
    resolve: async () => ({ baselineCommit: 'ready789', dependencyCommits: blocker.dependencies }),
    release: () => { releases += 1; return true; },
  });
  assert.equal(ready.state, 'released');
  assert.equal(releases, 1);
});

test('automatic dependency recheck releases a stale launch-failed hold once its baseline is canonical', async () => {
  const blocker = dependencyBaselineBlockerFromError(baselineError());
  const staleWait = {
    ...waitingRow(7919, blocker),
    launch_state: 'prelaunch_hold',
    next_recheck_at: null,
    terminal_reason: JSON.stringify({
      state: 'LAUNCH_FAILED',
      headline: 'Launch paused after 1 automatic attempts',
      evidence: { failureStage: 'runner_git_metadata' },
    }),
  };
  let released = false;
  const outcome = await recheckDependencyBaselineWait({
    row: staleWait,
    resolve: async () => ({ baselineCommit: 'canonical-baseline', dependencyCommits: blocker.dependencies }),
    release: () => { released = true; return true; },
  });
  assert.equal(outcome.state, 'released');
  assert.equal(released, true);

  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const lifecycleTick = server.slice(
    server.indexOf('async function _runCompletionLifecycleReconcilerTick'),
    server.indexOf('app._runCompletionLifecycleReconcilerTick = _runCompletionLifecycleReconcilerTick'),
  );
  assert.match(lifecycleTick, /const lifecycleConfig = loadConfig\(\);/);
  assert.match(lifecycleTick, /getLifecycleStateDeadlines\(lifecycleConfig\)\.finalizing/,
    'a finalizing row must not abort the lifecycle tick before its dependency recheck sweep');
});

test('automatic recovery cycles park unchanged claim-context evidence without creating retry successors', async () => {
  const legacy = {
    id: 126,
    project: 'orbit',
    status: 'launch_failed',
    metadata: JSON.stringify({
      launchPreparation: {
        stage: 'claim-context',
        registered: false,
        reason: 'Dependency baseline blocked: #119 outcome commit is unavailable',
      },
    }),
  };
  const db = {
    prepare(sql) {
      if (sql.includes('ORDER BY project ASC')) return { all: () => [legacy] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  let successors = 0;
  let waits = 0;
  for (let cycle = 0; cycle < 4; cycle += 1) {
    const result = await runAutoRelaunchRecoveryCycle({
      db,
      classify: async () => { throw new Error('dependency waits must bypass retry identity classification'); },
      retrySameRow: () => { successors += 1; return { ok: true }; },
      deferDependencyWait: (_row, blocker) => {
        waits += 1;
        assert.equal(blocker.registered, false);
        return { ok: true, retainedRowId: legacy.id };
      },
      log: () => {},
    });
    assert.equal(result.relaunched.length, 0);
    assert.equal(result.deferred[0].code, 'DEPENDENCY_BASELINE_WAIT');
  }
  assert.equal(successors, 0);
  assert.equal(waits, 4);
});

test('history reconciliation preserves an active run and selects one no-work dependency leaf', () => {
  const blocker = dependencyBaselineBlockerFromError(baselineError());
  const first = waitingRow(201, blocker, 'launch_failed');
  const second = waitingRow(202, blocker, 'waiting');
  const plan = planDependencyBaselineHistoryReconciliation([first, second], 202);
  assert.equal(plan.ok, true);
  assert.equal(plan.retained.id, 202);
  assert.deepEqual(plan.supersede.map(row => row.id), [201]);

  const active = { id: 203, project: 'orbit', status: 'running', owner_pid: 42, launch_attempt_id: 'attempt-live', metadata: '{}' };
  const protectedPlan = planDependencyBaselineHistoryReconciliation([first, active], 201);
  assert.equal(protectedPlan.ok, true);
  assert.equal(protectedPlan.retained.id, 203);
  assert.equal(protectedPlan.protected, true);
  assert.deepEqual(protectedPlan.supersede.map(row => row.id), [201]);

  const singletonActive = planDependencyBaselineHistoryReconciliation([active], 203);
  assert.equal(singletonActive.protected, true);
  assert.deepEqual(singletonActive.supersede, []);
});

test('#7335b reconciliation distinguishes a dead pre-registration reservation from protected execution', () => {
  const blocker = dependencyBaselineBlockerFromError(baselineError());
  const staleReservation = {
    ...waitingRow(204, blocker, 'launch_failed'),
    launch_attempt_id: 'claim-context-reservation-only',
  };
  const retained = waitingRow(205, blocker, 'queued');
  const noAgentPlan = planDependencyBaselineHistoryReconciliation([staleReservation, retained], 205);
  assert.equal(noAgentPlan.ok, true);
  assert.equal(noAgentPlan.retained.id, 205);
  assert.deepEqual(noAgentPlan.supersede.map(row => row.id), [204]);

  const unclassifiedAttempt = { ...staleReservation, id: 206, metadata: '{}' };
  const failClosedPlan = planDependencyBaselineHistoryReconciliation([unclassifiedAttempt, retained], 205);
  assert.equal(failClosedPlan.ok, true);
  assert.equal(failClosedPlan.retained.id, 206, 'an attempt without registered=false evidence remains protected');
  assert.equal(failClosedPlan.protected, true);
  assert.deepEqual(failClosedPlan.supersede.map(row => row.id), [205]);
});

test('pre-registration copy names the dependency stage without claiming an agent started or files are absent', () => {
  const blocker = dependencyBaselineBlockerFromError(baselineError());
  const message = preRegistrationLaunchFailureUserMessage('codex', {
    stage: 'claim-context', registered: false, reason: blocker.reason,
  }, blocker);
  assert.match(message, /before Codex was registered at claim-context/);
  assert.match(message, /Dependency baseline blocked/);
  assert.doesNotMatch(message, /started Codex|No work ran|worktree.*empty/i);
});

test('retry successor creation refuses typed dependency waits while genuine transient failures remain retryable', () => {
  const calls = [];
  const db = {
    exec: () => {},
    transaction: fn => Object.assign(() => fn(), { immediate: () => fn() }),
    prepare(sql) {
      calls.push(sql);
      if (sql.startsWith('PRAGMA table_info')) return { all: () => [] };
      if (sql.includes('SELECT * FROM prompts WHERE id = ?')) {
        return { get: id => id === 1 ? waitingRow(1, dependencyBaselineBlockerFromError(baselineError()), 'launch_failed') : null };
      }
      if (sql.includes('retry_of_queue_id')) return { get: () => null };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const refused = createRetrySuccessorWithDb(db, 1, { project: 'orbit' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'DEPENDENCY_WAIT_RECHECK_REQUIRED');
  assert.ok(calls.some(sql => sql.includes('prompt_retry_successor_audit')) === false,
    'the schema is applied through exec, but no successor insert is prepared');
});

test('route wiring retains #7333 review authority and reports same-row dependency rechecks', () => {
  const source = readFileSync(join(root, 'src', 'routes', 'queue.js'), 'utf8');
  assert.match(source, /reserveStandardReviewRetry/);
  assert.match(source, /retryInvocationId:\s*reservation\.invocationId/);
  assert.match(source, /attemptIdentity:\s*'same_row_dependency_recheck'/);
  assert.match(source, /successorQueueRowId:\s*null/);
  assert.match(source, /dependencyBaselineWaitUserMessage\(blocker\)/);
  assert.match(source, /lifecycleStage: blocker\?\.lifecycleStage[\s\S]*\{ blocker, message: dependencyBaselineWaitUserMessage\(blocker\) \}/,
    'the API and card project the same typed blocker and lifecycle stage');
  const operatorRecheck = source.slice(
    source.indexOf('async function _recheckDependencyWaitForRoute'),
    source.indexOf('// Needs You dependency-chain action'),
  );
  assert.match(operatorRecheck, /recheckDependencyBaselineRow\(row, routeLabel\)/);
  assert.doesNotMatch(operatorRecheck, /queueReleaseFromWaiting|spawnClaudeCode/,
    'the operator door must resolve before release and leave dispatch to the ordinary scheduler');
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const projectTick = server.slice(server.indexOf('const _runProjectDispatchTick ='), server.indexOf('_projectQueueScheduler?.stop?.();', server.indexOf('const _runProjectDispatchTick =')));
  assert.match(projectTick, /await recheckDueDependencyBaselineWaits\([\s\S]*?_recheckDependencyBaselineRow\(row, 'project-queue-runner'\)[\s\S]*?if \(!hasPending\(slug\)\)/,
    'the existing project scheduler rechecks waiting-only projects before dispatch');
  assert.match(server, /recheckDependencyBaselineRow:\s*\(row, source\)\s*=>\s*_recheckDependencyBaselineRow\(row, source\)/,
    'the route and recurring sweep must share the server-owned resolver');
  assert.match(server, /_isoPrepareRunClaimContextAsync\(\{/,
    'the recurring wait exit must call the same authoritative claim-context resolver as dispatch');
  const pipeline = readFileSync(join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
  for (const [startMarker, endMarker] of [
    ['async function rpPipelineRetryPrompt', 'function _rpPipelineIntegrationCards'],
    ['async function rpPipelineRetryFailedPrompt', 'async function rpPipelineRequeuePrompt'],
  ]) {
    const retryHandler = pipeline.slice(pipeline.indexOf(startMarker), pipeline.indexOf(endMarker));
    assert.match(retryHandler, /body\.nextAction === 'waiting_for_dependency' \|\| body\.queued === false/);
    assert.match(retryHandler, /Dependency is still unavailable; Orbit will recheck this prompt automatically\./);
    assert.match(retryHandler, /body\.queued === false \? null : body\.queueRowId/,
      'an unchanged same-row wait must not be projected as a fresh successor');
  }
});
