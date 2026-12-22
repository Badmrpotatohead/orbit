// #7188 — execution domain for bounded non-Git filesystem scans.
//
// Measurement, not preference, put this here. `dependency-tree-fingerprint`
// spawns a helper that walks a worktree's node_modules with a 120-second
// budget, and it was submitted through `runGitTaskInWorker`. The Git pool has
// two lanes; one fingerprint therefore held 50% of Orbit's Git capacity for as
// long as the walk took, while launch and completion-verification Git work
// queued behind it. That work is not Git and does not need Git serialization,
// so it moves here.
//
// #8370 reserves one separate worker for reviewed launch tasks. Synchronous
// background scans cannot service port messages until they return, so admission
// alone cannot protect launch start. No priority queue or scheduler is needed.
//
// #7216b added `cli-probe` as the second reviewed task, so CLI discovery stops
// creating processes on the server thread. One discovery is ONE job covering
// the whole candidate sweep, not one job per candidate, which is what keeps
// this pool's four slots meaningful. Cancellation was added at the same time:
// a discovery whose caller has gone away must be able to reach the child it
// started, and a promise nobody awaits is not a way to kill a process.

import { Worker } from 'node:worker_threads';
import { log } from './logger.js';
import { isLaunchScanTask } from './scan-executor-tasks.js';

const WORKER_URL = new URL('./scan-executor-worker.js', import.meta.url);
// Retain the existing background bound, including queued physical work.
// Launch tasks never consume it and background work never enters their worker.
const MAX_IN_FLIGHT = 4;

const lanes = { background: { worker: null }, launch: { worker: null } };
let workerFactoryForTests = null;
let nextId = 1;
const pending = new Map();
export function isScanCapacityError(error) {
  return error?.code === 'SCAN_EXECUTOR_BUSY'
    || /^scan executor is (?:saturated|busy)\b/i.test(String(error?.message || ''));
}
let submitted = 0;
let completed = 0;
let cancelled = 0;
let peakInFlight = 0;

function jobsInLane(lane) {
  return [...pending.values()].filter(job => job.lane === lane);
}

function ensureWorker(lane) {
  if (lanes[lane].worker) return lanes[lane].worker;
  const created = workerFactoryForTests ? workerFactoryForTests({ lane }) : new Worker(WORKER_URL, { execArgv: [] });
  created.on('message', (message) => {
    const job = pending.get(message?.id);
    if (!job || job.lane !== lane || lanes[lane].worker !== created) return;
    if (message.started === true) {
      job.started = true;
      job.onTaskStarted?.({ taskName: job.name, started: true });
      return;
    }
    pending.delete(message.id);
    completed += 1;
    job.resolve(message.result, job.started);
    if (jobsInLane(lane).length === 0) created.unref?.();
  });
  created.on('error', (error) => {
    if (lanes[lane].worker !== created) return;
    lanes[lane].worker = null;
    rejectAll(error, lane);
  });
  created.on('exit', (code) => {
    if (lanes[lane].worker !== created) return;
    lanes[lane].worker = null;
    if (code !== 0) rejectAll(new Error(`scan executor worker exited with code ${code}`), lane);
  });
  lanes[lane].worker = created;
  // Listeners ref the port; unref so a short-lived CLI or test process can exit.
  created.unref?.();
  return created;
}

function rejectAll(error, lane = null) {
  for (const [id, job] of pending) {
    if (lane && job.lane !== lane) continue;
    pending.delete(id);
    job.reject(error);
  }
}

/**
 * Run one reviewed scan task off the main thread and off the Git workers.
 *
 * `dependency-tree-fingerprint` returns the `{ status, stdout, stderr, error }`
 * shape the Git executor returns, so callers that moved here needed no
 * result-handling changes. `cli-probe` returns its own structured verdict.
 *
 * `options.signal` cancels: the worker kills the running child and everything
 * it started, and the promise rejects with the abort reason. Cancelling does
 * not tear down the worker, so an unrelated task in flight is untouched.
 */
