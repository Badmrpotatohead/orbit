// ============================================================
// Orbit — Vault Backup Service
// ============================================================
// Debounced, fire-and-forget backup triggered after every vault
// write. Failures are logged as warnings and never bubble up to
// the vault write caller.
//
// Backup file schema — version 2 (audit-vault-key-drift.md):
//   { version: 2, createdAt, vault: <encrypted vault.json string>,
//     recovery: { salt, iv, tag, wrappedKey } | null }
// `recovery` is the master password wrapped under the user's recovery
// passphrase (AES-256-GCM); null when no recovery passphrase is set.
// version-1 backups (older) stay readable by the restore path.

import { basename, join } from 'node:path';
import { promises as fs } from 'node:fs';
import { vaultPath } from './paths.js';
import { loadConfig } from './config.js';
import { wrapMasterPassword, fireRecoveryNudge, hasRecoveryPassphrase } from './vault-recovery.js';
import { log } from './logger.js';

const DEBOUNCE_MS = 500;
const DEFAULT_BACKUP_LIMIT = 7;
const DAILY_GENERATIONS = 7;
const WEEKLY_GENERATIONS = 4;
// A crash between the backup .tmp write and its rename leaves a stranded
// *.json.tmp behind. Sweep ones older than this; never touch a temp file
// young enough to be an in-flight write.
const TMP_STALE_MS = 5 * 60 * 1000;

let _debounceTimer = null;

function parseBackupTimestamp(file) {
  const match = /^vault-backup-(.+)\.json$/.exec(file);
  if (!match) return null;

  // Backup filenames replace ISO's Windows-invalid ':' and '.' characters
  // with '-'. Accept both that durable format and a plain ISO filename so
  // imported backups retain their real generation age.
  const encoded = match[1];
  const normalized = encoded.replace(
    /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
    '$1:$2:$3.$4Z',
  );
  const timestamp = Date.parse(normalized);
  return Number.isNaN(timestamp) ? null : timestamp;
}

function utcDayKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function utcWeekKey(timestamp) {
  const date = new Date(timestamp);
  const weekday = (date.getUTCDay() + 6) % 7; // Monday is the first day.
  date.setUTCDate(date.getUTCDate() - weekday);
  return utcDayKey(date.getTime());
}

function recentGenerationKeys(now) {
  const days = new Set();
  const weeks = new Set();
  const cursor = new Date(now);
  cursor.setUTCHours(0, 0, 0, 0);

  for (let offset = 0; offset < DAILY_GENERATIONS; offset += 1) {
    const day = new Date(cursor);
    day.setUTCDate(day.getUTCDate() - offset);
    days.add(utcDayKey(day.getTime()));
  }
  for (let offset = 0; offset < WEEKLY_GENERATIONS; offset += 1) {
    const week = new Date(cursor);
    week.setUTCDate(week.getUTCDate() - (offset * 7));
    weeks.add(utcWeekKey(week.getTime()));
  }
  return { days, weeks };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function withoutLastAccessedTelemetry(vault) {
  if (!vault || typeof vault !== 'object' || !vault.secrets || typeof vault.secrets !== 'object') {
    return vault;
  }
  return {
    ...vault,
    secrets: Object.fromEntries(Object.entries(vault.secrets).map(([key, secret]) => {
      if (!secret || typeof secret !== 'object') return [key, secret];
      const { lastAccessed, ...withoutLastAccessed } = secret;
      return [key, withoutLastAccessed];
    })),
  };
}

async function latestBackupFile(backupDir) {
  let files;
  try {
    files = (await fs.readdir(backupDir))
      .filter(file => file.startsWith('vault-backup-') && file.endsWith('.json'));
  } catch {
    return null;
  }

  const dated = await Promise.all(files.map(async (file) => {
    let timestamp = parseBackupTimestamp(file);
    if (timestamp === null) {
      try { timestamp = (await fs.stat(join(backupDir, file))).mtimeMs; } catch { timestamp = 0; }
    }
    return { file, timestamp };
  }));
  dated.sort((a, b) => b.timestamp - a.timestamp || b.file.localeCompare(a.file));
  return dated[0]?.file || null;
}

async function isLastAccessedOnlyChange(backupDir, vaultContents) {
  try {
    const latest = await latestBackupFile(backupDir);
    if (!latest) return false;
    const previous = JSON.parse(await fs.readFile(join(backupDir, latest), 'utf8'));
    if (typeof previous.vault !== 'string') return false;

    const { getMasterPassword } = await import('./vault.js');
    const { decryptVault } = await import('./vault-cipher.js');
    const masterPassword = getMasterPassword();
    if (!masterPassword) return false;

    const currentVault = decryptVault(JSON.parse(vaultContents), masterPassword);
    const previousVault = decryptVault(JSON.parse(previous.vault), masterPassword);
    return stableJson(withoutLastAccessedTelemetry(currentVault)) ===
      stableJson(withoutLastAccessedTelemetry(previousVault));
  } catch {
    // An unreadable or legacy backup is never a reason to skip protection.
    return false;
  }
}

/**
 * Schedule a vault backup to run after a 500ms debounce.
 * Multiple rapid calls collapse into one backup run.
 * Never throws — all errors are caught and logged internally.
 *
 * @param {string} orbitDir  The ~/.orbit base directory.
 * @returns {Promise<void>}
 */
export async function scheduleVaultBackup(orbitDir) {
  if (_debounceTimer) {
    clearTimeout(_debounceTimer);
  }
  _debounceTimer = setTimeout(() => {
    _debounceTimer = null;
    _runBackup(orbitDir, { kind: 'auto' }).catch(e => log('[vault-backup] ' + e.message));
  }, DEBOUNCE_MS);
}

export function normalizeBackupEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  const file = typeof entry.file === 'string'
    ? basename(entry.file)
    : (typeof entry.path === 'string' ? basename(entry.path) : null);
  const version = Number(entry.version) || 1;
  const vault = typeof entry.vault === 'string' ? entry.vault : null;
  const recovery = entry.recovery && typeof entry.recovery === 'object' ? entry.recovery : null;
  const createdAt = typeof entry.createdAt === 'string' ? entry.createdAt : null;
  const kind = entry.kind === 'auto' || entry.kind === 'manual' ? entry.kind : 'manual';
  const sizeBytes = Number.isInteger(entry.sizeBytes) && entry.sizeBytes >= 0 ? entry.sizeBytes : 0;
  const location = typeof entry.location === 'string' && entry.location ? entry.location : 'Local';
  const phraseLoadedAtBackup = entry.phraseLoadedAtBackup === true;
  const hasRecovery = typeof entry.hasRecovery === 'boolean'
    ? entry.hasRecovery
    : version >= 2 && recovery !== null;

  return {
    file,
    version,
    createdAt,
    hasRecovery,
    kind,
    sizeBytes,
    location,
    phraseLoadedAtBackup,
  };
}

