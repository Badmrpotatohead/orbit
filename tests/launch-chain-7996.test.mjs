import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, watch, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createAuthorityRouteHarness } from './helpers/approval-handler-harness.mjs';
import { createLaunchStageDeadlineController, PRE_REGISTRATION_STAGE_TIMEOUT_MS } from '../src/launch-stage-deadline.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-launch-chain-7996-'));
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } },
} }));
const require = createRequire(import.meta.url);
const core = require('../src/modules/approval-submission.cjs');
const { runLaunchWorkerTask, withLaunchWorkerSignal } = await import('../src/launch-worker-tasks.js');
const { runScanTaskInWorker, scanExecutorDiagnostics, resetScanExecutorForTests } = await import('../src/scan-executor.js');
const blocker = join(root, 'blocker.cjs');
writeFileSync(blocker, "setTimeout(() => process.exit(0), 200);");
const scan = (options = {}) => runScanTaskInWorker('dependency-tree-fingerprint', {
  helperPath: blocker, worktreePath: root, timeoutMs: 5000,
}, options);
let launchMode = 'start', launchCount = 0;
const children = [];
const authority = await createAuthorityRouteHarness({ spawnClaudeCode: async (project, source, id, context = {}) => {
  assert.equal(project, 'fixture');
  assert.ok(id, 'normal approval must launch the selected identity');
  const row = authority.queue.dequeueById(id, { source, bypassPaused: source === 'queue-bypass', nativeOperationId: context.nativeOperationId });
  if (!row) return { reason: 'claim_refused' };
  const controller = createLaunchStageDeadlineController({ rowId: id, launchAttemptId: row.launch_attempt_id, persistStage: () => true });
  await controller.run('session_bootstrap', signal => withLaunchWorkerSignal(signal,
    () => runLaunchWorkerTask('bootstrap-write', { kind: 'codex', args: [{ projectRoot: root, projectSlug: project, mode: 'disabled' }] })));
  if (launchMode === 'fail') {
    authority.queue.recordLaunchAttemptFailure(id, 'fixture failed before registration', {
      launchAttemptId: row.launch_attempt_id, dispatchSource: source,
    });
    controller.complete();
    return { reason: 'setup_failure' };
  }
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 100)'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'ignore',
  });
  children.push(child); launchCount++;
  assert.equal(authority.queue.markLaunchRunning(id, { pid: child.pid, sessionId: `fixture-q${id}`,
    launchAttemptId: row.launch_attempt_id, cwd: root, runner: 'codex' }), true);
  controller.complete();
  if (launchMode === 'fast-terminal') {
    await once(child, 'exit');
    const { persistCompletionDimensions } = await import('../src/completion-dimensions.js');
    persistCompletionDimensions(authority.db, id, { report: { status: 'Failed', implementationCompleteness: 'complete',
      verificationStatus: 'failed', summary: 'Fixture qualification check failed.' }, rawReport: 'Fixture qualification check failed.' });
    authority.queue.updateStatus(id, 'failed', 'fixture verification failed');
  }
  return { launched: true };
} });
const enqueue = () => authority.queue.enqueue('fixture', '[Fixture] Prompt #NEXT — launch fixture\ncomplexity: low\naudit: false', null, 'pending_approval');
const approve = async ids => authority.native.execute(authority.native.prepare({ action: 'approve', project: 'fixture', rowIds: ids }));
const dispatch = id => authority.invoke('post /queue/:project/:id/dispatch-approved', { params: { project: 'fixture', id } });
const pause = enabled => authority.queue.setManualQueuePauseState(enabled, { mirrorConfig: false });
test.after(async () => { delete globalThis.orbit; await Promise.all(children.map(child => child.exitCode == null ? once(child, 'exit') : null));
  await resetScanExecutorForTests(); authority.db.close(); rmSync(root, { recursive: true, force: true }); });

test('normal Approve launches selected row through saturated real worker, registers one real child', async () => {
  pause(false); launchMode = 'start';
  const earlier = enqueue(), selected = enqueue(); await approve([earlier, selected]);
  const blockers = Array.from({ length: 4 }, () => scan());
  assert.equal(scanExecutorDiagnostics().inFlight, 4);
  const before = launchCount;
  const responses = await Promise.all([dispatch(selected), dispatch(selected)]);
  await Promise.all(blockers);
  assert.equal(launchCount, before + 1);
  assert.equal(authority.queue.getById(earlier).status, 'pending');
  assert.equal(authority.queue.getById(selected).status, 'running');
  assert.ok(responses.some(value => value.body.launched === true));
  assert.equal(scanExecutorDiagnostics().peakInFlight, 5, 'four background jobs plus the reserved bootstrap writer');
});

