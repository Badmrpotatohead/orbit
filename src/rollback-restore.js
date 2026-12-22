// ============================================================================
// Orbit — pending data restore for a rollback (#7582)
// ----------------------------------------------------------------------------
// "Also restore data from before the update" does not restore anything while
// the app is running: the databases are open, and the restore has to land
// before the queue opens or the older build would read a half-replaced set of
// files. So a rollback writes a REQUEST here, and the next launch consumes it
// at the very start of startup — the same place, and for the same reason, the
// wipe-on-update transaction is consumed.
//
// Ordering guarantees this module enforces:
//   - Nothing is restored for a version other than the one the request was
//     made for. A version mismatch keeps the request and refuses.
//   - The CURRENT data is snapshotted first (SQLite backup API, verified) and
//     that snapshot is never deleted, so a restore can never be the only copy
//     of what it replaced.
//   - A failed restore keeps the request with its failure recorded; it is never
//     silently dropped.
// ============================================================================

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { defaultOrbitDir, readJsonFile, snapshotRoot, writeJsonAtomic } from './orbit-data-snapshot.js';

export const PENDING_RESTORE_FILE = 'rollback-data-restore.json';
export const RESTORE_REQUEST_SCHEMA_VERSION = 1;

export function pendingRestorePath(orbitDir = defaultOrbitDir()) {
  return join(orbitDir, PENDING_RESTORE_FILE);
}

export async function readPendingRestoreRequest({ orbitDir = defaultOrbitDir() } = {}) {
  const parsed = await readJsonFile(pendingRestorePath(orbitDir));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

export async function writePendingRestoreRequest({ orbitDir = defaultOrbitDir(), request } = {}) {
  const record = {
    schemaVersion: RESTORE_REQUEST_SCHEMA_VERSION,
    ...request,
    attempts: Number(request?.attempts || 0),
  };
  await writeJsonAtomic(pendingRestorePath(orbitDir), record);
  return { ok: true, entry: record, path: pendingRestorePath(orbitDir) };
}

export async function clearPendingRestoreRequest({ orbitDir = defaultOrbitDir(), request, outcome = 'restored' } = {}) {
  // Keep the consumed request beside the safety snapshot: the record of what
  // was restored has to outlive the file that asked for it.
  const safetyDirectory = request?.currentDataSnapshotDirectory || null;
  if (safetyDirectory) {
    await fsp.mkdir(safetyDirectory, { recursive: true }).catch(() => {});
    await writeJsonAtomic(join(safetyDirectory, 'restore-request.consumed.json'), {
      ...request,
      outcome,
      consumedAt: new Date().toISOString(),
    }).catch(() => {});
  }
  await fsp.rm(pendingRestorePath(orbitDir), { force: true }).catch(() => {});
  return { ok: true };
}

/**
 * Run at startup, BEFORE the server (and therefore the queue) opens.
 *
 * Returns one of:
 *   { action: 'none' }                          no request on disk
 *   { action: 'deferred', reason }              the rollback has not happened yet
 *   { action: 'blocked', reason }               the running version is neither end of the rollback
 *   { action: 'restored', ... }                 the request was satisfied
 *   { action: 'restore-failed', ... }           the request is retained with its failure
 */
export async function consumePendingDataRestore({
  orbitDir = defaultOrbitDir(),
  runningVersion,
  createCurrentDataSnapshot = null,
  restore = null,
  now = () => new Date(),
  log = () => {},
} = {}) {
  const request = await readPendingRestoreRequest({ orbitDir });
  if (!request) return { ok: true, action: 'none' };

  const running = String(runningVersion || '').trim();
  const target = String(request.targetVersion || '').trim();
  const origin = String(request.fromVersion || '').trim();

  if (!running) return { ok: false, action: 'blocked', reason: 'running-version-unknown', request };
  if (running !== target) {
    if (running === origin) {
      // Orbit has not been rolled back yet (or the rollback did not take
      // effect). Keep the request for the launch that actually is the target.
      log(`[rollback-restore] pending restore for ${target} deferred: running ${running}`);
      return { ok: true, action: 'deferred', reason: 'rollback-not-applied', request };
    }
    log(`[rollback-restore] pending restore refused: it targets ${target}, Orbit is running ${running}. The request is kept.`);
    return { ok: false, action: 'blocked', reason: 'version-mismatch', request };
  }
  if (typeof createCurrentDataSnapshot !== 'function' || typeof restore !== 'function') {
    log('[rollback-restore] pending restore could not run: snapshot/restore capability was not provided.');
    return { ok: false, action: 'restore-failed', reason: 'capability-missing', request };
  }

  // NEVER destroy anything: snapshot the data that is about to be replaced.
  const snapshot = await createCurrentDataSnapshot({
    orbitDir,
    fromVersion: running,
    toVersion: running,
    reason: 'data-restore',
    kind: 'pre-restore',
  });
  if (!snapshot?.ok) {
    log(`[rollback-restore] pending restore aborted: the current data could not be snapshotted (${snapshot?.failures?.join('; ') || 'unknown failure'}).`);
    return { ok: false, action: 'restore-failed', reason: 'safety-snapshot-failed', request };
  }

  const result = await restore({
    orbitDir,
    snapshotDirectory: request.snapshotDirectory,
    safetySnapshotDirectory: snapshot.directory,
  });
  if (!result?.ok) {
    const retained = {
      ...request,
      attempts: Number(request.attempts || 0) + 1,
      lastFailure: result?.reason || 'restore-failed',
      lastAttemptAt: now().toISOString(),
      currentDataSnapshotDirectory: request.currentDataSnapshotDirectory || snapshot.directory,
    };
    await writeJsonAtomic(pendingRestorePath(orbitDir), retained).catch(() => {});
    log(`[rollback-restore] restore failed (${retained.lastFailure}); the request is retained with a safety snapshot at ${snapshot.directory}.`);
    return { ok: false, action: 'restore-failed', reason: retained.lastFailure, request: retained, snapshot, restored: result?.restored || [] };
  }

  await clearPendingRestoreRequest({ orbitDir, request: { ...request, currentDataSnapshotDirectory: snapshot.directory }, outcome: 'restored' });
  log(`[rollback-restore] restored ${result.restored.length} file(s) from ${request.snapshotDirectory}; the replaced data is at ${snapshot.directory}`);
  return {
    ok: true,
    action: 'restored',
    restored: result.restored,
    skipped: result.skipped || [],
    snapshotDirectory: request.snapshotDirectory,
    safetySnapshotDirectory: snapshot.directory,
  };
}

export async function hasPendingRestoreRequest({ orbitDir = defaultOrbitDir() } = {}) {
  return (await readPendingRestoreRequest({ orbitDir })) !== null;
}

export { snapshotRoot };
