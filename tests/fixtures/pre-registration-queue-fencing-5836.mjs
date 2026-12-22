import assert from 'node:assert/strict';

const queue = await import('../../src/queue.js');
await queue.initQueue();

const id = queue.enqueue('deadline-audit', '[Orbit] PROMPT #5836 — attempt fencing', null, 'pending');
const first = queue.claimPromptForRunner(id, { source: 'prompt-5836-first', maxParallel: 1 });
assert.equal(first.ok, true);
const firstAttempt = first.row.launch_attempt_id;
assert.equal(queue.setLaunchStage(id, {
  launchAttemptId: firstAttempt,
  stage: 'repository_status',
  timeoutMs: 100,
}).changed, true);
assert.equal(queue.releaseLaunchClaim(id, 'injected timeout', {
  launchAttemptId: firstAttempt,
  failureStage: 'repository_status',
  incrementFailure: true,
}), true);

const second = queue.claimPromptForRunner(id, { source: 'prompt-5836-second', maxParallel: 1 });
assert.equal(second.ok, true);
const secondAttempt = second.row.launch_attempt_id;
assert.notEqual(secondAttempt, firstAttempt);

assert.equal(queue.setLaunchStage(id, {
  launchAttemptId: firstAttempt,
  stage: 'process_registration',
  timeoutMs: 100,
}).changed, false);
assert.equal(queue.recordLifecycleOwnerWriteAhead(id, {
  pid: 1111,
  sessionId: 'stale-session',
  launchAttemptId: firstAttempt,
}).changed, false);
assert.equal(queue.markLaunchRunning(id, {
  pid: 1111,
  sessionId: 'stale-session',
  launchAttemptId: firstAttempt,
}), false);
assert.equal(queue.markLaunchFailed(id, 'stale failure', {
  setup: true,
  launchAttemptId: firstAttempt,
  failureStage: 'process_registration',
}), false);
assert.equal(queue.releaseLaunchClaim(id, 'stale release', {
  launchAttemptId: firstAttempt,
  failureStage: 'process_registration',
}), false);

const stillSecond = queue.getById(id);
assert.equal(stillSecond.status, 'launching');
assert.equal(stillSecond.launch_attempt_id, secondAttempt);
assert.equal(stillSecond.owner_pid, null);

assert.equal(queue.setLaunchStage(id, {
  launchAttemptId: secondAttempt,
  stage: 'repository_status',
  timeoutMs: null,
}).changed, true);
const nonExpiringStage = queue.getById(id);
assert.equal(nonExpiringStage.launch_stage, 'repository_status');
assert.equal(nonExpiringStage.launch_stage_deadline_at, null);

assert.equal(queue.setLaunchStage(id, {
  launchAttemptId: secondAttempt,
  stage: 'process_registration',
  timeoutMs: 100,
}).changed, true);
assert.equal(queue.recordLifecycleOwnerWriteAhead(id, {
  pid: 2222,
  sessionId: 'current-session',
  launchAttemptId: secondAttempt,
}).changed, true);
assert.equal(queue.markLaunchRunning(id, {
  pid: 2222,
  sessionId: 'current-session',
  launchAttemptId: secondAttempt,
}), true);
const registered = queue.getById(id);
assert.equal(registered.status, 'running');
assert.equal(registered.launch_stage, 'registered_running');
assert.equal(registered.owner_pid, 2222);

const setupFailureId = queue.enqueue('deadline-audit', '[Orbit] PROMPT #5836b — setup failure', null, 'pending');
const setupClaim = queue.claimPromptForRunner(setupFailureId, { source: 'prompt-5836-setup', maxParallel: 4 });
assert.equal(setupClaim.ok, true);
assert.equal(queue.markLaunchFailed(setupFailureId, 'injected setup failure', {
  setup: true,
  launchAttemptId: setupClaim.row.launch_attempt_id,
  failureStage: 'agent_trust',
}), true);
assert.equal(queue.getById(setupFailureId).launch_stage, 'agent_trust');

const holdId = queue.enqueue('deadline-audit', '[Orbit] PROMPT #5836c — hold', null, 'pending');
const holdClaim = queue.claimPromptForRunner(holdId, { source: 'prompt-5836-hold', maxParallel: 4 });
assert.equal(holdClaim.ok, true);
assert.equal(queue.setPreLaunchHold(holdId, 'hard_lock', 'injected visible hold', {
  launchAttemptId: holdClaim.row.launch_attempt_id,
}), true);
assert.equal(queue.getById(holdId).launch_stage, 'prelaunch_hold');

const notAcceptedId = queue.enqueue('deadline-audit', '[Orbit] PROMPT #5836d — not accepted', null, 'pending');
const notAcceptedClaim = queue.claimPromptForRunner(notAcceptedId, { source: 'prompt-5836-not-accepted', maxParallel: 4 });
assert.equal(notAcceptedClaim.ok, true);
assert.equal(queue.markLaunchNotAccepted(notAcceptedId, 'injected launch rejection', {
  launchAttemptId: notAcceptedClaim.row.launch_attempt_id,
}), true);
assert.equal(queue.getById(notAcceptedId).launch_stage, 'launch_not_accepted');

const terminalStages = [
  queue.getById(setupFailureId).launch_stage,
  queue.getById(holdId).launch_stage,
  queue.getById(notAcceptedId).launch_stage,
];
queue.getDb().close();
process.stdout.write(JSON.stringify({
  ok: true,
  firstAttempt,
  secondAttempt,
  launchStage: registered.launch_stage,
  terminalStages,
}));
