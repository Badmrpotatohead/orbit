// ============================================================
// Orbit — Vault Master Password Storage Abstraction
// ============================================================
// Stores the vault master password in the OS-protected secret
// store via `keytar` (Windows Credential Manager / macOS Keychain
// / Linux libsecret). The previous implementation kept the password
// in a plaintext file at the legacy vault-key file, which closed CRIT-001
// from context/audits/audit-orbit-security-pre-beta.md.
//
// This module is the ONLY place in src/ that may readFileSync the
// legacy vault-key file. All other vault.js code paths
// retrieve the password through `getCachedMasterPassword()` once
// `primeMasterPasswordCache()` has run, or through
// `getVaultMasterPasswordFileLegacy()` as the explicit fallback.
//
// Migration is one-shot, idempotent, and safe to re-run on every
// startup. It is a hard requirement that no failure path can leave
// the user with a vault encrypted under a key that exists in
// neither the OS keychain nor the on-disk file.
//
// Stable contract — DO NOT CHANGE the default account without a migration:
//   service: 'com.sivants.orbit'
//   default account: 'vault-master-password'
//
// The (service, account) pair is the unique identifier for the
// entry in the OS secret store. The default account remains exactly
// unchanged so existing installs continue to find their stored password.
// Explicit config directories keep their key in *that directory*, rather than
// minting a permanent OS credential. This is intentional: test, run-worktree,
// and sandbox directories are disposable, while OS credentials survive them.

import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  renameSync,
  fsyncSync,
  openSync,
  closeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  vaultKeyPath,
  orbitDir,
  vaultPath,
  vaultKeycheckPath,
  vaultCacheGenPath,
} from './paths.js';
import { tryDecryptVault, scryptVerifier } from './vault-cipher.js';
import { verifyPin, pinExists } from './vault-pin.js';
import { getOrbitRuntimeMode, WSL_NODE_MODE } from './runtime-mode.js';
import { getSecureStore, SecureStoreError } from './secure-store.js';

// ── Stable identifier contract ───────────────────────────────
export const KEYCHAIN_SERVICE = 'com.sivants.orbit';
const LEGACY_KEYCHAIN_ACCOUNT = 'vault-master-password';
const hasExplicitConfigDir = Object.hasOwn(process.env, 'ORBIT_CONFIG_DIR');
const scopedConfigDirHash = hasExplicitConfigDir
  ? createHash('sha256').update(resolve(orbitDir)).digest('hex').slice(0, 12)
  : null;
const LEGACY_SCOPED_KEYCHAIN_ACCOUNT = scopedConfigDirHash
  ? `${LEGACY_KEYCHAIN_ACCOUNT}:${scopedConfigDirHash}` : null;
export const KEYCHAIN_ACCOUNT = LEGACY_KEYCHAIN_ACCOUNT;
export const USES_SCOPED_VAULT_KEY_FILE = hasExplicitConfigDir;

export function usesFileBackedScopedVaultKey(explicitConfigDir = hasExplicitConfigDir) {
  return Boolean(explicitConfigDir);
}

function readScopedVaultKeyFile() {
  if (!existsSync(vaultKeyPath)) return null;
  try { return readFileSync(vaultKeyPath, 'utf8').trim() || null; } catch { return null; }
}

