import { normalizeSessionReason, updateVaultSessionReason } from './startup-auth.js';
import { isMachineSpecificVaultService } from './vault-transfer-policy.js';
// ============================================================
// Orbit — Vault (Encrypted Secrets Storage)
// ============================================================
// AES-256-GCM encryption. Master password is stored in the OS
// keychain via `keytar` (Windows Credential Manager / macOS Keychain
// / Linux libsecret). Legacy installs may still keep the password in
// the legacy vault-key file — `src/vault-key.js` runs a one-shot migration
// at startup that moves it into the keychain. Vault data itself is
// stored in the encrypted vault file (encrypted blob).
//
// All keychain / legacy-file plumbing lives in `src/vault-key.js`.
// This module never reads the legacy vault-key file directly; it consults
// the cache (post-startup primer) and the abstraction's legacy
// fallback. See context/vault-key-storage.md for the contract.
//
// Exports:
//   initVault(password, options) — async; create vault + store master pw.
//                                   REQUIRES { allowOverwrite: true } to
//                                   overwrite an existing vault file or
//                                   keychain entry. See audit-vault-
//                                   corruption-post-1663.md.
//   loadVault()           — decrypt and return vault object
//   saveVault(data)       — encrypt and write vault.json
//   getSecret(service)    — return key value + update lastAccessed
//   setSecret(service, key, label?, projects?) — add/update secret
//   deleteSecret(service) — remove a secret
//   listSecrets()         — metadata only (NO key values)
//   isVaultInitialized()  — true if a master pw is reachable + vault.json exists
//   getMasterPassword()   — sync; reads cache then legacy file fallback

import {
  closeSync,
  readFileSync,
  openSync,
  writeFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { platform } from 'node:os';
import { execFile } from './managed-child-process.js';
import { promisify } from 'node:util';
import { orbitDir, locksDir, vaultPath, vaultKeyPath } from './paths.js';
import { scheduleVaultBackup } from './vault-backup.js';
// AES-256-GCM cipher primitives live in a shared dependency-free module
// so src/vault-key.js can verify a password decrypts vault.json without
// a circular import. See context/audits/audit-vault-key-drift.md.
import { encryptVault, decryptVault, decryptVaultAsync, tryDecryptVault } from './vault-cipher.js';
import {
  getCachedMasterPassword,
  getVaultMasterPasswordFileLegacy,
  getVaultMasterPassword,
  setVaultMasterPasswordInKeychain,
  setCachedMasterPassword,
  hasKeychainPassword,
  assertVaultWritable,
  syncCacheGenGuard,
  clearVaultLockState,
  writeVaultKeycheck,
  bumpCacheGen,
  writeMigrationStatus,
  getVaultLockState,
  isVaultLocked,
  getKeychainAvailability,
} from './vault-key.js';
import { isWslNodeMode } from './runtime-mode.js';
import { pinExists, verifyPin, writePin, readPin, removePin } from './vault-pin.js';
import { log } from './logger.js';
import { getCanonicalProviderName, getProviderKeyAliases } from './provider-key-aliases.js';
import {
  findNewestUsableVaultBackup,
  parseVaultEnvelopeText,
  writeVaultFileAtomic,
} from './vault-file-integrity.js';

const ORBIT_DIR  = orbitDir;
const LOCKS_DIR  = locksDir;
const VAULT_PATH = vaultPath;
const KEY_PATH   = vaultKeyPath;
const VAULT_INIT_LOCK_PATH = join(LOCKS_DIR, 'vault-init.lock');
const VAULT_SECRET_CREATE_LOCK_PATH = join(LOCKS_DIR, 'vault-secret-create.lock');
const VAULT_INIT_LOCK_TIMEOUT_MS = 10_000;
const VAULT_INIT_LOCK_STALE_MS = 30 * 60 * 1000;
const VAULT_INIT_LOCK_POLL_MS = 100;
const execFileAsync = promisify(execFile);

let _vaultInitSingleton = null;
let _vaultInitResult = null;
let _vaultCache = null; // { mtimeMs, size, password, data }
// Bumped on every write this process makes, so callers can memoize facts about
// which keys exist without decrypting, cloning or stat-ing per call.
let _vaultRevision = 0;
export function vaultRevision() { return _vaultRevision; }

// getSecret() records a `lastAccessed` timestamp. Persisting that on every
// read is catastrophic: saveVault() runs a synchronous scryptSync key
// derivation + a full-vault disk write + a backup. getSecret has 87 call
// sites and some callers fire it 3-6× per expression, so the old
// write-on-every-read pegged the event loop. Persist lastAccessed at most
// once per hour per secret; reads inside that window update nothing on disk.
const LAST_ACCESSED_PERSIST_INTERVAL_MS = 60 * 60 * 1000;
const VAULT_SCHEMA_VERSION = 2;

// Coalesced lastAccessed persistence. Reads mark the in-memory entry and
// schedule ONE deferred save, so N stale-secret reads in a single request cost
// one scryptSync derivation instead of N. The timer is unref'd: a pending
// telemetry flush must never hold the process open, and losing it on exit is
// acceptable — lastAccessed is not a secret.
const LAST_ACCESSED_FLUSH_DEBOUNCE_MS = 5000;
let _lastAccessedFlushTimer = null;
function _scheduleLastAccessedFlush(vault) {
  if (_lastAccessedFlushTimer) return;
  _lastAccessedFlushTimer = setTimeout(async () => {
    _lastAccessedFlushTimer = null;
    let lock = null;
    try {
      lock = await acquireVaultSecretCreateLock();
      // `vault` is the snapshot returned to the read that updated telemetry.
      // It can be stale by the time this timer runs: saving it wholesale would
      // resurrect secrets deleted by an intervening write. Reload the current
      // vault and copy access telemetry only onto entries that still exist.
      const current = await loadVaultAsync({ lockHeld: true });
      let changed = false;
      for (const [key, entry] of Object.entries(vault.secrets || {})) {
        const currentEntry = current.secrets?.[key];
        if (!currentEntry || !entry?.lastAccessed) continue;
        if (currentEntry.lastAccessed === entry.lastAccessed) continue;
        currentEntry.lastAccessed = entry.lastAccessed;
        changed = true;
      }
      if (changed) await saveVault(current, { lockHeld: true });
    } catch (err) {
      // Telemetry only — never propagate into a read path.
      try { console.warn(`[vault] lastAccessed flush skipped: ${err?.message || err}`); } catch { /* ignore */ }
    } finally {
      lock?.release();
    }
  }, LAST_ACCESSED_FLUSH_DEBOUNCE_MS);
  if (typeof _lastAccessedFlushTimer.unref === 'function') _lastAccessedFlushTimer.unref();
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function ensureOrbitDir() {
  mkdirSync(ORBIT_DIR, { recursive: true });
  mkdirSync(LOCKS_DIR, { recursive: true });
}

async function createEmptyVaultFileWithPassword(password, reason = 'vault operation', { lockHeld = false } = {}) {
  const lock = lockHeld ? null : await acquireVaultSecretCreateLock();
  try {
    if (!password || existsSync(VAULT_PATH)) return false;
    const empty = { schemaVersion: VAULT_SCHEMA_VERSION, secretIndex: { fields: ['service', 'project_id'] }, secrets: {} };
    await writeEncryptedVaultFile(empty, password);
    _vaultCache = null; _vaultRevision++;
    log(`[vault] Created vault.json (fresh install: ${reason})`);
    return true;
  } finally { lock?.release(); }
}

async function ensureVaultFileForOperation(reason = 'vault operation') {
  ensureOrbitDir();
  if (existsSync(VAULT_PATH)) return { ok: true, alreadyInitialized: true };
  let password = null;
  try { password = getMasterPassword(); } catch { password = null; }
  if (!password) {
    return { ok: false, vaultUnavailable: true, reason: 'Vault not initialized. Run `orbit vault init` first.' };
  }
  await createEmptyVaultFileWithPassword(password, reason, { lockHeld: true });
  return { ok: true, created: true, vaultUnavailable: false };
}

/**
 * Restrict vault-key file to the current user only.
 * Best-effort — non-fatal on failure.
 */
async function restrictKeyFile(filePath) {
  try {
    if (platform() === 'win32') {
      const user = process.env.USERNAME || process.env.USER || '';
      if (user) {
        // Remove inherited permissions, grant full control to current user only
        // Retain the former instrumented spawnSync wrapper's 60s bound.
        await execFileAsync('icacls', [
          filePath,
          '/inheritance:r',
          '/grant:r', `${user}:F`,
        ], { timeout: 60_000, windowsHide: true });
      }
    } else {
      // POSIX: owner read/write only
      chmodSync(filePath, 0o600);
    }
  } catch (err) {
    if (typeof err.code === 'number') {
      const detail = String(err.stderr || '').trim() || `exit ${err.code}`;
      log(`[vault] WARNING: icacls failed to restrict permissions on '${filePath}': ${detail}`);
    } else log(`[vault] WARNING: failed to restrict permissions on key file '${filePath}': ${err.message}`);
  }
}

/**
 * Restrict the vault file to the current user only.
 * Returns true if the secure restriction succeeded.
 */
async function restrictVaultFile(filePath) {
  try {
    if (platform() === 'win32') {
      const user = process.env.USERNAME || process.env.USER || '';
      if (!user) {
        log(`[vault] WARNING: unable to determine current user for '${filePath}' permission restriction`);
        return false;
      }
      await execFileAsync('icacls', [
        filePath,
        '/inheritance:r',
        '/grant:r', `${user}:F`,
      ], { timeout: 60_000, windowsHide: true });
      return true;
    }

    chmodSync(filePath, 0o600);
    return true;
  } catch (err) {
    if (typeof err.code === 'number') {
      const detail = String(err.stderr || '').trim() || `exit ${err.code}`;
      log(`[vault] WARNING: icacls failed to restrict permissions on '${filePath}': ${detail}`);
    } else log(`[vault] WARNING: failed to restrict permissions on vault file '${filePath}': ${err.message}`);
    return false;
  }
}

function readVaultInitLock() {
  try {
    return JSON.parse(readFileSync(VAULT_INIT_LOCK_PATH, 'utf8'));
  } catch {
    return null;
  }
}

async function clearStaleVaultInitLock(staleMs) {
  if (!existsSync(VAULT_INIT_LOCK_PATH)) return;
  const info = readVaultInitLock();
  const pid = Number(info?.pid);
  const createdAt = Date.parse(info?.createdAt || '');
  const ageMs = Number.isFinite(createdAt) ? Date.now() - createdAt : Number.POSITIVE_INFINITY;
  let pidAlive = Number.isSafeInteger(pid) && pid > 0;
  if (pidAlive) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') pidAlive = false;
      else if (error.code !== 'EPERM') {
        try {
          const result = await execFileAsync(platform() === 'win32' ? 'tasklist' : 'ps',
            platform() === 'win32' ? ['/FI', `PID eq ${pid}`, '/NH'] : ['-p', String(pid)],
            { encoding: 'utf8', timeout: 5000, windowsHide: true });
          pidAlive = platform() !== 'win32' || String(result.stdout || '').includes(String(pid));
        } catch { /* Inconclusive: preserve the live owner's lock. */ }
      }
    }
  }
  if (pidAlive && ageMs < staleMs) return;
  try { unlinkSync(VAULT_INIT_LOCK_PATH); } catch { /* ignore */ }
}

