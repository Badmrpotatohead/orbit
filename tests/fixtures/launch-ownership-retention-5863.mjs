import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  createLaunchStageDeadlineController,
  LaunchStageTimeoutError,
} from '../../src/launch-stage-deadline.js';

const queue = await import('../../src/queue.js');
await queue.initQueue();

const events = [];
queue.setQueueBroadcaster((event) => events.push(event));

async function exerciseEnterOnlyTimeout(stage, { priorStage = null } = {}) {
  const stageId = queue.enqueue(
    'launch-ownership-5863',
    `[Orbit] PROMPT #5863 — enter-only ${stage} fixture`,
    null,
    'pending',
  );
  const stageClaim = queue.claimPromptForRunner(stageId, {
    source: `prompt-5863-${stage}`,
    maxParallel: 4,
  });
  assert.equal(stageClaim.ok, true);
  const stageAttempt = stageClaim.row.launch_attempt_id;
  const stageOwner = stageClaim.row.claimed_by;
  let releaseEvidence;
  const evidenceFinished = new Promise((resolve) => { releaseEvidence = resolve; });
  const stageController = createLaunchStageDeadlineController({
    rowId: stageId,
    launchAttemptId: stageAttempt,
    stageTimeouts: { claimed: 20, marker_scan: 20 },
    persistStage: ({ rowId, launchAttemptId, stage: nextStage, timeoutMs, reason }) => queue.setLaunchStage(rowId, {
      launchAttemptId,
      stage: nextStage,
      timeoutMs,
      reason,
    }),
    persistTimeout: ({ rowId, launchAttemptId, stage: timedOutStage, reason }) => {
      const persisted = queue.markLaunchStageTimedOut(rowId, {
        launchAttemptId,
        stage: timedOutStage,
        reason,
      });
      return evidenceFinished.then(() => persisted);
    },
  });

  if (priorStage) await stageController.enter(priorStage);
  await stageController.enter(stage, {
    reason: stage === 'marker_scan' ? 'scan bypassed for an explicitly permitted launch' : null,
  });
  const beforeDeadline = queue.getById(stageId);
  const originalStartedAt = beforeDeadline.launch_stage_started_at;
  const originalDeadlineAt = beforeDeadline.launch_stage_deadline_at;
  await sleep(45);

  const timedOut = queue.getById(stageId);
  assert.equal(timedOut.status, 'launching');
  assert.equal(timedOut.launch_attempt_id, stageAttempt);
  assert.equal(timedOut.claimed_by, stageOwner);
  assert.equal(timedOut.launch_stage, stage);
  assert.equal(timedOut.launch_stage_started_at, originalStartedAt);
  assert.equal(timedOut.launch_stage_deadline_at, originalDeadlineAt);
  assert.match(timedOut.launch_stage_reason, /timed out/i);
  assert.equal(stageController.error.operationSettled, true);

  let boundarySettled = false;
  const boundary = stageController.enter('retry_recovery')
    .then(() => null, (error) => error)
    .finally(() => { boundarySettled = true; });
  await sleep(5);
  assert.equal(boundarySettled, false, 'queue transition must wait for timeout evidence completion');
  assert.equal(queue.getById(stageId).status, 'launching');
  assert.equal(
    queue.claimPromptForRunner(stageId, { source: `prompt-5863-${stage}-early-retry`, maxParallel: 4 }).ok,
    false,
  );

  const recovery = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 1,
    now: Date.now() + 60_000,
  });
  assert.ok(recovery.ignored.includes(stageId));
  assert.equal(queue.getById(stageId).launch_attempt_id, stageAttempt);

  releaseEvidence();
  const timeout = await boundary;
  assert.equal(timeout instanceof LaunchStageTimeoutError, true);
  assert.equal(timeout.operationSettled, true);
  assert.equal(await stageController.awaitTimeoutEvidence(), true);

  const eventsBeforeRelease = events.length;
  const release = () => Promise.resolve().then(() => queue.releaseLaunchClaim(stageId, timeout.message, {
    status: 'pending',
    incrementFailure: true,
    launchAttemptId: stageAttempt,
    failureStage: timeout.stage,
  }));
  const releaseResults = await Promise.all([release(), release()]);
  assert.deepEqual(releaseResults.sort(), [true, true]);
  assert.equal(stageController.complete(), true);

  const settled = queue.getById(stageId);
  assert.equal(settled.status, 'pending');
  assert.equal(settled.launch_attempt_id, null);
  assert.equal(settled.claimed_by, null);
  assert.equal(settled.launch_failure_count, 1);
  const releaseEvents = events.slice(eventsBeforeRelease)
    .filter((event) => event?.id === stageId && event?.status === 'pending');
  assert.equal(releaseEvents.length, 1);
  const retry = queue.claimPromptForRunner(stageId, {
    source: `prompt-5863-${stage}-settled-retry`,
    maxParallel: 4,
  });
  assert.equal(retry.ok, true);
  assert.notEqual(retry.row.launch_attempt_id, stageAttempt);
  return {
    stage,
    attempt: stageAttempt,
    retryAttempt: retry.row.launch_attempt_id,
    failureCount: settled.launch_failure_count,
    releaseEvents: releaseEvents.length,
  };
}