function writeScopedVaultKeyFile(password) {
  const temporary = `${vaultKeyPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(temporary, password, { encoding: 'utf8', mode: 0o600 });
  try {
    const fd = openSync(temporary, 'r');
    try { try { fsyncSync(fd); } catch { /* Windows may reject fsync for this handle */ } } finally { closeSync(fd); }
    renameSync(temporary, vaultKeyPath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* preserve the existing key file */ }
    throw error;
  }
  const verified = readScopedVaultKeyFile();
  if (verified !== password) throw new Error('Scoped vault key file readback verification failed.');
}

async function migrateLegacyScopedKeychainCredential(k) {
  if (!USES_SCOPED_VAULT_KEY_FILE || !LEGACY_SCOPED_KEYCHAIN_ACCOUNT || !k) return null;
  const legacy = await k.getPassword(KEYCHAIN_SERVICE, LEGACY_SCOPED_KEYCHAIN_ACCOUNT);
  if (!legacy) return null;
  // Write + readback before deleting: there is always at least one surviving copy.
  writeScopedVaultKeyFile(legacy);
  try { await k.deletePassword(KEYCHAIN_SERVICE, LEGACY_SCOPED_KEYCHAIN_ACCOUNT); } catch { /* cleanup is best-effort */ }
  return legacy;
}

function wslNodeMode() {
  return getOrbitRuntimeMode().kind === WSL_NODE_MODE;
}

function migrationRequiredError() {
  const error = new SecureStoreError(
    'credentials_locked',
    'A legacy plaintext vault key exists. WSL-node startup requires an explicit secure migration before operations can run.',
  );
  error.migrationRequired = true;
  return error;
}

function assertNoWslPlaintextKey() {
  if (wslNodeMode() && existsSync(vaultKeyPath)) throw migrationRequiredError();
}

let _wslPrimeState = 'not-started';
let _wslPrimeError = null;

export function getWslSecureStorePrimeState() {
  return { state: _wslPrimeState, errorCode: _wslPrimeError?.code || null };
}

export function assertWslSecureStorePrimed() {
  if (!wslNodeMode()) return;
  assertNoWslPlaintextKey();
  if (_wslPrimeState !== 'ready') {
    throw _wslPrimeError || new SecureStoreError(
      'secure_store_unavailable',
      'WSL-node secure storage has not completed startup priming.',
    );
  }
}

// Marker file the dashboard polls to render the migration / fallback
// banner. Lives in the orbit dir alongside other dismissal trackers.
const STATUS_FILE_NAME = 'vault-key-migration-status.json';

const _require = createRequire(import.meta.url);

// ── Lazy keytar loader ───────────────────────────────────────
// keytar is a native module. If its prebuilt binary fails to load
// (corrupt install, ABI mismatch on a custom Electron build, etc.)
// the rest of Orbit must keep working off the file fallback.
let _keytarRef = undefined;
let _keytarLoadError = null;

function loadKeytar() {
  if (_keytarRef !== undefined) return _keytarRef;
  try {
    _keytarRef = _require('keytar');
  } catch (err) {
    _keytarLoadError = err;
    _keytarRef = null;
  }
  return _keytarRef;
}

/**
 * TEST SEAM — inject a fake in-memory keychain backend.
 * Used ONLY by scripts/qa/qa-vault-rekey.mjs so the QA suite can
 * exercise re-key / prime / pin flows without touching the real OS
 * keychain (which would clobber the user's live vault credential).
 * Never called by production code. Pass null to disable the keychain.
 */
export function __setKeytarForTests(fake) {
  _keytarRef = fake === null ? null : fake;
  _keytarLoadError = fake === null ? new Error('keytar disabled for tests') : null;
}

// ── Keychain availability tracking ───────────────────────────
let _keychainAvailability = {
  available: true,
  lastError: null,
  lastCheckedAt: null,
};

function _markKeychainUnavailable(error) {
  _keychainAvailability = {
    available: false,
    lastError: error?.message || String(error || 'unknown'),
    lastCheckedAt: new Date().toISOString(),
  };
}

function _markKeychainAvailable() {
  if (!_keychainAvailability.available) {
    _keychainAvailability = {
      available: true,
      lastError: null,
      lastCheckedAt: new Date().toISOString(),
    };
  }
}

export function getKeychainAvailability() {
  return { ..._keychainAvailability };
}

// ── In-memory cache for sync read paths ──────────────────────
// vault.js's loadVault/saveVault are sync. After startup primes
// the cache, sync `getMasterPassword()` reads from here without
// hitting keytar (which is async-only) on every vault op.
let _cachedMasterPassword = null;

export function getCachedMasterPassword() {
  return _cachedMasterPassword;
}

/**
 * Prime the in-memory master-password cache. Used by `initVault`
 * to make the new password immediately readable from sync paths
 * within the same process — and by tests that need to bypass the
 * keychain.
 */
export function setCachedMasterPassword(pw) {
  _cachedMasterPassword = pw;
}

/**
 * Clear the cache. Used when the user deletes/resets the vault.
 */
export function clearCachedMasterPassword() {
  _cachedMasterPassword = null;
}

// ── Vault lock state (verify-on-prime / pin gate) ────────────
//
// When the keychain password does NOT decrypt vault.json, or a pin
// mismatch is detected, the vault enters a hard locked state. While
// locked, getMasterPassword() and saveVault() throw — a non-decrypting
// password must NEVER reach an encrypt path. This is the single change
// that converts a silent re-lock into a loud, write-blocked, recoverable
// state. See context/audits/audit-vault-key-drift.md.

/** Typed error thrown by every vault write path while the vault is locked. */
export class VaultKeyMismatchError extends Error {
  constructor(message, code = 'key-mismatch') {
    super(message);
    this.name = 'VaultKeyMismatchError';
    this.code = code;
    this.vaultLocked = true;
  }
}

let _vaultLockState = null; // null = healthy, or { code, message, since }

/** Current lock state, or null when the vault is healthy. */
export function getVaultLockState() {
  return _vaultLockState ? { ..._vaultLockState } : null;
}

/** True when the vault is in a hard locked state. */
export function isVaultLocked() {
  return _vaultLockState !== null;
}

/** Enter the locked state. `code` is one of 'key-mismatch' | 'pin-mismatch'. */
export function setVaultLockState(code, message) {
  _vaultLockState = { code, message, since: new Date().toISOString() };
  return { ..._vaultLockState };
}

/** Leave the locked state (called by a successful rekey / re-pin). */
export function clearVaultLockState() {
  _vaultLockState = null;
}

/**
 * Throw VaultKeyMismatchError if the vault is locked; no-op otherwise.
 * Called at the top of every vault write path.
 */
export function assertVaultWritable() {
  if (_vaultLockState) {
    throw new VaultKeyMismatchError(_vaultLockState.message, _vaultLockState.code);
  }
}

// ── Layer C — key-check verifier file ────────────────────────
//
// vault-keycheck.json holds a one-way scrypt verifier of the master
// password — NOT the password. It lets any process answer "is this
// keychain value the right one?" instantly without a full vault
// decrypt. Written on every successful rekey/init.

/**
 * Write vault-keycheck.json from a master password. Best-effort: the
 * keycheck file is a second check, not the authority — a write failure
 * must not block an otherwise-successful rekey/init.
 */
export function writeVaultKeycheck(masterPassword) {
  if (!masterPassword) return null;
  const salt = randomBytes(32);
  const payload = {
    createdAt: new Date().toISOString(),
    kdf: 'scrypt',
    N: 16384,
    r: 8,
    p: 1,
    salt: salt.toString('hex'),
    verifier: scryptVerifier(masterPassword, salt),
  };
  try {
    writeFileSync(vaultKeycheckPath, JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    /* keycheck is an optimization + second check, not the authority */
  }
  return payload;
}

/** Read and parse vault-keycheck.json, or null when absent / malformed. */
export function readVaultKeycheck() {
  if (!existsSync(vaultKeycheckPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(vaultKeycheckPath, 'utf8'));
    if (!parsed || typeof parsed.salt !== 'string' || typeof parsed.verifier !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Compare a candidate password against the keycheck verifier.
 * @returns {'match'|'mismatch'|'absent'}
 */
export function verifyVaultKeycheck(candidatePassword) {
  const kc = readVaultKeycheck();
  if (!kc) return 'absent';
  if (!candidatePassword) return 'mismatch';
  try {
    return scryptVerifier(candidatePassword, kc.salt) === kc.verifier ? 'match' : 'mismatch';
  } catch {
    return 'mismatch';
  }
}

// ── Cache-generation counter (cross-process coherence) ───────
//
// Persisted ~/.orbit/vault-cache-gen. Every master-password-changing op
// bumps it. A process whose in-memory cache predates the current gen
// must re-verify (sync) or re-prime (async) before it writes — so a
// stale per-process cache can no longer silently re-encrypt the vault
// under an old password. This is the counter approach; it is NOT the
// full server-sole-owner consolidation (a separate Desktop prompt).

let _processCacheGen = null; // gen value this process last primed/seen at

/** Read the cache-gen counter ({ gen, uuid }); defaults to gen 0. */
export function readCacheGen() {
  if (!existsSync(vaultCacheGenPath)) return { gen: 0, uuid: null };
  try {
    const parsed = JSON.parse(readFileSync(vaultCacheGenPath, 'utf8'));
    return {
      gen: Number.isInteger(parsed.gen) ? parsed.gen : 0,
      uuid: typeof parsed.uuid === 'string' ? parsed.uuid : null,
    };
  } catch {
    return { gen: 0, uuid: null };
  }
}

/** Increment + rewrite the cache-gen counter. Called by every rekey/init. */
export function bumpCacheGen() {
  const cur = readCacheGen();
  const next = { gen: cur.gen + 1, uuid: randomBytes(8).toString('hex') };
  try {
    writeFileSync(vaultCacheGenPath, JSON.stringify(next), 'utf8');
  } catch {
    /* best-effort — the in-memory _processCacheGen below still advances */
  }
  _processCacheGen = next.gen;
  return next;
}

/** True when the on-disk cache-gen differs from what this process saw. */
export function cacheGenChanged() {
  if (_processCacheGen === null) return false; // never primed → nothing to compare
  return readCacheGen().gen !== _processCacheGen;
}

/** Record the current on-disk cache-gen as seen by this process. */
export function markCacheGenSeen() {
  _processCacheGen = readCacheGen().gen;
}

/**
 * Sync-context cache-gen coherence guard. primeMasterPasswordCache() is
 * async (keytar); the sync vault paths (getMasterPassword / saveVault)
 * cannot re-prime. Instead: when the counter changed, re-verify the
 * in-memory cached password against the keycheck file (sync scrypt). If
 * it no longer matches, the key was changed by another process — lock
 * and throw so the stale password can never reach an encrypt path. If it
 * still matches (or the keycheck is absent), adopt the new gen and
 * proceed. A real re-prime happens via ensurePrimedForCacheGen() on the
 * next async entry point (or a manual Orbit reload).
 */
export function syncCacheGenGuard() {
  if (!cacheGenChanged()) return;
  const cached = _cachedMasterPassword;
  if (!cached) { markCacheGenSeen(); return; }
  const verdict = verifyVaultKeycheck(cached);
  if (verdict === 'mismatch') {
    setVaultLockState(
      'key-mismatch',
      'Vault key changed unexpectedly — the saved key no longer matches the vault. Vault writes are paused.',
    );
    writeMigrationStatus({
      status: 'key-mismatch',
      lastError: 'Vault key changed in another process; the in-memory key is stale.',
    });
    // Deliberately DO NOT markCacheGenSeen() here — leaving the stale
    // gen in place means a subsequent ensurePrimedForCacheGen() still
    // sees the change and performs the real (async) re-prime.
    throw new VaultKeyMismatchError(
      'Vault key changed in another process. Reload Orbit to re-sync the vault key.',
      'key-mismatch',
    );
  }
  // 'match' → cached password still valid; 'absent' → cannot verify
  // cheaply, best-effort proceed. Adopt the new gen either way.
  markCacheGenSeen();
}

/**
 * Async cache-gen re-prime. When the counter changed, drop the stale
 * in-memory cache and re-prime from the keychain (with the Part 1
 * verify-on-prime check). Safe to call before any async vault write.
 */
export async function ensurePrimedForCacheGen() {
  if (!cacheGenChanged()) return _cachedMasterPassword;
  _cachedMasterPassword = null;
  clearVaultLockState();
  return primeMasterPasswordCache();
}

// ── Public async API ─────────────────────────────────────────

/**
 * Returns true if the OS keychain has a stored password for Orbit.
 * Never throws. Returns false on any access error.
 */
export async function hasKeychainPassword() {
  if (wslNodeMode()) {
    assertNoWslPlaintextKey();
    try {
      return (await getSecureStore().get()) !== null;
    } catch {
      return false;
    }
  }
  if (USES_SCOPED_VAULT_KEY_FILE) {
    if (readScopedVaultKeyFile()) return true;
    const legacyKeytar = loadKeytar();
    if (!legacyKeytar || !LEGACY_SCOPED_KEYCHAIN_ACCOUNT) return false;
    try { return Boolean(await legacyKeytar.getPassword(KEYCHAIN_SERVICE, LEGACY_SCOPED_KEYCHAIN_ACCOUNT)); } catch { return false; }
  }
  const k = loadKeytar();
  if (!k) return false;
  try {
    const v = await k.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    _markKeychainAvailable();
    return v !== null && v !== undefined;
  } catch {
    return false;
  }
}

/**
 * Read the master password from the appropriate source.
 * Order: keychain → legacy file. Throws if neither has it.
 */
export async function getVaultMasterPassword() {
  if (wslNodeMode()) {
    assertNoWslPlaintextKey();
    try {
      const value = await getSecureStore().get();
      _wslPrimeState = 'ready';
      _wslPrimeError = null;
      if (value) return value;
      throw new SecureStoreError('credentials_locked', 'Orbit vault credentials are not provisioned.');
    } catch (error) {
      _wslPrimeState = 'failed';
      _wslPrimeError = error instanceof SecureStoreError
        ? error
        : new SecureStoreError('secure_store_unavailable', 'Orbit secure storage is unavailable.');
      throw _wslPrimeError;
    }
  }
  if (USES_SCOPED_VAULT_KEY_FILE) {
    const fromFile = readScopedVaultKeyFile();
    if (fromFile) return fromFile;
    const k = loadKeytar();
    if (k) {
      try {
        const migrated = await migrateLegacyScopedKeychainCredential(k);
        if (migrated) return migrated;
      } catch (error) { _markKeychainUnavailable(error); }
    }
    throw new Error(`Vault master password not found in scoped config file ${vaultKeyPath}. Run \`orbit vault init\` to create one.`);
  }
  const k = loadKeytar();
  if (k) {
    try {
      const v = await k.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
      if (v) {
        _markKeychainAvailable();
        return v;
      }
    } catch (err) {
      _markKeychainUnavailable(err);
    }
  } else if (_keytarLoadError) {
    _markKeychainUnavailable(_keytarLoadError);
  }

  // Legacy file fallback. This is the ONLY readFileSync of vault-key
  // in src/ outside of vault.js's tightly-scoped helper below.
  const fromFile = getVaultMasterPasswordFileLegacy();
  if (fromFile) return fromFile;

  throw new Error(
    'Vault master password not found in OS keychain or ' +
      `${vaultKeyPath}. Run \`orbit vault init\` to create one.`,
  );
}

