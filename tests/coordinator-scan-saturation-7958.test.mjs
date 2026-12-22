import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAuthorityRouteHarness, extractFunction, pipelineSource } from './helpers/approval-handler-harness.mjs';
import vm from 'node:vm';
const root = join(process.cwd(), '.orbit/tmp', `coordinator-scan-7958-${randomUUID()}`);
mkdirSync(root, { recursive: true });
process.env.ORBIT_CONFIG_DIR = root; process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: { fixture: { path: root,
  settings: { dispatchWithoutHumanApproval: false } } } }));
const h = await createAuthorityRouteHarness(), q = h.queue, db = h.db;
const scan = await import('../src/scan-executor.js');
const { runLaunchWorkerTask, withLaunchWorkerSignal, createLaunchScanCapacityObserver } = await import('../src/launch-worker-tasks.js');
const cardWaitReason = vm.runInNewContext(`(${extractFunction(pipelineSource, '_rpScanCapacityWaitingReason')})`);
class BarrierWorker extends EventEmitter {
  jobs = new Map(); ref() {} unref() {} async terminate() {}
  postMessage(message) { if (message.task) this.jobs.set(message.id, message.task); }
  start(id) { this.emit('message', { id, started: true }); }
  finish(id, result = { ok: true }) { this.jobs.delete(id); this.emit('message', { id, result }); }
}
let worker;
scan.configureScanExecutorWorkerFactoryForTests(() => (worker = new BarrierWorker()));
q.configurePromptNumberAssignments({ localNodeId: 'local-only', authorityNodeId: 'local-only', authorityReady: true,
  inspectAuthorityEvidence: async () => ({ ok: true, refresh: { ok: true, projectRoot: root }, repo: { logNums: [], gitNums: [] } }) });
q.configureCoordinatorWorktreeProvisionerForTests(async () => ({ ok: false, error: 'fake worktree' }));
test.after(async () => { await scan.resetScanExecutorForTests(); scan.configureScanExecutorWorkerFactoryForTests();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  db.close(); h.config.resetConfigCacheForTests(); await new Promise(resolve => setImmediate(resolve));
});
// Config/backup callbacks can still run between hooks and process shutdown.
// Delete only at exit, after they can no longer recreate a disposable store.
process.once('exit', () => {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  catch (error) { if (error.code !== 'EBUSY') throw error; console.warn(`Scratch fixture retained after shutdown: ${root}`); }
});
const counts = () => ({ rows: db.prepare('SELECT COUNT(*) n FROM prompts').get().n,
  numbers: db.prepare('SELECT COUNT(*) n FROM prompt_number_assignments').get().n,
  receipts: db.prepare('SELECT COUNT(*) n FROM queue_approval_receipts').get().n });
async function child() {
  const created = q.createCoordinatorWithSubtasks({ project: 'fixture', projectPath: root, title: 'Scan incident',
    subtasks: [{ title: 'Original child', prompt: 'Exact reviewed work', phase: 1 }] });
  const staged = q.stageCoordinatorApproval(created.coordinatorId);
  assert.equal((await h.native.execute(h.native.prepare({ action: 'approve', project: 'fixture', rowIds: [staged.rowId] }))).ok, true);
  const id = (await q.approveCoordinatorGate1(created.coordinatorId, 'fixture', 'Scan incident')).queueEntryIds[0];
  return { ...created, id };
}
test('four background scans cannot defer the same Coordinator launch; preserve number/content/receipt', async () => {
  const c = await child(), original = q.getById(c.id), before = counts(), events = [];
  const blockers = Array.from({ length: 4 }, () => scan.runScanTaskInWorker('canonical-dependency-inspect'));
  const backgroundWorker = worker;
  assert.equal(scan.scanExecutorDiagnostics().inFlight, 4);
  let starts = 0;
  const launch = async () => {
    const claimed = q.claimPromptForRunner(c.id); if (!claimed.ok) return false;
    const observer = createLaunchScanCapacityObserver({ rowId: c.id, launchAttemptId: claimed.row.launch_attempt_id,
      stage: 'memtrace_preflight', getRow: q.getById, mergeMetadata: q.mergeMetadata, log: value => events.push(value) });
    await withLaunchWorkerSignal(new AbortController().signal, () => runLaunchWorkerTask('token-hash', { token: 'fixture' }), { onCapacityWait: observer });
    assert.equal(q.validateFinalLaunchAuthority(c.id, claimed.row.launch_attempt_id).allowed, true);
    starts++;
    assert.equal(q.markLaunchRunning(c.id, { pid: 12345, sessionId: 'fake-runner', runner: 'codex', cwd: root,
      launchAttemptId: claimed.row.launch_attempt_id }), true);
    return true;
  };
  const first = launch(), duplicate = launch();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(q.getById(c.id).metadata.prelaunchDeferral, undefined);
  assert.equal(cardWaitReason(q.getById(c.id)), '');
  assert.equal(starts, 0); assert.deepEqual(counts(), before);
  const heldIds = [...backgroundWorker.jobs.keys()];
  const admitted = [...worker.jobs.entries()].find(([, task]) => task.name === 'launch-token-hash');
  assert.ok(admitted); worker.start(admitted[0]); worker.finish(admitted[0]);
  assert.equal(backgroundWorker.jobs.size, 4);
  heldIds.forEach(id => backgroundWorker.finish(id));
  await Promise.all(blockers); assert.deepEqual(await Promise.all([first, duplicate]), [true, false]);
  const after = q.getById(c.id);
  assert.equal(starts, 1); assert.deepEqual(counts(), before);
  for (const key of ['id','prompt_number','content','approval_receipt_id','approval_subject_hash']) assert.equal(after[key], original[key]);
  assert.equal(after.metadata.prelaunchDeferral.waitingReason, ''); assert.equal(after.metadata.prelaunchDeferral.count, 0);
  assert.equal(cardWaitReason(after), '');
  assert.equal(events.length, 1); assert.equal(scan.scanExecutorDiagnostics().peakInFlight, 5);
});
test('repeated capacity deferrals remain visible; expired ownership cannot overwrite a successor', async () => {
  const c = await child(), claimed = q.claimPromptForRunner(c.id);
  const observe = createLaunchScanCapacityObserver({ rowId: c.id, launchAttemptId: claimed.row.launch_attempt_id,
    stage: 'memtrace_preflight', getRow: q.getById, mergeMetadata: q.mergeMetadata });
  for (let i = 0; i < 8; i++) { observe({ waiting: true, inFlight: 4 }); observe({ waiting: false, inFlight: 3 }); }
  observe({ waiting: true, inFlight: 4 }); assert.match(q.getById(c.id).metadata.prelaunchDeferral.waitingReason, /wait 9/);
  db.prepare("UPDATE prompts SET launch_attempt_id = 'successor-owner' WHERE id = ?").run(c.id);
  const before = q.getById(c.id).metadata; observe({ waiting: false, inFlight: 0 });
  assert.deepEqual(q.getById(c.id).metadata, before);
});
test('scan worker hard failures retain actionable evidence rather than masquerading as saturation', async () => {
  const operation = runLaunchWorkerTask('token-hash', { token: 'fixture' });
  const rejected = assert.rejects(operation, /hard fixture scan failure/);
  worker.emit('error', new Error('hard fixture scan failure')); await rejected;
  assert.equal(scan.scanExecutorDiagnostics().inFlight, 0);
});

