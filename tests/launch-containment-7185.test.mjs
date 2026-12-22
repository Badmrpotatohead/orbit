// #7185 — containment of unfinished launches, and the fencing of late results.
//
// Every test in the first two suites is written to FAIL against the unmodified
// baseline:
//   * "released capacity with unfinished preparation" — launchWithDeadline used
//     to decrement activeLaunchCount in its finally, while the launch promise
//     was still pending. The next prompt in a burst then entered the worktree,
//     dependency-pool and Git lanes the unfinished attempt was still inside.
//   * "success recorded after attempt invalidation" — the stage controller's
//     run() only recognised its OWN deadline as invalidation, so an operation
//     that returned after complete() fell straight through to persistSuccess
//     and handed its value back to the caller.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createProjectQueueScheduler,
  projectQueueMaterialSnapshot,
} from '../src/project-queue-scheduler.js';
import { createLaunchStageDeadlineController } from '../src/launch-stage-deadline.js';
import {
  createLaunchAttemptCoordinator,
  LAUNCH_ATTEMPT_STATES,
} from '../src/launch-attempt-lifecycle.js';
import {
  ServerThreadSyncSubprocessError,
  resetServerThreadTripwireForTests,
  serverThreadTripwireDiagnostics,
  setServerThreadTripwireSink,
  withoutServerThreadSubprocesses,
} from '../src/server-thread-subprocess-tripwire.js';
import { spawnSync as instrumentedSpawnSync } from '../src/instrumented-child-process.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * A scheduler whose launch deadline can be fired on demand. runProjectTick is
 * never scheduled here: the tests drive launchWithDeadline through one tick.
 */
function schedulerHarness({ launchDeadlineMs = 50 } = {}) {
  const snapshots = [];
  const settled = [];
  const timeouts = [];
  const timers = new Map();
  let nextTimer = 1;
  let capturedLaunch = null;

  const scheduler = createProjectQueueScheduler({
    getProjects: () => ['alpha'],
    runProjectTick: (project, ctx) => {
      capturedLaunch = ctx.launch;
      return { launches: [] };
    },
    readAuthoritativeCounts: () => ({ pending: 0, retrying: 0, launching: 0, running: 0 }),
    onSnapshot: (project, snapshot) => { snapshots.push(snapshot); },
    onLaunchTimeout: (info) => { timeouts.push(info); return { released: true }; },
    onLaunchSettled: (info) => { settled.push(info); },
    launchDeadlineMs,
    // Deterministic timers: nothing in these tests waits on wall-clock.
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return { id, unref() { return this; } };
    },
    clearTimer: (handle) => { if (handle?.id != null) timers.delete(handle.id); },
    log: () => {},
  });

  const fireDeadline = async () => {
    // launchWithDeadline publishes a snapshot before arming its timer, so give
    // the microtask queue a turn first.
    await new Promise(resolve => setTimeout(resolve, 0));
    // The deadline timer is the only one armed with exactly launchDeadlineMs.
    const entry = [...timers.entries()].find(([, value]) => value.ms === launchDeadlineMs);
    assert.ok(entry, 'a launch deadline timer must be armed');
    timers.delete(entry[0]);
    await entry[1].fn();
  };

  return {
    scheduler,
    snapshots,
    settled,
    timeouts,
    fireDeadline,
    launch: (...args) => capturedLaunch(...args),
    async openTick() {
      await scheduler.tick('alpha', 'test');
      assert.ok(capturedLaunch, 'the tick must hand out a launch callback');
    },
    diagnostics: () => scheduler.diagnostics().alpha,
  };
}

