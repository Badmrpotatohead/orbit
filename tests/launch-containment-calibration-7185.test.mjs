// #7185 — the two durable halves of containment:
//
//   1. Calibration must not learn from attempts that were thrown away. The raw
//      timing observation is retained unchanged; a separate invalidation fact
//      removes it from budget resolution, and it sweeps the attempt's earlier
//      samples too.
//   2. Queue waiting must not exhaust the hard-failure retry budget. Seven rows
//      (q11629, q11633, q11637-q11640, q11608) were parked after three
//      "exceeded the 180000ms deadline during worktree-provisioning-and-
//      process-registration" observations each, none of which was a settled
//      provisioning failure. A genuinely settled failure must still be capped.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-launch-containment-7185-'));
mkdirSync(join(stateRoot, 'projects'), { recursive: true });
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
  projectsRoot: join(stateRoot, 'projects'),
  projects: {},
  settings: {},
}));
process.env.ORBIT_CONFIG_DIR = stateRoot;

const queue = await import(`../src/queue.js?containment-7185=${randomUUID()}`);
const history = await import(`../src/launch-stage-history.js?containment-7185=${randomUUID()}`);
await queue.initQueue();

const PROFILE = Object.freeze({
  nodeId: 'node-7185',
  projectId: 'orbit',
  projectRoot: 'C:/Sivants Projects/Orbit',
  filesystemClass: 'dependency-pool',
  stage: 'worktree_preparation',
});
const HARD_CAP_MS = 180_000;

