import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getDatabase } from './db-driver.js';

export const DATABASE_BACKUP_LIMIT = 3;

const COMPLETION_BACKUP_RE = /^queue\.db\.completion-\d{8}T\d{6}-\d{3}Z\.bak$/i;
const LEGACY_BACKUP_RE = /^queue\.db\.(?:backup-|pre-).+$/i;

// #7685 — `queue.db-wal` and `queue.db-shm` are SQLite sidecars, never
// databases. The legacy patterns above are broad enough to swallow a name that
// ends in either suffix, so a sidecar must be excluded by name before it can be
// verified or deleted.
const DATABASE_SIDECAR_RE = /-(?:wal|shm)$/i;

export function isDatabaseSidecarName(name) {
  return DATABASE_SIDECAR_RE.test(String(name || ''));
}

export function isManagedDatabaseBackupName(name) {
  const value = String(name || '');
  if (isDatabaseSidecarName(value)) return false;
  return COMPLETION_BACKUP_RE.test(value) || LEGACY_BACKUP_RE.test(value);
}

function integrityIsOk(rows, key) {
  return Array.isArray(rows)
    && rows.length > 0
    && rows.every((row) => String(row?.[key] ?? Object.values(row || {})[0] ?? '').toLowerCase() === 'ok');
}

// A schema-bearing predicate, deliberately at table level: every historical
// Orbit queue database has carried its own tables (the queue's `prompts` table
// exists from the first queue implementation, #105), while a zero-byte or
// schema-less SQLite container has none. It must never be a column check —
// columns are added over time, and an older backup is still valid without a
// newer column.
const SCHEMA_BEARING_PREDICATE_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1";

/**
 * Verify one backup file. A file must be a non-empty regular file, must not be
 * a SQLite sidecar, must pass SQLite's own integrity checks, and must carry a
 * schema before it counts as verified. Everything else returns false; retention only deletes
 * what this function proved.
 */
export function verifyDatabaseBackup(path, { openDatabase = getDatabase, statFile = statSync } = {}) {
  let database = null;
  try {
    const value = String(path || '');
    if (!value || isDatabaseSidecarName(basename(value))) return false;
    let entry;
    try {
      entry = statFile(value);
    } catch {
      return false;
    }
    if (!entry || entry.isFile?.() === false || !(Number(entry.size) > 0)) return false;
    // Historical backups need physical integrity, not today's runtime schema
    // or attached history views. In particular, verify pre-migration copies.
    database = openDatabase(value, { readonly: true, fileMustExist: true, queueHistory: false });
    if (!integrityIsOk(database.pragma('quick_check'), 'quick_check')) return false;
    if (!integrityIsOk(database.pragma('integrity_check'), 'integrity_check')) return false;
    if (database.prepare(SCHEMA_BEARING_PREDICATE_SQL).get()) return true;
    return false;
  } catch {
    return false;
  } finally {
    try { database?.close(); } catch { /* best-effort close */ }
  }
}

/**
 * A first-boot queue file: zero bytes, or a valid SQLite container with no
 * application table. A file that cannot be opened, or that fails SQLite's own
 * integrity checks, is corrupt rather than empty — callers must still reject it.
 * Schema-bearing files return immediately, before integrity_check, so a live
 * queue is not scanned twice on the startup path.
 */
export function isEmptySqliteBaseline(path, { openDatabase = getDatabase, statFile = statSync } = {}) {
  const value = String(path || '');
  if (!value || isDatabaseSidecarName(basename(value))) return false;
  let entry;
  try { entry = statFile(value); } catch { return false; }
  if (!entry || entry.isFile?.() === false) return false;
  if (!(Number(entry.size) > 0)) return true;
  let database = null;
  try {
    database = openDatabase(value, { readonly: true, fileMustExist: true, queueHistory: false });
    if (database.prepare(SCHEMA_BEARING_PREDICATE_SQL).get()) return false;
    if (!integrityIsOk(database.pragma('quick_check'), 'quick_check')) return false;
    if (!integrityIsOk(database.pragma('integrity_check'), 'integrity_check')) return false;
    return true;
  } catch {
    return false;
  } finally {
    try { database?.close(); } catch { /* best-effort close */ }
  }
}

