import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { locksDir } from './paths.js';
import { isPidAlive } from './pid-utils.js';

const DEFAULT_STALE_MS = 30 * 60 * 1000;

function safeName(value) {
  return String(value || 'unknown').replace(/[^a-z0-9_.-]+/gi, '_');
}

function lockPath(project, queueRowId) {
  return join(locksDir, `finalize-${safeName(project)}-q${safeName(queueRowId)}.lock`);
}

function readLock(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function removeStaleLock(path, staleMs) {
  if (!existsSync(path)) return;
  const info = readLock(path);
  const pid = Number(info?.pid);
  const createdAt = Date.parse(info?.createdAt || '');
  let modifiedAt = Number.NaN;
  try { modifiedAt = statSync(path).mtimeMs; } catch { /* contended */ }
  const ageMs = Number.isFinite(createdAt)
    ? Date.now() - createdAt
    : (Number.isFinite(modifiedAt) ? Date.now() - modifiedAt : 0);
  const pidAlive = Number.isFinite(pid) && pid > 0 && isPidAlive(pid);
  // A live owner never becomes stale merely because finalization is slow.
  if (pidAlive) return;
  // open('wx') creates the file just before its owner metadata is written. A
  // contender must treat that fresh empty/malformed file as owned; deleting it
  // here allows two finalizers to believe they hold the same lock.
  if ((!Number.isFinite(pid) || pid <= 0) && ageMs < staleMs) return;
  try { unlinkSync(path); } catch { /* contended; next acquire will fail safely */ }
}

function unlinkOwnedLock(path, ownerToken) {
  const current = readLock(path);
  if (!ownerToken || current?.ownerToken !== ownerToken) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

export function acquireFinalizationLock(project, queueRowId, options = {}) {
  mkdirSync(locksDir, { recursive: true });
  const path = lockPath(project, queueRowId);
  removeStaleLock(path, options.staleMs || DEFAULT_STALE_MS);
  let fd = null;
  const ownerToken = randomUUID();
  try {
    fd = openSync(path, 'wx');
    writeFileSync(fd, JSON.stringify({
      ownerToken,
      pid: process.pid,
      project,
      queueRowId,
      createdAt: new Date().toISOString(),
      reason: options.reason || 'prompt finalization',
    }));
    return {
      acquired: true,
      path,
      ownerToken,
      release() {
        try { if (fd !== null) closeSync(fd); } catch { /* ignore */ }
        fd = null;
        return unlinkOwnedLock(path, ownerToken);
      },
    };
  } catch (err) {
    try { if (fd !== null) closeSync(fd); } catch { /* ignore */ }
    const contention = {
      acquired: false,
      path,
      error: err,
      reason: 'owned-by-another-finalizer',
      stalePlanAborted: true,
      retryRequiresFreshState: true,
    };
    try { options.onContention?.(contention); } catch { /* logging must not weaken exclusion */ }
    return contention;
  }
}

// Best-effort removal for a lock whose recorded process is proven dead.
// Live or not-yet-readable locks are owned state; only the token-bearing
// handle returned by acquireFinalizationLock may release those.
export function releaseFinalizationLock(project, queueRowId) {
  const path = lockPath(project, queueRowId);
  const info = readLock(path);
  const pid = Number(info?.pid);
  // An unreadable fresh file may be between open('wx') and metadata write.
  // Only the token-bearing lock handle may release that state.
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (Number.isFinite(pid) && pid > 0 && isPidAlive(pid)) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}
