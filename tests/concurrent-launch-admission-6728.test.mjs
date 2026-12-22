import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LAUNCH_ADMISSION_DEFAULTS,
  LAUNCH_PRESSURE_STATES,
  createLaunchAdmissionController,
  isTransientLaunchAdmissionReason,
} from '../src/launch-admission-controller.js';
import { provisionAntigravityWorktreeAsync } from '../src/antigravity-isolation.js';
import {
  DEPENDENCY_POOL_SIZE,
  ensureRunLifecycleSchema,
  makeIsolationClaimHook,
} from '../src/worktree-run-isolation.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const scratchRoot = resolve('.orbit', 'tmp');

test('bounded launch pressure pauses only new admission and recovers with hysteresis', () => {
  let clock = 10_000;
  let eventLoop = { delayMs: 0 };
  const transitions = [];
  const controller = createLaunchAdmissionController({
    now: () => clock,
    getCapacitySnapshot: () => ({ eventLoop }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
    onStateChange: transition => transitions.push(transition),
  });

  const repoA = controller.tryAcquire({ project: 'repo-a', queueRowId: 1, source: 'fixture' });
  const repoB = controller.tryAcquire({ project: 'repo-b', queueRowId: 2, source: 'fixture' });
  assert.equal(repoA.granted && repoB.granted, true);

  eventLoop = { lastBudgetBreach: { durationMs: 501, atMs: clock } };
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.DEGRADED);
  assert.equal(repoA.lease.recheck('worktree_preparation').continuation, 'already-admitted');
  assert.equal(repoB.lease.recheck('process_spawn').allowed, true);
  // Constitution 1.4 (launches are ungateable), enforced 2026-08-29 after this
  // refusal blocked all nineteen queued prompts across six unrelated projects
  // at once on a ~270ms event-loop reading, with no seconds-scale exit. The
  // pressure state is still OBSERVED and the deferral still RECORDED for
  // telemetry -- only the refusal is gone.
  const repoCUnderPressure = controller.tryAcquire({ project: 'repo-c', queueRowId: 3, source: 'fixture' });
  assert.equal(repoCUnderPressure.granted, true, 'no node-global capacity gate may refuse a launch');
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.DEGRADED,
    'pressure is still measured and reported; only the refusal was removed');

  eventLoop = { delayMs: LAUNCH_ADMISSION_DEFAULTS.eventLoopExitMs };
  clock += LAUNCH_ADMISSION_DEFAULTS.pressureObservationWindowMs + 1;
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.RECOVERING);
  assert.equal(controller.tryAcquire({ project: 'repo-c', queueRowId: 3 }).granted, true,
    'recovering is a telemetry state, not a launch refusal');
  clock += LAUNCH_ADMISSION_DEFAULTS.recoveryStableMs - 1;
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.RECOVERING);
  clock += 1;
  controller.refresh();
  assert.equal(controller.snapshot().pressure.state, LAUNCH_PRESSURE_STATES.HEALTHY);
  const repoC = controller.tryAcquire({ project: 'repo-c', queueRowId: 3, source: 'fixture' });
  assert.equal(repoC.granted, true);

  assert.deepEqual(transitions.map(row => `${row.from}->${row.to}`), [
    'healthy->degraded',
    'degraded->recovering',
    'recovering->healthy',
  ]);
  assert.equal(controller.snapshot().monitoringOnly, true, '1.4: observe and report, never refuse');
  // 5, not 3: the two acquisitions taken while degraded/recovering are now
  // granted rather than refused, so they hold leases like any other launch.
  assert.equal(controller.snapshot().activeOwnerCount, 5);
  repoA.lease.release();
  repoB.lease.release();
  repoC.lease.release();
});

test('three projects sustain three simultaneous launch owners instead of node-global single occupancy', () => {
  assert.equal(LAUNCH_ADMISSION_DEFAULTS.monitoringOnly, true);
  assert.equal(LAUNCH_ADMISSION_DEFAULTS.boundedPressureDeferral, false);
  const controller = createLaunchAdmissionController();
  for (let cycle = 0; cycle < 12; cycle += 1) {
    const launches = ['repo-a', 'repo-b', 'repo-c'].map((project, index) => controller.tryAcquire({
      project,
      queueRowId: cycle * 10 + index + 1,
      source: 'sustained-fixture',
    }));
    assert.ok(launches.every(launch => launch.granted));
    assert.equal(controller.snapshot().activeOwnerCount, 3);
    launches.forEach(launch => launch.lease.release('process-registered'));
    assert.equal(controller.snapshot().activeOwnerCount, 0);
  }
});

test('only the bounded infrastructure-pressure reason is a transient launch refusal', () => {
  assert.equal(isTransientLaunchAdmissionReason('infrastructure-pressure:degraded'), true);
  assert.equal(isTransientLaunchAdmissionReason('infrastructure-pressure:recovering'), true);
  for (const retiredReason of [
    'event-loop-pressure:529ms',
    'git-lane-aged:16000ms',
    'deferred-io-aged:11000ms',
    'heavy-launch-capacity:1/1',
    'pty-broker-unavailable',
  ]) {
    assert.equal(isTransientLaunchAdmissionReason(retiredReason), false, retiredReason);
  }
});