function releaseVaultInitLock(fd) {
  try { if (fd !== null) closeSync(fd); } catch { /* ignore */ }
  try { unlinkSync(VAULT_INIT_LOCK_PATH); } catch { /* ignore */ }
}

async function acquireVaultInitLock({ reason = 'vault init', timeoutMs = VAULT_INIT_LOCK_TIMEOUT_MS, staleMs = VAULT_INIT_LOCK_STALE_MS } = {}) {
  ensureOrbitDir();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    await clearStaleVaultInitLock(staleMs);
    let fd = null;
    try {
      fd = openSync(VAULT_INIT_LOCK_PATH, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
          reason,
        }), 'utf8');
      } catch (err) {
        releaseVaultInitLock(fd);
        throw err;
      }
      return {
        release() {
          releaseVaultInitLock(fd);
          fd = null;
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (existsSync(VAULT_PATH)) {
        return {
          release() { /* no-op */ },
          alreadyInitialized: true,
        };
      }
      if (Date.now() >= deadline) {
        throw new Error(`Vault init lock timed out after ${timeoutMs}ms.`);
      }
      await new Promise(resolve => setTimeout(resolve, VAULT_INIT_LOCK_POLL_MS));
    }
  }
}

function readVaultSecretCreateLock() {
  try {
    return JSON.parse(readFileSync(VAULT_SECRET_CREATE_LOCK_PATH, 'utf8'));
  } catch {
    return null;
  }
}

async function clearStaleVaultSecretCreateLock() {
  if (!existsSync(VAULT_SECRET_CREATE_LOCK_PATH)) return;
  const info = readVaultSecretCreateLock();
  const pid = Number(info?.pid);
  let pidAlive = Number.isSafeInteger(pid) && pid > 0;
  if (pidAlive) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') pidAlive = false;
      else if (error.code !== 'EPERM') {
        try {
          const result = await execFileAsync(platform() === 'win32' ? 'tasklist' : 'ps',
            platform() === 'win32' ? ['/FI', `PID eq ${pid}`, '/NH'] : ['-p', String(pid)],
            { encoding: 'utf8', timeout: 5000, windowsHide: true });
          pidAlive = platform() !== 'win32' || String(result.stdout || '').includes(String(pid));
        } catch { /* Inconclusive: preserve the live owner's lock. */ }
      }
    }
  }
  // An awaited hardening step cannot lose its serialization lock while its
  // owner is still alive. Dead owners are reclaimed immediately as before.
  if (pidAlive) return;
  try { unlinkSync(VAULT_SECRET_CREATE_LOCK_PATH); } catch { /* ignore */ }
}

function releaseVaultSecretCreateLock(fd) {
  try { if (fd !== null) closeSync(fd); } catch { /* ignore */ }
  try { unlinkSync(VAULT_SECRET_CREATE_LOCK_PATH); } catch { /* ignore */ }
}

// Node will not let a test redefine the named node:fs / node:os bindings.
// The create-lock open and its Windows retry decision go through this object
// so a test can deny the 'wx' open without a second lock or timer.
export const vaultSecretCreateLockIo = {
  openSync,
  platform,
};

