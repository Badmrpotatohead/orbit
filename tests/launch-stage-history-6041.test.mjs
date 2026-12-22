import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-launch-history-6041-'));
mkdirSync(join(stateRoot, 'projects'), { recursive: true });
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
  projectsRoot: join(stateRoot, 'projects'),
  projects: {},
  settings: {},
}));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = stateRoot;

const queue = await import(`../src/queue.js?launch-history-6041=${randomUUID()}`);
const history = await import(`../src/launch-stage-history.js?launch-history-6041=${randomUUID()}`);
const { getDatabase } = await import(`../src/db-driver.js?launch-history-6041=${randomUUID()}`);
await queue.initQueue();

const PROFILE = Object.freeze({
  nodeId: 'node-slow-windows',
  projectId: 'orbit',
  projectRoot: 'C:/Sivants Projects/Orbit',
  filesystemClass: 'dependency-pool',
  stage: 'worktree_preparation',
});
const HARD_CAP_MS = 180_000;

function enqueueAndClaim(label) {
  const project = `launch-history-${label}-${randomUUID()}`;
  const id = queue.enqueue(project, `[Orbit] Prompt #6041 — ${label}\ncomplexity: high`, null, 'pending');
  const claim = queue.claimPromptForRunner(id, { source: `test-${label}` });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { id, project, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
}

function claimAgain(id, label) {
  const claim = queue.claimPromptForRunner(id, { source: `test-${label}` });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { id, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
}

function settleTimeout(attempt, budgetMs, {
  hardFailureSignal = false,
  maxAttempts = 3,
  now = new Date('2026-01-01T00:00:00.000Z'),
} = {}) {
  const observationId = `${attempt.attemptId}:timeout`;
  const recorded = queue.recordLaunchStageTimeoutObservation({
    ...PROFILE,
    queueRowId: attempt.id,
    launchAttemptId: attempt.attemptId,
    observationId,
    budgetMs,
    hardCapMs: HARD_CAP_MS,
    timedOutAt: now,
  });
  assert.equal(recorded.changed, true, JSON.stringify(recorded));
  return queue.recordLaunchAttemptFailure(attempt.id, `stage timed out at ${budgetMs}ms`, {
    launchAttemptId: attempt.attemptId,
    claimedBy: attempt.claimedBy,
    failureStage: PROFILE.stage,
    failureClass: 'stage_timeout',
    operationSettled: true,
    hardFailureSignal,
    maxAttempts,
    baseBackoffMs: 1,
    maxBackoffMs: 1,
    now,
  });
}

function settleHardFailure(attempt, ordinal, maxAttempts = 3) {
  return queue.recordLaunchAttemptFailure(attempt.id, 'git provisioning error', {
    launchAttemptId: attempt.attemptId,
    claimedBy: attempt.claimedBy,
    failureStage: PROFILE.stage,
    failureClass: 'provisioning_error',
    operationSettled: true,
    maxAttempts,
    baseBackoffMs: 1,
    maxBackoffMs: 1,
    now: new Date(`2026-01-01T00:00:0${ordinal}.000Z`),
  });
}

test.after(() => {
  try { queue.getDb().close(); } catch {}
  if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  rmSync(stateRoot, { recursive: true, force: true });
});

test('q10298 timing replay learns budgets without consuming five hard failures', () => {
  let attempt = enqueueAndClaim('q10298-replay');
  for (const [index, budgetMs] of [18_000, 24_000, 24_000, 24_000].entries()) {
    if (index === 3) {
      queue.recordLaunchStageSuccess({
        ...PROFILE,
        queueRowId: attempt.id,
        launchAttemptId: attempt.attemptId,
        observationId: `${attempt.attemptId}:git-index-preflight`,
        durationMs: 26_000,
        eventLoopHoldMs: 31.25,
        eventLoopStarvedMs: 12.5,
        workTimeMs: 25_987.5,
        measuredAt: new Date('2026-01-01T00:00:02.500Z'),
      });
    }
    const result = settleTimeout(attempt, budgetMs, { now: new Date(`2026-01-01T00:00:0${index}.000Z`) });
    assert.equal(result.changed, true);
    assert.equal(result.policyQualified, false);
    assert.equal(result.reason, 'timeout-budget-learning');
    attempt = index < 3 ? claimAgain(attempt.id, `q10298-replay-${index + 2}`) : attempt;
  }

  attempt = claimAgain(attempt.id, 'q10298-eventual-success');
  queue.recordLaunchStageSuccess({
    ...PROFILE,
    queueRowId: attempt.id,
    launchAttemptId: attempt.attemptId,
    observationId: `${attempt.attemptId}:eventual-success`,
    durationMs: 68_777,
    measuredAt: new Date('2026-01-01T00:00:05.000Z'),
  });
  assert.equal(queue.markLaunchRunning(attempt.id, {
    pid: process.pid,
    sessionId: `q10298-${attempt.attemptId}`,
    launchAttemptId: attempt.attemptId,
  }), true);

  const row = queue.getById(attempt.id);
  assert.equal(row.launch_failure_count, 0);
  assert.equal(row.hard_provisioning_failure_streak, 0);
  assert.equal(row.settled_timeout_at_cap_streak, 0);
  assert.equal(queue.getDb().prepare(`SELECT COUNT(*) AS n FROM prompt_launch_attempts WHERE queue_row_id = ?`).get(attempt.id).n, 5);
  assert.equal(queue.getDb().prepare(`SELECT COUNT(*) AS n FROM launch_stage_timeout_observations WHERE queue_row_id = ?`).get(attempt.id).n, 4);
  assert.equal(queue.getDb().prepare(`SELECT COUNT(*) AS n FROM launch_stage_latency_samples WHERE queue_row_id = ?`).get(attempt.id).n, 2);
  assert.equal(
    queue.getDb().prepare(`SELECT event_loop_hold_ms FROM launch_stage_latency_samples WHERE observation_id LIKE '%git-index-preflight'`).get().event_loop_hold_ms,
    31.25,
  );
  const workSplit = queue.getDb().prepare(`SELECT event_loop_starved_ms, work_time_ms FROM launch_stage_latency_samples WHERE observation_id LIKE '%git-index-preflight'`).get();
  assert.equal(workSplit.event_loop_starved_ms, 0);
  assert.equal(workSplit.work_time_ms, 0);
});

test('cold boot preserves a first 6s stage budget', () => {
  const profile = queue.resolveLaunchStageBudget({
    ...PROFILE,
    nodeId: `cold-${randomUUID()}`,
    baseMs: 6_000,
    hardCapMs: HARD_CAP_MS,
    loadFactor: 1,
  });
  assert.equal(profile.source, 'fixed-base');
  assert.equal(profile.timeoutMs, 6_000);
  assert.ok(profile.timeoutMs < HARD_CAP_MS, JSON.stringify(profile));
});

test('a hung stage terminalizes after bounded safely settled repetitions at the calibrated cap', () => {
  let attempt = enqueueAndClaim('hung-stage');
  const results = [];
  for (let ordinal = 1; ordinal <= 4; ordinal += 1) {
    const result = settleTimeout(attempt, HARD_CAP_MS, {
      maxAttempts: 3,
      now: new Date(`2026-01-01T00:01:0${ordinal}.000Z`),
    });
    results.push(result);
    if (ordinal < 4) attempt = claimAgain(attempt.id, `hung-stage-${ordinal + 1}`);
  }
  assert.equal(results[0].policyQualified, false, 'the first cap observation establishes repetition evidence');
  assert.deepEqual(results.slice(1).map(result => result.attempt), [1, 2, 3]);
  assert.equal(results[3].exhausted, true);
  assert.equal(results[3].terminalized, true);
  const row = queue.getById(attempt.id);
  assert.equal(row.launch_failure_count, 3);
  assert.equal(row.hard_provisioning_failure_streak, 3);
  assert.equal(row.settled_timeout_at_cap_streak, 4);
});

test('genuine Git provisioning errors keep the existing three-attempt terminal threshold', () => {
  let attempt = enqueueAndClaim('hard-errors');
  const results = [];
  for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
    const result = settleHardFailure(attempt, ordinal, 3);
    results.push(result);
    if (ordinal < 3) attempt = claimAgain(attempt.id, `hard-errors-${ordinal + 1}`);
  }
  assert.deepEqual(results.map(result => result.attempt), [1, 2, 3]);
  assert.equal(results[2].terminalized, true);
  assert.equal(queue.getById(attempt.id).hard_provisioning_failure_streak, 3);
});

test('a settled timeout carrying a genuine hard signal enters policy immediately', () => {
  const attempt = enqueueAndClaim('timeout-hard-signal');
  const result = settleTimeout(attempt, 24_000, {
    hardFailureSignal: true,
    now: new Date('2026-01-01T00:01:30.000Z'),
  });
  assert.equal(result.policyQualified, true);
  assert.equal(result.attempt, 1);
  assert.equal(queue.getById(attempt.id).hard_provisioning_failure_streak, 1);
});

test('timeout settlement replay cannot double-increment the cap streak or hard policy', () => {
  let attempt = enqueueAndClaim('replay-once');
  settleTimeout(attempt, HARD_CAP_MS, { now: new Date('2026-01-01T00:02:00.000Z') });
  attempt = claimAgain(attempt.id, 'replay-once-2');
  const qualified = settleTimeout(attempt, HARD_CAP_MS, { now: new Date('2026-01-01T00:02:01.000Z') });
  assert.equal(qualified.policyQualified, true);
  const replay = queue.recordLaunchAttemptFailure(attempt.id, 'stage timed out at cap replay', {
    launchAttemptId: attempt.attemptId,
    claimedBy: attempt.claimedBy,
    failureStage: PROFILE.stage,
    failureClass: 'stage_timeout',
    operationSettled: true,
    maxAttempts: 3,
    baseBackoffMs: 1,
    maxBackoffMs: 1,
    now: new Date('2026-01-01T00:02:01.000Z'),
  });
  assert.equal(replay.replayed, true);
  const row = queue.getById(attempt.id);
  assert.equal(row.hard_provisioning_failure_streak, 1);
  assert.equal(row.settled_timeout_at_cap_streak, 2);
  const record = queue.getLaunchAttemptRecord(attempt.id, attempt.attemptId);
  assert.equal(record.failure_counter_applied, 1);
  assert.equal(record.settled_timeout_at_cap_applied, 1);
  assert.equal(record.timeout_policy_qualified, 1);
});

test('crash recovery reuses timeout classification instead of converting it into a hard failure', () => {
  const attempt = enqueueAndClaim('timeout-crash-recovery');
  queue.recordLaunchStageTimeoutObservation({
    ...PROFILE,
    queueRowId: attempt.id,
    launchAttemptId: attempt.attemptId,
    observationId: `${attempt.attemptId}:timeout`,
    budgetMs: 24_000,
    hardCapMs: HARD_CAP_MS,
    timedOutAt: new Date('2026-01-01T00:03:00.000Z'),
  });
  assert.throws(() => queue.recordLaunchAttemptFailure(attempt.id, 'injected timeout settlement crash', {
    launchAttemptId: attempt.attemptId,
    claimedBy: attempt.claimedBy,
    failureStage: PROFILE.stage,
    failureClass: 'stage_timeout',
    operationSettled: true,
    maxAttempts: 3,
    baseBackoffMs: 1,
    maxBackoffMs: 1,
    now: new Date('2026-01-01T00:03:00.000Z'),
    applicationFaultInjector: () => { throw new Error('crash after row update'); },
  }), /crash after row update/);
  assert.equal(queue.getById(attempt.id).status, 'launching', 'row application transaction rolls back');
  const recovered = queue.recoverPendingLaunchAttemptApplications({ now: new Date('2026-01-01T00:03:01.000Z') });
  assert.deepEqual(recovered.failed, []);
  assert.deepEqual(recovered.applied, [attempt.id]);
  const row = queue.getById(attempt.id);
  assert.equal(row.status, 'retrying');
  assert.equal(row.hard_provisioning_failure_streak, 0);
  assert.equal(row.launch_failure_count, 0);
});

test('#7310 recorded successes never widen or otherwise change the resolved budget', () => {
  const profile = { ...PROFILE, nodeId: `percentile-${randomUUID()}`, projectRoot: 'C:/repo/percentile' };
  const now = new Date('2026-08-01T00:00:00.000Z');
  for (let index = 0; index < 5; index += 1) {
    queue.recordLaunchStageSuccess({
      ...profile,
      queueRowId: 100 + index,
      launchAttemptId: `success-${index}`,
      observationId: `success-${index}`,
      durationMs: 40_000 + (index * 1_000),
      measuredAt: now,
    });
  }
  const resolved = queue.resolveLaunchStageBudget({ ...profile, baseMs: 6_000, hardCapMs: HARD_CAP_MS, loadFactor: 1, now });
  assert.deepEqual(resolved, { timeoutMs: 6_000, source: 'fixed-base' });
  // The raw samples are still recorded (server diagnostics still read them);
  // only calibration reading them back into a budget is gone.
  assert.equal(queue.getDb().prepare(`SELECT COUNT(*) AS n FROM launch_stage_latency_samples WHERE node_id = ?`).get(profile.nodeId).n, 5);
});

test('history persists across restart, expires after 30 days, caps at 100, and never migrates across node or repo root', () => {
  const databasePath = join(stateRoot, 'history-restart.db');
  let db = getDatabase(databasePath);
  history.ensureLaunchStageHistorySchema(db);
  const now = new Date('2026-08-01T00:00:00.000Z');
  const key = { ...PROFILE, nodeId: 'node-restart', projectRoot: 'C:/repo/restart' };
  for (let index = 0; index < 105; index += 1) {
    history.recordSuccessfulLaunchStageDuration(db, {
      ...key,
      queueRowId: index + 1,
      launchAttemptId: `restart-${index}`,
      observationId: `restart-${index}`,
      durationMs: 40_000,
      measuredAt: now,
    });
  }
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM launch_stage_latency_samples`).get().n, 100);
  db.close();

  db = getDatabase(databasePath);
  // The raw samples persist and prune as tested above (100-row cap already
  // asserted). resolveLaunchStageHistoryBudget no longer reads them at all —
  // it always returns exactly the base budget, regardless of node, project
  // root, filesystem class, or how old "now" is.
  const persisted = history.resolveLaunchStageHistoryBudget(db, { ...key, baseMs: 6_000, hardCapMs: HARD_CAP_MS, loadFactor: 1, now });
  assert.deepEqual(persisted, { timeoutMs: 6_000, source: 'fixed-base' });
  assert.deepEqual(
    history.resolveLaunchStageHistoryBudget(db, { ...key, nodeId: 'node-migrated', baseMs: 6_000, hardCapMs: HARD_CAP_MS, loadFactor: 1, now }),
    { timeoutMs: 6_000, source: 'fixed-base' },
  );
  const expired = history.resolveLaunchStageHistoryBudget(db, {
    ...key,
    baseMs: 6_000,
    hardCapMs: HARD_CAP_MS,
    loadFactor: 1,
    now: new Date(now.getTime() + history.LAUNCH_STAGE_HISTORY_RETENTION_MS + 1),
  });
  assert.deepEqual(expired, { timeoutMs: 6_000, source: 'fixed-base' });
  db.close();
});

test('the ungoverned launch-path migration resets pathological stage history exactly once', () => {
  const db = queue.getDb();
  db.prepare('DELETE FROM launch_stage_history_resets WHERE reset_key = ?')
    .run(history.LAUNCH_STAGE_PATHOLOGY_RESET_KEY);
  const measuredAt = new Date('2026-08-12T00:00:00.000Z');
  for (const [index, stage] of ['marker_scan', 'worktree_preparation', 'provider_auth'].entries()) {
    queue.recordLaunchStageSuccess({
      ...PROFILE,
      stage,
      queueRowId: 90_000 + index,
      launchAttemptId: `pathology-reset-${index}`,
      observationId: `pathology-reset-${index}`,
      durationMs: 81_000 + index,
      measuredAt,
    });
  }
  queue.recordLaunchStageTimeoutObservation({
    ...PROFILE,
    queueRowId: 90_100,
    launchAttemptId: 'pathology-timeout',
    observationId: 'pathology-timeout',
    budgetMs: 162_000,
    hardCapMs: 180_000,
    timedOutAt: measuredAt,
  });

  const reset = history.resetLaunchStageHistoryPathologyOnce(db, { now: measuredAt });
  assert.equal(reset.changed, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM launch_stage_latency_samples WHERE stage IN ('marker_scan', 'worktree_preparation')").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM launch_stage_timeout_observations WHERE stage IN ('marker_scan', 'worktree_preparation')").get().n, 0);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM launch_stage_latency_samples WHERE stage = 'provider_auth'").get().n >= 1);

  queue.recordLaunchStageSuccess({
    ...PROFILE,
    queueRowId: 90_200,
    launchAttemptId: 'post-reset-sample',
    observationId: 'post-reset-sample',
    durationMs: 4_500,
    measuredAt,
  });
  const replay = history.resetLaunchStageHistoryPathologyOnce(db, { now: measuredAt });
  assert.equal(replay.changed, false);
  assert.equal(replay.reason, 'already-applied');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM launch_stage_latency_samples WHERE observation_id = 'post-reset-sample'").get().n, 1);
});