export function runScanTaskInWorker(taskName, payload = {}, options = {}) {
  const name = String(taskName || '').trim();
  if (!name) return Promise.reject(new TypeError('scan task name is required'));
  const signal = options?.signal || null;
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('scan task aborted'));
  const lane = isLaunchScanTask(name) ? 'launch' : 'background';
  const backgroundCount = jobsInLane('background').length;
  if (lane === 'background' && backgroundCount >= MAX_IN_FLIGHT) {
    // Background backpressure retains physical-completion ownership. Launch
    // admission bypasses this bound and cannot wait behind these holders.
    if (options.waitForCapacity === true) {
      const waitStarted = performance.now();
      options.onCapacityWait?.({ waiting: true, taskName: name, started: false, ...scanExecutorDiagnostics() });
      return waitForScanCapacity(signal).finally(() => {
        options.onCapacityWait?.({ ...scanExecutorDiagnostics(), waiting: false, taskName: name, started: false,
          cancelled: signal?.aborted === true, durationMs: performance.now() - waitStarted });
      }).then(() => runScanTaskInWorker(name, payload, options));
    }
    const error = new Error(`scan executor is saturated (${backgroundCount} in flight)`);
    error.code = 'SCAN_EXECUTOR_BUSY';
    return Promise.reject(error);
  }
  const id = nextId++;
  submitted += 1;
  return new Promise((resolve, reject) => {
    let acknowledge;
    const completion = new Promise(done => { acknowledge = done; });
    let onAbort = null;
    const settle = (fn, value, physicalCompletion = true) => {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      if (physicalCompletion) acknowledge();
      fn(value);
    };
    const metadata = { name, lane, submittedAt: performance.now(), started: false, onTaskStarted: options.onTaskStarted };
    pending.set(id, { completion, ...metadata,
      resolve: (value, started) => {
        // A cancelled launch still waited for this physical reply. Preserve
        // duration-only writer diagnostics when returning its abort reason.
        const timings = value?.bootstrapTimings || value?.error?.bootstrapTimings;
        if (signal?.aborted && signal.reason instanceof Error && timings) signal.reason.bootstrapTimings = timings;
        if (signal?.aborted && signal.reason instanceof Error) signal.reason.scanTask = {
          taskName: name, started: started === true,
          attempts: Array.isArray(value?.attempts) ? value.attempts.length : null,
        };
        settle(signal?.aborted ? reject : resolve, signal?.aborted ? signal.reason : value);
      },
      reject: error => settle(reject, error) });
    peakInFlight = Math.max(peakInFlight, pending.size);
    try {
      const active = ensureWorker(lane);
      active.ref?.();
      active.postMessage({ id, task: { name, payload } });
      if (signal) {
        onAbort = () => {
          const job = pending.get(id);
          if (!job) return;
          // Leave the entry in `pending` so the worker's eventual reply is
          // still consumed; only the caller's promise settles now.
          cancelled += 1;
          try { active.postMessage({ id, cancel: true }); } catch { /* worker already gone */ }
          // Launch mutations retain their reservation until the worker replies.
          // A synchronous write cannot be interrupted by a cancel message.
          if (options.awaitCancellationAcknowledgement === true || name === 'working-copy-space') return;
          settle(reject, signal.reason || new Error('scan task aborted'), false);
          pending.set(id, { ...job, completion, resolve: acknowledge, reject: acknowledge });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    } catch (error) {
      pending.delete(id);
      settle(reject, error);
    }
  });
}

function waitForScanCapacity(signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(reject, signal.reason || new Error('scan task aborted'));
    function finish(fn, value) {
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    Promise.race(jobsInLane('background').map(job => job.completion)).then(() => finish(resolve));
  });
}

export function scanExecutorDiagnostics() {
  return {
    running: Object.values(lanes).some(lane => Boolean(lane.worker)),
    inFlight: pending.size,
    backgroundInFlight: jobsInLane('background').length,
    launchInFlight: jobsInLane('launch').length,
    submitted,
    completed,
    cancelled,
    peakInFlight,
    maxInFlight: MAX_IN_FLIGHT,
    jobs: [...pending].map(([id, job]) => ({ id, taskName: job.name, lane: job.lane,
      ageMs: Math.max(0, performance.now() - job.submittedAt), started: job.started })),
  };
}

export async function resetScanExecutorForTests() {
  const active = Object.values(lanes).map(lane => lane.worker).filter(Boolean);
  for (const lane of Object.values(lanes)) lane.worker = null;
  rejectAll(new Error('scan executor reset'));
  for (const worker of active) {
    try { await worker.terminate(); } catch (error) { log(`[scan-executor] terminate failed: ${error?.message || error}`); }
  }
  submitted = 0;
  completed = 0;
  cancelled = 0;
  peakInFlight = 0;
}

export function configureScanExecutorWorkerFactoryForTests(factory = null) {
  if (Object.values(lanes).some(lane => lane.worker) || pending.size) throw new Error('Reset the scan executor before changing its fixture worker.');
  workerFactoryForTests = factory;
}