// #7474 — verifyDatabaseBackup is synchronous (better-sqlite3 quick_check +
// integrity_check). Measured 2026-09-13: 23,217 ms for one 880 MB backup, and a
// 44,812 ms startup freeze with two backups (69,573 ms on the prior boot). The
// maintenance sweep therefore verifies in a worker thread, like the queue.db
// diagnostics retention sweep.
const VERIFY_WORKER_URL = new URL('./database-backup-verify-worker.js', import.meta.url);
let verifySequence = 0;

export function verifyDatabaseBackupInWorker(path, {
  timeoutMs = 10 * 60 * 1000, workerUrl = VERIFY_WORKER_URL,
  operation = 'verify', backupDir = null,
} = {}) {
  return new Promise((resolveResult) => {
    let settled = false;
    let worker;
    let timer = null;
    const releaseWorker = () => new Promise((resolveRelease) => {
      if (!worker || typeof worker.terminate !== 'function') {
        resolveRelease();
        return;
      }
      let released = false;
      const complete = () => {
        if (released) return;
        released = true;
        resolveRelease();
      };
      worker.once('exit', complete);
      try {
        const terminating = worker.terminate();
        if (terminating && typeof terminating.then === 'function') terminating.then(complete, complete);
        else complete();
      } catch {
        complete();
      }
    });
    const finish = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const deliver = () => resolveResult(operation === 'completion-backup'
        ? (message?.ok === true ? message.backupPath : null)
        : message?.ok === true);
      releaseWorker().then(deliver, deliver);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    try {
      worker = new Worker(workerUrl, { execArgv: [] });
    } catch {
      finish(false);
      return;
    }
    const id = ++verifySequence;
    worker.once('message', (message) => finish(message?.id === id ? message : null));
    worker.once('error', () => finish(false));
    worker.once('exit', () => finish(false));
    worker.postMessage({ id, path: String(path || ''), operation, backupDir });
  });
}

// A verified backup does not change, so re-running a 20+ second integrity check
// on every boot re-pays for an answer already known. Only PASSING results are
// remembered, keyed by resolved path and file identity (size + mtime); any
// change to the file forces a fresh check, and failures are never cached, so a
// file that has not been proven intact is never treated as verified.
//
// #7685 — the identity carries the verification-policy version. An entry cached
// by the earlier policy can prove only the earlier (weaker) rules, so raising
// this number invalidates every prior entry and forces the stronger check.
const VERIFICATION_POLICY_VERSION = 2;

export function createCachedDatabaseBackupVerifier({ cachePath, verify = verifyDatabaseBackupInWorker, statFile = stat } = {}) {
  let entries = null;
  const load = async () => {
    if (entries) return entries;
    try {
      const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
      entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      entries = {};
    }
    return entries;
  };
  const persist = async () => {
    if (!cachePath) return;
    const temporary = `${cachePath}.tmp-${process.pid}`;
    try {
      await writeFile(temporary, JSON.stringify(entries, null, 2), 'utf8');
      await rename(temporary, cachePath);
    } catch {
      await unlink(temporary).catch(() => {});
    }
  };
  return async function cachedVerify(path) {
    const value = String(path || '');
    if (!value || isDatabaseSidecarName(basename(value))) return false;
    const known = await load();
    let identity;
    try {
      const entry = await statFile(value);
      if (entry.isFile?.() === false || !(Number(entry.size) > 0)) return false;
      identity = `${VERIFICATION_POLICY_VERSION}:${entry.size}:${Math.trunc(entry.mtimeMs)}`;
    } catch {
      return false;
    }
    const key = resolve(value);
    if (known[key] === identity) return true;
    const ok = (await verify(value)) === true;
    if (ok) known[key] = identity;
    else delete known[key];
    await persist();
    return ok;
  };
}

function candidateDirectories(backupDir, legacyDir) {
  return [...new Set([resolve(backupDir), resolve(legacyDir || dirname(backupDir))])];
}

// #7685 — a zero-byte file is never a verifiable backup, so it is never handed
// to the verifier and can never be selected for deletion. It stays on disk and
// is reported with the other unverified candidates.
function managedBackupCandidate(directory, name, entry) {
  if (!entry.isFile()) return null;
  return { path: join(directory, name), name, mtimeMs: entry.mtimeMs, empty: !(Number(entry.size) > 0) };
}

