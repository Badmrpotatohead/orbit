import './helpers/temp-orbit-logging.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as scan from '../src/scan-executor.js';
import { discoverCli, defineCliDiscoveryTarget, resetCliDiscoveryForTests } from '../src/cli-discovery.js';
import { withLaunchWorkerSignal, createLaunchScanCapacityObserver, runLaunchWorkerTask } from '../src/launch-worker-tasks.js';
import { spawnSync } from '../src/managed-child-process.js';
import { createLaunchStageDeadlineController, PRE_REGISTRATION_STAGE_TIMEOUT_MS } from '../src/launch-stage-deadline.js';
import { measureWorkingCopies } from '../src/working-copy-space-scan.js';

class BarrierWorker extends EventEmitter {
  jobs = new Map(); ref() {} unref() {} async terminate() {}
  postMessage(message) { if (message.task) this.jobs.set(message.id, message.task); }
  start(id) { this.emit('message', { id, started: true }); }
  finish(id, result = { ok: true, resolved: null, attempts: [] }) {
    this.jobs.delete(id); this.emit('message', { id, result });
  }
}
const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'scan-contention-8363-'));
test.afterEach(async () => {
  await scan.resetScanExecutorForTests();
  scan.configureScanExecutorWorkerFactoryForTests();
  resetCliDiscoveryForTests();
});
test.after(() => {
  assert.ok(root.startsWith(`${scratch}\\`) || root.startsWith(`${scratch}/`));
  rmSync(root, { recursive: true, force: true });
});
function observation(id, stage) {
  const row = { id, status: 'launching', launch_attempt_id: `attempt-${id}`, metadata: {} };
  const logs = [];
  const observe = createLaunchScanCapacityObserver({ rowId: id, launchAttemptId: row.launch_attempt_id,
    stage, getRow: () => row, mergeMetadata: (_id, patch) => Object.assign(row.metadata, patch), log: line => logs.push(line) });
  return { row, logs, observe };
}
function target() { defineCliDiscoveryTarget('contention', { providerCli: false, candidates: () => [process.execPath] }); }

test('runner_selected admits a coalesced probe past background holders and cancellation waits for its physical reply', async () => {
  const workers = {};
  scan.configureScanExecutorWorkerFactoryForTests(({ lane }) => (workers[lane] = new BarrierWorker()));
  target();
  const names = ['working-copy-space', 'run-or-pool-tree-remove', 'dependency-tree-fingerprint', 'pool-scratch-inventory'];
  const blockers = names.map(name => scan.runScanTaskInWorker(name));
  const first = observation(1, 'runner_selected'), peer = observation(2, 'runner_selected');
  let expire, now = 0;
  const controller = createLaunchStageDeadlineController({ rowId: 1, launchAttemptId: 'attempt-1',
    nowMs: () => now, persistStage: () => true, persistTimeout: () => true,
    setTimer: callback => { expire = callback; return { unref() {} }; }, clearTimer() {},
    createHoldProbe: () => ({ stop: () => 0 }) });
  let verdict;
  const operation = controller.run('runner_selected', signal => withLaunchWorkerSignal(signal, async () => {
    verdict = await discoverCli('contention');
  }, { onCapacityWait: first.observe })).catch(error => error);
  await new Promise(done => setImmediate(done));
  const coalesced = withLaunchWorkerSignal(null, () => discoverCli('contention'), { onCapacityWait: peer.observe });
  await new Promise(done => setImmediate(done));
  assert.equal(first.row.metadata.prelaunchDeferral, undefined, 'background holders cause no launch capacity wait');
  assert.equal(peer.row.metadata.prelaunchDeferral, undefined);
  assert.deepEqual(scan.scanExecutorDiagnostics().jobs.map(job => job.taskName), [...names, 'cli-probe']);
  assert.ok(scan.scanExecutorDiagnostics().jobs.every(job => job.ageMs >= 0));
  now = PRE_REGISTRATION_STAGE_TIMEOUT_MS.runner_selected;
  expire();
  await new Promise(done => setImmediate(done));
  assert.equal(controller.operationSettled, false, 'admitted probe must acknowledge cancellation');
  const probeId = [...workers.launch.jobs.keys()][0];
  workers.launch.finish(probeId, { ok: false, cancelled: true, attempts: [], resolved: null });
  const error = await operation;
  await coalesced;
  assert.equal(error.code, 'LAUNCH_STAGE_TIMEOUT');
  assert.equal(error.operationSettled, true);
  assert.equal(verdict.probeStarted, false);
  assert.equal(verdict.cancelled, true);
  assert.equal(verdict.attempts, 0);
  assert.equal(verdict.scanCapacityWaitMs, 0);
  assert.equal(workers.background.jobs.size, 4, 'launch cancellation cannot disturb background holders');
  for (const observation of [first, peer]) {
    assert.equal(observation.row.metadata.prelaunchDeferral, undefined);
    assert.equal(observation.logs.length, 0);
  }
  for (const id of [...workers.background.jobs.keys()]) workers.background.finish(id);
  await Promise.all(blockers);
  controller.complete();
});