test('launch containment — capacity survives the deadline', async (t) => {
  await t.test('released capacity with unfinished preparation is refused', async () => {
    const harness = schedulerHarness();
    await harness.openTick();
    const preparation = deferred();

    const raced = harness.launch(4242, () => preparation.promise, { phase: 'worktree-provisioning' });
    await harness.fireDeadline();
    const outcome = await raced;

    assert.equal(outcome.timedOut, true);
    const afterDeadline = harness.diagnostics();
    // THE regression. The baseline reports 0 here: the launch promise is still
    // pending, but its scheduling capacity has already been handed away.
    assert.equal(afterDeadline.activeLaunchCount, 1,
      'an unfinished preparation must still occupy its launch capacity');
    assert.equal(afterDeadline.reconcilingLaunchCount, 1,
      'the retained hold must be countable, not invisible');
    assert.equal(harness.settled.length, 0, 'nothing has settled yet');

    preparation.resolve({ launched: true });
    await new Promise(resolve => setTimeout(resolve, 0));

    const afterSettlement = harness.diagnostics();
    assert.equal(afterSettlement.activeLaunchCount, 0);
    assert.equal(afterSettlement.reconcilingLaunchCount, 0);
    assert.equal(harness.settled.length, 1, 'settlement is announced exactly once');
    assert.equal(harness.settled[0].rowId, 4242);
    assert.equal(harness.settled[0].ok, true);
  });

  await t.test('a failing detached preparation still releases exactly once', async () => {
    const harness = schedulerHarness();
    await harness.openTick();
    const preparation = deferred();

    const raced = harness.launch(7, () => preparation.promise, { phase: 'worktree-provisioning' });
    await harness.fireDeadline();
    await raced;
    assert.equal(harness.diagnostics().activeLaunchCount, 1);

    preparation.reject(new Error('provisioning exploded'));
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.equal(harness.diagnostics().activeLaunchCount, 0);
    assert.equal(harness.settled.length, 1);
    assert.equal(harness.settled[0].ok, false);
    assert.match(String(harness.settled[0].error?.message), /provisioning exploded/);
  });

  await t.test('a launch that finishes inside its deadline releases normally', async () => {
    const harness = schedulerHarness();
    await harness.openTick();
    const outcome = await harness.launch(9, async () => ({ launched: true }));
    assert.deepEqual(outcome, { launched: true });
    assert.equal(harness.diagnostics().activeLaunchCount, 0);
    assert.equal(harness.diagnostics().reconcilingLaunchCount, 0);
    assert.equal(harness.settled.length, 0, 'a normal launch is not a detached settlement');
  });

  await t.test('the retained hold is part of the published material snapshot', () => {
    const material = projectQueueMaterialSnapshot({
      counts: {}, activeLaunchCount: 2, reconcilingLaunchCount: 1,
    });
    assert.equal(material.reconcilingLaunchCount, 1);
  });
});

test('launch containment — late results are fenced by attempt identity', async (t) => {
  function controllerHarness(extra = {}) {
    const successes = [];
    const invalidations = [];
    const controller = createLaunchStageDeadlineController({
      rowId: 11629,
      launchAttemptId: 'attempt-a',
      persistStage: () => true,
      persistSuccess: info => successes.push(info),
      persistInvalidatedMeasurement: info => invalidations.push(info),
      resolveBudget: () => ({ timeoutMs: 60_000, source: 'test' }),
      setTimer: () => ({ unref() { return this; } }),
      clearTimer: () => {},
      ...extra,
    });
    return { controller, successes, invalidations };
  }

  await t.test('success recorded after attempt invalidation is refused', async () => {
    const { controller, successes, invalidations } = controllerHarness();
    const operation = deferred();
    const running = controller.run('worktree_preparation', () => operation.promise);

    // The project launch deadline retires the attempt while preparation runs.
    // complete() is what the baseline server already calls here, so this drives
    // the exact production sequence rather than a new API.
    controller.complete('project launch deadline expired');
    operation.resolve('worktree-ready');

    await assert.rejects(running, (error) => {
      assert.equal(error.code, 'LAUNCH_ATTEMPT_OWNERSHIP_LOST');
      return true;
    });
    // THE regression. The baseline records a success sample here and returns
    // 'worktree-ready' to a caller that is no longer allowed to use it.
    assert.equal(successes.length, 0, 'an invalidated attempt must not record a success sample');
    assert.equal(invalidations.length, 1, 'the measurement is retained as invalidated evidence');
    assert.equal(invalidations[0].stage, 'worktree_preparation');
    assert.equal(invalidations[0].outcome, 'success');
    assert.match(String(invalidations[0].reason), /deadline/);
  });

  await t.test('an uninvalidated stage still records its success sample', async () => {
    const { controller, successes, invalidations } = controllerHarness();
    const value = await controller.run('worktree_preparation', async () => 'ready');
    assert.equal(value, 'ready');
    assert.equal(successes.length, 1);
    assert.equal(invalidations.length, 0);
  });

  await t.test('an invalidated attempt cannot enter another stage', async () => {
    const { controller } = controllerHarness();
    controller.invalidate('retired by sweep');
    assert.equal(controller.invalidationReason, 'retired by sweep');
    await assert.rejects(
      controller.enter('process_registration'),
      error => error.code === 'LAUNCH_ATTEMPT_OWNERSHIP_LOST',
    );
  });
});