const id = queue.enqueue('launch-ownership-5863', '[Orbit] PROMPT #5863 — ownership retention fixture', null, 'pending');
const first = queue.claimPromptForRunner(id, { source: 'prompt-5863-first', maxParallel: 4 });
assert.equal(first.ok, true);
const attempt = first.row.launch_attempt_id;
const claimedBy = first.row.claimed_by;

let resolveSnapshot;
const snapshot = new Promise((resolve) => { resolveSnapshot = resolve; });
let lateContinuationRan = false;
const controller = createLaunchStageDeadlineController({
  rowId: id,
  launchAttemptId: attempt,
  stageTimeouts: { repository_snapshot: 60 },
  persistStage: ({ rowId, launchAttemptId, stage, timeoutMs, reason }) => queue.setLaunchStage(rowId, {
    launchAttemptId,
    stage,
    timeoutMs,
    reason,
  }),
  persistTimeout: ({ rowId, launchAttemptId, stage, reason }) => queue.markLaunchStageTimedOut(rowId, {
    launchAttemptId,
    stage,
    reason,
  }),
});

const run = controller.run('repository_snapshot', () => snapshot)
  .then(() => {
    lateContinuationRan = true;
    return null;
  }, (error) => error);

await sleep(10);
const beforeTimeout = queue.getById(id);
assert.equal(beforeTimeout.status, 'launching');
assert.equal(beforeTimeout.launch_attempt_id, attempt);
assert.equal(beforeTimeout.claimed_by, claimedBy);
const originalStartedAt = beforeTimeout.launch_stage_started_at;
const originalDeadlineAt = beforeTimeout.launch_stage_deadline_at;

await sleep(90);
const whileBlocked = queue.getById(id);
assert.equal(whileBlocked.status, 'launching');
assert.equal(whileBlocked.launch_attempt_id, attempt);
assert.equal(whileBlocked.claimed_by, claimedBy);
assert.equal(whileBlocked.launch_stage, 'repository_snapshot');
assert.equal(whileBlocked.launch_stage_started_at, originalStartedAt);
assert.equal(whileBlocked.launch_stage_deadline_at, originalDeadlineAt);
assert.match(whileBlocked.launch_stage_reason, /timed out/i);
assert.equal(controller.deadlineFired, true);
assert.equal(controller.operationInFlight, true);
assert.equal(controller.ownershipActive, true);

const overlappingClaim = queue.claimPromptForRunner(id, { source: 'prompt-5863-overlap', maxParallel: 4 });
assert.equal(overlappingClaim.ok, false);
assert.equal(overlappingClaim.reason, 'status-not-claimable');

const recovery = queue.recoverExpiredLaunchingLeases({
  timeoutMs: 1,
  now: Date.now() + 60_000,
});
assert.deepEqual(recovery.recovered, []);
assert.deepEqual(recovery.failed, []);
assert.deepEqual(recovery.ignored, [id]);
assert.equal(queue.getById(id).launch_attempt_id, attempt);

resolveSnapshot({ head: 'fixture-head' });
const timeout = await run;
assert.equal(timeout instanceof LaunchStageTimeoutError, true);
assert.equal(timeout.operationSettled, true);
assert.deepEqual(timeout.operationResult, { head: 'fixture-head' });
assert.equal(lateContinuationRan, false);

const eventsBeforeRelease = events.length;
const release = () => Promise.resolve().then(() => queue.releaseLaunchClaim(id, timeout.message, {
  status: 'pending',
  incrementFailure: true,
  launchAttemptId: attempt,
  failureStage: timeout.stage,
}));
const releaseResults = await Promise.all([release(), release()]);
assert.deepEqual(releaseResults.sort(), [true, true]);

const settled = queue.getById(id);
assert.equal(settled.status, 'pending');
assert.equal(settled.launch_attempt_id, null);
assert.equal(settled.claimed_by, null);
assert.equal(settled.launch_failure_count, 1);
const releaseEvents = events.slice(eventsBeforeRelease)
  .filter((event) => event?.id === id && event?.status === 'pending');
assert.equal(releaseEvents.length, 1);

const enterOnly = [
  await exerciseEnterOnlyTimeout('claimed'),
  await exerciseEnterOnlyTimeout('marker_scan', { priorStage: 'claimed' }),
];

const second = queue.claimPromptForRunner(id, { source: 'prompt-5863-second', maxParallel: 4 });
assert.equal(second.ok, true);
assert.notEqual(second.row.launch_attempt_id, attempt);

queue.getDb().close();
process.stdout.write(JSON.stringify({
  ok: true,
  attempt,
  secondAttempt: second.row.launch_attempt_id,
  overlappingLaunches: overlappingClaim.ok ? 1 : 0,
  failureCount: settled.launch_failure_count,
  releaseEvents: releaseEvents.length,
  recoveryIgnored: recovery.ignored.length,
  enterOnly,
}));
