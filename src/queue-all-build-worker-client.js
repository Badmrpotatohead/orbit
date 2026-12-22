import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { handleCompletionParseTelemetry } from './completion-parse-telemetry.js';
import { orbitDir, qaResultsDb, queueDb } from './paths.js';

const WORKER_URL = new URL('./queue-all-build-worker.js', import.meta.url);
// A cold real-world projection can take longer than 15 seconds while it reads
// every project's completion index.  Recycling at the old deadline meant a
// fresh server could repeatedly kill the only build before it seeded the
// last-good cache.  Serialization and the worker heap limit bound the work, so
// allow one complete cold build while still recovering a genuinely stuck
// isolate within a minute.
export const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_PENDING_KEYS = 32;
// A queue projection normally settles below 400 MiB even with Orbit's largest
// completion index. Keep a bounded worker heap so a future projection
// regression terminates this replaceable worker instead of aborting the whole
// Electron server process.
export const QUEUE_ALL_WORKER_MAX_OLD_GENERATION_MB = 768;
let worker = null;
let nextJobId = 1;
let generation = 0;
const pending = new Map();
const byKey = new Map();
let lastHealth = { state: 'idle', restarts: 0, lastError: null, lastResult: null };

export function summarizeQueueAllWorkerResult(result = {}) {
  const rowCounts = ['recentTerminalRows', 'queueRows', 'recentCompletedRows', 'startedRows']
    .filter(key => Array.isArray(result[key]))
    .reduce((counts, key) => ({ ...counts, [key]: result[key].length }), {});
  return {
    workerMs: Number(result.workerMs || 0),
    transferMs: Number(result.transferMs || 0),
    ...(Object.keys(rowCounts).length > 0 ? { rowCounts } : {}),
    ...(result.bytes != null ? { bytes: Number(result.bytes) || 0 } : {}),
  };
}

function signature(input) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 24);
}

function dispose(reason) {
  const dying = worker;
  worker = null;
  generation += 1;
  if (dying) {
    dying.removeAllListeners();
    dying.terminate().catch(() => {});
  }
  for (const job of pending.values()) {
    clearTimeout(job.timer);
    job.reject(reason instanceof Error ? reason : new Error(String(reason)));
  }
  pending.clear();
  byKey.clear();
}

function failWorker(error) {
  lastHealth = { ...lastHealth, state: 'degraded', restarts: lastHealth.restarts + 1, lastError: error?.message || String(error) };
  dispose(error);
}

function ensureWorker() {
  if (worker) return worker;
  const currentGeneration = generation;
  const instance = new Worker(WORKER_URL, {
    workerData: { dbPath: queueDb, qaDbPath: qaResultsDb, orbitDir },
    execArgv: [],
    resourceLimits: {
      maxOldGenerationSizeMb: QUEUE_ALL_WORKER_MAX_OLD_GENERATION_MB,
      maxYoungGenerationSizeMb: 64,
    },
  });
  instance.unref?.();
  instance.on('message', message => {
    if (handleCompletionParseTelemetry(message)) return;
    if (currentGeneration !== generation) return;
    const job = pending.get(message?.id);
    if (!job || job.deadline <= Date.now()) return; // timed-out/late reply: never publish
    if (message.requestKey !== job.requestKey || message.inputSignature !== job.inputSignature) return;
    clearTimeout(job.timer);
    pending.delete(job.id);
    if (byKey.get(job.requestKey)?.id === job.id) byKey.delete(job.requestKey);
    if (message.error) {
      job.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      return;
    }
    const transferred = message.result?.bodyBuffer;
    const bodyBuffer = transferred instanceof ArrayBuffer
      ? Buffer.from(transferred)
      : ArrayBuffer.isView(transferred)
        ? Buffer.from(transferred.buffer, transferred.byteOffset, transferred.byteLength)
        : undefined;
    const result = {
      ...message.result,
      ...(bodyBuffer === undefined ? {} : { bodyBuffer }),
      workerMs: Number(message.workerMs || 0),
      transferMs: Math.max(0, Math.round(performance.now() - job.postedAt - Number(message.workerMs || 0))),
      phaseTimings: {
        ...(message.result?.phaseTimings || {}),
        workerInputTransfer: Number(job.workerInputTransfer || 0),
      },
    };
    lastHealth = { ...lastHealth, state: 'healthy', lastError: null, lastResult: { at: Date.now(), ...summarizeQueueAllWorkerResult(result) } };
    job.resolve(result);
  });
  instance.on('error', failWorker);
  instance.on('exit', code => {
    if (worker !== instance) return;
    if (pending.size > 0 || code !== 0) failWorker(new Error(`queue/all build worker exited with code ${code}`));
    else worker = null;
  });
  worker = instance;
  return instance;
}

