import { statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const WORKER_URL = new URL('./projection-cache-io-worker.js', import.meta.url);
const DEFAULT_READ_TIMEOUT_MS = 30_000;
// Snapshot serialization and worker startup can legitimately cross three
// seconds while Git/agent workers are saturated. This runs off-thread and is
// never awaited by rendering, so keep it bounded without abandoning a healthy
// cache write merely because the machine is under the exact load we diagnose.
const DEFAULT_WRITE_TIMEOUT_MS = 15_000;
const WARN_MS = 200;
const MAX_QUEUE = 64;
const WORKER_EXEC_ARGV = [];

let active = 0;
let worker = null;
let workerGeneration = 0;
const queue = [];

function payloadMBFromBytes(bytes) {
  return Number.isFinite(bytes) ? (bytes / (1024 * 1024)).toFixed(2) : 'unknown';
}

function estimatePayloadMB(filePath) {
  try { return payloadMBFromBytes(statSync(filePath).size || 0); }
  catch { return 'unknown'; }
}

async function cleanupTmp(tmpPath) {
  if (!tmpPath) return;
  try { await unlink(tmpPath); } catch { /* already gone */ }
}

function boundedWorkerError(op, err) {
  const message = err?.message || String(err);
  const code = err?.code ? ` ${err.code}` : '';
  return new Error(`projection-cache worker ${op} failed:${code} ${message}`.slice(0, 600));
}

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(WORKER_URL, { execArgv: WORKER_EXEC_ARGV });
  worker.unref?.();
  workerGeneration++;
  return worker;
}

function discardWorker(instance) {
  if (worker === instance) worker = null;
  instance.removeAllListeners();
  return instance.terminate().catch(() => {});
}

function runExclusive(task) {
  if (active + queue.length >= MAX_QUEUE) {
    return Promise.reject(new Error('projection-cache worker queue is full'));
  }
  return new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    drainQueue();
  });
}

function drainQueue() {
  if (active >= 1) return;
  const next = queue.shift();
  if (!next) return;
  active++;
  next.task().then(next.resolve, next.reject).finally(() => {
    active--;
    drainQueue();
  });
}

async function runWorkerOp(op, message, { timeoutMs, tmpPath = null } = {}) {
  return runExclusive(() => new Promise((resolve, reject) => {
    const instance = ensureWorker();
    let settled = false;
    let handoffMs = 0;
    let stage = 'handoff';
    const started = performance.now();

    const finish = (fn, value, { resetWorker = false, removeTmp = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      instance.off('message', onMessage);
      instance.off('error', onError);
      instance.off('exit', onExit);
      // Stop an abandoned worker before removing its temp file, and settle only
      // after both: a worker still in stringify/write when the cap fires would
      // otherwise create the .tmp file after the cleanup and leak it.
      const stopped = resetWorker ? discardWorker(instance) : Promise.resolve();
      stopped
        .then(() => (removeTmp ? cleanupTmp(tmpPath) : undefined))
        .then(() => fn(value));
    };
    const onMessage = (response) => {
      if (response?.id !== message.id) return;
      if (response.stage) {
        stage = response.stage;
        return;
      }
      if (response?.error) {
        finish(reject, boundedWorkerError(op, { ...response.error, message: `${response.error.message} (stage=${response.error.stage || stage})` }), { removeTmp: true });
        return;
      }
      finish(resolve, {
        ...response.result,
        durationMs: Math.round(performance.now() - started),
        handoffMs,
      });
    };
    const onError = (err) => {
      finish(reject, boundedWorkerError(op, err), { resetWorker: true, removeTmp: true });
    };
    const onExit = (code) => {
      if (settled) return;
      finish(reject, new Error(`projection-cache worker ${op} exited with code ${code} (stage=${stage})`), { resetWorker: true, removeTmp: true });
    };
    const timer = setTimeout(() => {
      const elapsedMs = Math.round(performance.now() - started);
      console.warn(`[projection-cache] worker ${op} abandoned at stage=${stage} after ${elapsedMs}ms (cap=${timeoutMs}ms payloadMB=${message.payloadMB || 'unknown'})`);
      finish(reject, new Error(`projection-cache worker ${op} timed out after ${timeoutMs}ms (stage=${stage})`), { resetWorker: true, removeTmp: true });
    }, timeoutMs);
    timer.unref?.();

    instance.on('message', onMessage);
    instance.once('error', onError);
    instance.once('exit', onExit);
    const handoffStart = performance.now();
    instance.postMessage(message);
    handoffMs = Math.round(performance.now() - handoffStart);
    if (op === 'write' && handoffMs > WARN_MS) {
      console.warn(`[projection-cache] write handoff exceeded ${WARN_MS}ms (payloadMB=${message.payloadMB || 'unknown'} handoffMs=${handoffMs})`);
    }
  }));
}

export async function writeProjectionCacheJson(filePath, payload, {
  timeoutMs = DEFAULT_WRITE_TIMEOUT_MS,
  workerOptions = {},
} = {}) {
  const tmpPath = `${filePath}.tmp.${randomUUID().slice(0, 8)}`;
  const payloadMB = estimatePayloadMB(filePath);
  const result = await runWorkerOp('write', {
    id: randomUUID(), op: 'write', filePath, tmpPath, payload, payloadMB, options: workerOptions,
  }, { timeoutMs, tmpPath });
  if (result.durationMs > WARN_MS) {
    console.warn(`[projection-cache] worker write exceeded ${WARN_MS}ms (payloadMB=${payloadMBFromBytes(result.bytes)} workerMs=${result.durationMs} stringifyMs=${result.stageMs?.stringify || 0} writeMs=${result.stageMs?.write || 0} renameMs=${result.stageMs?.rename || 0})`);
  }
  return { ...result, tmpPath, handoffMs: result.handoffMs || 0 };
}

export async function readProjectionCacheJson(filePath, { timeoutMs = DEFAULT_READ_TIMEOUT_MS } = {}) {
  return runWorkerOp('read', { id: randomUUID(), op: 'read', filePath }, { timeoutMs });
}

export function projectionCacheIoStats() {
  return { active, queued: queue.length, workerGeneration, persistentWorker: Boolean(worker), workerPath: fileURLToPath(WORKER_URL) };
}