function enqueueAndClaim(label) {
  const project = `containment-${label}-${randomUUID()}`;
  const id = queue.enqueue(project, `[Orbit] Prompt #7185 — ${label}\ncomplexity: high`, null, 'pending');
  const claim = queue.claimPromptForRunner(id, { source: `test-${label}` });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { id, project, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
}

test('invalidated launch-stage samples are retained but never calibrate', async (t) => {
  await t.test('a sample from an invalidated attempt is retained as raw evidence but never calibrates a budget', () => {
    const db = queue.getDb();
    const profile = { ...PROFILE, stage: `stage_${randomUUID().slice(0, 8)}` };
    // #7310 — resolveLaunchStageHistoryBudget no longer reads
    // launch_stage_latency_samples at all; it always returns the base budget.
    // Five clean samples exist only to prove that recording them changes nothing.
    for (let index = 0; index < 5; index += 1) {
      const attempt = enqueueAndClaim(`clean-${index}`);
      const recorded = history.recordSuccessfulLaunchStageDuration(db, {
        ...profile,
        queueRowId: attempt.id,
        launchAttemptId: attempt.attemptId,
        observationId: `clean-${index}-${randomUUID()}`,
        durationMs: 1_000,
        eventLoopHoldMs: 0,
      });
      assert.equal(recorded.changed, true);
    }
    const trusted = history.resolveLaunchStageHistoryBudget(db, {
      ...profile, baseMs: 1_000, hardCapMs: HARD_CAP_MS, loadFactor: 1,
    });
    assert.deepEqual(trusted, { timeoutMs: 1_000, source: 'fixed-base' });

    // A wildly slow sample measured under an attempt that was then thrown away.
    const discarded = enqueueAndClaim('discarded');
    const invalidated = history.recordInvalidatedLaunchStageDuration(db, {
      ...profile,
      queueRowId: discarded.id,
      launchAttemptId: discarded.attemptId,
      observationId: `discarded-${randomUUID()}`,
      durationMs: 175_000,
      eventLoopHoldMs: 40_000,
      reason: 'project-launch-deadline:worktree-provisioning',
    });
    assert.equal(invalidated.changed, true);

    const after = history.resolveLaunchStageHistoryBudget(db, {
      ...profile, baseMs: 1_000, hardCapMs: HARD_CAP_MS, loadFactor: 1,
    });
    assert.deepEqual(after, trusted, 'recording an invalidated sample must not change the resolved budget either');

    // ...and it is retained, unchanged, as evidence.
    const stored = db.prepare(`
      SELECT duration_ms, event_loop_hold_ms, invalidated_at, invalidation_reason
        FROM launch_stage_latency_samples
       WHERE queue_row_id = ? AND launch_attempt_id = ?
    `).get(discarded.id, discarded.attemptId);
    assert.equal(stored.duration_ms, 175_000, 'the raw observation is kept exactly as measured');
    assert.equal(stored.event_loop_hold_ms, 40_000);
    assert.ok(stored.invalidated_at, 'invalidation is recorded separately');
    assert.match(stored.invalidation_reason, /project-launch-deadline/);
  });

  await t.test('earlier samples from the same invalidated attempt are swept too', () => {
    const db = queue.getDb();
    const profile = { ...PROFILE, stage: `stage_${randomUUID().slice(0, 8)}` };
    const attempt = enqueueAndClaim('multi-stage');
    for (const stage of ['claimed', 'repository_status']) {
      history.recordSuccessfulLaunchStageDuration(db, {
        ...profile,
        stage,
        queueRowId: attempt.id,
        launchAttemptId: attempt.attemptId,
        observationId: `${stage}-${randomUUID()}`,
        durationMs: 500,
      });
    }
    const swept = history.invalidateLaunchStageSamplesForAttempt(db, {
      queueRowId: attempt.id,
      launchAttemptId: attempt.attemptId,
      reason: 'project-launch-deadline',
    });
    assert.equal(swept.invalidatedSamples, 2,
      'every stage this discarded attempt measured leaves the calibration set');

    const live = db.prepare(`
      SELECT COUNT(*) AS n FROM launch_stage_latency_samples
       WHERE queue_row_id = ? AND invalidated_at IS NULL
    `).get(attempt.id);
    assert.equal(live.n, 0);
    const retained = db.prepare(`
      SELECT COUNT(*) AS n FROM launch_stage_latency_samples WHERE queue_row_id = ?
    `).get(attempt.id);
    assert.equal(retained.n, 2, 'nothing is deleted');
  });

  await t.test('re-invalidating an already invalidated attempt is a no-op', () => {
    const db = queue.getDb();
    const attempt = enqueueAndClaim('replay');
    history.recordSuccessfulLaunchStageDuration(db, {
      ...PROFILE,
      queueRowId: attempt.id,
      launchAttemptId: attempt.attemptId,
      observationId: `replay-${randomUUID()}`,
      durationMs: 900,
    });
    const first = history.invalidateLaunchStageSamplesForAttempt(db, {
      queueRowId: attempt.id, launchAttemptId: attempt.attemptId, reason: 'first',
    });
    const second = history.invalidateLaunchStageSamplesForAttempt(db, {
      queueRowId: attempt.id, launchAttemptId: attempt.attemptId, reason: 'second',
    });
    assert.equal(first.invalidatedSamples, 1);
    assert.equal(second.invalidatedSamples, 0);
    const stored = db.prepare(`
      SELECT invalidation_reason FROM launch_stage_latency_samples WHERE queue_row_id = ?
    `).get(attempt.id);
    assert.equal(stored.invalidation_reason, 'first', 'the first recorded reason stands');
  });
});

test('queue waiting and settled provisioning failure are accounted separately', async (t) => {
  const retryOptions = {
    maxAttempts: 3,
    baseBackoffMs: 1,
    maxBackoffMs: 2,
  };

  await t.test('three unsettled launch-deadline waits do not exhaust the retry cap', () => {
    let attempt = enqueueAndClaim('waiting');
    const reason = 'Project orbit launch q1 exceeded the 180000ms deadline during '
      + 'worktree-provisioning-and-process-registration.';
    for (let round = 0; round < 3; round += 1) {
      const settled = queue.recordLaunchAttemptFailure(attempt.id, reason, {
        launchAttemptId: attempt.attemptId,
        claimedBy: attempt.claimedBy,
        failureStage: 'project_launch_deadline',
        failureClass: 'launch_deadline_wait',
        operationSettled: false,
        ...retryOptions,
      });
      assert.equal(settled.changed, true, JSON.stringify(settled));
      assert.equal(settled.exhausted, false,
        `waiting round ${round + 1} must not consume the hard-failure budget`);
      const row = queue.getById(attempt.id);
      assert.equal(row.status, 'retrying', `row must stay retryable after round ${round + 1}`);
      assert.equal(Number(row.hard_provisioning_failure_streak) || 0, 0,
        'the hard provisioning streak must be untouched by waiting');
      const claim = queue.claimPromptForRunner(attempt.id, { source: 'test-waiting-retry' });
      assert.equal(claim.ok, true, JSON.stringify(claim));
      attempt = { ...attempt, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
    }
  });

  await t.test('settled provisioning failures still respect the configured cap', () => {
    let attempt = enqueueAndClaim('settled-failure');
    const reason = 'worktree provisioning failed: dependency pool exhausted';
    let exhausted = false;
    for (let round = 0; round < 3 && !exhausted; round += 1) {
      const settled = queue.recordLaunchAttemptFailure(attempt.id, reason, {
        launchAttemptId: attempt.attemptId,
        claimedBy: attempt.claimedBy,
        failureStage: 'worktree_preparation',
        failureClass: 'hard_provisioning_failure',
        operationSettled: true,
        ...retryOptions,
      });
      assert.equal(settled.changed, true, JSON.stringify(settled));
      exhausted = settled.exhausted === true;
      if (exhausted) break;
      const claim = queue.claimPromptForRunner(attempt.id, { source: 'test-settled-retry' });
      assert.equal(claim.ok, true, JSON.stringify(claim));
      attempt = { ...attempt, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
    }
    assert.equal(exhausted, true, 'a real provisioning failure must still reach the cap');
    assert.equal(queue.getById(attempt.id).status, 'launch_failed');
  });

  await t.test('a settled launch-deadline observation is still a hard failure', () => {
    const attempt = enqueueAndClaim('settled-deadline');
    const settled = queue.recordLaunchAttemptFailure(attempt.id, 'deadline with settled preparation', {
      launchAttemptId: attempt.attemptId,
      claimedBy: attempt.claimedBy,
      failureStage: 'project_launch_deadline',
      failureClass: 'launch_deadline_wait',
      operationSettled: true,
      ...retryOptions,
    });
    assert.equal(settled.changed, true, JSON.stringify(settled));
    assert.equal(Number(queue.getById(attempt.id).hard_provisioning_failure_streak) || 0, 1,
      'once the operation has settled the observation is a real failure again');
  });
});