/**
 * Sync legacy fallback. Returns the password from the legacy vault-key file
 * if it exists, or null. Used by `vault.js getMasterPassword()` so
 * synchronous callers (loadVault/saveVault) can still operate when
 * the cache hasn't been primed yet (CLI mode without server startup).
 */
export function getVaultMasterPasswordFileLegacy() {
  if (wslNodeMode()) {
    assertNoWslPlaintextKey();
    assertWslSecureStorePrimed();
    return null;
  }
  return readScopedVaultKeyFile();
}

/**
 * Store the master password in the OS keychain.
 * Throws if keychain access is unavailable.
 *
 * INTERNAL — this is one half of a re-key. It must only ever be called
 * by `initVault()` (fresh-vault creation) and `rekeyVault()` (the single
 * atomic master-password-change operation). Never call it standalone to
 * change an existing vault's password: writing the keychain without an
 * atomically-verified matching vault.json re-encrypt is exactly the
 * drift this fix exists to prevent. See audit-vault-key-drift.md.
 */
export async function setVaultMasterPasswordInKeychain(password) {
  if (!password || typeof password !== 'string') {
    throw new Error('setVaultMasterPasswordInKeychain: password must be a non-empty string');
  }
  if (wslNodeMode()) {
    assertNoWslPlaintextKey();
    try {
      const store = getSecureStore();
      await store.set(password);
      const readback = await store.get();
      if (readback !== password) {
        throw new SecureStoreError('credentials_locked', 'Orbit secure storage readback verification failed.');
      }
      _cachedMasterPassword = password;
      _wslPrimeState = 'ready';
      _wslPrimeError = null;
      _markKeychainAvailable();
      return;
    } catch (error) {
      _wslPrimeState = 'failed';
      _wslPrimeError = error instanceof SecureStoreError
        ? error
        : new SecureStoreError('secure_store_unavailable', 'Orbit secure storage is unavailable.');
      _markKeychainUnavailable(_wslPrimeError);
      throw _wslPrimeError;
    }
  }
  if (USES_SCOPED_VAULT_KEY_FILE) {
    writeScopedVaultKeyFile(password);
    _cachedMasterPassword = password;
    return;
  }
  const k = loadKeytar();
  if (!k) {
    const reason = _keytarLoadError?.message || 'keytar native module failed to load';
    throw new Error(`Keychain unavailable: ${reason}`);
  }
  try {
    await k.setPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, password);
    _markKeychainAvailable();
  } catch (err) {
    _markKeychainUnavailable(err);
    throw err;
  }
  _cachedMasterPassword = password;
}