export function decorateBackupsForApi(backups) {
  if (!Array.isArray(backups) || backups.length === 0) return [];
  return backups
    .map(normalizeBackupEntry)
    .filter(Boolean)
    .map((backup, index) => ({ ...backup, isLatest: index === 0 }));
}

export async function readBackupEntryFile(path) {
  try {
    const parsed = JSON.parse(await fs.readFile(path, 'utf8'));
    return normalizeBackupEntry({ ...parsed, file: basename(path), path });
  } catch {
    return null;
  }
}

/**
 * Run a backup now (bypassing the debounce). Exported for QA.
 * @param {string} orbitDir
 */
export async function _runBackup(orbitDir, options = {}) {
  const backupDir = join(orbitDir, 'vault-backups');
  const kind = options.kind === 'manual' ? 'manual' : 'auto';

  try {
    await fs.mkdir(backupDir, { recursive: true });
  } catch (e) {
    if (e.code === 'ENOSPC') {
      log('[vault-backup] WARNING: disk full (ENOSPC), skipping backup');
      return;
    }
    log('[vault-backup] WARNING: failed to create backup dir: ' + e.message);
    return;
  }

  // Read vault.json — done after the debounce delay so the primary
  // write is guaranteed complete before we snapshot it.
  let vaultContents = null;
  try {
    vaultContents = await fs.readFile(vaultPath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOSPC') {
      log('[vault-backup] WARNING: disk full (ENOSPC), skipping backup');
      return;
    }
    log('[vault-backup] WARNING: failed to read vault.json: ' + e.message);
    return;
  }

  // getSecret() eventually persists only lastAccessed telemetry. Do not let
  // that read-side bookkeeping manufacture a new backup that can evict an
  // older recovery point. Manual backups remain an explicit user request.
  if (kind === 'auto' && await isLastAccessedOnlyChange(backupDir, vaultContents)) {
    log('[vault-backup] skipped telemetry-only lastAccessed backup');
    return;
  }

  // Recovery block: wrap the master password under the in-memory
  // recovery passphrase. null when no passphrase is set OR the master
  // password is unreachable (e.g. the vault is in a locked state).
  let recovery = null;
  const phraseLoadedAtBackup = hasRecoveryPassphrase();
  try {
    const { getMasterPassword } = await import('./vault.js');
    const masterPw = getMasterPassword();
    recovery = wrapMasterPassword(masterPw); // null if no passphrase set
  } catch {
    recovery = null; // vault locked / not initialized — snapshot anyway
  }

  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, '-');
  const sizeBytes = Buffer.byteLength(vaultContents, 'utf8');
  const payload = JSON.stringify({
    version: 2,
    createdAt: now.toISOString(),
    kind,
    sizeBytes,
    location: 'Local',
    phraseLoadedAtBackup,
    vault: vaultContents,
    recovery, // { salt, iv, tag, wrappedKey } | null
  }, null, 2);

  const backupFile = join(backupDir, `vault-backup-${ts}.json`);
  const tmpFile = backupFile + '.tmp';

  try {
    await _writeBackupAtomic(tmpFile, backupFile, payload);
  } catch (e) {
    if (e.code === 'ENOSPC') {
      log('[vault-backup] WARNING: disk full (ENOSPC), skipping backup');
    } else {
      log('[vault-backup] WARNING: failed to write backup: ' + e.message);
    }
    try { await fs.unlink(tmpFile); } catch { /* best effort */ }
    return;
  }

  // No recovery passphrase set → the backup cannot be restored on its
  // own. Tell the user once — never silently produce a dead backup.
  if (recovery === null) {
    try { fireRecoveryNudge(); } catch { /* nudge is best-effort */ }
  }

  await _pruneBackups(backupDir);
  try {
    const { backupPluginData } = await import('./plugins/plugin-data-backup.js');
    backupPluginData({
      pluginsDir: join(orbitDir, 'plugins'),
      backupsRoot: join(orbitDir, 'backups'),
      now,
      log: (msg) => log('[vault-backup] ' + msg),
    });
  } catch (err) {
    log('[vault-backup] WARNING: plugin data backup failed: ' + (err && err.message ? err.message : err));
  }
  return normalizeBackupEntry({
    file: basename(backupFile),
    version: 2,
    createdAt: now.toISOString(),
    kind,
    sizeBytes,
    location: 'Local',
    phraseLoadedAtBackup,
    hasRecovery: recovery !== null,
  });
}

