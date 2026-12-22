import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  createLaunchStageDeadlineController,
  LaunchStageTimeoutError,
} from '../src/launch-stage-deadline.js';
import { terminateSpawnOrphanAndWait } from '../src/spawn-failure-guards.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createManualTimers() {
  let nextId = 1;
  const callbacks = new Map();
  const cleared = new Set();
  return {
    setTimer(callback) {
      const id = nextId++;
      callbacks.set(id, callback);
      return { id, unref() {} };
    },
    clearTimer(timer) {
      if (timer?.id) cleared.add(timer.id);
    },
    fire(id) {
      callbacks.get(id)?.();
    },
    ids() {
      return [...callbacks.keys()];
    },
    wasCleared(id) {
      return cleared.has(id);
    },
  };
}

test('PROMPT #5863 settlement before deadline cancels the generation timer', async () => {
  const timers = createManualTimers();
  const controller = createLaunchStageDeadlineController({
    rowId: 1,
    launchAttemptId: 'attempt-settles-first',
    persistStage: () => ({ changed: true }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const result = await controller.run('repository_status', async () => 'ready');
  assert.equal(result, 'ready');
  assert.equal(timers.wasCleared(timers.ids()[0]), true);
  assert.equal(controller.deadlineFired, false);
  assert.equal(controller.operationSettled, true);
  assert.equal(controller.continuationEligible, true);
});

test('PROMPT #5863 post-timeout rejection preserves timeout authority and diagnostic cause', async () => {
  let rejectOperation;
  const operation = new Promise((_, reject) => { rejectOperation = reject; });
  const controller = createLaunchStageDeadlineController({
    rowId: 2,
    launchAttemptId: 'attempt-rejects-late',
    stageTimeouts: { repository_snapshot: 15 },
    persistStage: () => ({ changed: true }),
    persistTimeout: () => ({ changed: true }),
  });
  const result = controller.run('repository_snapshot', () => operation).catch((error) => error);
  await sleep(35);
  const lateError = new Error('late repository rejection');
  rejectOperation(lateError);
  const timeout = await result;
  assert.equal(timeout instanceof LaunchStageTimeoutError, true);
  assert.equal(timeout.operationSettled, true);
  assert.equal(timeout.operationError, lateError);
  assert.equal(timeout.cause, lateError);
  assert.match(timeout.message, /timed out/i);
});

test('PROMPT #5863 a stale timer cannot affect a newer stage generation', async () => {
  const timers = createManualTimers();
  const controller = createLaunchStageDeadlineController({
    rowId: 3,
    launchAttemptId: 'attempt-stale-timer',
    persistStage: () => ({ changed: true }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  await controller.enter('claimed');
  const firstTimer = timers.ids()[0];
  await controller.enter('marker_scan');
  const secondTimer = timers.ids()[1];
  assert.equal(timers.wasCleared(firstTimer), true);
  timers.fire(firstTimer);
  assert.equal(controller.stage, 'marker_scan');
  assert.equal(controller.deadlineFired, false);
  assert.equal(controller.continuationEligible, true);
  timers.fire(secondTimer);
  assert.equal(controller.deadlineFired, true);
  assert.equal(controller.ownershipActive, true);
});

test('PROMPT #5863 enter-only timeout retains ownership and surfaces at the next boundary', async () => {
  const timers = createManualTimers();
  let resolveEvidence;
  const evidence = new Promise((resolve) => { resolveEvidence = resolve; });
  const controller = createLaunchStageDeadlineController({
    rowId: 4,
    launchAttemptId: 'attempt-enter-only',
    persistStage: () => ({ changed: true }),
    persistTimeout: () => evidence,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  await controller.enter('claimed');
  timers.fire(timers.ids()[0]);
  assert.equal(controller.ownershipActive, true);
  assert.equal(controller.operationInFlight, false);
  assert.equal(controller.error.operationSettled, true);
  assert.throws(
    () => controller.assertActive('claimed'),
    (error) => error instanceof LaunchStageTimeoutError
      && error.stage === 'claimed'
      && error.operationSettled === true,
  );
  let boundarySettled = false;
  const boundary = controller.enter('marker_scan')
    .then(() => null, (error) => error)
    .finally(() => { boundarySettled = true; });
  await Promise.resolve();
  assert.equal(boundarySettled, false, 'next async boundary must await timeout evidence');
  resolveEvidence({ changed: true });
  const timeout = await boundary;
  assert.equal(timeout instanceof LaunchStageTimeoutError, true);
  assert.equal(timeout.operationSettled, true);
  assert.equal(await controller.awaitTimeoutEvidence(), true);
  await assert.rejects(
    controller.enter('marker_scan'),
    (error) => error instanceof LaunchStageTimeoutError && error.stage === 'claimed',
  );
});

test('PROMPT #5863 a delayed spawn result is disposable and exits before ownership release', async () => {
  const controller = createLaunchStageDeadlineController({
    rowId: 5,
    launchAttemptId: 'attempt-delayed-spawn',
    stageTimeouts: { process_spawn: 15 },
    persistStage: () => ({ changed: true }),
    persistTimeout: () => ({ changed: true }),
  });
  const result = controller.run('process_spawn', async () => {
    await sleep(35);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    return child;
  }).catch((error) => error);

  const timeout = await result;
  assert.equal(timeout instanceof LaunchStageTimeoutError, true);
  assert.equal(timeout.operationSettled, true);
  assert.ok(Number(timeout.operationResult?.pid) > 0);
  const child = timeout.operationResult;
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(isAlive(child.pid), true);
  const exited = await terminateSpawnOrphanAndWait(child, {
    label: 'PROMPT #5863 delayed spawn fixture',
    isAlive,
    terminate: (_pid, target) => target.kill(),
  });
  assert.equal(exited, true);
  assert.equal(isAlive(child.pid), false);
  assert.equal(controller.ownershipActive, true, 'outer owner releases only after disposal proof');
  assert.equal(controller.complete(), true);
});

test('PROMPT #5863 real SQLite launch claim stays fenced through timeout and recovery', async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-launch-ownership-5863-'));
  const projectsRoot = path.join(state, 'projects');
  await mkdir(projectsRoot, { recursive: true });
  await writeFile(path.join(state, 'config.json'), JSON.stringify({ projectsRoot, projects: {} }));
  try {
    const { stdout } = await execFileAsync(electron, [
      path.join(root, 'tests', 'fixtures', 'launch-ownership-retention-5863.mjs'),
    ], {
      cwd: root,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_CONFIG_DIR: state,
      },
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(result.ok, true);
    assert.notEqual(result.attempt, result.secondAttempt);
    assert.equal(result.overlappingLaunches, 0);
    assert.equal(result.failureCount, 1);
    assert.equal(result.releaseEvents, 1);
    assert.equal(result.recoveryIgnored, 1);
    assert.deepEqual(
      result.enterOnly.map(({ stage, failureCount, releaseEvents }) => ({ stage, failureCount, releaseEvents })),
      [
        { stage: 'claimed', failureCount: 1, releaseEvents: 1 },
        { stage: 'marker_scan', failureCount: 1, releaseEvents: 1 },
      ],
    );
    assert.ok(result.enterOnly.every(({ attempt, retryAttempt }) => attempt !== retryAttempt));
  } finally {
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