/**
 * Remove the master password from the OS keychain.
 * Used only when the user explicitly resets their vault.
 * Returns a typed, verified result. A false deletePassword() return is not
 * accepted as failure or success until getPassword() confirms the credential's
 * state. This function never exposes native keychain error details to callers.
 */
export async function deleteVaultMasterPasswordFromKeychain() {
  if (wslNodeMode()) {
    assertNoWslPlaintextKey();
    try {
      const result = await getSecureStore().delete();
      clearCachedMasterPassword();
      _wslPrimeState = 'ready';
      _wslPrimeError = null;
      return result;
    } catch (error) {
      const mapped = error instanceof SecureStoreError
        ? error
        : new SecureStoreError('secure_store_unavailable', 'Orbit secure storage is unavailable.');
      _wslPrimeState = 'failed';
      _wslPrimeError = mapped;
      return { ok: false, status: mapped.code, verifiedAbsent: false, error: mapped.message };
    }
  }
  if (USES_SCOPED_VAULT_KEY_FILE) {
    try {
      if (existsSync(vaultKeyPath)) unlinkSync(vaultKeyPath);
      const legacyKeytar = loadKeytar();
      if (legacyKeytar && LEGACY_SCOPED_KEYCHAIN_ACCOUNT) {
        try { await legacyKeytar.deletePassword(KEYCHAIN_SERVICE, LEGACY_SCOPED_KEYCHAIN_ACCOUNT); } catch { /* reset still removes the file-backed authoritative key */ }
      }
      clearCachedMasterPassword();
      return { ok: true, status: 'deleted', verifiedAbsent: !existsSync(vaultKeyPath), error: null };
    } catch {
      return { ok: false, status: 'delete-failed', verifiedAbsent: false, error: 'Orbit could not remove the scoped vault key file.' };
    }
  }
  const k = loadKeytar();
  if (!k) {
    return {
      ok: true,
      status: 'unavailable',
      verifiedAbsent: false,
      error: null,
    };
  }

  let before;
  try {
    before = typeof k.getPassword === 'function'
      ? await k.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
      : undefined;
    await k.deletePassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
  } catch (err) {
    _markKeychainUnavailable(err);
    return {
      ok: false,
      status: 'delete-failed',
      verifiedAbsent: false,
      error: 'Orbit could not remove the vault key from the OS keychain.',
    };
  }

  if (typeof k.getPassword !== 'function') {
    return {
      ok: false,
      status: 'verification-failed',
      verifiedAbsent: false,
      error: 'Orbit could not verify that the vault key was removed from the OS keychain.',
    };
  }

  try {
    const after = await k.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    _markKeychainAvailable();
    if (after === null || after === undefined) {
      return {
        ok: true,
        status: before === null || before === undefined ? 'already-absent' : 'deleted',
        verifiedAbsent: true,
        error: null,
      };
    }
    return {
      ok: false,
      status: 'delete-failed',
      verifiedAbsent: false,
      error: 'Orbit could not remove the vault key from the OS keychain.',
    };
  } catch (err) {
    _markKeychainUnavailable(err);
    return {
      ok: false,
      status: 'verification-failed',
      verifiedAbsent: false,
      error: 'Orbit could not verify that the vault key was removed from the OS keychain.',
    };
  }
}