test('slot 1 cleanup never pins a launch when slots 4 and 5 are free', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      status TEXT,
      metadata TEXT,
      sandbox_session_id INTEGER,
      cwd_override TEXT,
      coordinator_id INTEGER,
      owner_pid INTEGER,
      launch_attempt_id TEXT,
      prompt_number TEXT
    )`);
    ensureRunLifecycleSchema(db);
    const insertSlot = db.prepare(`INSERT INTO worktree_dependency_pool
      (slug, slot_id, worktree_path, state, created_at, updated_at)
      VALUES ('orbit', ?, ?, ?, 'fixture', 'fixture')`);
    insertSlot.run(1, 'C:/pool/slot-1', 'cleanup-pending');
    insertSlot.run(2, 'C:/pool/slot-2', 'owned');
    insertSlot.run(3, 'C:/pool/slot-3', 'owned');
    insertSlot.run(4, 'C:/pool/slot-4', 'available');
    insertSlot.run(5, 'C:/pool/slot-5', 'available');
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (6781, 'orbit', 'launching', '{}')").run();

    const hook = makeIsolationClaimHook({
      slug: 'orbit',
      projectRoot: 'C:/project',
      canonicalRef: 'refs/heads/master',
      baselineCommit: 'a'.repeat(40),
      dependencyMode: 'pool',
      poolSlotLimit: DEPENDENCY_POOL_SIZE,
    });
    const ownership = hook(db, 6781);
    assert.equal(ownership.slotId, 4);
    assert.equal(ownership.worktreePath, 'C:/pool/slot-4');
    assert.equal(db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'cleanup-pending');
  } finally {
    db.close();
  }
});

test('Antigravity launch provisioning is async and keeps timer progress during a three-launch burst', async () => {
  mkdirSync(scratchRoot, { recursive: true });
  const fixtureRoot = mkdtempSync(join(scratchRoot, 'ungateable-provision-'));
  const baseCommit = 'b'.repeat(40);
  let timerTicks = 0;
  let maxTimerGapMs = 0;
  let lastTimerAt = performance.now();
  const timer = setInterval(() => {
    const current = performance.now();
    maxTimerGapMs = Math.max(maxTimerGapMs, current - lastTimerAt);
    lastTimerAt = current;
    timerTicks += 1;
  }, 2);
  const runGitImpl = async (cwd, args) => {
    await new Promise(resolvePromise => setTimeout(resolvePromise, 8));
    if (args[0] === 'rev-parse' && args[1]?.startsWith('refs/heads/')) return { ok: false, status: 1, stdout: '', stderr: '' };
    if (args[0] === 'worktree' && args[1] === 'add') {
      mkdirSync(args.at(-2), { recursive: true });
      return { ok: true, status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'HEAD') return { ok: true, status: 0, stdout: baseCommit, stderr: '' };
    if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return { ok: true, status: 0, stdout: join(cwd, '.git'), stderr: '' };
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };

  try {
    const launches = Array.from({ length: 3 }, (_, index) => {
      const worktreePath = join(fixtureRoot, `repo-${index + 1}`);
      return provisionAntigravityWorktreeAsync({
        canonicalRoot: fixtureRoot,
        runGitImpl,
        claim: {
          queue_row_id: index + 1,
          session_id: `session-${index + 1}`,
          slug: `repo-${index + 1}`,
          worktree_path: worktreePath,
          execution_branch: `orbit/agy/q${index + 1}`,
          canonical_head_at_claim: baseCommit,
        },
      });
    });
    const provisioned = await Promise.all(launches);
    assert.equal(provisioned.length, 3);
    assert.ok(timerTicks >= 5, `expected timer progress while provisioning, observed ${timerTicks} tick(s)`);
    assert.ok(maxTimerGapMs < 100, `launch-attributed timer gap ${maxTimerGapMs}ms exceeded budget`);
  } finally {
    clearInterval(timer);
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('server launch wiring uses worker-backed async provisioning and has no global capacity wait path', () => {
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const spawn = readFileSync(join(root, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const isolation = readFileSync(join(root, 'src', 'antigravity-isolation.js'), 'utf8');
  assert.match(server, /provisionAntigravityWorktreeAsync as provisionAntigravityWorktree/);
  assert.match(server, /reserveAntigravityRunClaimAsync as reserveAntigravityRunClaim/);
  assert.match(spawn, /await provisionAntigravityWorktree\(/);
  assert.match(spawn, /await reserveAntigravityRunClaim\(/);
  assert.match(isolation, /runGitInWorker\(cwd, args/);
  // #6854 deleted the node-global admission gate from the launch path
  // (constitution 1.4: launches are ungateable). The controller survives only
  // as the parked performance-qualification harness's pressure library, so the
  // launch wiring must NOT consult it and must not defer a row on pressure.
  assert.doesNotMatch(server, /launchAdmission|configureLaunchAdmissionController/);
  assert.doesNotMatch(server, /gate: 'infrastructure-pressure'/);
  assert.match(server, /raiseOrbitServerPriority\(\)/);
  assert.match(server, /PRIORITY_ABOVE_NORMAL/);
  assert.doesNotMatch(server, /queueRecordLaunchCapacityWait|global_capacity_during_scan|node_launch_capacity/);
});
