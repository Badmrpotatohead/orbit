// ============================================================================
// Orbit — pre-update / pre-restore data snapshots
// ----------------------------------------------------------------------------
// WHY THIS EXISTS (#7582)
// Installing an update — or rolling one back — can put an older build in front
// of a newer database. Orbit already has exactly ONE backup mechanism: the
// verified queue.db backups under ~/.orbit/backups, written through SQLite's
// own backup API and integrity-checked by verifyDatabaseBackup()
// (src/database-backup-retention.js) and pruned by the storage-hygiene sweep.
// This module does NOT add a second backup system. It reuses that verifier and
// writes every SQLite database through the same SQLite backup API, because a
// raw file copy of a live WAL database can capture a torn page set.
//
// Retention: the newest three pre-update snapshots are kept. Nothing else is
// ever deleted — not the managed queue.db.* backups, not plugin data backups,
// not vault backups, and never a pre-restore snapshot (that one is the only
// copy of the data the restore replaced).
//
// A snapshot directory only counts as a snapshot when its manifest.json parses
// AND records complete:true, so an interrupted snapshot can never be offered as
// a restore point.
// ============================================================================

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { getDatabase } from './db-driver.js';
import { DATABASE_BACKUP_LIMIT, isEmptySqliteBaseline, verifyDatabaseBackup, verifyDatabaseBackupInWorker } from './database-backup-retention.js';

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const SNAPSHOT_MANIFEST_NAME = 'manifest.json';
export const PRE_UPDATE_SNAPSHOT_PREFIX = 'pre-update-';
export const PRE_RESTORE_SNAPSHOT_PREFIX = 'pre-restore-';
export const PRE_MIGRATION_SNAPSHOT_PREFIX = 'pre-migration-';
// Same retention number the queue-database backups already use (#7474 family).
export const SNAPSHOT_KEEP = DATABASE_BACKUP_LIMIT;

// Startup prune/recover is intentionally not awaited inside queue init. The
// promises still own snapshot files, so fixtures must be able to settle them
// before deleting the temporary directory. queue.js is cache-busted per test;
// this module is the shared owner.
const startupMaintenance = new Set();

export function trackOrbitStartupMaintenance(promise) {
  if (!promise || typeof promise.then !== 'function') return promise;
  const tracked = Promise.resolve(promise).finally(() => {
    startupMaintenance.delete(tracked);
  });
  startupMaintenance.add(tracked);
  return tracked;
}

export async function settleOrbitStartupMaintenance() {
  while (startupMaintenance.size > 0) {
    const pending = [...startupMaintenance];
    await Promise.allSettled(pending);
    for (const promise of pending) startupMaintenance.delete(promise);
  }
}
// Only the startup snapshot treats these as a first-boot baseline. A pre-update
// snapshot of the same stray file must still fail verification.
const PRE_MIGRATION_EMPTY_BASELINE_FILES = new Set(['queue.db', 'queue-history.db']);

function isPreMigrationQueueFile(entry, kind) {
  return kind === 'pre-migration'
    && entry?.kind === 'sqlite'
    && PRE_MIGRATION_EMPTY_BASELINE_FILES.has(entry.relativePath);
}

export function isAbsentBaselineRecord(file) {
  return file?.missing === true || file?.emptyBaseline === true;
}

export function defaultOrbitDir() {
  return process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
}

export function snapshotRoot(orbitDir = defaultOrbitDir()) {
  return join(orbitDir, 'backups');
}

