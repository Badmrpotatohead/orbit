// #7220 — an attempt cancelled by the project launch deadline is not a
// provisioning failure.
//
// Overnight, q11680 (#7205), q11683 (#7208), q11692 (#7216) and q11693 (#7217)
// all reached `launch_failed / paused_launch_failed` with
// hard_provisioning_failure_streak = 3. Every one of the charged attempts in
// prompt_launch_attempts carries the same settled reason:
//
//   Spawn crashed before process registration:
//   Launch attempt no longer owns stage "project_launch_deadline".
//
// That is the #7185 contract working exactly as written and producing the wrong
// answer: the deadline records an unsettled `launch_deadline_wait` (budget
// untouched, failure_counter_applied = 0), then the preparation it invalidated
// keeps running, hits the ownership assertion, throws — and THAT settlement was
// charged as `hard_provisioning_failure` (failure_counter_applied = 1). Three
// cancellations by the machine's own deadline exhausted the retry budget.
//
// Every test here fails against the unmodified baseline except the ones that
// assert the preserved behaviour (a real provisioning failure still counts).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// The config dir must be in place before ANY Orbit module is loaded: several of
// them resolve the database path at import time.
const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-launch-deadline-7220-'));
mkdirSync(join(stateRoot, 'projects'), { recursive: true });
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
  projectsRoot: join(stateRoot, 'projects'),
  projects: {},
  settings: {},
}));
process.env.ORBIT_CONFIG_DIR = stateRoot;

const {
  assertLaunchSpawnEligibility,
  createLaunchStageDeadlineController,
  evaluatePreClaimLaunchEligibility,
  isDeadlineCancelledLaunchFailure,
  LaunchAttemptCancelledError,
  LaunchAttemptOwnershipError,
} = await import('../src/launch-stage-deadline.js');
const { createProjectQueueScheduler } = await import('../src/project-queue-scheduler.js');
const {
  resetProjectLaunchHousekeepingCache,
  resolveIsolationClaimContext,
  runSharedProjectLaunchHousekeeping,
} = await import('../src/spawn/spawn-claude-code.js');

const queue = await import(`../src/queue.js?deadline-settlement-7220=${randomUUID()}`);
await queue.initQueue();

const RETRY_OPTIONS = Object.freeze({ maxAttempts: 3, baseBackoffMs: 1, maxBackoffMs: 2 });