test('launch attempt lifecycle authority', async (t) => {
  const clock = { value: 1_000 };
  const coordinator = () => createLaunchAttemptCoordinator({
    now: () => clock.value,
    terminationProofGraceMs: 10_000,
  });

  await t.test('reconciling and cancelling attempts still occupy', () => {
    clock.value = 1_000;
    const authority = coordinator();
    authority.register({ project: 'alpha', rowId: 1, launchAttemptId: 'a' });
    authority.markExecuting(1, 'a');
    assert.equal(authority.occupancy('alpha').total, 1);

    authority.markReconciling(1, 'a', 'deadline');
    assert.equal(authority.occupancy('alpha').total, 1);
    assert.equal(authority.occupancy('alpha').byState[LAUNCH_ATTEMPT_STATES.RECONCILING], 1);

    authority.markCancelling(1, 'a', 'termination requested');
    assert.equal(authority.occupancy('alpha').total, 1,
      'a cancellation request is not settlement');
  });

  await t.test('capacity is released only on confirmed termination', () => {
    clock.value = 1_000;
    const authority = coordinator();
    authority.register({ project: 'alpha', rowId: 2, launchAttemptId: 'b', ownsChildProcess: true });
    authority.markCancelling(2, 'b', 'kill requested');

    const refused = authority.settle({ rowId: 2, launchAttemptId: 'b' });
    assert.equal(refused.settled, false);
    assert.equal(refused.reason, 'termination-unconfirmed');
    assert.equal(authority.occupancy('alpha').total, 1, 'ownership is retained, never silently freed');

    // Not silently freed, and not invisible either.
    clock.value += 20_000;
    const holds = authority.unresolved('alpha');
    assert.equal(holds.length, 1);
    assert.equal(holds[0].rowId, 2);
    assert.ok(holds[0].heldMs >= 10_000);

    const accepted = authority.settle({ rowId: 2, launchAttemptId: 'b', terminationConfirmed: true });
    assert.equal(accepted.settled, true);
    assert.equal(authority.occupancy('alpha').total, 0);
    assert.equal(authority.unresolved('alpha').length, 0);
  });

  await t.test('settlement is exactly once', () => {
    clock.value = 1_000;
    const authority = coordinator();
    authority.register({ project: 'alpha', rowId: 3, launchAttemptId: 'c' });
    const first = authority.settle({ rowId: 3, launchAttemptId: 'c' });
    const second = authority.settle({ rowId: 3, launchAttemptId: 'c' });
    assert.equal(first.released, true);
    assert.equal(second.released, false);
    assert.equal(second.alreadySettled, true);
    assert.equal(authority.snapshot().settlementCount, 1);
  });

  await t.test('projects account independently', () => {
    clock.value = 1_000;
    const authority = coordinator();
    authority.register({ project: 'alpha', rowId: 4, launchAttemptId: 'd' });
    authority.register({ project: 'beta', rowId: 5, launchAttemptId: 'e' });
    authority.markReconciling(4, 'd', 'deadline');
    assert.equal(authority.occupancy('alpha').total, 1);
    assert.equal(authority.occupancy('beta').total, 1);
    assert.equal(authority.isCurrent(4, 'd'), false, 'a reconciling attempt is fenced');
    assert.equal(authority.isCurrent(5, 'e'), true, 'an unrelated project keeps making progress');
  });

  await t.test('an unknown attempt is treated as current', () => {
    const authority = coordinator();
    assert.equal(authority.isCurrent(999, 'unknown'), true);
  });
});

test('server-thread synchronous subprocess tripwire', async (t) => {
  t.afterEach(() => resetServerThreadTripwireForTests());

  await t.test('a fenced region refuses a synchronous subprocess', () => {
    assert.throws(
      () => withoutServerThreadSubprocesses('test-region', () => {
        instrumentedSpawnSync(process.execPath, ['-e', '0']);
      }),
      (error) => {
        assert.ok(error instanceof ServerThreadSyncSubprocessError);
        assert.equal(error.code, 'SERVER_THREAD_SYNC_SUBPROCESS');
        assert.equal(error.region, 'test-region');
        return true;
      },
    );
    assert.equal(serverThreadTripwireDiagnostics().violationCount, 1);
  });

  await t.test('the fence follows the region across awaits', async () => {
    await assert.rejects(
      withoutServerThreadSubprocesses('async-region', async () => {
        await Promise.resolve();
        instrumentedSpawnSync(process.execPath, ['-e', '0']);
      }),
      error => error.code === 'SERVER_THREAD_SYNC_SUBPROCESS',
    );
  });

  await t.test('report mode records without throwing', () => {
    const lines = [];
    setServerThreadTripwireSink(line => lines.push(line));
    const result = withoutServerThreadSubprocesses('reporting-region', () => {
      const spawned = instrumentedSpawnSync(process.execPath, ['-e', 'process.exit(0)']);
      return spawned.status;
    }, { mode: 'report' });
    assert.equal(result, 0);
    assert.equal(serverThreadTripwireDiagnostics().violationCount, 1);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /REPORT reporting-region/);
  });

  await t.test('outside any region nothing changes', () => {
    const spawned = instrumentedSpawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.equal(spawned.status, 0);
    assert.equal(serverThreadTripwireDiagnostics().violationCount, 0);
  });
});