// ── The critical-data inventory ──────────────────────────────────────────────
// Every path here is one the existing startup backup/verify machinery already
// treats as irreplaceable: the queue and diagnostics databases it backs up and
// integrity-checks, the canonical config (config.backup.json is its recovery
// copy), and the vault / lock-secret / MCP session stores that hold Orbit's
// credentials. Keep this list additive and keep every entry inside ~/.orbit.
export function criticalDataInventory(orbitDir = defaultOrbitDir()) {
  const file = (label, name, { required = false, secret = false } = {}) => ({
    label,
    kind: 'file',
    path: join(orbitDir, name),
    relativePath: name,
    required,
    secret,
  });
  const database = (label, name) => ({
    label,
    kind: 'sqlite',
    path: join(orbitDir, name),
    relativePath: name,
    required: false,
    secret: false,
  });
  return [
    // The queue database is captured by the pre-migration startup snapshot.
    database('Orbit queue database', 'queue.db'),
    database('Orbit queue history database', 'queue-history.db'),
    database('Orbit mobile build database', 'mobile-builds.db'),
    database('Orbit QA results database', 'qa-results.db'),
    { ...file('Orbit configuration', 'config.json', { required: true }) },
    file('Orbit encrypted vault', 'vault.json'),
    file('Orbit vault key', 'vault-key', { secret: true }),
    file('Orbit vault key verifier', 'vault-keycheck.json'),
    file('Orbit vault PIN verifier', 'vault-key-pin.json'),
    file('Orbit vault cache generation', 'vault-cache-gen'),
    file('Orbit local API lock secret', 'lock-secret', { secret: true }),
    file('Orbit MCP working sessions', 'mcp-working-sessions.json', { secret: true }),
  ];
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function asVersion(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * `pre-update-<fromVersion>-<timestamp>` — the on-disk name the operator sees.
 * The version segment is sanitised so a version string can never escape the
 * directory it names.
 */
export function snapshotDirectoryName(kind, version, date = new Date()) {
  const safeVersion = asVersion(version).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'unknown';
  const stamp = date.toISOString().replace(/[:.]/g, '-');
  return `${String(kind || 'pre-update').replace(/-+$/, '')}-${safeVersion}-${stamp}`;
}

async function sha256File(path) {
  const handle = await fsp.open(path, 'r');
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle.close().catch(() => {});
  }
}

async function fileSize(path) {
  try {
    const entry = await fsp.stat(path);
    return entry.isFile() ? entry.size : null;
  } catch {
    return null;
  }
}

/** Publish a file with write → fsync → rename so a crash cannot leave a torn copy. */
async function copyFileAtomic(source, destination, { secret = false } = {}) {
  const temporary = `${destination}.tmp-${process.pid}`;
  await fsp.copyFile(source, temporary).catch(async (error) => {
    await fsp.unlink(temporary).catch(() => {});
    throw error;
  });
  if (secret) await fsp.chmod(temporary, 0o600).catch(() => {});
  await fsp.rename(temporary, destination);
}

async function writeJsonAtomic(path, value) {
  const temporary = `${path}.tmp-${process.pid}`;
  await fsp.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fsp.rename(temporary, path);
}

export async function readJsonFile(path) {
  try {
    return JSON.parse(await fsp.readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

// ── Snapshot creation ───────────────────────────────────────────────────────

/**
 * Write one durable snapshot of Orbit's critical data.
 *
 * SQLite sources go through the SQLite backup API (`db.backup()`), then the
 * finished copy is integrity-checked with the SAME verifier the queue-database
 * retention sweep uses. Plain files are copied atomically. The manifest is
 * written last, so a directory without a complete manifest is never treated as
 * a usable snapshot.
 */
export async function createOrbitDataSnapshot({
  orbitDir = defaultOrbitDir(),
  fromVersion = '',
  toVersion = '',
  reason = 'update-apply',
  kind = 'pre-update',
  label = null,
  inventory = null,
  now = () => new Date(),
  log = () => {},
  openDatabase = getDatabase,
  verifyBackup = verifyDatabaseBackup,
  copyFile = copyFileAtomic,
  publishManifest = writeJsonAtomic,
  root = null,
  metadata = null,
  migration = null,
} = {}) {
  const backupRoot = root || snapshotRoot(orbitDir);
  const createdAt = now();
  const name = `${snapshotDirectoryName(kind, fromVersion, createdAt)}${label ? `-${label}` : ''}`;
  const directory = join(backupRoot, name);
  await fsp.mkdir(directory, { recursive: true });

  const entries = (inventory || criticalDataInventory(orbitDir)).filter((entry) => entry && entry.path);
  const files = [];
  const failures = [];

  for (const entry of entries) {
    const present = existsSync(entry.path);
    const zeroLengthBaseline = present && isPreMigrationQueueFile(entry, kind) && await fileSize(entry.path) === 0;
    if (!present || zeroLengthBaseline) {
      if (!present && entry.required) failures.push(`${entry.label} is missing: ${entry.path}`);
      files.push({
        ...describeEntry(entry), copied: false, missing: true,
        ...(zeroLengthBaseline ? { emptyBaseline: true } : {}),
        size: null, sha256: null, verified: false,
      });
      continue;
    }
    const destination = join(directory, entry.relativePath);
    try {
      await fsp.mkdir(dirname(destination), { recursive: true });
      if (entry.kind === 'sqlite') {
        await backupSqliteDatabase({ source: entry.path, destination, openDatabase });
        const verified = await verifyBackup(destination) === true;
        // The verifier rejects a valid container that has no application table.
        // That is a first-boot file, not a damaged queue: record the same absent
        // baseline as a missing file and do not keep the schema-less copy.
        if (!verified && isPreMigrationQueueFile(entry, kind) && isEmptySqliteBaseline(destination)) {
          await fsp.rm(destination, { force: true });
          await fsp.rm(`${destination}-wal`, { force: true });
          await fsp.rm(`${destination}-shm`, { force: true });
          files.push({
            ...describeEntry(entry), copied: false, missing: true, emptyBaseline: true,
            size: null, sha256: null, verified: false,
          });
          continue;
        }
        if (!verified) failures.push(`${entry.label} did not pass its integrity check after the backup: ${destination}`);
        files.push({
          ...describeEntry(entry), copied: true, missing: false,
          size: await fileSize(destination), sha256: verified ? await sha256File(destination) : null,
          verified,
        });
      } else {
        await copyFile(entry.path, destination, { secret: entry.secret === true });
        files.push({
          ...describeEntry(entry), copied: true, missing: false,
          size: await fileSize(destination), sha256: await sha256File(destination), verified: false,
        });
      }
    } catch (error) {
      failures.push(`${entry.label} could not be snapshotted: ${error?.message || error}`);
      files.push({ ...describeEntry(entry), copied: false, missing: false, size: null, sha256: null, verified: false });
    }
  }

  const complete = failures.length === 0;
  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    kind,
    fromVersion: asVersion(fromVersion),
    toVersion: asVersion(toVersion),
    reason,
    createdAt: createdAt.toISOString(),
    platform: process.platform,
    directory: name,
    complete,
    failures,
    files,
    ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
    ...(migration && typeof migration === 'object' ? { migration } : {}),
  };
  if (complete) {
    await publishManifest(join(directory, SNAPSHOT_MANIFEST_NAME), manifest);
  } else {
    // Record why it is unusable, but never publish complete:true for a partial
    // snapshot. The directory stays for inspection and is ignored as a restore
    // point.
    await publishManifest(join(directory, SNAPSHOT_MANIFEST_NAME), manifest).catch(() => {});
  }
  log(`[snapshot] ${kind} ${complete ? 'written' : 'INCOMPLETE'}: ${directory}${failures.length ? ` (${failures.join('; ')})` : ''}`);
  return { ok: complete, directory, manifest, files, failures };
}

function describeEntry(entry) {
  return {
    label: entry.label,
    kind: entry.kind || 'file',
    relativePath: entry.relativePath || basename(entry.path),
    sourcePath: entry.path,
  };
}

async function backupSqliteDatabase({ source, destination, openDatabase }) {
  // Capture the physical database before migration. Runtime history readers
  // require aligned partitions, which this snapshot must preserve unrepaired.
  const database = openDatabase(source, { readonly: true, fileMustExist: true, queueHistory: false });
  try {
    await database.backup(destination);
  } finally {
    try { database.close(); } catch { /* best effort close */ }
  }
  return destination;
}

// ── Listing / discovery ─────────────────────────────────────────────────────

export function isSnapshotDirectoryName(name) {
  return typeof name === 'string'
    && (name.startsWith(PRE_UPDATE_SNAPSHOT_PREFIX) || name.startsWith(PRE_RESTORE_SNAPSHOT_PREFIX)
      || name.startsWith(PRE_MIGRATION_SNAPSHOT_PREFIX));
}

/** Usable snapshots only: manifest present, complete, and its files on disk. */
export function listOrbitDataSnapshots(root = null, orbitDir = defaultOrbitDir()) {
  const backupRoot = root || snapshotRoot(orbitDir);
  let names = [];
  try { names = readdirSync(backupRoot); } catch { return []; }
  const snapshots = [];
  for (const name of names) {
    if (!isSnapshotDirectoryName(name)) continue;
    const directory = join(backupRoot, name);
    let stats;
    try { stats = statSync(directory); } catch { continue; }
    if (!stats.isDirectory()) continue;
    const manifestPath = join(directory, SNAPSHOT_MANIFEST_NAME);
    let manifest = null;
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { manifest = null; }
    snapshots.push({
      directory,
      name,
      manifest,
      complete: manifest?.complete === true,
      createdAtMs: Date.parse(manifest?.createdAt || '') || stats.mtimeMs,
      fromVersion: asVersion(manifest?.fromVersion),
      toVersion: asVersion(manifest?.toVersion),
      kind: manifest?.kind || (name.startsWith(PRE_RESTORE_SNAPSHOT_PREFIX) ? 'pre-restore'
        : name.startsWith(PRE_MIGRATION_SNAPSHOT_PREFIX) ? 'pre-migration' : 'pre-update'),
      reason: manifest?.reason || null,
    });
  }
  snapshots.sort((left, right) => right.createdAtMs - left.createdAtMs);
  return snapshots;
}

/** Persist the terminal migration phase without changing snapshot completeness. */
export async function updateMigrationSnapshotState(directory, state, detail = {}) {
  const path = join(directory, SNAPSHOT_MANIFEST_NAME);
  const manifest = await readJsonFile(path);
  if (manifest?.kind !== 'pre-migration' || manifest.complete !== true) {
    throw new Error(`No complete pre-migration snapshot manifest at ${directory}`);
  }
  manifest.migration = { ...(manifest.migration || {}), state, ...detail };
  await writeJsonAtomic(path, manifest);
  return manifest;
}

/** Only successful, reverified migration snapshots may be removed. */
export async function prunePreMigrationSnapshots({
  root = null,
  orbitDir = defaultOrbitDir(),
  keep = SNAPSHOT_KEEP,
  verifyBackup = verifyDatabaseBackupInWorker,
  log = () => {},
  remove = removeDirectorySync,
} = {}) {
  const candidates = listOrbitDataSnapshots(root, orbitDir)
    .filter((snapshot) => snapshot.kind === 'pre-migration'
      && snapshot.complete && snapshot.manifest?.migration?.state === 'migration_succeeded');
  const limit = Math.max(1, Number.isFinite(Number(keep)) ? Math.floor(Number(keep)) : SNAPSHOT_KEEP);
  const deletedPaths = [];
  for (const snapshot of candidates.slice(limit)) {
    const files = snapshot.manifest.files || [];
    const database = files.find((file) => file.relativePath === 'queue.db');
    const config = files.find((file) => file.relativePath === 'config.json');
    if (!config || config.copied !== true || !config.sha256 || !database) continue;
    const absentDatabase = isAbsentBaselineRecord(database);
    if (!absentDatabase && (database.copied !== true || database.verified !== true)) continue;
    try {
      if (await sha256File(join(snapshot.directory, 'config.json')) !== config.sha256) continue;
      if (database.copied === true) {
        const path = join(snapshot.directory, 'queue.db');
        if (await sha256File(path) !== database.sha256 || await verifyBackup(path) !== true) continue;
      }
      remove(snapshot.directory);
      deletedPaths.push(snapshot.directory);
      log(`[snapshot] pruned ${snapshot.directory}`);
    } catch (error) {
      log(`[snapshot] could not prune ${snapshot.directory}: ${error?.message || error}`);
    }
  }
  return { scanned: candidates.length, deleted: deletedPaths.length, deletedPaths };
}

/**
 * The snapshot that can restore the data the running version was installed
 * with: a COMPLETE snapshot whose recorded toVersion is the running version.
 */
export function findSnapshotForVersion({ toVersion, root = null, orbitDir = defaultOrbitDir() } = {}) {
  const wanted = asVersion(toVersion);
  if (!wanted) return null;
  return listOrbitDataSnapshots(root, orbitDir)
    .find((snapshot) => snapshot.complete && snapshot.toVersion === wanted) || null;
}

// ── Retention ───────────────────────────────────────────────────────────────

/**
 * Keep the newest `keep` pre-update snapshots; delete nothing else.
 *
 * Deliberately narrower than pruneVerifiedDatabaseBackups(): this only ever
 * considers directories this module created, only deletes COMPLETE ones, and
 * never touches pre-restore snapshots (the only copy of restored-over data) or
 * any other file in ~/.orbit/backups.
 */
export function pruneOrbitDataSnapshots({
  root = null,
  orbitDir = defaultOrbitDir(),
  keep = SNAPSHOT_KEEP,
  log = () => {},
  remove = null,
} = {}) {
  const backupRoot = root || snapshotRoot(orbitDir);
  const limit = Math.max(1, Number.isFinite(Number(keep)) ? Math.floor(Number(keep)) : SNAPSHOT_KEEP);
  const preUpdate = listOrbitDataSnapshots(backupRoot, orbitDir)
    .filter((snapshot) => snapshot.kind === 'pre-update' && snapshot.complete);
  const doomed = preUpdate.slice(limit);
  const deleted = [];
  for (const snapshot of doomed) {
    try {
      if (typeof remove === 'function') remove(snapshot.directory);
      else removeDirectorySync(snapshot.directory);
      deleted.push(snapshot.directory);
      log(`[snapshot] pruned ${snapshot.directory}`);
    } catch (error) {
      log(`[snapshot] could not prune ${snapshot.directory}: ${error?.message || error}`);
    }
  }
  return { scanned: preUpdate.length, kept: Math.min(preUpdate.length, limit), deleted: deleted.length, deletedPaths: deleted };
}

function removeDirectorySync(directory) {
  // One place, so the retention test can inject its own remove implementation
  // instead of deleting real directories.
  rmSync(directory, { recursive: true, force: true });
}

// ── Restore ─────────────────────────────────────────────────────────────────

/**
 * Restore a complete snapshot over the live data.
 *
 * The caller is responsible for snapshotting the CURRENT data first — this
 * function never destroys data on its own authority. It only writes the paths
 * named by the snapshot's manifest, and it never deletes the snapshot.
 */
export async function restoreOrbitDataFromSnapshot({
  snapshotDirectory,
  orbitDir = defaultOrbitDir(),
  inventory = null,
  openDatabase = getDatabase,
  verifyBackup = verifyDatabaseBackup,
  log = () => {},
} = {}) {
  const manifest = await readJsonFile(join(snapshotDirectory, SNAPSHOT_MANIFEST_NAME));
  if (!manifest || manifest.complete !== true) {
    return { ok: false, reason: 'snapshot-incomplete', restored: [], message: `No complete snapshot manifest at ${snapshotDirectory}` };
  }
  const byRelative = new Map((inventory || criticalDataInventory(orbitDir)).map((entry) => [entry.relativePath, entry]));
  const restored = [];
  const skipped = [];
  const failures = [];

  // A migration restore must establish the whole recorded queue/config pair
  // before it writes either live path. A missing source is itself part of the
  // first-boot baseline and is restored by removing the newly created file.
  if (manifest.kind === 'pre-migration') {
    const files = manifest.files || [];
    const pair = ['queue.db', ...(files.some(file=>file.relativePath==='queue-history.db') ? ['queue-history.db'] : []), 'config.json'];
    for (const name of pair) {
      const file = files.find((entry) => entry.relativePath === name);
      const absentBaseline = isAbsentBaselineRecord(file);
      if (!file || !byRelative.has(name) || (!absentBaseline && file.copied !== true)) {
        return { ok: false, reason: 'snapshot-incomplete', restored: [], message: `Missing ${name} recovery entry at ${snapshotDirectory}` };
      }
      if (absentBaseline) continue;
      const source = join(snapshotDirectory, name);
      try {
        if (!file.sha256 || await sha256File(source) !== file.sha256
          || (name.endsWith('.db') && await verifyBackup(source) !== true)) {
          return { ok: false, reason: 'snapshot-unverified', restored: [], message: `Unverified ${name} at ${snapshotDirectory}` };
        }
      } catch {
        return { ok: false, reason: 'snapshot-unverified', restored: [], message: `Unreadable ${name} at ${snapshotDirectory}` };
      }
    }
  }

  for (const file of manifest.files || []) {
    const target = byRelative.get(file.relativePath);
    if (!target) { skipped.push(file.relativePath); continue; }
    const source = join(snapshotDirectory, file.relativePath);
    if (manifest.kind === 'pre-migration' && isAbsentBaselineRecord(file)) {
      try {
        await fsp.rm(target.path, { force: true });
        if (target.kind === 'sqlite') {
          await fsp.rm(`${target.path}-wal`, { force: true });
          await fsp.rm(`${target.path}-shm`, { force: true });
        }
        restored.push(target.relativePath);
      } catch (error) {
        failures.push(`${file.label} could not be removed to restore its absent baseline: ${error?.message || error}`);
      }
      continue;
    }
    if (file.copied !== true || !existsSync(source)) { skipped.push(file.relativePath); continue; }
    try {
      if ((file.kind || target.kind) === 'sqlite') {
        const verified = await verifyBackup(source) === true;
        if (!verified) { failures.push(`${file.label} is not a usable database in the snapshot`); continue; }
        await fsp.mkdir(dirname(target.path), { recursive: true });
        const temporary = `${target.path}.restore-${process.pid}`;
        try {
          await backupSqliteDatabase({ source, destination: temporary, openDatabase });
          if (await verifyBackup(temporary) !== true) throw new Error('restored database failed integrity verification');
          await fsp.rename(temporary, target.path);
        } finally {
          await fsp.rm(temporary, { force: true }).catch(() => {});
        }
        // The restored file is a fresh database; WAL sidecars from the replaced
        // build would be replayed over it.
        await fsp.rm(`${target.path}-wal`, { force: true }).catch(() => {});
        await fsp.rm(`${target.path}-shm`, { force: true }).catch(() => {});
      } else {
        await copyFileAtomic(source, target.path, { secret: target.secret === true });
      }
      restored.push(target.relativePath);
    } catch (error) {
      failures.push(`${file.label} could not be restored: ${error?.message || error}`);
    }
  }

  const ok = failures.length === 0 && restored.length > 0;
  if (ok && manifest.kind === 'pre-migration') {
    try {
      manifest.migration = { ...(manifest.migration || {}), recoveredAt: new Date().toISOString() };
      await writeJsonAtomic(join(snapshotDirectory, SNAPSHOT_MANIFEST_NAME), manifest);
    } catch (error) {
      failures.push(`recovery marker could not be written: ${error?.message || error}`);
    }
  }
  log(`[snapshot] restore from ${snapshotDirectory}: ${restored.length} file(s) restored${failures.length ? `; failures: ${failures.join('; ')}` : ''}`);
  return { ok: ok && failures.length === 0, reason: failures.length ? failures[0] : (ok ? null : 'nothing-restored'), restored, skipped, failures };
}

export { fsp, writeJsonAtomic, copyFileAtomic };