/**
 * Retain only the newest verified queue database backups. Unverified files are
 * deliberately left in place: retention is never allowed to destroy a file
 * whose integrity has not been established. Candidates that are zero-byte or
 * SQLite sidecars never reach the verifier and are never deleted.
 */
export function pruneVerifiedDatabaseBackups(
  backupDir,
  { limit = DATABASE_BACKUP_LIMIT, legacyDir = null, verify = verifyDatabaseBackup } = {},
) {
  const keep = Math.max(1, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : DATABASE_BACKUP_LIMIT);
  const candidates = [];
  for (const directory of candidateDirectories(backupDir, legacyDir)) {
    let names = [];
    try { names = readdirSync(directory); } catch { continue; }
    for (const name of names) {
      if (!isManagedDatabaseBackupName(name)) continue;
      let entry;
      try {
        entry = statSync(join(directory, name));
      } catch {
        continue;
      }
      const candidate = managedBackupCandidate(directory, name, entry);
      if (candidate) candidates.push(candidate);
    }
  }

  const uniqueCandidates = [...new Map(candidates.map((candidate) => [resolve(candidate.path), candidate])).values()];
  const verified = [];
  const unverified = [];
  for (const candidate of uniqueCandidates) {
    if (candidate.empty || !verify(candidate.path)) unverified.push(candidate);
    else verified.push(candidate);
  }
  verified.sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));

  const deleted = [];
  for (const candidate of verified.slice(keep)) {
    try {
      unlinkSync(candidate.path);
      deleted.push(candidate.path);
    } catch {
      // A concurrent writer or antivirus lock must not turn into a destructive retry.
    }
  }

  return {
    scanned: uniqueCandidates.length,
    verified: verified.length,
    unverified: unverified.length,
    deleted: deleted.length,
    deletedPaths: deleted,
    retained: Math.min(verified.length, keep),
    unverifiedPaths: unverified.map((candidate) => candidate.path),
    managedDirectories: candidateDirectories(backupDir, legacyDir).map((directory) => basename(directory)),
  };
}

/**
 * Async maintenance-lane variant. Directory traversal and deletion yield to
 * the event loop; database integrity verification remains delegated to the
 * injected verifier so callers can move that capability off-thread later. It
 * applies the same validity gates as the synchronous sweep: sidecar names and
 * zero-byte candidates never reach the verifier and are never deleted.
 */
export async function pruneVerifiedDatabaseBackupsAsync(
  backupDir,
  { limit = DATABASE_BACKUP_LIMIT, legacyDir = null, verify = verifyDatabaseBackup } = {},
) {
  const keep = Math.max(1, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : DATABASE_BACKUP_LIMIT);
  const candidates = [];
  for (const directory of candidateDirectories(backupDir, legacyDir)) {
    let names = [];
    try { names = await readdir(directory); } catch { continue; }
    for (const name of names) {
      if (!isManagedDatabaseBackupName(name)) continue;
      let entry;
      try {
        entry = await stat(join(directory, name));
      } catch {
        continue;
      }
      const candidate = managedBackupCandidate(directory, name, entry);
      if (candidate) candidates.push(candidate);
    }
  }

  const uniqueCandidates = [...new Map(candidates.map((candidate) => [resolve(candidate.path), candidate])).values()];
  const verified = [];
  const unverified = [];
  for (const candidate of uniqueCandidates) {
    if (candidate.empty || !(await verify(candidate.path))) unverified.push(candidate);
    else verified.push(candidate);
  }
  verified.sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));

  const deleted = [];
  for (const candidate of verified.slice(keep)) {
    try {
      await unlink(candidate.path);
      deleted.push(candidate.path);
    } catch {
      // A concurrent writer or antivirus lock must not turn into a destructive retry.
    }
  }

  return {
    scanned: uniqueCandidates.length,
    verified: verified.length,
    unverified: unverified.length,
    deleted: deleted.length,
    deletedPaths: deleted,
    retained: Math.min(verified.length, keep),
    unverifiedPaths: unverified.map((candidate) => candidate.path),
    managedDirectories: candidateDirectories(backupDir, legacyDir).map((directory) => basename(directory)),
  };
}
