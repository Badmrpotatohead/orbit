import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./response-json-worker.js', import.meta.url);
const TIMEOUT_MS = 15_000;
let worker = null;
let nextId = 1;
const pending = new Map();

function dispose(error) {
  const current = worker;
  worker = null;
  if (current) {
    current.removeAllListeners();
    current.terminate().catch(() => {});
  }
  for (const job of pending.values()) {
    clearTimeout(job.timer);
    job.reject(error instanceof Error ? error : new Error(String(error)));
  }
  pending.clear();
}

function ensureWorker() {
  if (worker) return worker;
  const instance = new Worker(WORKER_URL, { execArgv: [] });
  instance.unref?.();
  instance.on('message', (message) => {
    const job = pending.get(message?.id);
    if (!job) return;
    clearTimeout(job.timer);
    pending.delete(job.id);
    if (message.error) {
      job.reject(Object.assign(new Error(`response JSON worker failed: ${message.error.message}`), {code:message.error.code,status:message.error.status}));
      return;
    }
    const transferred = message.bodyBuffer;
    if (!(transferred instanceof ArrayBuffer)) {
      job.reject(new Error('response JSON worker returned no transferable buffer'));
      return;
    }
    job.resolve(Buffer.from(transferred));
  });
  instance.on('error', dispose);
  instance.on('exit', (code) => {
    if (worker === instance && code !== 0) dispose(new Error(`response JSON worker exited with code ${code}`));
    else if (worker === instance) worker = null;
  });
  worker = instance;
  return instance;
}

/** Serialize route JSON off the request thread and return its final UTF-8 bytes. */
export function serializeResponseJsonOffThread(value, { timeoutMs = TIMEOUT_MS, operation, signal } = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Export cancelled.'), {code:'export_cancelled',status:499}));
    const abort = () => { const job=pending.get(id); if(job){ clearTimeout(job.timer);pending.delete(id);job.reject(Object.assign(new Error('Export cancelled.'),{code:'export_cancelled',status:499}));} };
    signal?.addEventListener('abort',abort,{once:true});
    const finish = fn => result => { signal?.removeEventListener('abort',abort);fn(result); };
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      dispose(new Error(`response JSON worker timed out after ${timeoutMs}ms`));
    }, Math.max(50, Number(timeoutMs) || TIMEOUT_MS));
    timer.unref?.();
    pending.set(id, { id, resolve:finish(resolve), reject:finish(reject), timer });
    try {
      ensureWorker().postMessage({ id, value, operation });
    } catch (error) {
      dispose(error);
    }
  });
}

export async function resetResponseJsonWorkerForTests() {
  dispose(new Error('response JSON worker reset'));
}