/**
 * Durable write: write the .tmp → fsync it → rename to the final
 * name, retrying the rename once. fsync guarantees the bytes are on
 * disk before the rename, so a crash cannot leave a half-written
 * file masquerading as a complete backup.
 */
async function _writeBackupAtomic(tmpFile, backupFile, payload) {
  const fh = await fs.open(tmpFile, 'w');
  try {
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await fs.rename(tmpFile, backupFile);
      return;
    } catch (e) {
      if (attempt === 2) {
        log('[vault-backup] WARNING: rename failed after retry: ' + e.message);
        throw e;
      }
    }
  }
}

/**
 * Retain the newest configured count plus daily and weekly generations, AND
 * sweep stranded *.json.tmp files left by a crash between a backup write and
 * rename. Retention is capped at limit + DAILY_GENERATIONS + WEEKLY_GENERATIONS.
 * Exported for QA.
 */
export async function _pruneBackups(backupDir) {
  let limit = DEFAULT_BACKUP_LIMIT;
  try {
    const config = loadConfig();
    if (Number.isInteger(config.vaultBackupLimit) && config.vaultBackupLimit > 0) {
      limit = config.vaultBackupLimit;
    }
  } catch {
    // Config unavailable — use default limit.
  }

  let entries;
  try {
    entries = await fs.readdir(backupDir);
  } catch (e) {
    log('[vault-backup] WARNING: failed to list backup dir for pruning: ' + e.message);
    return;
  }

  // Sweep stranded *.json.tmp older than TMP_STALE_MS. A young .tmp may
  // be an in-flight write from another backup run — never delete it.
  const now = Date.now();
  for (const f of entries) {
    if (f.startsWith('vault-backup-') && f.endsWith('.json.tmp')) {
      const p = join(backupDir, f);
      try {
        const st = await fs.stat(p);
        if (now - st.mtimeMs > TMP_STALE_MS) {
          await fs.unlink(p);
          log('[vault-backup] swept stranded backup temp file: ' + f);
        }
      } catch {
        /* best-effort — file vanished or unreadable */
      }
    }
  }

  try {
    const backups = await Promise.all(entries
      .filter(file => file.startsWith('vault-backup-') && file.endsWith('.json'))
      .map(async (file) => {
        let timestamp = parseBackupTimestamp(file);
        if (timestamp === null) {
          try { timestamp = (await fs.stat(join(backupDir, file))).mtimeMs; } catch { timestamp = 0; }
        }
        return { file, timestamp };
      }));

    if (backups.length <= limit) return;

    const newest = [...backups]
      .sort((a, b) => b.timestamp - a.timestamp || b.file.localeCompare(a.file))
      .slice(0, limit);
    const retained = new Set(newest.map(backup => backup.file));
    const { days, weeks } = recentGenerationKeys(now);

    for (const bucket of [days, weeks]) {
      const keyForBucket = bucket === days ? utcDayKey : utcWeekKey;
      for (const key of bucket) {
        const oldest = backups
          .filter(backup => keyForBucket(backup.timestamp) === key)
          .sort((a, b) => a.timestamp - b.timestamp || a.file.localeCompare(b.file))[0];
        if (oldest) retained.add(oldest.file);
      }
    }

    for (const backup of backups) {
      if (retained.has(backup.file)) continue;
      try {
        await fs.unlink(join(backupDir, backup.file));
        log('[vault-backup] pruned backup ' + backup.file +
          ': outside newest/daily/weekly retained sets (retained set size: ' + retained.size + ')');
      } catch (e) {
        log('[vault-backup] WARNING: failed to delete old backup ' + backup.file + ': ' + e.message);
      }
    }
  } catch (e) {
    // Pruning must never turn a successful vault write into a failure.
    log('[vault-backup] WARNING: backup pruning skipped: ' + e.message);
  }
}