/**
 * Verify a candidate master password actually opens the current
 * vault.json. Fast path: the keycheck verifier (Part 2). Slow path: a
 * full GCM decrypt. Returns:
 *   'no-vault' — vault.json does not exist yet (fresh install)
 *   'ok'       — the candidate decrypts the vault (or keycheck matches)
 *   'mismatch' — the candidate does NOT decrypt the vault
 *
 * A keycheck MATCH short-circuits to 'ok'. A keycheck mismatch / absence
 * is NOT trusted on its own — it is confirmed with a full decrypt before
 * the (irreversible) lock, so a stale keycheck cannot lock a good vault.
 */
function _verifyCandidateAgainstVault(candidate) {
  if (!existsSync(vaultPath)) return 'no-vault';
  if (verifyVaultKeycheck(candidate) === 'match') return 'ok';
  let stored;
  try {
    stored = JSON.parse(readFileSync(vaultPath, 'utf8'));
  } catch {
    // Unreadable / corrupt vault.json is a different failure mode
    // (not a key mismatch). Do not lock on key grounds here.
    return 'ok';
  }
  return tryDecryptVault(stored, candidate) ? 'ok' : 'mismatch';
}

/**
 * Prime the in-memory cache so synchronous callers can read the
 * master password after startup. Call once during server startup.
 *
 * Order: keychain → file (legacy). If neither has it, the cache
 * stays null and `isVaultInitialized()` returns false until the
 * user runs `orbit vault init`.
 *
 * VERIFY-ON-PRIME (Part 1): the loaded password is checked against
 * vault.json BEFORE it is cached. If it does not decrypt the vault, it
 * is NOT cached — the vault enters a hard locked state instead, so a
 * non-decrypting password can never reach an encrypt path.
 *
 * PIN GATE (Part 4): after a successful verify, if a pin file exists
 * and the password's verifier does not match the pin, the vault enters
 * the locked state too. Never auto-resolved.
 */
