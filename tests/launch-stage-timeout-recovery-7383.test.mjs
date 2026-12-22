// #7383 — every pre-registration stage timeout leaves a visible retry record.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-launch-timeout-7383-'));
mkdirSync(join(stateRoot, 'projects'), { recursive: true });
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
  projectsRoot: join(stateRoot, 'projects'),
  projects: {},
  settings: {},
}));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = stateRoot;

const { PRE_REGISTRATION_STAGES, createLaunchStageDeadlineController } = await import('../src/launch-stage-deadline.js');
const queue = await import(`../src/queue.js?launch-timeout-7383=${randomUUID()}`);
await queue.initQueue();

function enqueueAndClaim(label) {
  const project = `launch-timeout-7383-${label}-${randomUUID()}`;
  const id = queue.enqueue(project, `[Orbit] Prompt #7383 — ${label}\ncomplexity: medium`, null, 'pending');
  const claim = queue.claimPromptForRunner(id, { source: `test-${label}` });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { id, project, attemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by };
}

test.after(() => {
  try { queue.getDb().close(); } catch {}
  if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  rmSync(stateRoot, { recursive: true, force: true });
});

test('a bare prompt_preparation timeout invokes the visible timeout callback with hold evidence', async () => {
  let timerCallback = null;
  const timeoutEvidence = [];
  const timeoutCallbacks = [];
  const controller = createLaunchStageDeadlineController({
    rowId: 7383,
    launchAttemptId: 'prompt-preparation-timeout',
    persistStage: () => ({ changed: true }),
    persistTimeout: info => { timeoutEvidence.push(info); return { changed: true }; },
    onTimeout: info => timeoutCallbacks.push(info),
    createHoldProbe: () => ({ stop: () => 591.704 }),
    setTimer: callback => { timerCallback = callback; return { unref() {} }; },
    clearTimer: () => {},
  });

  await controller.enter('prompt_preparation');
  assert.equal(typeof timerCallback, 'function');
  timerCallback();
  await Promise.resolve();

  assert.equal(timeoutCallbacks.length, 1);
  assert.equal(timeoutCallbacks[0].stage, 'prompt_preparation');
  assert.equal(timeoutCallbacks[0].error.code, 'LAUNCH_STAGE_TIMEOUT');
  assert.equal(timeoutEvidence[0].stage, 'prompt_preparation');
  assert.equal(timeoutEvidence[0].eventLoopHoldMs, 591.704);
  assert.match(timeoutEvidence[0].reason, /event-loop hold 591\.704ms/);
});

test('every pre-registration stage timeout is persisted as a retry with an owner cleared and next action', () => {
  for (const stage of PRE_REGISTRATION_STAGES) {
    const attempt = enqueueAndClaim(stage);
    queue.setLaunchStage(attempt.id, {
      launchAttemptId: attempt.attemptId,
      stage,
      timeoutMs: 1_000,
    });
    const reason = `Launch stage "${stage}" timed out after 1000ms before process registration. Elapsed 1053ms; event-loop hold 591.704ms.`;
    const marked = queue.markLaunchStageTimedOut(attempt.id, {
      launchAttemptId: attempt.attemptId,
      stage,
      reason,
      eventLoopHoldMs: 591.704,
    });
    assert.equal(marked.changed, true, `${stage}: timeout reason must be recorded`);
    const settled = queue.recordLaunchAttemptFailure(attempt.id, reason, {
      launchAttemptId: attempt.attemptId,
      claimedBy: attempt.claimedBy,
      failureStage: stage,
      failureClass: 'stage_timeout',
      operationSettled: true,
      maxAttempts: 3,
      baseBackoffMs: 1,
      maxBackoffMs: 1,
      now: new Date('2026-09-11T00:00:00.000Z'),
    });
    assert.equal(settled.changed, true, `${stage}: timeout must settle`);
    const row = queue.getById(attempt.id);
    assert.equal(row.status, 'retrying', `${stage}: row must be retryable`);
    assert.equal(row.launch_state, 'retry_scheduled', `${stage}: retry state must be explicit`);
    assert.equal(row.launch_stage, 'spawn_retry_backoff', `${stage}: next stage must be visible`);
    assert.ok(row.next_recheck_at, `${stage}: retry must have a scheduled next action`);
    assert.equal(row.owner_pid, null, `${stage}: owner pid must be cleared`);
    assert.equal(row.claimed_by, null, `${stage}: claim must be cleared`);
    assert.equal(row.launch_stage_event_loop_hold_ms, 591.704, `${stage}: hold must be a structured row field`);
    assert.match(row.launch_stage_reason, new RegExp(`event-loop hold 591\\.704ms`), `${stage}: reason must retain timeout evidence`);
  }
});