test('started slow CLI cancellation retains actual attempt count and waits for physical reply', async () => {
  let worker;
  scan.configureScanExecutorWorkerFactoryForTests(() => (worker = new BarrierWorker()));
  target();
  const controller = new AbortController(), observed = observation(3, 'runner_selected');
  let returned = false;
  const probe = withLaunchWorkerSignal(controller.signal, () => discoverCli('contention'),
    { onCapacityWait: observed.observe }).then(value => { returned = true; return value; });
  const id = [...worker.jobs.keys()][0];
  worker.start(id);
  controller.abort(new Error('launch deadline'));
  await new Promise(done => setImmediate(done));
  assert.equal(returned, false);
  assert.equal(scan.scanExecutorDiagnostics().inFlight, 1);
  worker.finish(id, { ok: false, cancelled: true, attempts: [{ status: -1 }], resolved: null });
  const verdict = await probe;
  assert.equal(verdict.probeStarted, true);
  assert.equal(verdict.attempts, 1);
  assert.equal(verdict.cancelled, true);
  assert.equal(verdict.scanCapacityWaitMs, 0);
  assert.equal(observed.row.metadata.prelaunchDeferral.taskStarted, true);
  assert.equal(scan.scanExecutorDiagnostics().inFlight, 0);
});

test('space scan retains the slot and caller until its cancelled child exit is acknowledged', async () => {
  let worker;
  scan.configureScanExecutorWorkerFactoryForTests(() => (worker = new BarrierWorker()));
  const controller = new AbortController();
  let returned = false;
  const operation = scan.runScanTaskInWorker('working-copy-space', {}, { signal: controller.signal })
    .catch(error => { returned = true; return error; });
  const id = [...worker.jobs.keys()][0]; worker.start(id);
  controller.abort(new Error('cancel measurement'));
  await new Promise(done => setImmediate(done));
  assert.equal(returned, false);
  assert.equal(scan.scanExecutorDiagnostics().jobs[0].taskName, 'working-copy-space');
  worker.finish(id, []);
  assert.match((await operation).message, /cancel measurement/);
  assert.equal(scan.scanExecutorDiagnostics().inFlight, 0);
});

test('worker start acknowledgements retain each bootstrap caller observer outside its async context', async () => {
  let worker;
  scan.configureScanExecutorWorkerFactoryForTests(() => (worker = new BarrierWorker()));
  const observations = [observation(4, 'session_bootstrap'), observation(5, 'session_bootstrap')];
  const operations = observations.map(item => withLaunchWorkerSignal(null,
    () => runLaunchWorkerTask('bootstrap-write', {}), { onCapacityWait: item.observe }));
  const ids = [...worker.jobs.keys()];
  worker.start(ids[1]); worker.start(ids[0]);
  for (const item of observations) {
    assert.equal(item.row.metadata.prelaunchDeferral.taskStarted, true);
    assert.equal(item.row.metadata.prelaunchDeferral.taskName, 'launch-bootstrap-write');
    assert.equal(item.logs.length, 1);
  }
  for (const id of ids) worker.finish(id, { ok: true });
  await Promise.all(operations);
});

test('allocation uses the async helper with stdin and mandatory physical-exit failure ownership', async () => {
  let invoked;
  const job = {};
  const paths = [join(root, '資料')];
  const measured = await measureWorkingCopies(paths, async input => {
    invoked = input;
    return { status: 0, stdout: '[{"logicalBytes":12,"reclaimableBytes":0}]' };
  }, job);
  assert.equal(invoked.job, job);
  assert.equal(invoked.options.waitForExitOnFailure, true);
  assert.deepEqual(JSON.parse(invoked.options.input).paths, paths);
  assert.equal(measured[0].reclaimableBytes, 0);
});

test('real space helper cancellation leaves no occupied scan slot and another probe succeeds', async () => {
  const controller = new AbortController();
  let started;
  const received = new Promise(done => { started = done; });
  const operation = scan.runScanTaskInWorker('working-copy-space', { paths: [process.cwd()] },
    { signal: controller.signal, onTaskStarted: started }).catch(error => error);
  await received;
  await new Promise(done => setTimeout(done, 100));
  controller.abort(new Error('cancel real space child'));
  assert.match((await operation).message, /cancel real space child/);
  assert.equal(scan.scanExecutorDiagnostics().inFlight, 0);
  const script = join(root, 'ready.cjs'); writeFileSync(script, 'console.log("ready")');
  const result = await scan.runScanTaskInWorker('cli-probe', {
    candidates: [{ command: process.execPath, args: [script] }], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.equal(result.resolved.stdout.trim(), 'ready');
});

test('real allocation helper retains sparse-file allocation accuracy', async () => {
  const path = join(root, 'sparse'); mkdirSync(path);
  const file = join(path, 'sparse.bin'), size = 8 * 1024 * 1024;
  const fd = openSync(file, 'w'); ftruncateSync(fd, size); closeSync(fd);
  if (process.platform === 'win32') {
    for (const args of [['sparse', 'setflag', file], ['sparse', 'setrange', file, '0', String(size)]]) {
      const result = spawnSync('fsutil.exe', args, { windowsHide: true, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
  }
  const [result] = await scan.runScanTaskInWorker('working-copy-space', { paths: [path] });
  assert.equal(result.error, null);
  assert.equal(result.logicalBytes, size);
  assert.ok(result.reclaimableBytes < size, JSON.stringify(result));
});