test('cancelled scan occupies capacity until physical reply; waiting launches still make progress', async () => {
  const aborted = new AbortController();
  const blockers = [scan({ signal: aborted.signal }), ...Array.from({ length: 3 }, () => scan())];
  const rejected = assert.rejects(blockers[0], /cancelled ordinary scan/);
  aborted.abort(new Error('cancelled ordinary scan'));
  await rejected;
  const waiting = runLaunchWorkerTask('token-hash', { token: 'disposable' });
  const heartbeat = new Promise(resolve => setTimeout(resolve, 20));
  await heartbeat; // An early resolved admission promise used to starve this timer.
  assert.ok(await waiting);
  await Promise.all(blockers.slice(1));
});

test('stage cancellation before submission prevents config mutation beside saturated background work', async () => {
  const blockers = Array.from({ length: 4 }, () => scan());
  const target = join(root, 'cancelled'); mkdirSync(target);
  let expire;
  const controller = createLaunchStageDeadlineController({ rowId: 100, launchAttemptId: 'cancelled-admission',
    persistStage: () => true, setTimer: fn => { expire = fn; return 1; }, clearTimer() {} });
  const operation = controller.run('session_bootstrap', signal => {
    // Background occupancy no longer queues the writer. Cancel before its
    // submission; already-started mutation ownership is tested separately.
    expire();
    return withLaunchWorkerSignal(signal,
      () => runLaunchWorkerTask('bootstrap-write', { kind: 'codex', args: [{ projectRoot: target, projectSlug: 'fixture', mode: 'disabled' }] }));
  });
  await assert.rejects(operation, { code: 'LAUNCH_STAGE_TIMEOUT' });
  await Promise.all(blockers);
  assert.equal(existsSync(join(target, '.codex', 'config.toml')), false);
  assert.equal(scanExecutorDiagnostics().inFlight, 0);
});

test('started config mutation retains ownership through cancellation and has no later write', { timeout: PRE_REGISTRATION_STAGE_TIMEOUT_MS.session_bootstrap }, async t => {
  const target = join(root, 'started-write'); mkdirSync(target);
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init'], { cwd: target, windowsHide: true, stdio: 'ignore' });
  let observed;
  const started = new Promise(resolve => { observed = resolve; });
  const watcher = watch(target, (_event, filename) => { if (filename === '.gitignore') observed(); });
  t.after(() => watcher.close());
  let expire;
  const controller = createLaunchStageDeadlineController({ rowId: 101, launchAttemptId: 'cancelled-running',
    persistStage: () => true, setTimer: fn => { expire = fn; return 1; }, clearTimer() {} });
  const operation = controller.run('session_bootstrap', signal => withLaunchWorkerSignal(signal,
    () => runLaunchWorkerTask('bootstrap-write', { kind: 'codex', args: [{ projectRoot: target, projectSlug: 'fixture', mode: 'disabled' }] })));
  await started; watcher.close();
  assert.ok(existsSync(join(target, '.gitignore')), 'actual worker mutation has begun');
  assert.equal(controller.operationInFlight, true); expire();
  assert.equal(controller.operationInFlight, true);
  await assert.rejects(operation, { code: 'LAUNCH_STAGE_TIMEOUT' });
  assert.equal(scanExecutorDiagnostics().inFlight, 0);
  assert.equal(controller.operationSettled, true);
  const configPath = join(target, '.codex', 'config.toml');
  const settledMtime = existsSync(configPath) ? statSync(configPath).mtimeMs : null;
  await runLaunchWorkerTask('token-hash', { token: 'subsequent-disposable-operation' });
  assert.equal(existsSync(configPath) ? statSync(configPath).mtimeMs : null, settledMtime);
});

