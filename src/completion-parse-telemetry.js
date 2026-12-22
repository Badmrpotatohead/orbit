import { AsyncLocalStorage } from 'node:async_hooks';
import { isMainThread, parentPort, threadId } from 'node:worker_threads';
import { basename, dirname } from 'node:path';
import { log } from './logger.js';

const context = new AsyncLocalStorage();
const MESSAGE_TYPE = 'completion-parse-telemetry';
const workerIds = new WeakMap();

export function withCompletionParseContext(details, run) {
  return context.run(details, run);
}

// Call sites supply stable operation names. Never build a stack on a hot read.
export function completionParseCaller(fallback) { return fallback; }

/** Event-driven minute buckets; no timer and no retained file/row contents. */
export function createCompletionParseTelemetry({ emit = log, now = () => performance.now(), windowMs = 60_000 } = {}) {
  const buckets = new Map();
  // Replaces per-header warning writes; one revision per file, across workers.
  const warningRevisions = new Map();
  let started = now();
  function flush(reason = 'window-closed', worker = null) {
    const elapsedMs = Math.max(0, now() - started);
    for (const [key, bucket] of buckets) {
      if (worker && (bucket.pid !== worker.pid || bucket.threadId !== worker.threadId)) continue;
      emit(`[completion-parse] ${JSON.stringify({ kind: 'summary', ...bucket,
        elapsedMs, incomplete: reason !== 'window-closed', reason })}`);
      buckets.delete(key);
    }
    if (!worker) started = now();
  }
  function record(event) {
    if (now() - started >= windowMs) flush();
    if (event.kind === 'worker-start' || event.kind === 'worker-stop') {
      if (event.kind === 'worker-stop') flush('worker-restart-or-stop', event);
      emit(`[completion-parse] ${JSON.stringify({ ...event, incomplete: true })}`);
      return;
    }
    if (event.kind === 'grouped-header-warning') {
      if (event.filePath && event.revision != null) {
        if (warningRevisions.get(event.filePath) === event.revision) return;
        warningRevisions.set(event.filePath, event.revision);
      }
      emit(`[parser] skipping grouped legacy header${event.filePath ? ` in ${event.filePath}` : ''}: ${event.header}`);
      return;
    }
    const { caller, project, parser, pid, threadId: id, thread } = event;
    const key = JSON.stringify([caller, project, parser, pid, id]);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { caller, project, parser, pid, threadId: id, thread,
        firstRevision: event.revision ?? null, lastRevision: event.revision ?? null,
        lookups: 0, parses: 0, filesParsed: 0, bytesParsed: 0, hits: 0, misses: 0, missReasons: {} };
      buckets.set(key, bucket);
    }
    bucket.lookups++;
    bucket.lastRevision = event.revision ?? null;
    bucket.parses += event.parsed;
    bucket.filesParsed += event.filesParsed;
    bucket.bytesParsed += event.bytesParsed;
    if (event.cache === 'hit') bucket.hits++;
    else {
      bucket.misses++;
      bucket.missReasons[event.reason] = (bucket.missReasons[event.reason] || 0) + 1;
    }
  }
  return { record, flush, snapshot: () => structuredClone([...buckets.values()]) };
}

const telemetry = createCompletionParseTelemetry();

// Every worker uses its existing message port. Nested workers relay the same
// envelope upward; clients consume it BEFORE looking at a job ID/result.
export function handleCompletionParseTelemetry(message) {
  if (message?.type !== MESSAGE_TYPE) return false;
  if (!isMainThread && parentPort) parentPort.postMessage(message);
  else if (message.event) telemetry.record(message.event);
  return true;
}

function send(event) { handleCompletionParseTelemetry({ type: MESSAGE_TYPE, event }); }

export function recordCompletionParse({ caller, project, revision = null, cache = 'miss', reason = 'ineligible-options',
  path, parser = 'markdown', filesParsed = 0, bytesParsed = 0 } = {}) {
  const inherited = context.getStore() || {};
  send({ kind: 'lookup', caller: inherited.caller || caller || 'unknown',
    project: inherited.project || project || (path ? basename(dirname(path)) : 'unknown'),
    parser, revision, cache, reason: cache === 'hit' ? null : reason,
    parsed: cache === 'hit' ? 0 : 1,
    filesParsed: cache === 'hit' ? 0 : filesParsed,
    bytesParsed: cache === 'hit' ? 0 : bytesParsed,
    pid: process.pid, threadId, thread: isMainThread ? 'main' : 'worker' });
}

export function recordCompletionParseWorker(worker, { name, starts = 1, stopped = false } = {}) {
  if (!stopped) workerIds.set(worker, worker.threadId);
  send({ kind: stopped ? 'worker-stop' : 'worker-start', worker: name,
    pid: process.pid, threadId: workerIds.get(worker) ?? worker.threadId, starts, restarts: Math.max(0, starts - 1) });
}

export function recordGroupedCompletionHeaderWarning({ filePath, revision, header }) {
  send({ kind: 'grouped-header-warning', filePath, revision, header });
}

// Explicit observations are incomplete; minute buckets close on the next event.
export function flushCompletionParseTelemetry(reason = 'explicit-observation') { telemetry.flush(reason); }
export function completionParseTelemetrySnapshot() { return telemetry.snapshot(); }
