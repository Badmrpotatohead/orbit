// #8630 — the writer half: releaseLaunchClaim records the finished-without-work
// proof only for a declared pre-spawn release of an attempt that never started
// anything. Kept apart from deferred-launch-self-block-8630.test.mjs because the
// real queue must be opened against a disposable config dir BEFORE any other
// Orbit module loads. Run through scripts/run-electron-node-test.mjs only.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const configDir = mkdtempSync(join(tmpdir(), 'orbit-deferred-8630-'));
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: configDir, projects: { 'defer-fixture': { path: configDir } } }));
const queue = await import('../src/queue.js');
const { nativeConfigAuthority } = await import('../src/config.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
await queue.initQueue();
process.on('exit', () => { try { rmSync(configDir, { recursive: true, force: true }); } catch { /* best effort */ } });

// A real approved, claimed row in the disposable database; the dialog callback
// is a fixture, never an approval of an operator row.
async function claimedRow(title) {
  const id = queue.enqueue('defer-fixture', `[Orbit] Prompt #8630 — ${title}`, null, 'pending_approval');
  const native = createNativeApprovalService({ db: queue.getDb(), configAuthority: nativeConfigAuthority, confirmNative: async () => true });
  const approval = await native.execute(native.prepare({ action: 'approve', project: 'defer-fixture', rowIds: [id] }));
  assert.equal(approval.ok, true, approval.error);
  const claimed = queue.claimPromptForRunner(id, { source: 'defer-test', maxParallel: 1 });
  assert.equal(claimed.ok, true, claimed.reason);
  return { id, attemptId: queue.getById(id).launch_attempt_id };
}

test('releaseLaunchClaim records the proof only when the caller declares a pre-spawn release', async () => {
  const db = queue.getDb();
  for (const preSpawn of [true, false]) {
    const { id, attemptId } = await claimedRow(`probe ${preSpawn}`);
    assert.equal(queue.releaseLaunchClaim(id, 'process tracker unavailable', {
      status: 'pending', launchAttemptId: attemptId, failureStage: 'process_tree_authority', preSpawn }), true);
    const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?').get(id, attemptId);
    const payload = JSON.parse(attempt.application_payload);
    assert.equal(attempt.state, 'launch_released');
    assert.equal(payload.operationSettled === true && payload.childExitConfirmed === true, preSpawn, JSON.stringify(payload));
  }
});

test('an attempt that registered a runner is never given the proof by a pre-spawn release', async () => {
  const db = queue.getDb();
  const { id, attemptId } = await claimedRow('spawned probe');
  db.prepare("UPDATE prompt_launch_attempts SET authority_state = 'SPAWNED_UNGRANTED', runner_pid = 4242 WHERE queue_row_id = ? AND launch_attempt_id = ?")
    .run(id, attemptId);
  queue.releaseLaunchClaim(id, 'late release', { status: 'pending', launchAttemptId: attemptId, preSpawn: true });
  const payload = JSON.parse(db.prepare('SELECT application_payload FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(id, attemptId).application_payload);
  assert.equal(payload.operationSettled, undefined, JSON.stringify(payload));
  assert.equal(payload.childExitConfirmed, undefined, JSON.stringify(payload));
});
