// ============================================================
// Orbit — Vault Recovery Passphrase (restorable backups)
// ============================================================
// A recovery passphrase is a SECOND secret, distinct from the vault
// master password, chosen and remembered by the USER. Orbit keeps the
// runtime value in memory and persists it separately from vault.json in the
// OS-protected credential store (Credential Manager / Keychain / keyring).
//
// While a passphrase is in memory, each vault backup additionally
// stores the master password WRAPPED under it:
//   recovery = AES-256-GCM( masterPassword, scrypt(passphrase, salt) )
// That blob travels inside the backup file. Given the backup + the
// passphrase, the master password can be unwrapped and the vault
// decrypted. The plaintext master password and passphrase are never written
// to an Orbit-managed file. See context/audits/audit-vault-key-drift.md
// ("Backup Gap").

import {
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { createRequire } from 'node:module';
import { orbitDir, vaultRecoveryNudgePath } from './paths.js';
import { deriveKey } from './vault-cipher.js';
import { log } from './logger.js';

const _require = createRequire(import.meta.url);
const SECURE_STORE_TIMEOUT_MS = 5_000;

// Stable OS-keychain identity. Scoped config directories intentionally do not
// persist recovery phrases: an ephemeral directory must not mint an OS entry.
export const RECOVERY_KEYCHAIN_SERVICE = 'com.sivants.orbit';
const BASE_RECOVERY_KEYCHAIN_ACCOUNT = 'vault-recovery-passphrase';
const hasExplicitConfigDir = Object.hasOwn(process.env, 'ORBIT_CONFIG_DIR');
const scopedConfigDirHash = hasExplicitConfigDir
  ? createHash('sha256').update(orbitDir).digest('hex').slice(0, 12)
  : null;
export const RECOVERY_KEYCHAIN_ACCOUNT = hasExplicitConfigDir
  ? null : BASE_RECOVERY_KEYCHAIN_ACCOUNT;

let _keytarRef = undefined;
let _keytarLoadError = null;
let _platformOverride = null;
let _recoveryPassphrase = null;

function currentPlatform() {
  return _platformOverride || process.platform;
}

function secureStoreLabel() {
  if (currentPlatform() === 'win32') return 'Windows Credential Manager';
  if (currentPlatform() === 'darwin') return 'macOS Keychain';
  return 'the system keyring';
}

function initialSecureStorageStatus() {
  return {
    state: 'not-checked',
    available: null,
    persisted: false,
    loadedOnStartup: false,
    provider: secureStoreLabel(),
    retryable: true,
    message: 'Secure storage has not been checked yet.',
    action: 'Retry secure storage.',
  };
}

let _secureStorageStatus = initialSecureStorageStatus();

function loadKeytar({ retry = false } = {}) {
  if (retry && _keytarRef === null) {
    _keytarRef = undefined;
    _keytarLoadError = null;
  }
  if (_keytarRef !== undefined) return _keytarRef;
  try {
    _keytarRef = _require('keytar');
  } catch (error) {
    _keytarLoadError = error;
    _keytarRef = null;
  }
  return _keytarRef;
}

async function callSecureStore(operation, invoke) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(invoke),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${operation} timed out after ${SECURE_STORE_TIMEOUT_MS}ms`)),
          SECURE_STORE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function unavailableStatus(error) {
  const provider = secureStoreLabel();
  const detail = error?.message ? ` (${error.message})` : '';
  const fallbackMessage = _recoveryPassphrase !== null
    ? 'The recovery phrase is active in memory only and must be re-entered after restart.'
    : 'No recovery phrase could be loaded. Enter it for this session; it must be re-entered after the next restart.';
  _secureStorageStatus = {
    state: 'unavailable',
    available: false,
    persisted: false,
    loadedOnStartup: false,
    provider,
    retryable: true,
    message: `${provider} is unavailable${detail}. ${fallbackMessage}`,
    action: `Unlock or enable ${provider}, then choose Retry secure storage.`,
  };
  log(`[vault-recovery] WARNING: ${_secureStorageStatus.message} ${_secureStorageStatus.action}`);
  return { ..._secureStorageStatus };
}

function secureStorageSnapshot() {
  return { ..._secureStorageStatus };
}

// ── Runtime passphrase + OS-native secure persistence ─────────

/**
 * Set the in-memory recovery passphrase used by synchronous backup crypto.
 * User-facing setup calls setAndPersistRecoveryPassphrase() so this runtime
 * value is also saved in OS-native secure storage.
 */
export function setRecoveryPassphrase(passphrase) {
  if (!passphrase || typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('Recovery passphrase must be at least 8 characters.');
  }
  _recoveryPassphrase = passphrase;
  _secureStorageStatus = {
    ..._secureStorageStatus,
    state: 'memory-only',
    persisted: false,
    loadedOnStartup: false,
    message: 'The recovery phrase is active in memory for this session but is not yet saved in OS secure storage.',
    action: 'Choose Retry secure storage to save it for future restarts.',
  };
  return { ok: true };
}

async function persistCurrentRecoveryPassphrase({ retry = false } = {}) {
  if (hasExplicitConfigDir) {
    _secureStorageStatus = {
      ..._secureStorageStatus, state: 'memory-only', available: true, persisted: false,
      message: 'Scoped-config recovery phrases stay in memory only and are not persisted to the OS credential store.',
      action: null,
    };
    return secureStorageSnapshot();
  }
  const keytar = loadKeytar({ retry });
  if (!keytar) return unavailableStatus(_keytarLoadError);
  try {
    await callSecureStore('secure-store write', () => keytar.setPassword(
      RECOVERY_KEYCHAIN_SERVICE,
      RECOVERY_KEYCHAIN_ACCOUNT,
      _recoveryPassphrase,
    ));
    const verified = await callSecureStore('secure-store readback', () => keytar.getPassword(
      RECOVERY_KEYCHAIN_SERVICE,
      RECOVERY_KEYCHAIN_ACCOUNT,
    ));
    if (verified !== _recoveryPassphrase) {
      throw new Error('secure-store readback verification failed');
    }
    _secureStorageStatus = {
      state: 'stored',
      available: true,
      persisted: true,
      loadedOnStartup: false,
      provider: secureStoreLabel(),
      retryable: false,
      message: `Recovery phrase saved in ${secureStoreLabel()} and will load automatically after restart.`,
      action: null,
    };
    return secureStorageSnapshot();
  } catch (error) {
    return unavailableStatus(error);
  }
}

/** Set the runtime phrase and save it in OS-native secure storage when available. */
export async function setAndPersistRecoveryPassphrase(passphrase) {
  setRecoveryPassphrase(passphrase);
  const secureStorage = await persistCurrentRecoveryPassphrase();
  return { ok: true, secureStorage };
}

/** Load a previously saved phrase into memory during Orbit startup. */
export async function primeRecoveryPassphrase({ retry = false } = {}) {
  if (hasExplicitConfigDir) {
    return { ok: true, loaded: false, secureStorage: {
      ..._secureStorageStatus, state: 'empty', available: true, persisted: false, loadedOnStartup: false,
      message: 'No recovery phrase is loaded for this scoped configuration.', action: null,
    } };
  }
  const keytar = loadKeytar({ retry });
  if (!keytar) {
    return { ok: false, loaded: false, secureStorage: unavailableStatus(_keytarLoadError) };
  }
  try {
    const passphrase = await callSecureStore('secure-store read', () => keytar.getPassword(
      RECOVERY_KEYCHAIN_SERVICE,
      RECOVERY_KEYCHAIN_ACCOUNT,
    ));
    if (!passphrase) {
      _secureStorageStatus = {
        state: 'empty',
        available: true,
        persisted: false,
        loadedOnStartup: false,
        provider: secureStoreLabel(),
        retryable: false,
        message: `No recovery phrase is saved in ${secureStoreLabel()} yet.`,
        action: 'Set a recovery phrase once to save it securely for future restarts.',
      };
      return { ok: true, loaded: false, secureStorage: secureStorageSnapshot() };
    }
    if (typeof passphrase !== 'string' || passphrase.length < 8) {
      throw new Error('stored recovery phrase is invalid');
    }
    _recoveryPassphrase = passphrase;
    _secureStorageStatus = {
      state: 'loaded',
      available: true,
      persisted: true,
      loadedOnStartup: true,
      provider: secureStoreLabel(),
      retryable: false,
      message: `Recovery phrase loaded from ${secureStoreLabel()}.`,
      action: null,
    };
    log(`[vault-recovery] recovery phrase loaded from ${secureStoreLabel()}`);
    return { ok: true, loaded: true, secureStorage: secureStorageSnapshot() };
  } catch (error) {
    return { ok: false, loaded: false, secureStorage: unavailableStatus(error) };
  }
}

/** Retry loading or saving after a locked/unavailable secure store is repaired. */
export async function retryRecoveryPassphraseSecureStorage() {
  if (_recoveryPassphrase !== null) {
    const secureStorage = await persistCurrentRecoveryPassphrase({ retry: true });
    return { ok: true, loaded: false, secureStorage };
  }
  return primeRecoveryPassphrase({ retry: true });
}

/** Forget the in-memory recovery passphrase. */
export function clearRecoveryPassphrase() {
  _recoveryPassphrase = null;
}

/** True when a recovery passphrase is currently held in memory. */
export function hasRecoveryPassphrase() {
  return _recoveryPassphrase !== null;
}

/**
 * Wrap the master password under the in-memory recovery passphrase.
 * Returns { salt, iv, tag, wrappedKey } (all hex) — or null when no
 * passphrase is set. A fresh random salt + IV are generated per call.
 */
export function wrapMasterPassword(masterPassword) {
  if (_recoveryPassphrase === null) return null;
  if (!masterPassword || typeof masterPassword !== 'string') return null;
  const salt = randomBytes(32);
  const iv   = randomBytes(12);
  const key  = deriveKey(_recoveryPassphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([
    cipher.update(Buffer.from(masterPassword, 'utf8')),
    cipher.final(),
  ]);
  return {
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    wrappedKey: enc.toString('hex'),
  };
}

/**
 * Unwrap the master password from a backup's recovery block using a
 * user-supplied passphrase. Throws on a wrong passphrase (GCM auth-tag
 * mismatch) or a malformed block.
 */
export function unwrapMasterPassword(recoveryBlock, passphrase) {
  if (!recoveryBlock || typeof recoveryBlock !== 'object') {
    throw new Error('recovery block missing');
  }
  const { salt, iv, tag, wrappedKey } = recoveryBlock;
  if (!salt || !iv || !tag || !wrappedKey) {
    throw new Error('recovery block is incomplete');
  }
  if (!passphrase) throw new Error('recovery passphrase required');
  const key = deriveKey(passphrase, Buffer.from(salt, 'hex'));
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  const dec = Buffer.concat([
    decipher.update(Buffer.from(wrappedKey, 'hex')),
    decipher.final(),
  ]);
  return dec.toString('utf8');
}

// ── One-time "no recovery passphrase" nudge ──────────────────

/** Read the nudge marker, or null when absent / malformed. */
export function readRecoveryNudge() {
  if (!existsSync(vaultRecoveryNudgePath)) return null;
  try {
    return JSON.parse(readFileSync(vaultRecoveryNudgePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Fire the one-time nudge: a backup was produced with no recovery
 * passphrase set, so it is not restorable on its own. Non-blocking;
 * writes the marker once and does nothing further once dismissed.
 */
export function fireRecoveryNudge() {
  const prev = readRecoveryNudge();
  if (prev && prev.dismissed) return prev;       // user already dismissed
  if (prev && prev.status === 'needs-recovery-passphrase') return prev; // already fired
  const payload = {
    status: 'needs-recovery-passphrase',
    message: 'Set a recovery passphrase so your vault backups can actually be restored.',
    shownAt: new Date().toISOString(),
    dismissed: false,
  };
  try {
    writeFileSync(vaultRecoveryNudgePath, JSON.stringify(payload, null, 2), 'utf8');
  } catch (e) {
    log('[vault-recovery] WARNING: could not write recovery nudge marker: ' + e.message);
  }
  return payload;
}

/** Dismiss the nudge so it never re-fires. */
export function dismissRecoveryNudge() {
  const prev = readRecoveryNudge() || { status: 'needs-recovery-passphrase' };
  const payload = { ...prev, dismissed: true, dismissedAt: new Date().toISOString() };
  try {
    writeFileSync(vaultRecoveryNudgePath, JSON.stringify(payload, null, 2), 'utf8');
  } catch { /* best-effort */ }
  return payload;
}

/** Recovery status snapshot for Settings → Vault / CLI. */
export function getRecoveryStatus() {
  return {
    passphraseSet: hasRecoveryPassphrase(),
    secureStorage: secureStorageSnapshot(),
    nudge: readRecoveryNudge(),
  };
}

/** Test seam: never used by production code. */
export function __setRecoveryKeytarForTests(fake, { platform = 'win32' } = {}) {
  _keytarRef = fake === null ? null : fake;
  _keytarLoadError = fake === null ? new Error('keytar disabled for tests') : null;
  _platformOverride = platform;
  _secureStorageStatus = initialSecureStorageStatus();
}

/** Test seam: clear all module-local state between cases. */
export function __resetRecoveryStateForTests() {
  _recoveryPassphrase = null;
  _keytarRef = undefined;
  _keytarLoadError = null;
  _platformOverride = null;
  _secureStorageStatus = initialSecureStorageStatus();
}