test('an expired stage while awaiting scan capacity releases the same row without consuming hard retries', async () => {
  const c = await child(), before = counts(), original = q.getById(c.id);
  const originalSubtask = q.getSubtasksByCoordinator(c.coordinatorId)[0];
  const blockers = Array.from({ length: 4 }, () => scan.runScanTaskInWorker('canonical-dependency-inspect'));
  const claimed = q.claimPromptForRunner(c.id), abort = new AbortController();
  const observe = createLaunchScanCapacityObserver({ rowId: c.id, launchAttemptId: claimed.row.launch_attempt_id,
    stage: 'memtrace_preflight', getRow: q.getById, mergeMetadata: q.mergeMetadata });
  // Keep the background-capacity cancellation/attempt regression. Reviewed
  // token-hash now bypasses background admission entirely.
  const waiting = withLaunchWorkerSignal(abort.signal, () => runLaunchWorkerTask('fixture-background-token-hash'), { onCapacityWait: observe });
  const rejected = assert.rejects(waiting, /fixture stage expired/);
  abort.abort(new Error('fixture stage expired')); await rejected;
  const result = q.recordLaunchAttemptFailure(c.id, 'fixture stage expired', {
    launchAttemptId: claimed.row.launch_attempt_id, failureStage: 'memtrace_preflight',
    failureClass: 'stage_timeout', operationSettled: true, maxAttempts: 1 });
  assert.equal(result.changed, true); assert.equal(result.exhausted, false);
  const after = q.getById(c.id);
  assert.equal(after.status, 'retrying'); assert.equal(after.hard_provisioning_failure_streak, 0);
  assert.equal(cardWaitReason(after), '');
  assert.equal(after.metadata.prelaunchDeferral.cancelled, true);
  assert.equal(cardWaitReason({ ...after, status: 'failed' }), '');
  assert.equal(after.metadata.launchRetry.attempt, 0); assert.deepEqual(counts(), before);
  assert.equal(q.getSubtasksByCoordinator(c.coordinatorId)[0].status, originalSubtask.status);
  for (const key of ['id','prompt_number','content','approval_receipt_id','approval_subject_hash']) assert.equal(after[key], original[key]);
  [...worker.jobs.keys()].forEach(id => worker.finish(id)); await Promise.all(blockers);
  db.prepare('UPDATE prompts SET next_recheck_at = NULL, state_deadline_at = NULL WHERE id = ?').run(c.id);
  const reclaimed = q.claimPromptForRunner(c.id); assert.equal(reclaimed.ok, true);
  assert.equal(cardWaitReason(q.getById(c.id)), '');
  const repeated = createLaunchScanCapacityObserver({ rowId: c.id, launchAttemptId: reclaimed.row.launch_attempt_id,
    stage: 'memtrace_preflight', getRow: q.getById, mergeMetadata: q.mergeMetadata });
  repeated({ waiting: true, inFlight: 4 });
  assert.match(cardWaitReason(q.getById(c.id)), /wait 2/); assert.deepEqual(counts(), before);
});
