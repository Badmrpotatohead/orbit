// #7287: load, retries and history are observations, never deadline multipliers.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRE_REGISTRATION_STAGE_TIMEOUT_MS,
  LAUNCH_STAGE_TIMEOUT_CEILING_MS,
  LAUNCH_STAGE_MAX_ATTEMPT_MULTIPLIER,
  LAUNCH_STAGE_MAX_LOAD_MULTIPLIER,
  systemLoadFactor,
  launchStageAttemptMultiplier,
  resolveLaunchStageTimeoutMs,
  createLaunchStageDeadlineController,
} from '../src/launch-stage-deadline.js';

const SNAPSHOT_BASE = PRE_REGISTRATION_STAGE_TIMEOUT_MS.repository_snapshot;

describe('launch stage budgets — fixed attempt budgets', () => {
  test('the first attempt on an idle machine gets exactly the base budget', () => {
    const ms = resolveLaunchStageTimeoutMs('repository_snapshot', { attempt: 0, loadFactor: 1 });
    assert.equal(ms, SNAPSHOT_BASE, 'unloaded first attempts must not change behaviour');
  });

  test('repeated retries preserve the original budget', () => {
    const budgets = [0, 1, 2, 3, 99].map(attempt => resolveLaunchStageTimeoutMs('repository_snapshot', { attempt, loadFactor: 3 }));
    assert.deepEqual(budgets, Array(5).fill(SNAPSHOT_BASE));
  });

  test('fixed attempt budgets is capped', () => {
    assert.equal(launchStageAttemptMultiplier(999), LAUNCH_STAGE_MAX_ATTEMPT_MULTIPLIER);
    assert.equal(launchStageAttemptMultiplier(0), 1);
    assert.equal(launchStageAttemptMultiplier(-5), 1, 'a negative counter must not shrink the budget');
    assert.equal(launchStageAttemptMultiplier(null), 1);
    assert.equal(launchStageAttemptMultiplier(NaN), 1);
  });
});

describe('launch stage budgets — load diagnostics', () => {
  test('an idle machine does not widen anything', () => {
    assert.equal(systemLoadFactor({ loadavg: [0.2], cpuCount: 8 }), 1);
    assert.equal(systemLoadFactor({ loadavg: [8], cpuCount: 8 }), 1, 'load == cores is still 1x');
  });

  test('a saturated machine is measurable without widening the budget', () => {
    assert.equal(systemLoadFactor({ loadavg: [16], cpuCount: 8 }), 2);
    const ms = resolveLaunchStageTimeoutMs('repository_snapshot', { attempt: 0, loadFactor: 2 });
    assert.equal(ms, SNAPSHOT_BASE);
  });

  test('load diagnostics is capped', () => {
    assert.equal(systemLoadFactor({ loadavg: [800], cpuCount: 8 }), LAUNCH_STAGE_MAX_LOAD_MULTIPLIER);
  });

  test('a platform that cannot report load falls back to 1x rather than throwing', () => {
    assert.equal(systemLoadFactor({ loadavg: [NaN], cpuCount: 8 }), 1);
    assert.equal(systemLoadFactor({ loadavg: [4], cpuCount: 0 }), 1);
  });
});

describe('launch stage budgets — bounds', () => {
  test('never exceeds the per-stage ceiling, so a hung launch stays detectable', () => {
    const ms = resolveLaunchStageTimeoutMs('repository_snapshot', { attempt: 99, loadFactor: 99 });
    assert.equal(ms, SNAPSHOT_BASE);
  });

  test('the ceiling stays above EVERY base, or scaling silently goes inert', () => {
    // resolve() returns max(base, min(ceiling, scaled)). A ceiling at or below a base
    // collapses to exactly the base for that stage, disabling scaling with no error.
    // This actually happened: #5863 raised marker_scan/repository_snapshot to 75s/90s
    // while the ceiling was 30s, so both went inert. Fail loudly if that recurs.
    for (const [stage, base] of Object.entries(PRE_REGISTRATION_STAGE_TIMEOUT_MS)) {
      assert.ok(
        LAUNCH_STAGE_TIMEOUT_CEILING_MS > base,
        `ceiling ${LAUNCH_STAGE_TIMEOUT_CEILING_MS}ms must exceed ${stage} base ${base}ms`,
      );
    }
  });

  test('every stage preserves its uninflated budget', () => {
    for (const stage of Object.keys(PRE_REGISTRATION_STAGE_TIMEOUT_MS)) {
      const first = resolveLaunchStageTimeoutMs(stage, { attempt: 0, loadFactor: 1 });
      const retried = resolveLaunchStageTimeoutMs(stage, { attempt: 1, loadFactor: 1 });
      assert.equal(retried, first, `${stage}: retries cannot inflate the budget`);
    }
  });

  test('never drops below the base budget', () => {
    for (const stage of Object.keys(PRE_REGISTRATION_STAGE_TIMEOUT_MS)) {
      const base = PRE_REGISTRATION_STAGE_TIMEOUT_MS[stage];
      const ms = resolveLaunchStageTimeoutMs(stage, { attempt: 0, loadFactor: 0.01 });
      assert.ok(ms >= base, `${stage}: ${ms} must be >= base ${base}`);
    }
  });

  test('an explicit caller-supplied timeout stays fixed', () => {
    assert.equal(resolveLaunchStageTimeoutMs('marker_scan', { timeoutMs: 1_000, attempt: 0, loadFactor: 1 }), 1_000);
    assert.equal(resolveLaunchStageTimeoutMs('marker_scan', { timeoutMs: 1_000, attempt: 1, loadFactor: 1 }), 1_000);
  });
});

