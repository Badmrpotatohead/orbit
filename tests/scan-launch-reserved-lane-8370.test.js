import './helpers/temp-orbit-logging.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from '../src/managed-child-process.js';
import * as scan from '../src/scan-executor.js';

const workerUrl = new URL('../src/scan-executor-worker.js', import.meta.url);

test.afterEach(async () => {
  await scan.resetScanExecutorForTests();
  scan.configureScanExecutorWorkerFactoryForTests();
});

class BarrierWorker extends EventEmitter {
  jobs = new Map();
  cancellations = [];
  unrefs = 0;
  ref() {}
  unref() { this.unrefs++; }
  async terminate() {}
  postMessage(message) {
    if (message.task) this.jobs.set(message.id, message.task);
    if (message.cancel) this.cancellations.push(message.id);
  }
  start(id) { this.emit('message', { id, started: true }); }
  finish(id, result = { ok: true }) {
    this.jobs.delete(id); this.emit('message', { id, result });
  }
  drain() { for (const id of this.jobs.keys()) this.finish(id); }
}

function fixtureWorkers() {
  const workers = {};
  scan.configureScanExecutorWorkerFactoryForTests(({ lane }) => (workers[lane] = new BarrierWorker()));
  return workers;
}

// A synchronous background walk cannot service its next port message. Hold
// that exact execution shape without relying on filesystem speed or tree size.
function blockedBackgroundWorker(gate) {
  return new Worker(new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads';
    const gate = new Int32Array(workerData);
    parentPort.on('message', ({ id, task }) => {
      if (!task) return;
      parentPort.postMessage({ id, started: true });
      Atomics.wait(gate, 0, 0);
      parentPort.postMessage({ id, result: { ok: true } });
    });
  `)}`), { execArgv: [], workerData: gate.buffer });
}

test('one started background scan plus three queued scans cannot delay launch start', async () => {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'reserved-lane-8370-'));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  scan.configureScanExecutorWorkerFactoryForTests(options => options?.lane === 'launch'
    ? new Worker(workerUrl, { execArgv: [] }) : blockedBackgroundWorker(gate));
  const names = ['worktree-reparse-scan', ...Array(3).fill('canonical-dependency-inspect')];
  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const background = names.map((name, index) => scan.runScanTaskInWorker(name, {},
    { onTaskStarted: index === 0 ? firstStarted : undefined }));
  const abort = new AbortController();
  let launch, timer;
  try {
    await started;
    const holders = scan.scanExecutorDiagnostics().jobs;
    assert.deepEqual(holders.map(job => job.taskName), names);
    assert.deepEqual(holders.map(job => job.started), [true, false, false, false]);
    let launchStarted;
    const start = new Promise(resolve => { launchStarted = resolve; });
    const submittedAt = performance.now();
    launch = scan.runScanTaskInWorker('launch-token-hash', { token: 'reserved-lane-fixture' }, {
      signal: abort.signal, waitForCapacity: true, awaitCancellationAcknowledgement: true,
      onTaskStarted: () => launchStarted(performance.now() - submittedAt),
    }).catch(error => error);
    const latencyMs = await Promise.race([start,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 900); })]);
    clearTimeout(timer);
    console.log('reserved launch start latency:', JSON.stringify({ latencyMs, holders }));
    assert.notEqual(latencyMs, null, 'launch must start within 900 ms while all four background holders remain');
    assert.equal(scan.scanExecutorDiagnostics().jobs.filter(job => names.includes(job.taskName)).length, 4);
    const result = await launch;
    assert.equal(typeof result, 'string');
    assert.match(result, /^\$2[aby]\$/);
    // The same held background worker must not delay either runner selection
    // or a three-row session_bootstrap burst. These execute production tasks.
    const operations = Array.from({ length: 3 }, (_, index) => {
      const projectRoot = join(root, `project-${index}`);
      mkdirSync(projectRoot);
      const init = spawnSync('git', ['init', projectRoot], { windowsHide: true, encoding: 'utf8' });
      assert.equal(init.status, 0, init.stderr);
      return { name: 'launch-bootstrap-write', payload: { kind: 'codex', args: [{
        projectRoot, projectSlug: 'reserved-lane-fixture', mode: 'disabled',
      }] } };
    });
    operations.push({ name: 'cli-probe', payload: {
      candidates: [{ command: process.execPath, args: ['-e', 'process.stdout.write("lane-ready")'] }],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    } });
    const starts = [];
    const burst = operations.map(({ name, payload }) => {
      const began = performance.now();
      return scan.runScanTaskInWorker(name, payload, { waitForCapacity: true,
        onTaskStarted: () => starts.push({ name, latencyMs: performance.now() - began }) });
    });
    const results = await Promise.all(burst);
    assert.equal(starts.length, 4);
    assert.ok(starts.every(item => item.latencyMs < 900), JSON.stringify(starts));
    assert.ok(results.slice(0, 3).every(result => result.ok), JSON.stringify(results));
    assert.equal(results[3].resolved.stdout, 'lane-ready');
    for (let index = 0; index < 3; index++) {
      assert.match(readFileSync(join(root, `project-${index}`, '.codex', 'config.toml'), 'utf8'), /enabled = false/);
    }
    assert.equal(scan.scanExecutorDiagnostics().backgroundInFlight, 4);
    const measurement = { coldStartMs: latencyMs, holders, starts,
      scope: 'Synchronous barrier background worker; production launch worker, real token hash, three Codex disabled-MCP config writes and CLI helper. No live dispatch.' };
    console.log('reserved launch burst:', JSON.stringify(measurement));
    writeFileSync(join(scratch, '8370-reserved-lane-measurements.json'), JSON.stringify(measurement, null, 2));
  } finally {
    clearTimeout(timer);
    abort.abort(new Error('release contention fixture'));
    Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
    await Promise.allSettled([...background, ...(launch ? [launch] : [])]);
    await scan.resetScanExecutorForTests();
    scan.configureScanExecutorWorkerFactoryForTests();
    assert.ok(root.startsWith(`${scratch}\\`) || root.startsWith(`${scratch}/`));
    rmSync(root, { recursive: true, force: true });
  }
});