test('failed paused Bypass requests explicit retry instead of invisible ordinary retry', async () => {
  pause(true); launchMode = 'fail';
  const id = enqueue(); await approve([id]);
  const native = (await import('../src/native-approval-authority.js')).createNativeApprovalService({
    db: authority.db, configAuthority: authority.config.nativeConfigAuthority, confirmNative: async () => true,
    dispatchBypass: async ({ operationId }) => {
      // Exact native proof is isolated by the existing desktop suite; drive the
      // actual claim/failure writer with the issued operation, never a fake stamp.
      const entry = authority.queue.dequeueById(id, { source: 'queue-bypass', bypassPaused: true, nativeOperationId: operationId });
      assert.ok(entry);
      return authority.queue.recordLaunchAttemptFailure(id, 'fixture preparation failure', {
        launchAttemptId: entry.launch_attempt_id, dispatchSource: 'queue-bypass',
      });
    },
  });
  await native.execute(native.prepare({ action: 'bypass', project: 'fixture', rowIds: [id] }));
  const row = authority.queue.getById(id);
  assert.equal(row.status, 'launch_failed'); assert.equal(row.next_recheck_at, null);
  assert.match(row.metadata.needsYou.headline, /Retry this prompt, then click Bypass/);
  assert.equal(authority.queue.getManualQueuePauseState().paused, true);
  assert.equal(authority.config.loadConfig().projects.fixture.settings.dispatchWithoutHumanApproval, false);
});

test('fast terminal child is reported as settled with failed verification, never waiting', async () => {
  pause(false); launchMode = 'fast-terminal';
  const id = enqueue(); await approve([id]); const result = await dispatch(id);
  assert.equal(result.body.entry.status, 'failed'); assert.match(result.body.launchMessage, /settled: failed/);
  assert.equal(result.body.launched, false);
  const report = authority.queue.getById(id);
  assert.equal(report.verification_status, 'failed');
  assert.match(report.completion_original_report, /qualification check failed/);
});

test('paused Bypass failure preserves safely parked Partial evidence', async () => {
  pause(false); const id = enqueue(); await approve([id]);
  const entry = authority.queue.dequeueById(id, { source: 'queue' }); assert.ok(entry);
  authority.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({ heldCommitRetry: {
    kind: 'baseline-moved', attempt: 1, cap: 3, parkedWork: { ref: `refs/orbit/held/q${id}/attempt-0`,
      manifestPath: join(root, 'held-manifest.json'), paths: ['fixture.js'], recoverable: true },
  } }), id);
  pause(true);
  const result = authority.queue.recordLaunchAttemptFailure(id, 'fixture recovery preparation failure', {
    launchAttemptId: entry.launch_attempt_id, dispatchSource: 'queue-bypass',
  });
  assert.equal(result.terminalized, true);
  assert.equal(authority.queue.getById(id).verdict, 'partial');
  assert.match(authority.queue.getById(id).terminal_reason, /COMMIT_HELD/);
  assert.equal(authority.queue.getManualQueuePauseState().paused, true);
});

test('mixed-order launch stress preserves selected ownership, failed reports and real-child counts', async () => {
  pause(false);
  for (let iteration = 0; iteration < 12; iteration++) {
    launchMode = iteration % 3 === 0 ? 'fail' : 'fast-terminal';
    const id = enqueue(); await approve([id]); const before = launchCount;
    const blockers = iteration % 2 ? [] : Array.from({ length: 4 }, () => scan());
    const responses = await Promise.all([dispatch(id), dispatch(id)]); await Promise.all(blockers);
    assert.equal(launchCount, before + (launchMode === 'fail' ? 0 : 1));
    const row = authority.queue.getById(id);
    assert.equal(row.status, launchMode === 'fail' ? 'retrying' : 'failed');
    if (launchMode !== 'fail') assert.equal(row.verification_status, 'failed');
    assert.ok(responses.some(result => result.body.approved === true));
    assert.equal(authority.queue.getManualQueuePauseState().paused, false);
  }
  assert.equal(scanExecutorDiagnostics().inFlight, 0);
  assert.equal(scanExecutorDiagnostics().peakInFlight, 5);
});

test('bulk approval dispatches concurrently and describes held launch alongside started rows', async () => {
  let release; const held = new Promise(resolve => { release = resolve; }); const invoked = [];
  const submission = core.dispatchApprovedRows('fixture', [1, 2], async url => {
    const id = Number(url.split('/')[3]); invoked.push(id);
    if (id === 1) await held;
    return { status: 200, ok: true, json: async () => ({ approved: true, launched: id === 2,
      launchMessage: id === 2 ? 'Started.' : 'Waiting for queue resume.' }) };
  });
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(invoked, [1, 2]); release();
  assert.match(core.describeOutcome(await submission), /1 prompt\(s\) have not started.*queue resume/);
});