export function canonicalQueueAllRequestKey(params = {}, visibilityScope = 'local') {
  return JSON.stringify({
    activeOnly: !!params.activeOnly,
    days: Number(params.days) || 0,
    showAll: !!params.showAll,
    tab: params.tab || null,
    limit: Number.isFinite(params.limit) ? params.limit : null,
    visibilityScope: String(visibilityScope || 'local'),
  });
}

export function buildQueueAllOffThread(input, options = {}) {
  const requestKey = options.requestKey || canonicalQueueAllRequestKey(input?.params, options.visibilityScope);
  const existing = byKey.get(requestKey);
  if (existing) return existing.promise;
  if (byKey.size >= MAX_PENDING_KEYS) return Promise.reject(Object.assign(new Error('queue/all worker pending-key limit reached'), { code: 'QUEUE_ALL_WORKER_BUSY' }));
  const id = nextJobId++;
  const inputSignature = signature(input);
  const timeoutMs = Math.max(50, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  let resolveJob;
  let rejectJob;
  const promise = new Promise((resolve, reject) => { resolveJob = resolve; rejectJob = reject; });
  const job = { id, requestKey, inputSignature, deadline, promise, resolve: resolveJob, reject: rejectJob, postedAt: performance.now(), workerInputTransfer: 0, timer: null };
  job.timer = setTimeout(() => {
    if (!pending.has(id)) return;
    const error = Object.assign(new Error(`queue/all worker timed out after ${timeoutMs}ms`), { code: 'QUEUE_ALL_WORKER_TIMEOUT' });
    // A timeout used to remove only the caller's bookkeeping. The async worker
    // build continued, and a later revision started beside it; repeated
    // timeouts accumulated abandoned projection graphs until the worker (and
    // therefore Electron) exhausted the 4 GiB process heap. A timed-out worker
    // has missed its publication contract, so recycle the entire isolate and
    // reject every coalesced/in-flight caller. The route already serves its
    // bounded last-good payload while the next request starts a clean worker.
    lastHealth = {
      ...lastHealth,
      state: 'slow',
      restarts: lastHealth.restarts + 1,
      lastError: error.message,
    };
    dispose(error);
  }, timeoutMs);
  job.timer.unref?.();
  pending.set(id, job);
  byKey.set(requestKey, job);
  try {
    const transferStarted = performance.now();
    ensureWorker().postMessage({ id, op: options.op || 'build', requestKey, inputSignature, deadline, input });
    job.workerInputTransfer = Math.max(0, Math.round(performance.now() - transferStarted));
  } catch (error) {
    failWorker(error);
  }
  return promise;
}

export function readLegacyQueueAllRowsOffThread(params, options = {}) {
  const requestKey = options.requestKey || `legacy-rows:${canonicalQueueAllRequestKey(params, 'db')}`;
  return buildQueueAllOffThread(
    { params },
    { ...options, op: 'read-legacy-rows', requestKey },
  );
}

// Reuse the existing serialized, read-only database worker and its bounds.
// Usage replaces main-thread full-history materialization; no second pool,
// polling timer, or stale summary cache is introduced.
export async function summarizeApiUsageOffThread(input, options = {}) {
  const result = await buildQueueAllOffThread(input, {
    ...options, op: 'api-usage-summary', requestKey: `api-usage:${signature(input)}`,
  });
  return result.summary;
}

export function readNeedsYouSnapshotOffThread(candidateStatuses, options = {}) {
  const statuses = [...new Set((candidateStatuses || []).map(String).filter(Boolean))];
  const requestKey = options.requestKey || 'needs-you-db-snapshot';
  return buildQueueAllOffThread(
    { candidateStatuses: statuses },
    { ...options, op: 'read-needs-you-snapshot', requestKey },
  );
}

export function queueAllBuildWorkerHealth() {
  return { ...lastHealth, pending: pending.size, keys: byKey.size, running: !!worker };
}

export async function resetQueueAllBuildWorkerForTests() {
  dispose(new Error('queue/all worker reset'));
  lastHealth = { state: 'idle', restarts: 0, lastError: null, lastResult: null };
}