export async function primeMasterPasswordCache() {
  if (_cachedMasterPassword) return _cachedMasterPassword;

  if (wslNodeMode()) {
    assertNoWslPlaintextKey();
    _wslPrimeState = 'priming';
    try {
      const candidate = await getSecureStore().get();
      if (!candidate) {
        _wslPrimeState = 'ready';
        _wslPrimeError = null;
        markCacheGenSeen();
        return null;
      }
      const verdict = _verifyCandidateAgainstVault(candidate);
      if (verdict === 'mismatch') {
        setVaultLockState(
          'key-mismatch',
          'Vault key changed unexpectedly — the broker credential no longer opens the vault.',
        );
        throw new SecureStoreError('credentials_locked', 'Orbit vault credentials are locked.');
      }
      _cachedMasterPassword = candidate;
      markCacheGenSeen();
      clearVaultLockState();
      if (verdict === 'ok' && pinExists() && verifyPin(candidate) === 'mismatch') {
        setVaultLockState('pin-mismatch', 'The pinned vault key does not match the broker credential.');
        throw new SecureStoreError('credentials_locked', 'Orbit vault credentials are locked.');
      }
      _wslPrimeState = 'ready';
      _wslPrimeError = null;
      return candidate;
    } catch (error) {
      clearCachedMasterPassword();
      _wslPrimeState = 'failed';
      _wslPrimeError = error instanceof SecureStoreError
        ? error
        : new SecureStoreError('secure_store_unavailable', 'Orbit secure storage is unavailable.');
      throw _wslPrimeError;
    }
  }

  if (USES_SCOPED_VAULT_KEY_FILE) {
    const candidate = await getVaultMasterPassword().catch(() => null);
    if (!candidate) return null;
    _cachedMasterPassword = candidate;
    markCacheGenSeen();
    clearVaultLockState();
    return candidate;
  }

  // 1. Load the candidate password (keychain → legacy file).
  let candidate = null;
  const k = loadKeytar();
  if (k) {
    try {
      const v = await k.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
      if (v) {
        candidate = v;
        _markKeychainAvailable();
      }
    } catch (err) {
      _markKeychainUnavailable(err);
    }
  } else if (_keytarLoadError) {
    _markKeychainUnavailable(_keytarLoadError);
  }
  if (!candidate) {
    const fromFile = getVaultMasterPasswordFileLegacy();
    if (fromFile) candidate = fromFile;
  }
  if (!candidate) return _cachedMasterPassword; // vault not initialized

  // 2. Verify-on-prime — the candidate must decrypt the current vault.
  const verdict = _verifyCandidateAgainstVault(candidate);
  if (verdict === 'mismatch') {
    // DO NOT cache a non-decrypting password. Hard lock.
    setVaultLockState(
      'key-mismatch',
      'Vault key changed unexpectedly — the saved key no longer matches the vault. Vault writes are paused.',
    );
    writeMigrationStatus({
      status: 'key-mismatch',
      lastError: 'The saved keychain password does not decrypt vault.json.',
    });
    markCacheGenSeen();
    return null;
  }

  // verdict is 'ok' or 'no-vault' — safe to cache.
  _cachedMasterPassword = candidate;
  markCacheGenSeen();
  clearVaultLockState();

  // 3. Pin gate — the password must also match the pinned key, if any.
  if (verdict === 'ok' && pinExists() && verifyPin(candidate) === 'mismatch') {
    setVaultLockState(
      'pin-mismatch',
      'Vault key changed unexpectedly — the pinned key no longer matches the saved key. Vault writes are paused.',
    );
    writeMigrationStatus({
      status: 'pin-mismatch',
      lastError: 'The pinned key verifier does not match the current keychain password.',
    });
  }

  return _cachedMasterPassword;
}

// ── One-shot migration ───────────────────────────────────────
//
// The migration MUST be safe to run on every startup. Each step
// verifies state before acting, and no failure path destroys the
// existing key file unless the keychain has been verified to hold
// the same value. The non-obvious behaviors are:
//
//   - If the file and keychain disagree, we WARN but do not delete
//     either copy. The user must investigate.
//   - We use rename → fsync(parent dir) → unlink so an interrupt
//     cannot leave the system without a key.
//   - On verify-after-write mismatch we abort and keep the file.
//   - On any keychain failure we fall back to the file. The vault
//     stays usable; only the security upgrade is deferred.