test('only the reviewed task list enters the single launch worker; background capacity is independent', async () => {
  const workers = fixtureWorkers();
  const backgroundNames = ['launch-terminal-agent-process-candidates', 'launch-codewhale-resolve',
    'working-copy-space', 'worktree-reparse-scan'];
  const background = backgroundNames.map(name => scan.runScanTaskInWorker(name));
  const launchNames = ['launch-prepare-claim', 'launch-recover-row', 'launch-stranded-work',
    'launch-harness', 'launch-bootstrap-write', 'launch-token-hash', 'launch-token-compare',
    'launch-preamble', 'launch-agent-trust', 'launch-grok-registered-trust', 'launch-codex-hook-trust',
    'launch-pty-git-guard', 'launch-pty-capture-write', 'cli-probe'];
  const launch = launchNames.map(name => scan.runScanTaskInWorker(name));
  assert.deepEqual([...workers.background.jobs.values()].map(task => task.name), backgroundNames);
  assert.deepEqual([...workers.launch.jobs.values()].map(task => task.name), launchNames);
  assert.equal(scan.scanExecutorDiagnostics().backgroundInFlight, 4);
  assert.equal(scan.scanExecutorDiagnostics().launchInFlight, launchNames.length);
  await assert.rejects(scan.runScanTaskInWorker('pool-scratch-inventory'), { code: 'SCAN_EXECUTOR_BUSY' });
  // Completion in the other worker must unref its own port even while the
  // background port remains occupied, and must not free background capacity.
  workers.launch.drain();
  await Promise.all(launch);
  assert.equal(workers.launch.unrefs, 2);
  assert.equal(workers.background.unrefs, 1);
  await assert.rejects(scan.runScanTaskInWorker('pool-scratch-inventory'), { code: 'SCAN_EXECUTOR_BUSY' });
  workers.background.drain();
  await Promise.all(background);
  assert.equal(scan.scanExecutorDiagnostics().inFlight, 0);
});

test('background admission cancellation retains holder diagnostics without submitting work', async () => {
  const workers = fixtureWorkers();
  const blockers = Array.from({ length: 4 }, () => scan.runScanTaskInWorker('canonical-dependency-inspect'));
  const events = [], abort = new AbortController();
  const waiting = scan.runScanTaskInWorker('working-copy-space', {}, { signal: abort.signal,
    waitForCapacity: true, onCapacityWait: event => events.push(event) });
  const rejected = assert.rejects(waiting, /cancel background wait/);
  abort.abort(new Error('cancel background wait'));
  await rejected;
  assert.equal(events.length, 2);
  assert.equal(events[0].waiting, true);
  assert.equal(events[1].waiting, false);
  assert.equal(events[1].cancelled, true);
  assert.equal(events[1].started, false);
  assert.equal(events[1].jobs.length, 4);
  assert.ok(events[1].durationMs >= 0);
  assert.equal(workers.background.jobs.size, 4);
  assert.equal(workers.launch, undefined);
  workers.background.drain();
  await Promise.all(blockers);
});

