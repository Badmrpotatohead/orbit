// ============================================================
// Orbit — Vault Cipher Primitives (shared, pure)
// ============================================================
// AES-256-GCM envelope encryption + scrypt key derivation for the
// Orbit vault. These three functions used to live inline in
// src/vault.js. They were extracted verbatim into this dependency-free
// module so that src/vault-key.js can verify a candidate password
// decrypts vault.json WITHOUT creating a circular import with
// src/vault.js. See context/audits/audit-vault-key-drift.md.
//
// This module imports nothing but node:crypto. Do not add Orbit
// imports here — both vault.js and vault-key.js depend on it.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt,
  scryptSync,
} from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

// scrypt cost parameters. Shared by the vault AES key derivation AND
// the one-way verifiers in vault-keycheck.json / vault-key-pin.json.
export const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

// Derived-key memo. scrypt at these params costs ~60ms, which is correct for
// a login-shaped operation and catastrophic for a read-shaped one: getSecret
// has ~87 call sites (several firing 3-6x per expression), and the vault data
// cache is keyed on file mtime, so any save invalidates it and every
// subsequent read re-derives. ~250 derivations per request produced repeated
// 16s event-loop blocks on GET /credits and GET /vault, which the health
// watchdog answered with SIGKILL (restart loop, 2026-08-08).
//
// The key is a pure function of (password, salt), so memoizing it is safe and
// does not widen exposure: the decrypted vault already lives in memory in
// _vaultCache. Bounded so a rotated password cannot grow the map without end.
const _derivedKeyCache = new Map();
const DERIVED_KEY_CACHE_MAX = 8;

function _derivedKeyMemoKey(password, saltBuf) {
  return `${createHash('sha256').update(String(password ?? '')).digest('hex')}:${saltBuf.toString('hex')}`;
}

function _derivedKeyCacheStore(memoKey, derived) {
  if (_derivedKeyCache.size >= DERIVED_KEY_CACHE_MAX && !_derivedKeyCache.has(memoKey)) {
    _derivedKeyCache.delete(_derivedKeyCache.keys().next().value);
  }
  _derivedKeyCache.set(memoKey, derived);
}

/**
 * Derive a 32-byte AES key from the master password + salt using scrypt.
 * Memoized per (password, salt) — see _derivedKeyCache above.
 */
export function deriveKey(password, salt) {
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt ?? ''), 'hex');
  const memoKey = _derivedKeyMemoKey(password, saltBuf);
  const hit = _derivedKeyCache.get(memoKey);
  if (hit) return hit;
  const derived = scryptSync(password, salt, 32, { ...SCRYPT_PARAMS });
  _derivedKeyCacheStore(memoKey, derived);
  return derived;
}

/**
 * Async twin of deriveKey — identical memoization, but a cache miss runs
 * scrypt on libuv's threadpool (node:crypto's callback/promisified form)
 * instead of scryptSync on the main thread. Request paths that can await
 * (loadVaultAsync / getSecretAsync / deploy.js token resolution) use this
 * so a cold-cache derivation never blocks the event loop. The cache is
 * shared with deriveKey: a sync warm (startup, saveVault) and an async
 * warm (a request path) for the same (password, salt) both land here, so
 * whichever runs first pays the ~60ms cost and the other reuses it.
 */
export async function deriveKeyAsync(password, salt) {
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt ?? ''), 'hex');
  const memoKey = _derivedKeyMemoKey(password, saltBuf);
  const hit = _derivedKeyCache.get(memoKey);
  if (hit) return hit;
  const derived = await scryptAsync(password, saltBuf, 32, { ...SCRYPT_PARAMS });
  // Re-check: another concurrent async derivation for the same key may have
  // finished first while we were awaiting scryptAsync.
  const existing = _derivedKeyCache.get(memoKey);
  if (existing) return existing;
  _derivedKeyCacheStore(memoKey, derived);
  return derived;
}

/** Test-only: current derived-key cache occupancy. */
export function _debugDerivedKeyCacheSize() {
  return _derivedKeyCache.size;
}

/**
 * Encrypt a JavaScript object. Returns the stored envelope object.
 * A new random salt and IV are generated on every call.
 */
export function encryptVault(data, password) {
  const salt = randomBytes(32);
  const iv   = randomBytes(12); // 96-bit IV for GCM
  const key  = deriveKey(password, salt);

  const cipher    = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag       = cipher.getAuthTag();

  return {
    v:    1,
    salt: salt.toString('hex'),
    iv:   iv.toString('hex'),
    tag:  tag.toString('hex'),
    data: encrypted.toString('hex'),
  };
}

/**
 * Decrypt the stored envelope object back to a JavaScript object.
 * Throws if the password is wrong (GCM auth tag mismatch).
 */
export function decryptVault(stored, password) {
  const salt      = Buffer.from(stored.salt, 'hex');
  const iv        = Buffer.from(stored.iv,   'hex');
  const tag       = Buffer.from(stored.tag,  'hex');
  const encrypted = Buffer.from(stored.data, 'hex');

  const key      = deriveKey(password, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

/**
 * Async twin of decryptVault — uses deriveKeyAsync so a cold-cache key
 * derivation runs on libuv's threadpool instead of blocking the event
 * loop. Same envelope format, same errors on a wrong password.
 */
export async function decryptVaultAsync(stored, password) {
  const salt      = Buffer.from(stored.salt, 'hex');
  const iv        = Buffer.from(stored.iv,   'hex');
  const tag       = Buffer.from(stored.tag,  'hex');
  const encrypted = Buffer.from(stored.data, 'hex');

  const key      = await deriveKeyAsync(password, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

/**
 * Non-throwing decrypt probe. Returns true iff `password` decrypts the
 * stored envelope. Used by verify-on-prime so a wrong password can be
 * detected without an exception escaping. Never throws.
 */
export function tryDecryptVault(stored, password) {
  if (!stored || !password) return false;
  try {
    decryptVault(stored, password);
    return true;
  } catch {
    return false;
  }
}

/**
 * One-way verifier of a password. Returns a hex scrypt digest.
 * NOT reversible to the password — safe to store in plaintext.
 * Used for vault-keycheck.json and vault-key-pin.json.
 *
 * @param {string} password
 * @param {Buffer|string} salt — Buffer or hex string
 * @returns {string} hex digest (32 bytes)
 */
export function scryptVerifier(password, salt) {
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt), 'hex');
  return scryptSync(password, saltBuf, 32, { ...SCRYPT_PARAMS }).toString('hex');
}
