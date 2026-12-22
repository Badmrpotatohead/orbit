import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./vault-worker.js', import.meta.url);
const DEFAULT_TIMEOUT_MS = 20_000;

let worker = null;
let nextId = 1;
const pending = new Map();

function disposeWorker() {
  const dying = worker;
  worker = null;
  if (!dying) return;
  try { dying.removeAllListeners(); } catch { /* best-effort */ }
  dying.terminate().catch(() => {});
}

function rejectPending(error) {
  for (const job of pending.values()) {
    clearTimeout(job.timer);
    job.reject(error);
  }
  pending.clear();
}

function failWorker(error) {
  disposeWorker();
  rejectPending(error instanceof Error ? error : new Error(String(error)));
}

function ensureWorker() {
  if (worker) return worker;
  const created = new Worker(WORKER_URL, { execArgv: [] });
  created.on('message', (message) => {
    const job = pending.get(message?.id);
    if (!job) return;
    pending.delete(message.id);
    clearTimeout(job.timer);
    if (message?.error) {
      const error = new Error(message.error.message || 'vault worker operation failed');
      error.name = message.error.name || 'Error';
      if (message.error.code) error.code = message.error.code;
      if (message.error.vaultLocked) error.vaultLocked = true;
      job.reject(error);
    } else {
      job.resolve(message?.result);
    }
    if (pending.size === 0) created.unref?.();
  });
  created.on('error', failWorker);
  created.on('exit', (code) => {
    if (worker === created && code !== 0) failWorker(new Error(`vault worker exited (code ${code})`));
    else if (worker === created) worker = null;
  });
  worker = created;
  worker.unref?.();
  return worker;
}

function runVaultWorker(op, args = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let activeWorker;
    try {
      activeWorker = ensureWorker();
      activeWorker.ref?.();
    } catch (error) {
      reject(error);
      return;
    }

    const id = nextId++;
    const timer = setTimeout(() => {
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      const error = new Error(`vault worker ${op} timed out after ${timeoutMs}ms`);
      job.reject(error);
      failWorker(error);
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    try {
      activeWorker.postMessage({ id, op, args: { ...args, timeoutMs } });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
      failWorker(error);
    }
  });
}

export function awaitVaultReadyOffThread(reason, options) {
  return runVaultWorker('ready', { reason }, options);
}

export function getVaultSecretStatusOffThread(service, projectId = null, options) {
  return runVaultWorker('status', { service, projectId, reason: 'GET /vault/:service' }, options);
}

export function listVaultSecretsOffThread(options) {
  return runVaultWorker('list', { reason: 'GET /vault' }, options);
}

export function setVaultSecretOffThread(service, key, label, projectId = null, options) {
  return runVaultWorker('set', { service, key, label, projectId, reason: 'POST /vault/:service' }, options);
}

export function disableVaultSecretOffThread(service, disabled, projectId = null, options) {
  return runVaultWorker('disable', { service, disabled, projectId, reason: 'PATCH /vault/:service' }, options);
}

export function deleteVaultSecretOffThread(service, projectId = null, options) {
  return runVaultWorker('delete', { service, projectId, sessionReason: options?.sessionReason, reason: 'DELETE /vault/:service' }, options);
}

export async function shutdownVaultWorkerForTest() {
  rejectPending(new Error('vault worker shut down'));
  const dying = worker;
  worker = null;
  if (dying) {
    dying.removeAllListeners();
    await dying.terminate();
  }
}