describe('controller wiring', () => {
  function harness(opts = {}) {
    const persisted = [];
    const scaled = [];
    const controller = createLaunchStageDeadlineController({
      rowId: 36,
      launchAttemptId: 'attempt-1',
      persistStage: (info) => { persisted.push(info); return true; },
      releaseAttempt: () => true,
      onBudgetScaled: (info) => { scaled.push(info); },
      setTimer: () => 1,
      clearTimer: () => {},
      loadFactor: 1,
      ...opts,
    });
    return { controller, persisted, scaled };
  }

  // 'claimed' has a small base (4s), so fixed attempt budgets stays well under the ceiling
  // and the arithmetic below is exact rather than clamped.
  const CLAIMED_BASE = PRE_REGISTRATION_STAGE_TIMEOUT_MS.claimed;

  test('the original budget is persisted and armed', async () => {
    const { controller, persisted } = harness({ attempt: 2 });
    const entered = await controller.enter('claimed');
    assert.equal(entered.timeoutMs, CLAIMED_BASE);
    assert.equal(persisted[0].timeoutMs, CLAIMED_BASE, 'the DB must record the budget actually in force');
  });

  test('a fixed-budget controller records the fully measured successful duration', async () => {
    const successful = [];
    let virtualNow = 1_000;
    const { controller, persisted } = harness({
      resolveBudget: () => ({ timeoutMs: 30_000, source: 'cold-start' }),
      persistSuccess: info => successful.push(info),
      nowMs: () => virtualNow,
    });
    const value = await controller.run('worktree_preparation', async () => { virtualNow = 27_500; return 'ready'; });
    assert.equal(value, 'ready');
    assert.equal(persisted[0].timeoutMs, PRE_REGISTRATION_STAGE_TIMEOUT_MS.worktree_preparation);
    assert.equal(successful.length, 1);
    assert.equal(successful[0].durationMs, 26_500);
    assert.equal(successful[0].stage, 'worktree_preparation');
  });

  test('legacy widening observers are never invoked', async () => {
    const { controller, scaled } = harness({ attempt: 2 });
    await controller.enter('claimed');
    assert.equal(scaled.length, 0);
    controller.complete();
  });

  test('no widening on a first attempt means no log noise', async () => {
    const { controller, scaled } = harness({ attempt: 0 });
    await controller.enter('claimed');
    assert.equal(scaled.length, 0);
  });

  test('a throwing observer cannot break a launch', async () => {
    const { controller } = harness({ attempt: 2, onBudgetScaled: () => { throw new Error('boom'); } });
    const entered = await controller.enter('claimed');
    assert.equal(entered.timeoutMs, CLAIMED_BASE);
  });

  test('repository observations use their configured deadline by default', async () => {
    const persisted = [];
    const timedOut = [];
    let timerArmed = false;
    let settle;
    const operation = new Promise(resolve => { settle = resolve; });
    const controller = createLaunchStageDeadlineController({
      rowId: 5906,
      launchAttemptId: 'repository-observation',
      persistStage: info => {
        persisted.push(info);
        return { changed: true };
      },
      persistTimeout: info => {
        timedOut.push(info);
        return { changed: true };
      },
      setTimer: () => {
        timerArmed = true;
        return 1;
      },
    });

    const run = controller.run('repository_status', () => operation);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(controller.operationInFlight, true);
    assert.equal(timerArmed, true);
    assert.equal(persisted[0].timeoutMs, PRE_REGISTRATION_STAGE_TIMEOUT_MS.repository_status);

    settle('ready');
    assert.equal(await run, 'ready');
    assert.equal(controller.operationSettled, true);
    assert.equal(controller.continuationEligible, true);
    assert.equal(timedOut.length, 0);
  });

  test('a repository deadline reports a stage-specific timeout with event-loop evidence', async () => {
    const evidence = [];
    const measured = [];
    let virtualNow = 0;
    let fireTimer;
    let settle;
    const operation = new Promise(resolve => { settle = resolve; });
    const controller = createLaunchStageDeadlineController({
      rowId: 7403,
      launchAttemptId: 'repository-timeout',
      stageTimeouts: { repository_status: 50 },
      nowMs: () => virtualNow,
      persistStage: () => ({ changed: true }),
      persistTimeout: info => { evidence.push(info); return { changed: true }; },
      setTimer: callback => { fireTimer = callback; return 1; },
      clearTimer: () => {},
      createHoldProbe: () => ({
        stopDetailed: () => ({ eventLoopHoldMs: 7 }),
      }),
      onStageMeasured: info => measured.push(info),
    });

    const run = controller.run('repository_status', () => operation)
      .then(() => null, error => error);
    await Promise.resolve();
    await Promise.resolve();
    virtualNow = 75;
    fireTimer();
    settle('late status');
    const error = await run;

    assert.equal(error.code, 'LAUNCH_STAGE_TIMEOUT');
    assert.equal(error.stage, 'repository_status');
    assert.equal(error.timeoutMs, 50);
    assert.match(error.message, /repository_status/);
    assert.match(error.message, /max observed event-loop delay/);
    assert.equal(evidence[0].stage, 'repository_status');
    assert.equal(evidence[0].timeoutMs, 50);
    assert.equal(measured.at(-1).outcome, 'timeout');
  });

  test('PROMPT #5865d a healthy initial PTY spawn may cross six seconds without creating a retry', async () => {
    let virtualNow = 0;
    let nextTimerId = 0;
    const timers = new Map();
    const advance = (elapsedMs) => {
      virtualNow += elapsedMs;
      for (const [id, timer] of [...timers]) {
        if (timer.deadline > virtualNow) continue;
        timers.delete(id);
        timer.callback();
      }
    };
    let resolveSpawn;
    const spawn = new Promise(resolve => { resolveSpawn = resolve; });
    const persisted = [];
    const timedOut = [];
    const controller = createLaunchStageDeadlineController({
      rowId: 5865,
      launchAttemptId: 'pty-attempt-1',
      persistStage: info => {
        persisted.push(info);
        return { changed: true };
      },
      persistTimeout: info => {
        timedOut.push(info);
        return { changed: true };
      },
      loadFactor: 1,
      setTimer: (callback, delayMs) => {
        const id = ++nextTimerId;
        timers.set(id, { callback, deadline: virtualNow + delayMs });
        return id;
      },
      clearTimer: id => timers.delete(id),
    });

    const run = controller.run('process_spawn', () => spawn);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].launchAttemptId, 'pty-attempt-1');
    assert.equal(persisted[0].timeoutMs, PRE_REGISTRATION_STAGE_TIMEOUT_MS.process_spawn);
    assert.ok(
      persisted[0].timeoutMs > 6_000,
      'the initial PTY spawn budget must outlive the former false-timeout boundary',
    );

    advance(6_500);
    assert.equal(controller.deadlineFired, false);
    assert.equal(timedOut.length, 0);
    resolveSpawn({ pid: 58650 });
    assert.deepEqual(await run, { pid: 58650 });
    assert.equal(controller.operationSettled, true);
    assert.equal(controller.continuationEligible, true);
    assert.equal(timers.size, 0);
    assert.equal(persisted.length, 1, 'the same attempt remains the sole launch owner');
    assert.equal(timedOut.length, 0, 'no timeout means no retry can be scheduled');
  });

  test('PROMPT #5865d process-spawn timeout diagnostics expose the effective bounded budget', async () => {
    const timeoutEvents = [];
    const successful = [];
    let fireTimer;
    let resolveSpawn;
    const spawn = new Promise(resolve => { resolveSpawn = resolve; });
    const controller = createLaunchStageDeadlineController({
      rowId: 5865,
      launchAttemptId: 'pty-attempt-hung',
      persistStage: () => ({ changed: true }),
      persistTimeout: () => ({ changed: true }),
      persistSuccess: info => successful.push(info),
      loadFactor: 1.5,
      attempt: 1,
      setTimer: (callback) => {
        fireTimer = callback;
        return 1;
      },
      clearTimer: () => {},
      onTimeout: info => timeoutEvents.push(info),
    });

    const run = controller.run('process_spawn', () => spawn)
      .then(() => null, error => error);
    await Promise.resolve();
    await Promise.resolve();
    fireTimer();
    assert.equal(controller.operationInFlight, true);
    assert.equal(timeoutEvents.length, 1);
    assert.equal(timeoutEvents[0].stage, 'process_spawn');
    assert.equal(timeoutEvents[0].baseMs, PRE_REGISTRATION_STAGE_TIMEOUT_MS.process_spawn);
    assert.equal(timeoutEvents[0].timeoutMs, PRE_REGISTRATION_STAGE_TIMEOUT_MS.process_spawn);
    assert.equal(timeoutEvents[0].attempt, 1);
    assert.equal(timeoutEvents[0].loadFactor, 1);

    resolveSpawn({ pid: 58651 });
    const error = await run;
    assert.equal(error.code, 'LAUNCH_STAGE_TIMEOUT');
    assert.equal(error.operationSettled, true);
    assert.deepEqual(error.operationResult, { pid: 58651 });
    assert.equal(controller.ownershipActive, true);
    assert.equal(controller.continuationEligible, false);
    assert.equal(controller.complete(), true);
    assert.equal(successful.length, 0, 'a censored timeout must never become a successful duration sample');
  });
});