test('a cancelled background job retains capacity until its physical reply; launch replies do not free it', async () => {
  const workers = fixtureWorkers(), abort = new AbortController();
  const cancelled = scan.runScanTaskInWorker('canonical-dependency-inspect', {}, { signal: abort.signal });
  const rejected = assert.rejects(cancelled, /cancel ordinary scan/);
  const blockers = Array.from({ length: 3 }, () => scan.runScanTaskInWorker('worktree-reparse-scan'));
  const heldId = [...workers.background.jobs.keys()][0];
  const events = [];
  const waiting = scan.runScanTaskInWorker('pool-scratch-inventory', {}, {
    waitForCapacity: true, onCapacityWait: event => events.push(event),
  });
  abort.abort(new Error('cancel ordinary scan'));
  await rejected;
  const launch = scan.runScanTaskInWorker('launch-token-hash');
  workers.launch.drain(); await launch;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1, 'no background wake-up before a physical background reply');
  assert.equal(workers.background.jobs.size, 4);
  workers.background.finish(heldId);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 2);
  assert.ok([...workers.background.jobs.values()].some(task => task.name === 'pool-scratch-inventory'));
  workers.background.drain();
  await Promise.all([...blockers, waiting]);
});

test('launch cancellation reaches its worker and retains physical completion and exact attempt metadata', async () => {
  const workers = fixtureWorkers();
  const backgroundAbort = new AbortController(), launchAbort = new AbortController();
  const background = scan.runScanTaskInWorker('working-copy-space', {}, { signal: backgroundAbort.signal });
  const backgroundRejected = assert.rejects(background, /cancel background child/);
  let settled = false;
  const launch = scan.runScanTaskInWorker('cli-probe', {}, { signal: launchAbort.signal,
    awaitCancellationAcknowledgement: true }).catch(error => { settled = true; return error; });
  const id = [...workers.launch.jobs.keys()][0];
  workers.launch.start(id);
  launchAbort.abort(new Error('exact launch cancellation'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(scan.scanExecutorDiagnostics().launchInFlight, 1);
  assert.deepEqual(workers.launch.cancellations, [id]);
  assert.deepEqual(workers.background.cancellations, []);
  workers.launch.finish(id, { attempts: [{ status: -1 }], bootstrapTimings: { writer: 12 } });
  const error = await launch;
  assert.equal(error, launchAbort.signal.reason);
  assert.deepEqual(error.scanTask, { taskName: 'cli-probe', started: true, attempts: 1 });
  assert.deepEqual(error.bootstrapTimings, { writer: 12 });
  backgroundAbort.abort(new Error('cancel background child'));
  assert.deepEqual(workers.background.cancellations, [...workers.background.jobs.keys()]);
  assert.equal(scan.scanExecutorDiagnostics().backgroundInFlight, 1);
  workers.background.drain();
  await backgroundRejected;
});

test('worker failure rejects only its own lane and a stale exit cannot remove a replacement', async () => {
  const workers = fixtureWorkers();
  const background = scan.runScanTaskInWorker('worktree-reparse-scan');
  const launch = scan.runScanTaskInWorker('launch-token-hash');
  const rejected = assert.rejects(launch, /launch worker failure/);
  const oldLaunch = workers.launch;
  oldLaunch.emit('error', new Error('launch worker failure'));
  await rejected;
  assert.equal(scan.scanExecutorDiagnostics().backgroundInFlight, 1);
  const replacement = scan.runScanTaskInWorker('launch-token-hash');
  oldLaunch.emit('exit', 1);
  assert.equal(scan.scanExecutorDiagnostics().launchInFlight, 1);
  workers.launch.drain();
  await replacement;
  const next = scan.runScanTaskInWorker('launch-token-compare');
  const backgroundRejected = assert.rejects(background, /background worker failure/);
  workers.background.emit('error', new Error('background worker failure'));
  await backgroundRejected;
  assert.equal(scan.scanExecutorDiagnostics().launchInFlight, 1);
  workers.launch.drain();
  await next;
});
