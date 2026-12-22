import { Worker } from 'node:worker_threads';
import { completionParseCaller, handleCompletionParseTelemetry, recordCompletionParseWorker } from './completion-parse-telemetry.js';

const WORKER_URL = new URL('./completion-projection-worker.js', import.meta.url);
const DEFAULT_TIMEOUT_MS = 30_000;

// ── Long-lived singleton projection worker (#4999) ──────────────────────────
// The completion-projection rebuild CPU (buildProjection) runs on a SINGLE
// reused worker thread — never a spawn-per-rebuild. A burst of
// head-changes is already coalesced to one job upstream (server.js in-flight /
// pending sets + debounce); here we serialize jobs onto the persistent worker so
// the main event loop that serves the dashboard / chat / MCP never runs the
// O(n) build itself.
//
// Robustness: if the worker throws, exits non-zero, or a job times out, the dead
// worker is disposed and the NEXT job respawns a fresh one (respawn-once-per-death,
// not per-rebuild). A failed build rejects instead of violating the event-loop
// isolation guarantee; the caller can retry after the singleton respawns.
let worker = null;
let inFlight = null;   // { op, resolve, reject, timer, started, handoffMs }
let respawnCount = 0;  // diagnostics only: how many times the worker was (re)spawned
let active = false;    // a job is currently posted to the worker
const queue = [];      // pending jobs waiting for the worker to free up
const lastByOp = new Map();

function refWorker() { try { worker?.ref?.(); } catch { /* best-effort */ } }
function unrefWorker() { try { worker?.unref?.(); } catch { /* best-effort */ } }

// Tear down the current worker so the next job respawns a fresh one. Listeners
// are stripped first so a trailing 'exit' after an 'error' (or after terminate)
// cannot re-enter onWorkerFailure for an already-handled death.
function disposeWorker() {
  const dying = worker;
  worker = null;
  if (!dying) return;
  recordCompletionParseWorker(dying, { name: 'completion-projection', starts: respawnCount, stopped: true });
  try { dying.removeAllListeners(); } catch { /* ignore */ }
  dying.terminate().catch(() => {});
}

