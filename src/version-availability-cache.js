import { Worker } from 'node:worker_threads';
import { queueDb } from './paths.js';

const WORKER_URL = new URL('./version-availability-worker.js', import.meta.url);
const REFRESH_TTL_MS = 5_000;
let worker = null;
let nextId = 1;
const snapshots = new Map();
const pending = new Map();

function ensureWorker() {
  if (worker) return worker;
  const instance = new Worker(WORKER_URL, { workerData: { dbPath: queueDb }, execArgv: [] });
  instance.unref?.();
  instance.on('message', (message) => {
    const job = pending.get(message?.id);
    if (!job) return;
    pending.delete(message.id);
    const snapshot = snapshots.get(job.logPath) || {};
    snapshots.set(job.logPath, {
      ...snapshot,
      at: Date.now(),
      inflight: null,
      error: message.error || null,
      availability: message.availability || {
        state: 'undetermined',
        trustworthy: false,
        available: null,
        reason: 'worker_response_invalid',
      },
    });
  });
  const fail = (error) => {
    if (worker !== instance) return;
    worker = null;
    for (const [id, job] of pending) {
      pending.delete(id);
      const snapshot = snapshots.get(job.logPath) || {};
      snapshots.set(job.logPath, {
        ...snapshot,
        at: Date.now(),
        inflight: null,
        error: error?.message || String(error),
        availability: {
          state: 'undetermined',
          trustworthy: false,
          available: null,
          reason: 'worker_failed',
        },
      });
    }
  };
  instance.on('error', fail);
  instance.on('exit', code => { if (code !== 0) fail(new Error(`version worker exited with code ${code}`)); });
  worker = instance;
  return instance;
}

export function getCachedAvailableVersion(logPath, fallbackVersion, projectConfig = {}) {
  return getCachedVersionAvailability(logPath, fallbackVersion, projectConfig).available || fallbackVersion;
}

export function getCachedVersionAvailability(logPath, fallbackVersion, projectConfig = {}) {
  const snapshot = snapshots.get(logPath);
  const now = Date.now();
  if (!snapshot?.inflight && (!snapshot?.at || (now - snapshot.at) >= REFRESH_TTL_MS)) {
    const id = nextId++;
    pending.set(id, { logPath, fallbackVersion });
    snapshots.set(logPath, { ...snapshot, inflight: id });
    try {
      ensureWorker().postMessage({ id, logPath, fallbackVersion, projectConfig });
    } catch (error) {
      pending.delete(id);
      snapshots.set(logPath, {
        ...snapshot,
        at: now,
        inflight: null,
        error: error?.message || String(error),
        availability: {
          state: 'undetermined',
          trustworthy: false,
          available: null,
          reason: 'worker_failed',
        },
      });
    }
  }
  return snapshot?.availability || {
    state: 'undetermined',
    trustworthy: false,
    available: null,
    reason: snapshot?.error ? 'worker_failed' : 'checking',
    error: snapshot?.error || null,
  };
}

// #8515 — orbit_version_status: the last availability snapshot as it stands,
// without posting a refresh to the worker (no worker start, no git read).
export function peekCachedVersionAvailability(logPath) {
  const snapshot = snapshots.get(logPath);
  if (snapshot?.availability) {
    return { ...snapshot.availability, checkedAt: snapshot.at ? new Date(snapshot.at).toISOString() : null };
  }
  return {
    state: 'undetermined',
    trustworthy: false,
    available: null,
    reason: snapshot?.inflight ? 'checking' : 'not_checked_yet',
    error: snapshot?.error || null,
    checkedAt: null,
  };
}

export function versionAvailabilityDiagnostics() {
  return { running: !!worker, pending: pending.size, snapshots: snapshots.size };
}

export async function resetVersionAvailabilityCacheForTests() {
  const current = worker;
  worker = null;
  if (current) await current.terminate();
  pending.clear();
  snapshots.clear();
}