/**
 * Atomically delete the legacy vault-key file. Stages the file via
 * rename to `vault-key.deleted-{ts}` first so an interrupt between
 * the rename and unlink leaves only an obviously-stale copy.
 * Returns true on full success, false if the file could not be
 * removed (in which case the keychain still has the authoritative
 * copy, so the migration is still effectively complete).
 */
async function _atomicDeleteVaultKeyFile(logger) {
  if (!existsSync(vaultKeyPath)) return true;
  const stagingPath = `${vaultKeyPath}.deleted-${Date.now()}`;
  try {
    renameSync(vaultKeyPath, stagingPath);
  } catch (err) {
    logger.warn?.(`[vault-key] Could not rename vault-key for deletion (${err.message}).`);
    return false;
  }
  // Best-effort fsync of parent dir so the rename is durable. fsync
  // on a directory handle is undefined behavior on Windows but is
  // either a no-op or harmless; we swallow any error.
  try {
    const fd = openSync(dirname(vaultKeyPath), 'r');
    try { fsyncSync(fd); } catch { /* dir fsync may not be supported */ }
    closeSync(fd);
  } catch { /* parent dir fsync best-effort */ }
  try {
    unlinkSync(stagingPath);
  } catch (err) {
    logger.warn?.(`[vault-key] Renamed vault-key to ${stagingPath} but could not unlink (${err.message}). Keychain has authoritative copy; safe to remove manually.`);
    return false;
  }
  return true;
}

function _shortHash(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
}

/**
 * Migrate the master password from the legacy file into the OS
 * keychain. Idempotent and safe to re-run; performs no work when
 * the migration is already complete.
 *
 * Returns an object with:
 *   migrated: boolean — true if the keychain now has the password
 *                       AND the file is gone (or was never present)
 *   reason:   string  — short status code (see scenarios in code)
 *   error:    string? — present when a step failed
 *   showBanner: boolean? — true when the dashboard should surface
 *                         a one-time success notice.
 */
export async function migrateVaultKeyToKeychainIfNeeded(logger = console) {
  if (wslNodeMode()) {
    assertNoWslPlaintextKey();
    return { migrated: false, reason: 'wsl-broker-authoritative' };
  }
  if (USES_SCOPED_VAULT_KEY_FILE) {
    // Scoped config is already file-authoritative. Reading a legacy scoped OS
    // account happens lazily above, only after its file readback succeeds.
    return { migrated: false, reason: 'scoped-file-authoritative' };
  }
  // Step 1: nothing to migrate if the file does not exist.
  if (!existsSync(vaultKeyPath)) {
    return { migrated: false, reason: 'no-legacy-file' };
  }

  // Step 2: read the file. A read failure leaves the legacy file
  // in place; the user can fix permissions and try again.
  let fileContents;
  try {
    fileContents = readFileSync(vaultKeyPath, 'utf8').trim();
  } catch (err) {
    logger.warn?.(`[vault-key] Cannot read legacy vault-key (${err.message}); migration skipped.`);
    return { migrated: false, reason: 'file-read-failed', error: err.message };
  }
  if (!fileContents) {
    logger.warn?.('[vault-key] Legacy vault-key is empty; migration skipped.');
    return { migrated: false, reason: 'file-empty' };
  }

  // Step 3: load keytar.
  const k = loadKeytar();
  if (!k) {
    const errMsg = _keytarLoadError?.message || 'keytar native module unavailable';
    _markKeychainUnavailable(_keytarLoadError);
    logger.warn?.(`[vault-key] Cannot migrate — keychain unavailable (${errMsg}). File-based key remains; vault still works.`);
    return { migrated: false, reason: 'keytar-unavailable', error: errMsg };
  }

  // Step 4: read existing keychain value.
  let existingKeychain;
  try {
    existingKeychain = await k.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
  } catch (err) {
    _markKeychainUnavailable(err);
    logger.warn?.(`[vault-key] Keychain read failed (${err.message}); migration skipped. File-based key remains.`);
    return { migrated: false, reason: 'keychain-read-failed', error: err.message };
  }

  if (existingKeychain) {
    if (existingKeychain === fileContents) {
      // Stale file from a prior partial migration. Safe to delete.
      const deleteOk = await _atomicDeleteVaultKeyFile(logger);
      logger.info?.('[vault-key] Keychain already had a matching password. Removed stale legacy file.');
      _cachedMasterPassword = existingKeychain;
      _markKeychainAvailable();
      return { migrated: deleteOk, reason: 'stale-file-removed', fileDeleted: deleteOk };
    }
    // Inconsistent state — DO NOT destroy data.
    logger.warn?.(
      `[vault-key] WARNING: legacy vault-key file and OS keychain hold different passwords ` +
        `(file=${_shortHash(fileContents)}, keychain=${_shortHash(existingKeychain)}). ` +
        `Migration aborted to preserve your data. Investigate manually before continuing — ` +
        `one of these is the correct password for your existing vault.json.`,
    );
    _markKeychainAvailable();
    return { migrated: false, reason: 'inconsistent-state' };
  }

  // Step 4b: pin gate. If the user has pinned a key and the legacy
  // file holds a DIFFERENT password, do not migrate it into the
  // keychain — that would install a non-pinned key. Abort and leave
  // the file in place for manual investigation. (Part 4.)
  if (pinExists() && verifyPin(fileContents) === 'mismatch') {
    logger.warn?.(
      '[vault-key] Legacy vault-key file does not match the pinned key. ' +
        'Migration aborted to protect the pinned vault.',
    );
    return { migrated: false, reason: 'pin-mismatch' };
  }

  // Step 5: keychain has no value. Write it.
  try {
    await k.setPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, fileContents);
  } catch (err) {
    _markKeychainUnavailable(err);
    logger.warn?.(`[vault-key] Keychain write failed (${err.message}); migration aborted. File-based key remains.`);
    return { migrated: false, reason: 'keychain-write-failed', error: err.message };
  }

  // Step 6: verify by reading back.
  let verify;
  try {
    verify = await k.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
  } catch (err) {
    _markKeychainUnavailable(err);
    logger.warn?.(`[vault-key] Keychain readback failed (${err.message}); migration aborted. File remains.`);
    return { migrated: false, reason: 'keychain-readback-failed', error: err.message };
  }
  if (verify !== fileContents) {
    logger.warn?.('[vault-key] Keychain readback differs from file. Migration aborted; file remains.');
    return { migrated: false, reason: 'keychain-readback-mismatch' };
  }

  // Step 7: keychain holds the verified password. Remove the file.
  const deleteOk = await _atomicDeleteVaultKeyFile(logger);
  _cachedMasterPassword = fileContents;
  _markKeychainAvailable();
  if (deleteOk) {
    logger.info?.('[vault-key] Vault master password migrated to OS keychain. File-based vault-key removed.');
  } else {
    logger.info?.('[vault-key] Vault master password migrated to OS keychain. (Legacy file deletion failed; keychain has authoritative copy.)');
  }
  return { migrated: true, reason: 'migrated', fileDeleted: deleteOk, showBanner: true };
}