function enqueueAndClaim(label) {
  const project = `deadline-7220-${label}-${randomUUID()}`;
  const id = queue.enqueue(project, `[Orbit] Prompt #7220 — ${label}\ncomplexity: high`, null, 'pending');
  const claim = queue.claimPromptForRunner(id, { source: `test-${label}` });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { id, project, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
}

function reclaim(attempt, source) {
  const claim = queue.claimPromptForRunner(attempt.id, { source });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { ...attempt, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// (1) Slow preparation past the deadline, then a late failure.
// ---------------------------------------------------------------------------

test('a launch cancelled by the project deadline settles without spending retry budget', async (t) => {
  await t.test('the late ownership failure is classified as a deadline cancellation', () => {
    // The controller is invalidated by the project deadline (not by its own
    // stage timeout), exactly as `_releaseProjectLaunchDeadline` does it.
    const controller = createLaunchStageDeadlineController({
      rowId: 4242,
      launchAttemptId: 'attempt-7220',
      persistStage: () => ({ changed: true }),
    });
    controller.invalidate('project launch deadline expired during worktree-provisioning');
    const lateError = new LaunchAttemptOwnershipError('project_launch_deadline');

    assert.equal(
      isDeadlineCancelledLaunchFailure(lateError, { deadlineExpired: true, controller }),
      true,
      'the settlement raised after a deadline invalidation is a cancellation',
    );
    assert.equal(
      isDeadlineCancelledLaunchFailure(lateError, { deadlineExpired: false, controller: null }),
      false,
      'an ownership loss with no deadline evidence stays a provisioning failure',
    );
    assert.equal(
      isDeadlineCancelledLaunchFailure(new Error('worktree provisioning failed'), { deadlineExpired: true }),
      false,
      'classification is structural — an unrelated error is never excused',
    );
    assert.equal(
      isDeadlineCancelledLaunchFailure(new LaunchAttemptCancelledError('process_spawn')),
      true,
      'the dedicated error class classifies on its own',
    );
  });

  await t.test('three deadline cancellations leave the retry budget untouched', () => {
    let attempt = enqueueAndClaim('cancelled');
    for (let round = 0; round < 3; round += 1) {
      // Round N: the deadline first records its unsettled wait...
      const wait = queue.recordLaunchAttemptFailure(attempt.id, 'Project orbit launch exceeded the 180000ms deadline.', {
        launchAttemptId: attempt.attemptId,
        claimedBy: attempt.claimedBy,
        failureStage: 'project_launch_deadline',
        failureClass: 'launch_deadline_wait',
        operationSettled: false,
        ...RETRY_OPTIONS,
      });
      assert.equal(wait.changed, true, JSON.stringify(wait));
      // ...then the invalidated preparation returns and settles. Before #7220
      // this arrived as `hard_provisioning_failure` and exhausted the budget on
      // the third round.
      attempt = reclaim(attempt, 'test-cancelled-late-settlement');
      const settled = queue.recordLaunchAttemptFailure(
        attempt.id,
        'Spawn crashed before process registration: Launch attempt no longer owns stage "project_launch_deadline".',
        {
          launchAttemptId: attempt.attemptId,
          claimedBy: attempt.claimedBy,
          failureStage: 'project_launch_deadline',
          failureClass: 'launch_deadline_cancelled',
          operationSettled: true,
          ...RETRY_OPTIONS,
        },
      );
      assert.equal(settled.changed, true, JSON.stringify(settled));
      assert.equal(settled.exhausted, false, `round ${round + 1} must not exhaust the budget`);
      assert.equal(settled.policyQualified, false, 'a cancellation never qualifies for the hard policy');

      const row = queue.getById(attempt.id);
      assert.equal(row.status, 'retrying', 'the row is eligible again after a cancellation');
      assert.equal(Number(row.hard_provisioning_failure_streak) || 0, 0,
        'the hard-provisioning streak stays at zero');
      assert.equal(row.launch_failure_count, round + 1,
        'each failed launch deadline observation increments the visible failure count');
      assert.ok(row.next_recheck_at, 'the row is re-queued with the normal backoff');
      attempt = reclaim(attempt, 'test-cancelled-retry');
    }
  });

  await t.test('capacity is released exactly once, and only when the preparation settles', async () => {
    const releases = [];
    const snapshots = [];
    const timers = new Map();
    let nextTimer = 1;
    let capturedLaunch = null;
    const launchDeadlineMs = 40;

    const scheduler = createProjectQueueScheduler({
      getProjects: () => ['alpha'],
      runProjectTick: (project, ctx) => { capturedLaunch = ctx.launch; return { launches: [] }; },
      readAuthoritativeCounts: () => ({ pending: 0, retrying: 0, launching: 0, running: 0 }),
      onSnapshot: (project, snapshot) => { snapshots.push(snapshot); },
      onLaunchTimeout: () => ({ released: true, capacityRetained: true }),
      onLaunchSettled: (info) => { releases.push(info); },
      launchDeadlineMs,
      setTimer: (fn, ms) => {
        const id = nextTimer++;
        timers.set(id, { fn, ms });
        return { id, unref() { return this; } };
      },
      clearTimer: (handle) => { if (handle?.id != null) timers.delete(handle.id); },
      log: () => {},
    });

    await scheduler.tick('alpha', 'test');
    assert.equal(typeof capturedLaunch, 'function');

    const preparation = deferred();
    const raced = capturedLaunch(4242, () => preparation.promise, { phase: 'worktree-provisioning' });
    await new Promise(resolve => setTimeout(resolve, 0));
    const deadlineTimer = [...timers.entries()].find(([, value]) => value.ms === launchDeadlineMs);
    assert.ok(deadlineTimer, 'the deadline timer is armed');
    await deadlineTimer[1].fn();
    const timedOut = await raced;
    assert.equal(timedOut.timedOut, true);

    const afterDeadline = scheduler.diagnostics().alpha;
    assert.equal(afterDeadline.activeLaunchCount, 1, 'capacity is retained while preparation runs');
    assert.equal(afterDeadline.reconcilingLaunchCount, 1, 'the hold is countable, not invisible');
    assert.equal(releases.length, 0, 'nothing is released before the preparation settles');

    // The invalidated preparation now fails, as it did overnight.
    preparation.reject(new LaunchAttemptCancelledError('project_launch_deadline'));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.equal(releases.length, 1, 'capacity is released exactly once');
    assert.equal(releases[0].ok, false);
    const afterSettlement = scheduler.diagnostics().alpha;
    assert.equal(afterSettlement.activeLaunchCount, 0);
    assert.equal(afterSettlement.reconcilingLaunchCount, 0);
    scheduler.stop();
    assert.ok(snapshots.length > 0);
  });
});

// ---------------------------------------------------------------------------
// (2) Deadline expiry before the claim.
// ---------------------------------------------------------------------------

test('an expired attempt never claims a row', () => {
  const live = evaluatePreClaimLaunchEligibility({});
  assert.equal(live.eligible, true);
  assert.equal(live.reason, null);

  const cancelled = evaluatePreClaimLaunchEligibility({
    projectLaunchDeadlineExpired: { deadlineMs: 180_000, phase: 'worktree-provisioning' },
  });
  assert.equal(cancelled.eligible, false, 'a cancelled attempt is refused BEFORE the queue claim');
  assert.equal(cancelled.reason, 'launch_deadline_cancelled');
  assert.equal(cancelled.deadlineMs, 180_000);
  assert.equal(cancelled.phase, 'worktree-provisioning');
});

// ---------------------------------------------------------------------------
// (3) A late spawn under an invalidated attempt.
// ---------------------------------------------------------------------------

test('spawn is refused before any process is created', async (t) => {
  const identity = Object.freeze({ project: 'alpha', rowId: 4242, launchAttemptId: 'attempt-a' });
  const eligible = {
    stage: 'process_spawn',
    identity,
    claimRowId: 4242,
    contextRowId: 4242,
    contextLaunchAttemptId: 'attempt-a',
    deadlineExpired: null,
    controller: null,
  };

  await t.test('a healthy attempt is allowed through', () => {
    assert.equal(assertLaunchSpawnEligibility(eligible), true);
  });

  await t.test('an expired project deadline refuses the spawn', () => {
    assert.throws(
      () => assertLaunchSpawnEligibility({
        ...eligible,
        deadlineExpired: { deadlineMs: 180_000, phase: 'worktree-provisioning' },
      }),
      (error) => {
        assert.ok(error instanceof LaunchAttemptCancelledError);
        assert.ok(error instanceof LaunchAttemptOwnershipError, 'existing ownership handling still sees it');
        assert.equal(error.code, 'LAUNCH_ATTEMPT_DEADLINE_CANCELLED');
        assert.equal(isDeadlineCancelledLaunchFailure(error), true);
        return true;
      },
    );
  });

  await t.test('an invalidated launch-stage controller refuses the spawn', () => {
    const controller = createLaunchStageDeadlineController({
      rowId: 4242,
      launchAttemptId: 'attempt-a',
      persistStage: () => ({ changed: true }),
    });
    assert.equal(controller.active, true);
    assert.equal(assertLaunchSpawnEligibility({ ...eligible, controller }), true);
    controller.invalidate('project launch deadline expired during process_spawn');
    assert.throws(
      () => assertLaunchSpawnEligibility({ ...eligible, controller }),
      error => error.code === 'LAUNCH_ATTEMPT_DEADLINE_CANCELLED',
    );
  });
});

// ---------------------------------------------------------------------------
// (4) A genuine provisioning failure still counts.
// ---------------------------------------------------------------------------

test('a genuine provisioning failure still exhausts the configured cap', () => {
  let attempt = enqueueAndClaim('genuine');
  let exhausted = false;
  for (let round = 0; round < 3 && !exhausted; round += 1) {
    const settled = queue.recordLaunchAttemptFailure(attempt.id, 'worktree provisioning failed: dependency pool exhausted', {
      launchAttemptId: attempt.attemptId,
      claimedBy: attempt.claimedBy,
      failureStage: 'worktree_preparation',
      failureClass: 'hard_provisioning_failure',
      operationSettled: true,
      ...RETRY_OPTIONS,
    });
    assert.equal(settled.changed, true, JSON.stringify(settled));
    exhausted = settled.exhausted === true;
    if (!exhausted) attempt = reclaim(attempt, 'test-genuine-retry');
  }
  assert.equal(exhausted, true, 'a real provisioning failure must still reach the cap');
  const row = queue.getById(attempt.id);
  assert.equal(row.status, 'launch_failed');
  assert.equal(Number(row.hard_provisioning_failure_streak), 3);
});

// ---------------------------------------------------------------------------
// (5) Identity mismatch between the claim and the launch context.
// ---------------------------------------------------------------------------

test('a claim/context identity mismatch fails closed before spawn', async (t) => {
  const base = {
    stage: 'process_spawn',
    identity: Object.freeze({ project: 'alpha', rowId: 11693, launchAttemptId: 'attempt-7217' }),
    claimRowId: 11693,
    contextRowId: 11693,
    contextLaunchAttemptId: 'attempt-7217',
  };

  const mismatches = [
    ['a different row in the context', { ...base, contextRowId: 11694 }],
    ['a different attempt fence', { ...base, contextLaunchAttemptId: 'attempt-7218' }],
    ['a claim that moved to another row', { ...base, claimRowId: 11694 }],
    ['no bound identity at all', { ...base, identity: null }],
  ];

  for (const [label, input] of mismatches) {
    await t.test(label, () => {
      assert.throws(
        () => assertLaunchSpawnEligibility(input),
        (error) => {
          assert.equal(error.code, 'LAUNCH_ATTEMPT_DEADLINE_CANCELLED');
          assert.match(error.cancellationReason, /identity mismatch/);
          return true;
        },
      );
    });
  }
});

// ---------------------------------------------------------------------------
// (6) Project housekeeping is shared, not repeated per launch.
// ---------------------------------------------------------------------------

test('project-scoped launch housekeeping runs once for concurrent launches', async (t) => {
  t.beforeEach(() => resetProjectLaunchHousekeepingCache());

  await t.test('the shared runner collapses concurrent callers onto one run', async () => {
    let runs = 0;
    const gate = deferred();
    const start = () => runSharedProjectLaunchHousekeeping('alpha::/repo', async () => {
      runs += 1;
      await gate.promise;
      return { ok: true };
    }, { ttlMs: 60_000 });

    const all = Promise.all([start(), start(), start(), start()]);
    gate.resolve();
    const results = await all;
    assert.equal(runs, 1, 'four concurrent launches ran the housekeeping once');
    assert.equal(results.filter(result => result.shared).length, 3);

    // Still inside the TTL: a later launch reuses the memo.
    await start();
    assert.equal(runs, 1);
  });

  await t.test('a failed or unfinished run is never reused', async () => {
    let runs = 0;
    await assert.rejects(() => runSharedProjectLaunchHousekeeping('beta::/repo', () => {
      runs += 1;
      throw new Error('index janitor blew up');
    }, { ttlMs: 60_000 }));
    await assert.rejects(() => runSharedProjectLaunchHousekeeping('beta::/repo', () => {
      runs += 1;
      throw new Error('index janitor blew up');
    }, { ttlMs: 60_000 }));
    assert.equal(runs, 2, 'a failure is re-observed by the next launch');

    let held = 0;
    const unsafe = () => runSharedProjectLaunchHousekeeping('gamma::/repo', () => {
      held += 1;
      return { heldRecovery: { safeToClaim: false } };
    }, { ttlMs: 60_000, cacheResult: value => value.heldRecovery?.safeToClaim !== false });
    await unsafe();
    await unsafe();
    assert.equal(held, 2, 'a project that still has work to do is re-checked');
  });

  await t.test('resolveIsolationClaimContext shares the real housekeeping steps', async () => {
    const calls = { scaffold: 0, janitor: 0, held: 0, stranded: 0, claimContext: 0 };
    const gate = deferred();
    const projectConfig = { path: '/repo' };
    const resolveOnce = () => resolveIsolationClaimContext({
      candidateRow: { id: 1 },
      db: {},
      log: () => {},
      projectConfig,
      projectRoot: '/repo',
      slug: 'alpha',
      reconcileProjectScaffold: async () => { calls.scaffold += 1; await gate.promise; return projectConfig; },
      runIndexJanitor: async () => { calls.janitor += 1; return { ran: false }; },
      completeHeldCommitsBeforeClaim: async () => { calls.held += 1; return { safeToClaim: true }; },
      captureStrandedWorkBeforeClaim: async () => { calls.stranded += 1; },
      prepareRunClaimContext: async () => { calls.claimContext += 1; return { enabled: false }; },
    });

    const all = Promise.all([resolveOnce(), resolveOnce(), resolveOnce()]);
    gate.resolve();
    const results = await all;

    for (const result of results) {
      assert.equal(result.shouldContinue, true, JSON.stringify(result));
      assert.equal(result.error, null);
    }
    assert.equal(calls.scaffold, 1, 'the project worktree scaffold reconcile ran once');
    assert.equal(calls.janitor, 1, 'the index janitor ran once');
    assert.equal(calls.held, 1, 'held-commit recovery ran once');
    assert.equal(calls.stranded, 1, 'stranded-work capture ran once');
    assert.equal(calls.claimContext, 3, 'row-specific claim context is still per launch');
  });
});