function onWorkerFailure(err) {
  disposeWorker();
  const job = inFlight;
  inFlight = null;
  if (job) {
    clearTimeout(job.timer);
    job.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

function ensureWorker() {
  if (worker) return worker;
  const w = new Worker(WORKER_URL, { execArgv: [] });
  respawnCount += 1;
  recordCompletionParseWorker(w, { name: 'completion-projection', starts: respawnCount });
  w.on('message', (message) => {
    if (handleCompletionParseTelemetry(message)) return;
    const job = inFlight;
    if (!job) return; // stray/late message (e.g. a reply after a timeout disposal) — ignore
    inFlight = null;
    clearTimeout(job.timer);
    if (message?.error) {
      job.reject(new Error(`completion projection worker ${job.op} failed: ${message.error.message}`));
      return;
    }
    for (const warning of Array.isArray(message?.warnings) ? message.warnings : []) {
      console.warn(warning);
    }
    lastByOp.set(job.op, {
      workerMs: Number(message?.workerMs || 0),
      handoffMs: job.handoffMs,
      totalMs: Math.round(performance.now() - job.started),
    });
    job.resolve(message?.result);
  });
  w.on('error', (err) => onWorkerFailure(err));
  w.on('exit', (code) => { if (code !== 0) onWorkerFailure(new Error(`completion projection worker exited (code ${code})`)); });
  worker = w;
  return w;
}

// Post a single job to the worker. Resolves/rejects the runExclusive wrapper's
// promise; the worker's 'message' handler (or a failure/timeout) settles inFlight.
function startJob(op, args, timeoutMs, resolve, reject) {
  let w;
  try {
    w = ensureWorker();
  } catch (spawnErr) {
    reject(spawnErr);
    return;
  }
  // Keep the process alive only while a build is actually in flight; an idle
  // singleton worker must not block server shutdown or hang the test runner.
  refWorker();
  const started = performance.now();
  const timer = setTimeout(() => {
    if (inFlight?.timer !== timer) return;
    const job = inFlight;
    inFlight = null;
    // A CPU-bound worker cannot be interrupted cooperatively — kill it so a hung
    // job can't wedge the singleton, then let the next job respawn.
    disposeWorker();
    job.reject(new Error(`completion projection worker ${op} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  inFlight = { op, resolve, reject, timer, started, handoffMs: 0 };
  const handoffStarted = performance.now();
  try {
    w.postMessage({ op, args });
  } catch (postErr) {
    clearTimeout(timer);
    inFlight = null;
    disposeWorker();
    reject(postErr);
    return;
  }
  inFlight.handoffMs = Math.round(performance.now() - handoffStarted);
}

function drainQueue() {
  if (active) return;
  if (queue.length === 0) { unrefWorker(); return; }
  active = true;
  const next = queue.shift();
  new Promise((resolve, reject) => startJob(next.op, next.args, next.timeoutMs, resolve, reject))
    .then(next.resolve, next.reject)
    .finally(() => { active = false; drainQueue(); });
}

function runWorker(op, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    queue.push({ op, args, timeoutMs, resolve, reject });
    drainQueue();
  });
}

export async function buildProjectionOffThread(args, opts = {}) {
  let entries;
  try {
    entries = await runWorker('build', args, opts.timeoutMs);
  } catch (err) {
    // The worker died / timed out / queue was full. It is already disposed and
    // will respawn on the next job. Never execute a projection on the main thread:
    // callers receive the failure and preserve their existing retry/error behavior.
    console.warn(`[completion-projection] build worker unavailable (${err?.message || err}); projection build was not run on the main thread`);
    throw err;
  }
  if (Array.isArray(entries)) {
    Object.defineProperty(entries, '_workerStats', { value: lastByOp.get('build') || null });
  }
  return entries;
}

export async function mergeCompletionLogProjectionOffThread(entries, completionLogPath, opts = {}) {
  try {
    const result = await runWorker('merge-log-spine', { entries, completionLogPath }, opts.timeoutMs);
    if (Array.isArray(result)) {
      Object.defineProperty(result, '_workerStats', { value: lastByOp.get('merge-log-spine') || null });
    }
    return result;
  } catch (err) {
    console.warn(`[completion-projection] log-spine worker unavailable (${err?.message || err}); completion logs were not parsed on the main thread`);
    throw err;
  }
}

/** Run all completion-log byte reads, signatures, and Markdown parsing in the worker. */
export async function parseCompletionEntriesOffThread(filePath, count = 0, number, options = {}) {
  return runWorker('parse-completion-entries', { filePath, count, number, options, caller: options.caller || completionParseCaller('parse-completion-entries'), project: options.project });
}

/** Coalesce checks in the existing worker/publication path, without a cadence. */
export function createCompletionLogReconciler({ check, publish, onError = () => {} }) {
  const projects = new Map();
  return function request(project, { identity = null, rowIds = [], reason = 'change' } = {}) {
    let state = projects.get(project);
    if (!state) {
      state = { generation: 0, pending: null, active: null, lastIdentity: null };
      projects.set(project, state);
    }
    const eventIdentity = identity && JSON.stringify([identity,
      [...new Set(rowIds.map(Number))].filter(Number.isSafeInteger).sort((a, b) => a - b)]);
    if (eventIdentity && eventIdentity === state.lastIdentity) return state.active || Promise.resolve(state.result);
    state.lastIdentity = eventIdentity;
    state.generation++;
    state.pending ||= { rowIds: new Set(), reason };
    for (const id of rowIds) if (Number.isSafeInteger(Number(id))) state.pending.rowIds.add(Number(id));
    state.pending.reason = reason;
    if (!state.active) {
      // A burst joins one submission; a later change remains pending. Retain the
      // IDs of a superseded check so its correction cannot be dropped either.
      state.active = Promise.resolve().then(async () => {
        while (state.pending) {
          const pending = state.pending;
          state.pending = null;
          const generation = state.generation;
          const isCurrent = () => generation === state.generation;
          const batch = { project, rowIds: [...pending.rowIds], reason: pending.reason, isCurrent };
          try {
            const result = await check(batch);
            if (!isCurrent()) {
              for (const id of pending.rowIds) state.pending.rowIds.add(id);
              continue;
            }
            if (result?.cacheHit && !result.revision) continue;
            if (result?.revision && result.revision === state.completedRevision) continue;
            const outcome = await publish(result, batch);
            state.result = outcome;
            if (!isCurrent()) for (const id of pending.rowIds) state.pending.rowIds.add(id);
            if (isCurrent() && !outcome?.stale && !outcome?.deferred && !outcome?.refusal && !outcome?.failed) state.completedRevision = result?.revision;
          } catch (error) {
            if (state.pending) for (const id of pending.rowIds) state.pending.rowIds.add(id);
            onError(error, batch);
          }
        }
        state.active = null;
        return state.result;
      }).catch(error => { state.active = null; throw error; });
    }
    return state.active;
  };
}

/** Run compact status-summary reads and line parsing in the worker. */
export async function parseCompletionLogSummaryOffThread(filePath) {
  return runWorker('parse-completion-log-summary', { filePath, caller: completionParseCaller('parse-summary') });
}

/**
 * Read the terminal-row candidate set and its whole completion-log family in
 * the existing projection worker. The main thread receives only rows missing
 * from that family, so it can hand those rows to the canonical projection
 * writer without retaining or scanning every terminal prompt.
 */
export async function reconcileCompletionLogAccountingOffThread(args, opts = {}) {
  return runWorker('reconcile-completion-log-accounting', args, opts.timeoutMs);
}

/** Check one prompt label against a whole completion-log family off-thread. */
export async function completionLogFamilyHasPromptOffThread(logPath, promptNumber, opts = {}) {
  return runWorker('completion-log-family-has-prompt', { logPath, promptNumber }, opts.timeoutMs);
}

/** Best-effort worker-cache invalidation after completion-log writes. */
export async function invalidateCompletionParseCacheOffThread(path) {
  return runWorker('invalidate-completion-parse-cache', { path });
}

/** Regenerate only the canonical publisher's extracted scratch log family.
 * Reuses the projection worker; errors reject publication without a main-thread
 * fallback. The publisher retains ownership of commit, push and checkout sync.
 */
export async function regenerateCompletionMarkdownOffThread(args, opts = {}) {
  return runWorker('regenerate-completion-markdown', args, opts.timeoutMs);
}

export function completionProjectionWorkerStats() {
  return {
    active,
    queued: queue.length,
    respawns: respawnCount,
    build: lastByOp.get('build') || null,
  };
}