// ── Banner status file ───────────────────────────────────────
//
// The dashboard polls /api/vault-key-migration/status and renders
// a one-time dismissable banner when:
//   - status === 'migrated' (success notice)
//   - status === 'keychain-unavailable' (security regression notice)
//
// State is a small JSON file in the Orbit data directory. Dismissal is a single
// boolean; the keychain-unavailable banner re-arms on each restart
// when the issue persists.

function _statusFilePath() {
  return join(orbitDir, STATUS_FILE_NAME);
}

export function readMigrationStatus() {
  const p = _statusFilePath();
  if (!existsSync(p)) {
    return { status: 'unknown', dismissed: false, updatedAt: null, lastError: null };
  }
  try {
    const raw = readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      status: parsed.status || 'unknown',
      dismissed: !!parsed.dismissed,
      updatedAt: parsed.updatedAt || null,
      lastError: parsed.lastError || null,
    };
  } catch {
    return { status: 'unknown', dismissed: false, updatedAt: null, lastError: null };
  }
}

export function writeMigrationStatus({ status, lastError = null, dismissed = null }) {
  const p = _statusFilePath();
  const prev = readMigrationStatus();
  // If status type changed, reset dismissal so the user sees the
  // new banner. Explicit `dismissed` argument overrides this.
  let nextDismissed;
  if (dismissed === null) {
    nextDismissed = prev.status === status ? !!prev.dismissed : false;
  } else {
    nextDismissed = !!dismissed;
  }
  const payload = {
    status,
    dismissed: nextDismissed,
    updatedAt: new Date().toISOString(),
    lastError: lastError || null,
  };
  try {
    writeFileSync(p, JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    /* status file is best-effort */
  }
  return payload;
}

export function dismissMigrationBanner() {
  const cur = readMigrationStatus();
  return writeMigrationStatus({
    status: cur.status,
    lastError: cur.lastError,
    dismissed: true,
  });
}

/**
 * Convenience: run the migration and persist banner status from
 * its result. Centralizes the status-file logic so callers don't
 * have to map result codes onto banner states.
 */
export async function runMigrationWithBanner(logger = console) {
  const result = await migrateVaultKeyToKeychainIfNeeded(logger);
  if (result.migrated) {
    writeMigrationStatus({ status: 'migrated' });
  } else if (result.reason === 'keytar-unavailable' ||
             result.reason === 'keychain-read-failed' ||
             result.reason === 'keychain-write-failed' ||
             result.reason === 'keychain-readback-failed') {
    writeMigrationStatus({ status: 'keychain-unavailable', lastError: result.error || result.reason });
  } else if (result.reason === 'inconsistent-state') {
    writeMigrationStatus({ status: 'inconsistent-state', lastError: 'Legacy file and keychain hold different passwords. Investigate manually.' });
  }
  // 'no-legacy-file', 'file-empty', 'file-read-failed', and
  // 'stale-file-removed' do not warrant a banner — either there
  // was nothing to do or the cleanup was internal.
  return result;
}