async function acquireVaultSecretCreateLock({ timeoutMs = 5_000 } = {}) {
  ensureOrbitDir();
  const deadline = Date.now() + timeoutMs;
  while (true) {
    await clearStaleVaultSecretCreateLock();
    let fd = null;
    try {
      fd = vaultSecretCreateLockIo.openSync(VAULT_SECRET_CREATE_LOCK_PATH, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
      return {
        release() {
          releaseVaultSecretCreateLock(fd);
          fd = null;
        },
      };
    } catch (err) {
      if (fd !== null) releaseVaultSecretCreateLock(fd);
      // 'wx' failed before a handle existed. On Windows a delete-pending lock
      // (or security software holding the name) returns EPERM/EACCES instead
      // of EEXIST. Retry those the same way, inside this deadline — no new timer.
      const win32OpenDenied = fd === null
        && vaultSecretCreateLockIo.platform() === 'win32'
        && (err.code === 'EPERM' || err.code === 'EACCES');
      if (err.code !== 'EEXIST' && !win32OpenDenied) throw err;
      if (Date.now() >= deadline) {
        throw new Error(`Vault secret creation lock timed out after ${timeoutMs}ms (${err.code}).`);
      }
      await new Promise(resolve => setTimeout(resolve, VAULT_INIT_LOCK_POLL_MS));
    }
  }
}

// encryptVault / decryptVault / deriveKey were extracted verbatim into
// src/vault-cipher.js (imported above) so src/vault-key.js can run the
// verify-on-prime decrypt check without a circular import. Behavior is
// unchanged: AES-256-GCM, fresh random salt+IV per encrypt.

function normalizeProjectId(projectId) {
  if (projectId === undefined || projectId === null) return null;
  const value = String(projectId).trim();
  return value || null;
}

function scopedSecretKey(service, projectId = null) {
  const slug = String(service || '').toLowerCase();
  const project = normalizeProjectId(projectId);
  return project ? `${slug}::project::${project.toLowerCase()}` : slug;
}

export function normalizeVaultLabel(label, fallback) {
  let value = label;
  const seen = new Set();
  while (value && typeof value === 'object' && !Array.isArray(value) && !seen.has(value)) {
    seen.add(value);
    value = value.label;
  }
  return typeof value === 'string' && value ? value : String(fallback || '');
}

export function normalizeVaultData(data) {
  const source = data && typeof data === 'object' ? data : {};
  const originalSecrets = source.secrets && typeof source.secrets === 'object' ? source.secrets : {};
  const nextSecrets = {};
  let changed = source.schemaVersion !== VAULT_SCHEMA_VERSION;

  for (const [rawKey, rawEntry] of Object.entries(originalSecrets)) {
    const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
    const service = String(entry.service || rawKey.split('::project::')[0] || rawKey).toLowerCase();
    const explicitProject = normalizeProjectId(entry.project_id);
    const legacyProjects = Array.isArray(entry.projects)
      ? entry.projects.map(normalizeProjectId).filter(Boolean)
      : [];
    const scopes = explicitProject !== null
      ? [explicitProject]
      : (legacyProjects.length ? legacyProjects : [null]);
    const label = normalizeVaultLabel(entry.label, service);

    for (const projectId of scopes) {
      const scopedKey = scopedSecretKey(service, projectId);
      const createdAt = entry.createdAt || new Date().toISOString();
      nextSecrets[scopedKey] = {
        ...entry,
        service,
        project_id: projectId,
        projects: projectId ? [projectId] : [],
        label,
        disabled: !!entry.disabled,
        createdAt,
        updatedAt: entry.updatedAt || createdAt,
        lastAccessed: entry.lastAccessed || null,
      };
      if (scopedKey !== rawKey || entry.service !== service || entry.project_id !== projectId || entry.label !== label) changed = true;
    }
  }

  return {
    changed,
    data: {
      ...source,
      schemaVersion: VAULT_SCHEMA_VERSION,
      secretIndex: { fields: ['service', 'project_id'] },
      secrets: nextSecrets,
    },
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Read the master password.
 * Order: in-memory cache (primed at startup from keychain or
 * legacy file) → legacy file fallback (sync) for CLI / pre-prime
 * paths. Returns null when no password is reachable.
 *
 * The keychain itself is async-only, so this sync function never
 * issues a fresh keychain RPC. Callers reaching this path before
 * `primeMasterPasswordCache()` runs will fall back to the legacy
 * file. After primer + migration ship, the cache is the only path.
 */
export function getMasterPassword() {
  // Verify-on-prime / pin gate: if the vault is in a hard locked state
  // (the saved key does not decrypt vault.json, or a pin mismatch was
  // detected) refuse to hand out a password. A non-decrypting password
  // must never reach an encrypt path. Throws VaultKeyMismatchError.
  assertVaultWritable();
  // Cross-process coherence: if the cache-gen counter advanced since
  // this process primed, re-verify the cached password (sync) and lock
  // if it drifted. Throws VaultKeyMismatchError on a detected drift.
  syncCacheGenGuard();
  const cached = getCachedMasterPassword();
  if (cached) return cached;
  return getVaultMasterPasswordFileLegacy();
}

/**
 * Returns true if a master password is reachable AND vault.json
 * exists. The reachable check is sync: cache → legacy file. After
 * migration, only the cache route fires (file is gone, keychain
 * primed the cache at startup).
 */
export function isVaultInitialized() {
  if (!existsSync(VAULT_PATH)) return false;
  if (getCachedMasterPassword()) return true;
  if (existsSync(KEY_PATH)) return true;
  try {
    parseVaultEnvelopeText(readFileSync(VAULT_PATH, 'utf8'), VAULT_PATH);
  } catch (error) {
    // Existing damage is an initialized vault requiring recovery, never a
    // fresh/empty state that should route the user to sign-in or initialization.
    if (error?.code === 'VAULT_DAMAGED') return true;
    throw error;
  }
  return false;
}

export function getVaultDamageStatus() {
  if (!existsSync(VAULT_PATH)) return { damaged: false, initialized: false, backup: null };
  try {
    parseVaultEnvelopeText(readFileSync(VAULT_PATH, 'utf8'), VAULT_PATH);
    return { damaged: false, initialized: true, backup: null };
  } catch (error) {
    if (error?.code !== 'VAULT_DAMAGED') throw error;
    // Damage can make the write gate reject getMasterPassword(); recovery
    // discovery is read-only, so use the already-primed/legacy value directly
    // to prove an unsealed backup is actually decryptable.
    let password = getCachedMasterPassword();
    if (!password) {
      try { password = getVaultMasterPasswordFileLegacy(); } catch { password = null; }
    }
    const backup = findNewestUsableVaultBackup(ORBIT_DIR, {
      canUseEnvelope: (envelope) => !!password && tryDecryptVault(envelope, password),
    });
    return {
      damaged: true,
      initialized: true,
      code: error.code,
      damageKind: error.damageKind,
      message: error.message,
      backup,
    };
  }
}

export async function getVaultDamageStatusAsync() {
  const status = getVaultDamageStatus();
  if (!status.damaged || status.backup) return status;
  let password = null;
  try { password = await getVaultMasterPassword(); } catch { password = null; }
  if (!password) return status;
  return {
    ...status,
    backup: findNewestUsableVaultBackup(ORBIT_DIR, {
      canUseEnvelope: (envelope) => tryDecryptVault(envelope, password),
    }),
  };
}

function readStoredVaultEnvelope() {
  return parseVaultEnvelopeText(readFileSync(VAULT_PATH, 'utf8'), VAULT_PATH);
}

async function writeEncryptedVaultFile(data, password) {
  const serialized = JSON.stringify(encryptVault(data, password), null, 2);
  try {
    return await writeVaultFileAtomic(VAULT_PATH, serialized, {
      log,
      restrictFile: restrictVaultFile,
    });
  } finally {
    _vaultRevision++;
  }
}

/**
 * Create a new vault with the given master password.
 * Stores the master password in the OS keychain on success; falls
 * back to writing the legacy file if the keychain is unavailable.
 *
 * SAFETY: this function is destructive when called on an existing
 * vault — it overwrites vault.json with `{ secrets: {} }` and
 * overwrites the keychain master password. To prevent the
 * multi-process race condition that wiped a user's vault after
 * Sprint 1.4 (#1663) restart (see context/audits/audit-vault-
 * corruption-post-1663.md), the function REQUIRES `{ allowOverwrite:
 * true }` to proceed when either of two signals shows the vault is
 * already initialized:
 *
 *   1. vault.json already exists on disk
 *   2. the OS keychain holds a master password under our identifier
 *
 * Either signal alone is sufficient defense for the Sprint 1.4 bug;
 * checking both covers edge cases (keychain cleared but vault.json
 * still encrypted; vault.json restored from backup but keychain still
 * populated). Callers that genuinely intend to wipe state — e.g.
 * `orbit vault init` from the CLI — pass `{ allowOverwrite: true }`.
 *
 * When `allowOverwrite: true` is passed AND vault.json exists, a
 * timestamped backup is written to `vault.json.pre-init-{ts}.bak`
 * before the overwrite so accidental wipes have a recovery path.
 *
 * Async because keytar is async-only. All callers run inside async
 * route handlers / CLI commands.
 *
 * ATOMICITY (Part 3): the keychain write, the verify-decrypt, and the
 * vault-file write are sequenced as temp-file → independent decrypt →
 * keychain write → keychain readback → atomic rename. If any step fails
 * the keychain and vault.json are left mutually consistent (the keychain
 * write is rolled back when the vault rename did not land), so no
 * interruption point can leave vault.json encrypted under a password
 * different from the keychain.
 *
 * @param {string} password
 * @param {{ allowOverwrite?: boolean, repin?: boolean }} [options]
 */
export async function initVault(password, options = {}) {
  if (!password || password.trim() === '') {
    throw new Error('Master password must not be empty.');
  }
  const lock = await acquireVaultSecretCreateLock();
  try { return await initVaultAtomic(password, options); }
  finally { lock.release(); }
}

async function initVaultAtomic(password, options = {}) {
  const { allowOverwrite = false, repin = false } = options;
  ensureOrbitDir();

  // Refusal #1: existing vault file. Sync check, runs first.
  if (existsSync(VAULT_PATH) && !allowOverwrite) {
    throw new Error(
      'initVault: refusing to overwrite existing vault.json. ' +
      'Pass { allowOverwrite: true } if this is intentional. ' +
      'See context/audits/audit-vault-corruption-post-1663.md',
    );
  }

  // Refusal #2: keychain already holds a master password. Async check.
  // If hasKeychainPassword itself throws (e.g. keytar load failure),
  // do NOT block init on a transient keychain access issue — only
  // re-throw our own purposeful refusal errors.
  try {
    if (await hasKeychainPassword() && !allowOverwrite) {
      throw new Error(
        'initVault: refusing to overwrite existing keychain master password. ' +
        'Pass { allowOverwrite: true } if this is intentional. ' +
        'See context/audits/audit-vault-corruption-post-1663.md',
      );
    }
  } catch (err) {
    if (err.message?.startsWith('initVault:')) throw err;
    // keychain access error — log and continue without blocking init
    log(`[vault] hasKeychainPassword check failed (${err.message}); continuing.`);
  }

  // Refusal #3: a pinned key exists. initVault installs a (typically
  // random) fresh key — it must never silently clobber a vault the user
  // has pinned. The pin is the immovable anchor; changing the key of a
  // pinned vault goes through rekeyVault({ repin: true }) from a
  // confirmed "Set a master password" / "Re-pin" action only. (Part 4.)
  if (pinExists() && !repin) {
    throw new Error(
      'initVault: refusing to re-initialize a pinned vault. ' +
      'Run `orbit vault unpin` first, or use `orbit vault set-password` ' +
      'to change the key. See context/audits/audit-vault-key-drift.md',
    );
  }

  const initLock = await acquireVaultInitLock({
    reason: allowOverwrite ? 'explicit vault re-init' : 'fresh vault init',
  });
  try {
    if (!allowOverwrite && (initLock.alreadyInitialized || existsSync(VAULT_PATH))) {
      return { ok: true, alreadyInitialized: true, storedIn: 'existing' };
    }

    // If we're intentionally overwriting an existing vault file, snapshot
    // it first so an accidental wipe can be recovered without external
    // backups. Cheap insurance — a single copyFileSync.
    if (existsSync(VAULT_PATH) && allowOverwrite) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = `${VAULT_PATH}.pre-init-${ts}.bak`;
      try {
        copyFileSync(VAULT_PATH, backupPath);
        log(`[vault] backed up existing vault to ${backupPath} before overwrite`);
      } catch (err) {
        log(`[vault] pre-init backup failed (${err.message}); proceeding anyway`);
      }
    }

    // Create the empty vault and commit it with the SAME temp-file +
  // verify + rename discipline as rekeyVault (Part 3). Order:
  //   1. encrypt empty vault → temp file (same volume)
  //   2. independently decrypt-verify the temp file
  //   3. store the key (keychain, or legacy-file fallback)
  //   4. read the keychain back, assert it matches
  //   5. atomic rename temp → vault.json
  //   6. prime cache + write keycheck + bump cache-gen
  // If step 3 succeeds but a later step fails, the keychain write is
  // rolled back so vault.json and the keychain are never left on
  // different passwords at any interruption point.
    const empty = { schemaVersion: VAULT_SCHEMA_VERSION, secretIndex: { fields: ['service', 'project_id'] }, secrets: {} };
    const serializedVault = JSON.stringify(encryptVault(empty, password), null, 2);

  // 1-2. Build and independently verify the complete envelope in memory.
  // Atomic publication below performs a second verification from the fsynced
  // temp file before it renames anything.
  try {
    const probe = parseVaultEnvelopeText(serializedVault, VAULT_PATH);
    if (!tryDecryptVault(probe, password)) {
      throw new Error('vault envelope failed independent decrypt verification');
    }
  } catch (err) {
    throw new Error(`initVault: ${err.message}`);
  }

  // 3. Store the master password. Prefer the keychain; fall back to a
  //    restricted legacy file only when keychain access fails.
  let storedIn = 'keychain';
  let keychainWritten = false;
  try {
    await setVaultMasterPasswordInKeychain(password);
    keychainWritten = true;
  } catch (err) {
    if (isWslNodeMode()) {
      throw err;
    }
    storedIn = 'file';
    writeFileSync(KEY_PATH, password, 'utf8');
    await restrictKeyFile(KEY_PATH);
    log(`[vault] Keychain unavailable (${err.message}); stored master password in legacy ${KEY_PATH}. Migration will retry on next startup.`);
  }

  // 4. Readback-verify the keychain write (reuses the migration
  //    readback pattern — vault-key.js migrateVaultKeyToKeychainIfNeeded
  //    steps 5-6). On mismatch, roll the keychain back and abort.
  if (keychainWritten) {
    let readbackOk = false;
    try {
      readbackOk = (await getVaultMasterPassword()) === password;
    } catch { readbackOk = false; }
    if (!readbackOk) {
      try {
        const { deleteVaultMasterPasswordFromKeychain } = await import('./vault-key.js');
        await deleteVaultMasterPasswordFromKeychain();
      } catch { /* best-effort rollback */ }
      throw new Error('initVault: keychain readback did not match the written password; aborted.');
    }
  }

  // 5. ONLY NOW write/fsync/verify a same-directory temp file and atomically
  // promote it. If publication fails after the keychain write, remove that
  // keychain entry so an existing live vault is not paired with the new key.
  try {
    await writeVaultFileAtomic(VAULT_PATH, serializedVault, { log, restrictFile: restrictVaultFile });
  } catch (err) {
    if (keychainWritten) {
      try {
        const { deleteVaultMasterPasswordFromKeychain } = await import('./vault-key.js');
        await deleteVaultMasterPasswordFromKeychain();
      } catch { /* best-effort rollback */ }
    }
    throw new Error(`initVault: atomic vault publication failed (${err.message}).`);
  }

  // 6. Verify the file exists and the schema is valid before declaring
  //    startup success.
  if (!existsSync(VAULT_PATH)) {
    throw new Error('initVault: vault file missing after initialization.');
  }
  const verifiedVault = decryptVault(readStoredVaultEnvelope(), password);
  if (!verifiedVault || verifiedVault.schemaVersion !== VAULT_SCHEMA_VERSION || !verifiedVault.secrets || typeof verifiedVault.secrets !== 'object') {
    throw new Error('initVault: vault schema verification failed after initialization.');
  }

  // 7. Keychain and vault.json now provably agree. Prime the cache,
  //    write the keycheck verifier, bump the cache-gen counter.
  setCachedMasterPassword(password);
  clearVaultLockState();
  writeVaultKeycheck(password);
  bumpCacheGen();

  // #2182 — auto-manage the pin: a vault is pinned the moment it exists, so a
  // rational user is never asked to make the pin a decision. This changes only
  // WHEN the pin is established (now: at vault creation). The pin's detection /
  // lock / write-block behavior (#2156) is byte-unchanged — writePin itself is
  // untouched. A pin-write failure leaves a created, consistent vault, so it is
  // logged, never fatal (same posture as setMasterPassword's pin step).
  try {
    writePin(password);
  } catch (err) {
    log(`[vault] initVault: pin write failed (${err.message}); vault created unpinned.`);
  }

    return { ok: true, storedIn };
  } finally {
    initLock.release();
  }
}

/**
 * Ensure the vault exists before any startup-time secret writes run.
 * Uses a cross-process init lock plus an in-process singleton to avoid
 * duplicate initialization work. Never overwrites an existing vault.
 * Returns a state object and never throws for expected startup failures.
 */
export async function ensureVaultReadyForWrites(reason = 'startup') {
  if (_vaultInitResult?.ok && existsSync(VAULT_PATH)) return _vaultInitResult;
  if (_vaultInitSingleton) return _vaultInitSingleton;

  _vaultInitSingleton = (async () => {
    ensureOrbitDir();
    const verifyExistingVault = async () => {
      try {
        // A vault file can exist before the async keychain primer has populated
        // the sync cache. Fetch and verify its key here so the shared init
        // singleton resolves only after secret reads are actually safe.
        let password = getMasterPassword();
        if (!password) password = await getVaultMasterPassword();
        if (!password) {
          return { ok: false, vaultUnavailable: true, reason: 'vault master password unavailable' };
        }
        setCachedMasterPassword(password);
        const verified = await loadVaultAsync();
        if (!verified || verified.schemaVersion !== VAULT_SCHEMA_VERSION || !verified.secrets || typeof verified.secrets !== 'object') {
          return { ok: false, vaultUnavailable: true, reason: 'vault schema verification failed' };
        }
        return { ok: true, alreadyInitialized: true, vaultUnavailable: false };
      } catch (err) {
        return { ok: false, vaultUnavailable: true, reason: err.message, errorCode: err.code || null };
      }
    };
    if (existsSync(VAULT_PATH)) {
      const result = await verifyExistingVault();
      _vaultInitResult = result;
      return result;
    }

    try {
      if (existsSync(VAULT_PATH)) {
        const result = await verifyExistingVault();
        _vaultInitResult = result;
        return result;
      }

      try {
        const password = getMasterPassword();
        if (password) {
          await createEmptyVaultFileWithPassword(password, reason);
          const result = { ok: true, alreadyInitialized: false, created: true, vaultUnavailable: false };
          _vaultInitResult = result;
          return result;
        }
      } catch {
        // No usable existing key; fall through to first-run initialization.
      }

      try {
        const password = await getVaultMasterPassword();
        if (password) {
          setCachedMasterPassword(password);
          await createEmptyVaultFileWithPassword(password, reason);
          const result = { ok: true, alreadyInitialized: false, created: true, vaultUnavailable: false };
          _vaultInitResult = result;
          return result;
        }
      } catch {
        // Keychain unavailable or empty; fall through to first-run initialization.
      }

      const { randomBytes } = await import('node:crypto');
      try {
        await initVault(randomBytes(32).toString('hex'));
        log(`[vault] Created vault.json (fresh install: ${reason})`);
      } catch (err) {
        const result = { ok: false, vaultUnavailable: true, reason: err.message, errorCode: err.code || null };
        _vaultInitResult = result;
        if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') {
          log(`[vault] startup init unavailable: ${err.message}`);
          return result;
        }
        throw err;
      }

      if (!existsSync(VAULT_PATH)) {
        const result = { ok: false, vaultUnavailable: true, reason: 'vault file was not created' };
        _vaultInitResult = result;
        log('[vault] startup init unavailable: vault file was not created');
        return result;
      }

      const verified = await loadVaultAsync();
      if (!verified || verified.schemaVersion !== VAULT_SCHEMA_VERSION || !verified.secrets || typeof verified.secrets !== 'object') {
        const result = { ok: false, vaultUnavailable: true, reason: 'vault schema verification failed' };
        _vaultInitResult = result;
        log('[vault] startup init unavailable: vault schema verification failed');
        return result;
      }

      const result = { ok: true, alreadyInitialized: false, created: true, vaultUnavailable: false };
      _vaultInitResult = result;
      return result;
    } catch (err) {
      const result = { ok: false, vaultUnavailable: true, reason: err.message, errorCode: err.code || null };
      _vaultInitResult = result;
      log(`[vault] startup init unavailable: ${err.message}`);
      return result;
    }
  })().finally(() => {
    _vaultInitSingleton = null;
  });

  return _vaultInitSingleton;
}

export async function ensureVaultExists(reason = 'vault operation') {
  return await ensureVaultReadyForWrites(reason);
}

/**
 * Wait for the same singleton that backs vault routes to finish creating and
 * decrypting the vault. Startup consumers use this instead of probing with a
 * secret read, which would otherwise race keychain priming.
 *
 * The timeout is intentionally local to the caller: initialization may still
 * finish later, but a stalled vault never holds the rest of startup hostage.
 */
export async function awaitVaultReady({ reason = 'startup consumer', timeoutMs = 60_000 } = {}) {
  const ready = ensureVaultExists(reason).then(async (result) => {
    if (!result?.ok) return result;
    try {
      // ensureVaultReadyForWrites can find an existing file before its master
      // password is primed. A real read is the readiness signal consumers need.
      await loadVaultAsync();
      return { ...result, ready: true };
    } catch (err) {
      return { ok: false, vaultUnavailable: true, reason: err.message, errorCode: err.code || null };
    }
  }).catch((err) => ({ ok: false, vaultUnavailable: true, reason: err.message, errorCode: err.code || null }));

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return ready;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({
      ok: false,
      vaultUnavailable: true,
      timedOut: true,
      reason: `vault readiness timed out after ${timeoutMs}ms`,
    }), timeoutMs);
    timer.unref?.();
  });
  const result = await Promise.race([ready, timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

/**
 * Decrypt and return the full vault object.
 * Throws if vault isn't initialized or decryption fails.
 */
// In-memory decrypted-vault cache. loadVault() runs a synchronous scrypt key
// derivation on every call, and getSecret() (87 call sites) hits it constantly
// — decrypting the whole vault on every secret read pegged the event loop.
// The cache is keyed on the vault file's mtime + size + master password, so any
// write — this process via saveVault(), an external process, or a re-key —
// invalidates it automatically. loadVault() returns a structuredClone so callers
// that mutate the result (getSecret, setSecret, …) cannot corrupt the cache.
/** Clear decrypted vault data that is valid only for this process lifetime. */
export function clearVaultRuntimeCache() {
  _vaultCache = null; _vaultRevision++;
}

/** True when this process already holds decrypted vault data (#8509). peekSecret() is only authoritative then. */
export function hasWarmVaultCache() {
  return Boolean(_vaultCache?.data?.secrets);
}

export function loadVault() {
  ensureOrbitDir();
  let password;
  try {
    password = getMasterPassword();
  } catch (error) {
    // A missing envelope can also trip the key/pin gate. Structural damage is
    // the more actionable diagnosis and must win over a generic key mismatch.
    readStoredVaultEnvelope();
    throw error;
  }
  if (!password) {
    readStoredVaultEnvelope();
    throw new Error('Vault not initialized. Run `orbit vault init` first.');
  }
  if (!existsSync(VAULT_PATH)) {
    // Async bootstrap owns creation and permission hardening. A synchronous
    // reader cannot expose a newly initialized result before that finishes.
    throw new Error('Vault file not found. Run `orbit vault init` first.');
  }

  let st = null;
  try { st = statSync(VAULT_PATH); } catch { /* fall through to a fresh read */ }
  if (_vaultCache && st &&
      _vaultCache.mtimeMs === st.mtimeMs &&
      _vaultCache.size === st.size &&
      _vaultCache.password === password) {
    return structuredClone(_vaultCache.data);
  }

  const stored = readStoredVaultEnvelope();

  let data;
  try {
    data = decryptVault(stored, password);
  } catch {
    throw new Error('Failed to decrypt vault. The vault-key file may be corrupted.');
  }
  const normalized = normalizeVaultData(data);
  data = normalized.data;
  // Reads normalize in memory. Only the async path persists a migration, after
  // securing its temporary file; this path never launches a child process.

  if (st) _vaultCache = { mtimeMs: st.mtimeMs, size: st.size, password, data, normalizationPending: normalized.changed };
  _vaultRevision++; // a fresh decrypt: new contents, an unlock, or another process's write
  return structuredClone(data);
}

/**
 * Async twin of loadVault(). Identical cache semantics (mtime + size +
 * password keyed), but a cache-miss decrypt runs its scrypt key derivation
 * on libuv's threadpool via decryptVaultAsync instead of scryptSync on the
 * main thread. Request paths that can await (deploy.js's cold-cache token
 * fallback, getSecretAsync below) use this so a cold vault never blocks
 * the event loop. Unlike the synchronous reader it can create the file or
 * persist a schema migration, awaiting permission hardening before publication.
 *
 * A read served from the in-memory cache takes no create lock. The lock is
 * only for creating the file, persisting a migration, or decrypting cold.
 */
function readCachedVaultData() {
  if (!_vaultCache || _vaultCache.normalizationPending) return null;
  let password;
  try { password = getMasterPassword(); } catch { return null; }
  if (!password) return null;
  let st = null;
  try { st = statSync(VAULT_PATH); } catch { return null; }
  if (!st
      || _vaultCache.mtimeMs !== st.mtimeMs
      || _vaultCache.size !== st.size
      || _vaultCache.password !== password) return null;
  return structuredClone(_vaultCache.data);
}

export async function loadVaultAsync({ lockHeld = false } = {}) {
  const cached = readCachedVaultData();
  if (cached) return cached;

  const lock = lockHeld ? null : await acquireVaultSecretCreateLock();
  try {
    const cachedAfterLock = readCachedVaultData();
    if (cachedAfterLock) return cachedAfterLock;
    await ensureVaultFileForOperation('read');
    let password;
    try {
      password = getMasterPassword();
    } catch (error) {
      readStoredVaultEnvelope();
      throw error;
    }
    if (!password) {
      readStoredVaultEnvelope();
      throw new Error('Vault not initialized. Run `orbit vault init` first.');
    }
    if (!existsSync(VAULT_PATH)) {
      throw new Error('Vault file not found. Run `orbit vault init` first.');
    }

    let st = null;
    try { st = statSync(VAULT_PATH); } catch { /* fall through to a fresh read */ }
    if (_vaultCache && st &&
        !_vaultCache.normalizationPending &&
        _vaultCache.mtimeMs === st.mtimeMs &&
        _vaultCache.size === st.size &&
        _vaultCache.password === password) {
      return structuredClone(_vaultCache.data);
    }

    const stored = readStoredVaultEnvelope();

    let data;
    try {
      data = await decryptVaultAsync(stored, password);
    } catch {
      throw new Error('Failed to decrypt vault. The vault-key file may be corrupted.');
    }
    const normalized = normalizeVaultData(data);
    data = normalized.data;
    if (normalized.changed) {
      await writeEncryptedVaultFile(data, password);
      try { st = statSync(VAULT_PATH); } catch { /* cache without stat below */ }
    }

    if (st) _vaultCache = { mtimeMs: st.mtimeMs, size: st.size, password, data };
    return structuredClone(data);
  } finally { lock?.release(); }
}

/**
 * Encrypt and persist the vault object to disk.
 * Re-generates a fresh salt and IV on every write.
 */
export async function saveVault(data, { lockHeld = false } = {}) {
  const lock = lockHeld ? null : await acquireVaultSecretCreateLock();
  try {
    await ensureVaultFileForOperation('write');
    // Explicit write gate (Part 1): refuse every encrypt path while the
    // vault is locked. getMasterPassword() asserts this too, but stating
    // it here makes the invariant unmissable — a non-decrypting password
    // must never reach encryptVault().
    assertVaultWritable();
    const password = getMasterPassword();
    if (!password) throw new Error('Vault not initialized.');
    ensureOrbitDir();
    // Cover direct saveVault callers as well as setSecret/disableSecret. Access
    // bookkeeping does not make a key newer; semantic entry changes do.
    for (const [id, entry] of Object.entries(data.secrets || {})) {
      const previous = _vaultCache?.data?.secrets?.[id];
      const changed = !previous || ['key', 'label', 'disabled', 'project_id'].some(field => previous[field] !== entry[field]);
      entry.updatedAt = changed ? new Date().toISOString() : entry.updatedAt || entry.createdAt || new Date().toISOString();
    }
    await writeEncryptedVaultFile(data, password);
    // Refresh the loadVault() cache so the next read doesn't re-decrypt.
    try {
      const st = statSync(VAULT_PATH);
      _vaultCache = { mtimeMs: st.mtimeMs, size: st.size, password, data: structuredClone(data) };
    } catch {
      _vaultCache = null; _vaultRevision++; // stat failed — force a fresh decrypt next time
    }
    scheduleVaultBackup(orbitDir).catch(e => log('[vault-backup] ' + e.message));
  } finally { lock?.release(); }
}

/**
 * Cheap identity of the on-disk vault (mtime + size, the same pair the
 * loadVault() cache validates against). Lets callers memoize facts derived
 * from vault contents without decrypting per request. Null when absent.
 */
export function vaultFileStamp() {
  try {
    const st = statSync(VAULT_PATH);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * Return a complete decrypted server-side record without touching lastAccessed.
 * This is intentionally not exposed through any HTTP vault response.
 */
export function getSecretRecord(service, projectSlug = null) {
  const vault = loadVault();
  const projectId = normalizeProjectId(projectSlug);
  const serviceNames = resolveSecretNames(service);
  const candidates = [];
  for (const serviceName of serviceNames) {
    if (projectId) candidates.push(scopedSecretKey(serviceName, projectId));
    candidates.push(scopedSecretKey(serviceName, null));
  }
  const entryKey = candidates.find(key => vault.secrets[key] && !vault.secrets[key].disabled);
  return entryKey ? structuredClone(vault.secrets[entryKey]) : null;
}

// Exact scope, including disabled entries; server-only for guarded merging.
export function getVaultMergeRecord(service, scope = null) {
  const entry = loadVault().secrets[scopedSecretKey(String(service).toLowerCase(), normalizeProjectId(scope))];
  return entry ? structuredClone(entry) : null;
}

/**
 * Create a global secret exactly once under a cross-process file lock.
 * The factory is invoked only after a second read confirms the record is absent.
 * Persistence uses a secured temporary file followed by an atomic rename, and
 * the persisted record is re-read before returning.
 */
export async function getOrCreateSecretRecord(service, createRecord, { label = service } = {}) {
  const slug = normalizeVaultServiceName(service);
  if (!slug) throw new Error('A vault service name is required.');
  if (typeof createRecord !== 'function') throw new Error('A secret record factory is required.');

  await loadVaultAsync();
  const initial = getSecretRecord(slug);
  if (initial) return { created: false, record: initial };

  const lock = await acquireVaultSecretCreateLock();
  try {
    const vault = await loadVaultAsync({ lockHeld: true });
    const secretKey = scopedSecretKey(slug, null);
    const existing = vault.secrets[secretKey];
    if (existing && !existing.disabled) {
      return { created: false, record: structuredClone(existing) };
    }
    if (existing?.disabled) {
      throw new Error(`Vault service '${slug}' is disabled.`);
    }

    const created = createRecord();
    if (created && typeof created.then === 'function') {
      throw new Error('Secret record factory must be synchronous.');
    }
    if (!created || typeof created.key !== 'string' || !created.key.trim()) {
      throw new Error('Secret record factory returned an invalid key.');
    }
    const metadata = created.metadata && typeof created.metadata === 'object' ? created.metadata : {};
    const safeMetadata = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (['service', 'key', 'label', 'project_id', 'projects', 'disabled', 'lastAccessed'].includes(key)) continue;
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) safeMetadata[key] = value;
    }
    const createdAt = typeof safeMetadata.createdAt === 'string' && safeMetadata.createdAt
      ? safeMetadata.createdAt
      : new Date().toISOString();

    vault.secrets[secretKey] = {
      ...safeMetadata,
      service: slug,
      key: created.key,
      label: normalizeVaultLabel(created.label, normalizeVaultLabel(label, slug)),
      project_id: null,
      projects: [],
      disabled: false,
      createdAt,
      updatedAt: new Date().toISOString(),
      lastAccessed: null,
    };
    await saveVault(vault, { lockHeld: true });

    const persisted = getSecretRecord(slug);
    if (!persisted) throw new Error(`Vault service '${slug}' was not readable after persistence.`);
    return { created: true, record: persisted };
  } finally {
    lock.release();
  }
}

/**
 * Return true if a vault entry is accessible in the given project context.
 * Empty projects array = global (available everywhere).
 */
export function isKeyAvailableForProject(entry, projectSlug) {
  const projectId = normalizeProjectId(entry?.project_id);
  if (projectId === null) return true; // global
  return normalizeProjectId(projectSlug) === projectId;
}

/**
 * Return true for Orbit-managed system secrets that should stay hidden in the UI.
 */
export { MACHINE_SPECIFIC_VAULT_SERVICES, isMachineSpecificVaultService } from './vault-transfer-policy.js';

export function isSystemVaultService(service) {
  const slug = normalizeVaultServiceName(service);
  return (
    slug === 'oauth-jwt-secret' ||
    slug === 'tunnel-secret' ||
    slug === 'web-push-vapid' ||
    slug === 'orbit-mobile-upload-token' ||
    slug === 'sivants-api-key' ||
    slug === 'sivants-node-id' ||
    slug === 'sivants-node-label' ||
    slug === 'sivants-node-key-provisioned-for' ||
    slug === 'sivants-node-provisioning-error' ||
    slug === 'sivants-tunnel-secret' ||
    slug.startsWith('bridge-token-') ||
    slug.startsWith('github-webhook-secret-') ||
    slug.startsWith('sivants-system-')
  );
}

export function normalizeVaultServiceName(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function resolveSecretNames(service) {
  const norm = normalizeVaultServiceName(service);
  const canonical = getCanonicalProviderName(service);
  if (canonical) return getProviderKeyAliases(canonical);
  const list = new Set([service]);
  if (norm) list.add(norm);
  if (typeof service === 'string') {
    if (service.includes(':')) list.add(service.replace(/:/g, '.'));
    if (service.includes('.')) list.add(service.replace(/\./g, ':'));
    if (service.includes(':')) list.add(service.replace(/:/g, '_'));
    if (service.includes('.')) list.add(service.replace(/\./g, '_'));
    if (service.toLowerCase() !== service) list.add(service.toLowerCase());
  }
  const under = norm.replace(/-/g, '_');
  if (under) list.add(under);
  return [...list];
}

/**
 * Return the key value for a service, updating lastAccessed.
 * Returns null if the service doesn't exist or is scoped to other projects.
 * Pass projectSlug to enforce project-scoped access (null = no restriction).
 */
/**
 * True when any of `services` has an enabled, global key in the vault. Reads
 * presence only: unlike getSecret() it never returns the value or stamps
 * lastAccessed.
 */
export function hasStoredSecret(services) {
  const vault = loadVault();
  for (const service of services || []) {
    for (const name of resolveSecretNames(service)) {
      const entry = vault.secrets?.[scopedSecretKey(name, null)];
      if (entry && !entry.disabled) return true;
    }
  }
  return false;
}

export function getSecret(service, projectSlug = null) {
  const vault = loadVault();
  const projectId = normalizeProjectId(projectSlug);
  const serviceNames = resolveSecretNames(service);
  const candidates = [];
  for (const sName of serviceNames) {
    if (projectId) {
      candidates.push(scopedSecretKey(sName, projectId));
    }
    candidates.push(scopedSecretKey(sName, null));
  }
  const entryKey = candidates.find(key => vault.secrets[key] && !vault.secrets[key].disabled);
  const entry = entryKey ? vault.secrets[entryKey] : null;
  if (!entry) return null;
  // lastAccessed is access telemetry and must NEVER block a read. The previous
  // per-secret throttle still called saveVault() per secret, so one request
  // reading N stale secrets fired N scryptSync derivations + N full-vault
  // writes — 15-17s event-loop blocks on /credits and /vault, which the health
  // watchdog answered with SIGKILL, producing a restart loop (2026-08-08).
  // Update in memory and coalesce persistence into a single debounced flush.
  const now = Date.now();
  const prevAccessed = entry.lastAccessed ? Date.parse(entry.lastAccessed) : 0;
  if (!prevAccessed || Number.isNaN(prevAccessed) ||
      (now - prevAccessed) >= LAST_ACCESSED_PERSIST_INTERVAL_MS) {
    entry.lastAccessed = new Date(now).toISOString();
    _scheduleLastAccessedFlush(vault);
  }
  return entry.key;
}

/**
 * Async twin of getSecret(). Same lookup + lastAccessed-coalescing
 * semantics, but goes through loadVaultAsync() so a cold-cache read
 * derives its key off the event loop. Prefer this over getSecret() in any
 * request handler that can await and may run on a cold vault (e.g.
 * deploy.js's health-check token resolution).
 */
// An explicitly selected entry must never use aliases or global scope fallback.
export async function getSecretByIdAsync(id, projectSlug = null) {
  const vault = await loadVaultAsync();
  const entry = vault.secrets[id];
  if (!entry || entry.disabled || normalizeProjectId(entry.project_id) !== normalizeProjectId(projectSlug) ||
      !isKeyAvailableForProject(entry, projectSlug)) return null;
  const now = Date.now(), prevAccessed = entry.lastAccessed ? Date.parse(entry.lastAccessed) : 0;
  if (!prevAccessed || Number.isNaN(prevAccessed) || (now - prevAccessed) >= LAST_ACCESSED_PERSIST_INTERVAL_MS) {
    entry.lastAccessed = new Date(now).toISOString();
    _scheduleLastAccessedFlush(vault);
  }
  return entry.key;
}

export async function getSecretAsync(service, projectSlug = null) {
  const vault = await loadVaultAsync();
  const projectId = normalizeProjectId(projectSlug);
  const serviceNames = resolveSecretNames(service);
  const candidates = [];
  for (const sName of serviceNames) {
    if (projectId) {
      candidates.push(scopedSecretKey(sName, projectId));
    }
    candidates.push(scopedSecretKey(sName, null));
  }
  const entryKey = candidates.find(key => vault.secrets[key] && !vault.secrets[key].disabled);
  const entry = entryKey ? vault.secrets[entryKey] : null;
  if (!entry) return null;
  const now = Date.now();
  const prevAccessed = entry.lastAccessed ? Date.parse(entry.lastAccessed) : 0;
  if (!prevAccessed || Number.isNaN(prevAccessed) ||
      (now - prevAccessed) >= LAST_ACCESSED_PERSIST_INTERVAL_MS) {
    entry.lastAccessed = new Date(now).toISOString();
    _scheduleLastAccessedFlush(vault);
  }
  return entry.key;
}

/**
 * Return a secret only when the decrypted vault is already resident in memory.
 * This deliberately performs no stat/read/decrypt/lastAccessed persistence and
 * is therefore safe for polling request handlers. A null result means either
 * "missing" or "not warmed"; callers that require an authoritative read must
 * use getSecret outside the request hot path.
 */
// #8057 — the already-decrypted vault, or null when it is cold. Never decrypts
// or clones, so hot paths (deploy log redaction during health polling) can use
// it. Callers must treat the result as read-only.
export function peekVaultData() {
  return _vaultCache?.data || null;
}

export function peekSecret(service, projectSlug = null) {
  const vault = _vaultCache?.data;
  if (!vault?.secrets) return null;
  const projectId = normalizeProjectId(projectSlug);
  const serviceNames = resolveSecretNames(service);
  const candidates = [];
  for (const serviceName of serviceNames) {
    if (projectId) candidates.push(scopedSecretKey(serviceName, projectId));
    candidates.push(scopedSecretKey(serviceName, null));
  }
  const entryKey = candidates.find(key => vault.secrets[key] && !vault.secrets[key].disabled);
  return entryKey ? vault.secrets[entryKey].key : null;
}

/**
 * Return structured status for a secret lookup: ok, disabled, wrong_project_scope, not_found.
 */
export function getSecretStatus(service, projectSlug = null) {
  const value = getSecret(service, projectSlug);
  if (value !== null) return { status: 'ok', value };

  const vault = loadVault();
  const projectId = normalizeProjectId(projectSlug);
  const serviceNames = resolveSecretNames(service);
  const candidates = [];
  for (const sName of serviceNames) {
    if (projectId) {
      candidates.push(scopedSecretKey(sName, projectId));
    }
    candidates.push(scopedSecretKey(sName, null));
  }
  const scopedEntries = candidates.map(key => vault.secrets[key]).filter(Boolean);
  if (scopedEntries.some(entry => entry.disabled)) return { status: 'disabled' };

  const resolvedNorms = new Set(serviceNames.map(normalizeVaultServiceName));
  const secretsList = Object.values(vault.secrets || {});

  const requestedScopeExists = secretsList.some(entry => {
    if (!resolvedNorms.has(normalizeVaultServiceName(entry?.service))) return false;
    const entryProj = normalizeProjectId(entry?.project_id);
    return entryProj === projectId || entryProj === null;
  });

  if (!requestedScopeExists) {
    const differentScopeExists = secretsList.some(entry => {
      if (!resolvedNorms.has(normalizeVaultServiceName(entry?.service))) return false;
      const entryProj = normalizeProjectId(entry?.project_id);
      return entryProj !== null && entryProj !== projectId;
    });
    if (differentScopeExists) return { status: 'wrong_project_scope' };
  }

  return { status: 'not_found' };
}

/**
 * Add or update a secret.
 */
export async function setSecret(service, key, label, scope = null, options = {}) {
  const lock = await acquireVaultSecretCreateLock();
  try {
    const vault    = await loadVaultAsync({ lockHeld: true });
    const slug     = String(service || '').toLowerCase();
    const projectId = Array.isArray(scope)
      ? (scope.length === 1 ? normalizeProjectId(scope[0]) : null)
      : normalizeProjectId(scope && typeof scope === 'object' && Object.prototype.hasOwnProperty.call(scope, 'project_id') ? scope.project_id : scope);
    const secretKey = scopedSecretKey(slug, projectId);
    const existing = vault.secrets[secretKey] || {};
    updateVaultSessionReason(vault, { service: slug, projectId, token: key });
    const existingLabel = normalizeVaultLabel(existing.label, service);

    vault.secrets[secretKey] = {
      service:      slug,
      key,
      label:        label !== undefined ? normalizeVaultLabel(label, existingLabel) : existingLabel,
      project_id:   projectId,
      projects:     projectId ? [projectId] : [],
      disabled:     typeof options.disabled === 'boolean' ? options.disabled : existing.disabled || false,
      createdAt:    existing.createdAt || new Date().toISOString(),
      updatedAt:    new Date().toISOString(),
      lastAccessed: existing.lastAccessed || null,
    };

    await saveVault(vault, { lockHeld: true });
    return { ok: true };
  } finally { lock.release(); }
}

/**
 * Enable or disable a secret without deleting it.
 * Disabled secrets are excluded from getSecret lookups.
 */
export async function disableSecret(service, disabled, projectId = null) {
  const lock = await acquireVaultSecretCreateLock();
  try {
    const vault = await loadVaultAsync({ lockHeld: true });
    const slug  = String(service || '').toLowerCase();
    const secretKey = scopedSecretKey(slug, projectId);
    if (!vault.secrets[secretKey]) {
      return { ok: false, error: `Service '${service}' not found in vault.` };
    }
    vault.secrets[secretKey].disabled = !!disabled;
    vault.secrets[secretKey].updatedAt = new Date().toISOString();
    await saveVault(vault, { lockHeld: true });
    return { ok: true };
  } finally { lock.release(); }
}

/**
 * Remove a secret by service name.
 */
export async function deleteSecret(service, projectId = null, sessionReason = null) {
  const lock = await acquireVaultSecretCreateLock();
  try {
    const vault = await loadVaultAsync({ lockHeld: true });
    const slug  = String(service || '').toLowerCase();
    const secretKey = scopedSecretKey(slug, projectId);
    if (vault.secrets[secretKey] || sessionReason) {
      updateVaultSessionReason(vault, { service: slug, projectId, token: vault.secrets[secretKey]?.key, removed: true, reason: sessionReason });
    }
    if (!vault.secrets[secretKey]) {
      if (slug === 'sivants-jwt' && !projectId && sessionReason) await saveVault(vault, { lockHeld: true });
      return { ok: false, error: `Service '${service}' not found in vault.` };
    }
    delete vault.secrets[secretKey];
    await saveVault(vault, { lockHeld: true });
    return { ok: true };
  } finally { lock.release(); }
}

/**
 * Return all service metadata without key values.
 * Safe to display in logs or to an LLM.
 * Returns [] if vault is not initialized.
 * Strict metadata consumers distinguish an unreadable Vault from an empty one.
 */
export function listSecrets({strict = false} = {}) {
  try {
    const vault = loadVault();
    return Object.entries(vault.secrets).map(([id, entry]) => {
      const service = entry.service || id.split('::project::')[0];
      const projectId = normalizeProjectId(entry.project_id);
      return {
      id,
      service,
      label:        normalizeVaultLabel(entry.label, service),
      project_id:   projectId,
      projects:     projectId ? [projectId] : [],
      disabled:     entry.disabled     || false,
      createdAt:    entry.createdAt    || null,
      updatedAt:    entry.updatedAt || entry.createdAt || null,
      lastAccessed: entry.lastAccessed || null,
      system:       isSystemVaultService(service),
      machineSpecific: isMachineSpecificVaultService(service),
    };
    });
  } catch (error) {
    if(strict)throw error;
    return [];
  }
}

// ---------------------------------------------------------------------------
// Atomic re-key + pin (audit-vault-key-drift.md)
// ---------------------------------------------------------------------------

/**
 * Atomically change the vault master password. This is the ONLY function
 * permitted to change the master password of an existing vault.
 *
 * Order (must not half-complete):
 *   (a) read the vault with the CURRENT password — abort if it fails
 *   (b) encrypt under the NEW password into a temp file (same volume)
 *   (c) independently decrypt-verify the temp file under newPassword
 *   (d) write the keychain (capturing the old value for rollback)
 *   (e) read the keychain back, assert it equals newPassword
 *   (f) ONLY NOW atomically rename temp → vault.json
 *   (g) write the keycheck verifier
 *   (h) prime the cache + bump the cache-gen counter
 *
 * If any step before (f) fails, the live vault.json is untouched and the
 * keychain is rolled back to its old value when needed — the invariant
 * "the keychain decrypts vault.json" is never broken at any interruption
 * point.
 *
 * @param {string} newPassword
 * @param {{ repin?: boolean, currentPassword?: string }} [opts]
 *   repin           — bypass the pin gate (confirmed UI/CLI action only)
 *   currentPassword — explicit current password for a recovery re-key
 *                     when the in-memory key path is locked/unavailable
 */
export async function rekeyVault(newPassword, opts = {}) {
  if (!newPassword || typeof newPassword !== 'string' || newPassword.trim() === '') {
    throw new Error('rekeyVault: the new master password must be a non-empty string.');
  }
  const lock = await acquireVaultSecretCreateLock();
  try {
    const { repin = false, currentPassword = null } = opts;

    // Pin gate (Part 4): refuse a key change that diverges from the pinned
    // key unless this is a confirmed re-pin / set-password action.
    if (pinExists() && !repin && verifyPin(newPassword) === 'mismatch') {
      throw new Error(
        'rekeyVault: refusing to change the master password — a pinned key exists ' +
        'and the new password does not match it. Use "Set a master password" or ' +
        '"Re-pin" from Settings/CLI to change a pinned vault.',
      );
    }

    // (a) Read the vault with the CURRENT password — proves it is readable.
    let data;
    try {
      if (currentPassword) {
        if (!existsSync(VAULT_PATH)) throw new Error('vault.json not found');
        data = decryptVault(readStoredVaultEnvelope(), currentPassword);
      } else {
        data = loadVault();
      }
    } catch (err) {
      throw new Error(`rekeyVault: cannot read the current vault — aborted (${err.message}).`);
    }

    // (b) Build the complete envelope under the NEW password. The atomic writer
    // creates, fsyncs, and verifies its same-directory temp file at step (f).
    const serializedVault = JSON.stringify(encryptVault(data, newPassword), null, 2);

    // (c) Independently decrypt-verify the temp file under newPassword.
    try {
      const probe = parseVaultEnvelopeText(serializedVault, VAULT_PATH);
      if (!tryDecryptVault(probe, newPassword)) {
        throw new Error('vault envelope failed independent decrypt verification');
      }
    } catch (err) {
      throw new Error(`rekeyVault: ${err.message} — live vault.json untouched.`);
    }

    // (d) Capture the current keychain value for rollback, then write the
    //     new password into the keychain.
    let oldKeychainValue = null;
    try { oldKeychainValue = await getVaultMasterPassword(); } catch { oldKeychainValue = null; }
    try {
      await setVaultMasterPasswordInKeychain(newPassword);
    } catch (err) {
      throw new Error(`rekeyVault: keychain write failed — live vault.json untouched (${err.message}).`);
    }

    // (e) Read the keychain back and assert equality (reuses the migration
    //     readback pattern — vault-key.js migrateVaultKeyToKeychainIfNeeded
    //     steps 5-6). On mismatch OR a later failure, roll the keychain
    //     back so it still decrypts the untouched live vault.json.
    const rollbackKeychain = async () => {
      if (oldKeychainValue) {
        try { await setVaultMasterPasswordInKeychain(oldKeychainValue); } catch { /* best-effort */ }
      }
    };
    let readbackOk = false;
    try { readbackOk = (await getVaultMasterPassword()) === newPassword; } catch { readbackOk = false; }
    if (!readbackOk) {
      await rollbackKeychain();
      throw new Error('rekeyVault: keychain readback did not match — rolled back, live vault.json untouched.');
    }

    // (f) ONLY NOW promote the temp file to vault.json (atomic rename).
    try {
      await writeVaultFileAtomic(VAULT_PATH, serializedVault, { log, restrictFile: restrictVaultFile });
    } catch (err) {
      await rollbackKeychain();
      throw new Error(`rekeyVault: atomic publication failed — keychain rolled back (${err.message}).`);
    }

    // (g) Write the keycheck verifier from the new password (Layer C).
    writeVaultKeycheck(newPassword);

    // (h) Prime the cache + bump the cache-gen counter so every other
    //     process re-primes before its next write.
    setCachedMasterPassword(newPassword);
    bumpCacheGen();
    clearVaultLockState();
    _vaultCache = null; _vaultRevision++; // force a fresh decrypt under the new key on next read
    writeMigrationStatus({ status: 'rekeyed' }); // clears a stale mismatch banner

    return { ok: true };
  } finally { lock.release(); }
}

/**
 * "Set a master password" — one confirmed transaction (Part 4, Model 1):
 * re-key the vault to the chosen password FIRST, then write the pin file
 * LAST. If the re-key succeeds but the pin write fails, the vault is
 * re-keyed and consistent — surface a nudge, never a locked vault.
 */
export async function setMasterPassword(newPassword) {
  await rekeyVault(newPassword, { repin: true });
  try {
    writePin(newPassword);
  } catch {
    return {
      ok: true,
      pinned: false,
      warning: 'Master password changed but not pinned yet — pin it now.',
    };
  }
  return { ok: true, pinned: true };
}

/**
 * Re-pin the vault to whatever key the keychain currently holds. Used to
 * deliberately resolve a pin-mismatch lock ("Re-pin to current key").
 * Requires that the current key actually decrypts vault.json.
 */
export async function repinVaultKey() {
  let current;
  try {
    current = await getVaultMasterPassword();
  } catch (err) {
    throw new Error(`repinVaultKey: cannot read the current vault key (${err.message}).`);
  }
  if (!current) throw new Error('repinVaultKey: no vault key found to pin.');
  if (existsSync(VAULT_PATH)) {
    const stored = readStoredVaultEnvelope();
    if (!tryDecryptVault(stored, current)) {
      throw new Error(
        'repinVaultKey: the current keychain key does not decrypt vault.json — ' +
        'refusing to pin a key that cannot open the vault.',
      );
    }
  }
  writePin(current);
  setCachedMasterPassword(current);
  clearVaultLockState();
  writeVaultKeycheck(current);
  writeMigrationStatus({ status: 'rekeyed' });
  return { ok: true, pinned: true };
}

/**
 * Remove the pin file. Destructive — drops the safety anchor. Callers
 * must require explicit, typed user confirmation.
 */
export function unpinVaultKey() {
  return { ok: removePin() };
}

/**
 * Vault key health snapshot for the Settings → Vault UI and CLI.
 */
export function getVaultKeyStatus() {
  const lock = getVaultLockState();
  const pin = readPin();
  return {
    initialized: isVaultInitialized(),
    locked: isVaultLocked(),
    lockState: lock, // { code, message, since } | null
    pinned: pinExists(),
    pinnedAt: pin ? pin.pinnedAt : null,
    keychainAvailable: getKeychainAvailability().available,
  };
}

// Nonsecret startup guidance, read via the same asynchronous vault cache.
export async function getSessionSignInReason() {
  try { return normalizeSessionReason((await loadVaultAsync()).sessionSignInReason); }
  catch { return 'missing-token'; }
}
