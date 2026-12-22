// ============================================================
// Orbit — Agent Sessions content encryption
// ============================================================
// Spec v0.4 section 10.1: content-bearing Session fields are "encrypted at rest
// with an Orbit-owned key protected by the OS credential facility."
//
// KEY OWNERSHIP: this deliberately does NOT reuse the vault master password.
//
//   * The vault password gates the user's third-party secrets. Coupling transcript
//     readability to it would mean a locked vault silently disables Session
//     history, and an unlocked vault widens what a compromised vault prompt
//     reaches. They protect different things and should fail independently.
//   * The vault key is derived from a user password via scrypt. This key is 32
//     bytes of CSPRNG output handed straight to the OS credential store, so there
//     is no password to guess and no KDF cost on every transcript read.
//
// The key lives in the same OS facility the vault uses (keytar → Windows
// Credential Manager / macOS Keychain / libsecret) under a distinct account name.
//
// HONEST DEGRADATION. If the credential facility is unavailable, this module
// refuses to produce a key. It never falls back to a fixed key, a file on disk, or
// plaintext. A Session that cannot encrypt simply cannot record: the caller drops
// to the spec's RAW_UNRECORDED_ONLY transcript outcome, which is a truthful,
// already-defined degraded state. Writing plaintext would silently convert a
// stated privacy promise into a lie, which section 2.2 forbids.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { getSecureStore } from '../secure-store.js';

const require = createRequire(import.meta.url);

export const CONTENT_KEY_SERVICE = 'com.sivants.orbit';
export const CONTENT_KEY_ACCOUNT = 'agent-sessions-content-key';
export const CONTENT_ENVELOPE_VERSION = 1;

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;

let _keytarRef;
let _keytarLoadError = null;
let _cachedKey = null;

function secureStoreFailureReason(operation, error) {
  // Native Windows keytar failures often have no `code`; retain the OS message
  // so the UI explains an exhausted/unavailable credential store. Never include
  // a credential value: keytar errors contain operation metadata only.
  return `os-credential-${operation}-failed:${error?.message || error?.code || 'unknown'}`;
}

// A WSL helper node has no keytar: its artifact deliberately ships without it
// (build-artifact.mjs excludes it, there is no keyring daemon on a headless
// distro) and its OS credential facility is the root-owned credential broker,
// which holds exactly one secret, the node's vault credential. The content key
// is derived from that secret with HKDF under this module's own service/account
// labels: still protected by the OS facility, still distinct key material from
// the vault key, never a file, never plaintext. Derived keys are read, never
// written, so the mint/write-back path below is not taken on a node.
function brokerKeyFacility(store) {
  return {
    async getPassword(service, account) {
      const secret = await store.get();
      if (secret === null || secret === undefined || secret === '') {
        throw new Error('the credential broker holds no vault credential yet');
      }
      const derived = hkdfSync('sha256', String(secret), service, account, KEY_BYTES);
      return Buffer.from(derived).toString('base64');
    },
    async setPassword() {
      throw new Error('a broker-derived content key is never written');
    },
  };
}

function loadKeytar() {
  if (_keytarRef !== undefined) return _keytarRef;
  const store = getSecureStore();
  if (store) {
    _keytarRef = brokerKeyFacility(store);
    return _keytarRef;
  }
  try {
    _keytarRef = require('keytar');
  } catch (error) {
    // A broken or absent native binding must degrade to "no transcript", never to
    // an unencrypted one. The error is retained for the honest UI message.
    _keytarLoadError = error;
    _keytarRef = null;
  }
  return _keytarRef;
}

export function contentKeyBackendError() {
  return _keytarLoadError ? String(_keytarLoadError.message || _keytarLoadError) : null;
}

/**
 * Fetch (or on first use, mint) the Orbit-owned content key.
 *
 * @returns {Promise<{ok: true, key: Buffer} | {ok: false, reason: string}>}
 */
export async function getContentKey({ keytarImpl = null, generateKey = null } = {}) {
  if (_cachedKey) return { ok: true, key: _cachedKey };
  const keytar = keytarImpl || loadKeytar();
  if (!keytar) return { ok: false, reason: 'os-credential-facility-unavailable' };

  let stored = null;
  try {
    stored = await keytar.getPassword(CONTENT_KEY_SERVICE, CONTENT_KEY_ACCOUNT);
  } catch (error) {
    return { ok: false, reason: secureStoreFailureReason('read', error) };
  }

  if (stored) {
    let decoded;
    try {
      decoded = Buffer.from(String(stored), 'base64');
    } catch {
      return { ok: false, reason: 'content-key-corrupt' };
    }
    if (decoded.length !== KEY_BYTES) return { ok: false, reason: 'content-key-wrong-length' };
    _cachedKey = decoded;
    return { ok: true, key: _cachedKey };
  }

  const minted = generateKey ? generateKey(KEY_BYTES) : randomBytes(KEY_BYTES);
  if (!Buffer.isBuffer(minted) || minted.length !== KEY_BYTES) {
    return { ok: false, reason: 'content-key-generation-failed' };
  }
  try {
    await keytar.setPassword(CONTENT_KEY_SERVICE, CONTENT_KEY_ACCOUNT, minted.toString('base64'));
  } catch (error) {
    return { ok: false, reason: secureStoreFailureReason('write', error) };
  }

  // Read back rather than trusting a bare resolve, mirroring vault-key.js's
  // refusal to trust an unverified credential-store success.
  let verify = null;
  try {
    verify = await keytar.getPassword(CONTENT_KEY_SERVICE, CONTENT_KEY_ACCOUNT);
  } catch {
    return { ok: false, reason: 'content-key-writeback-unverified' };
  }
  const verified = verify ? Buffer.from(String(verify), 'base64') : Buffer.alloc(0);
  if (verified.length !== KEY_BYTES || !timingSafeEqual(verified, minted)) {
    return { ok: false, reason: 'content-key-writeback-mismatch' };
  }

  _cachedKey = minted;
  return { ok: true, key: _cachedKey };
}

/**
 * Encrypt a JSON-serialisable value into a compact envelope string.
 *
 * The envelope is stored as a single TEXT column value so a `_enc` column never
 * needs to be parsed to be moved, counted or deleted.
 */
export function encryptContent(key, value) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error('content-key-invalid');
  const plaintext = Buffer.from(JSON.stringify(value === undefined ? null : value), 'utf8');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${CONTENT_ENVELOPE_VERSION}.${iv.toString('base64url')}.${tag.toString('base64url')}.${data.toString('base64url')}`;
}

/**
 * Decrypt an envelope. Returns `{ok:false}` rather than throwing, so a single
 * damaged row cannot take down a transcript listing.
 */
export function decryptContent(key, envelope) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) return { ok: false, reason: 'content-key-invalid' };
  const text = String(envelope || '');
  const parts = text.split('.');
  if (parts.length !== 4 || parts[0] !== `v${CONTENT_ENVELOPE_VERSION}`) {
    return { ok: false, reason: 'content-envelope-malformed' };
  }
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const data = Buffer.from(parts[3], 'base64url');
    if (iv.length !== IV_BYTES) return { ok: false, reason: 'content-envelope-iv-invalid' };
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(data), decipher.final()]);
    return { ok: true, value: JSON.parse(plaintext.toString('utf8')) };
  } catch {
    // GCM tag mismatch, truncation, or a foreign key. All are "cannot read",
    // never "read something approximate".
    return { ok: false, reason: 'content-envelope-unreadable' };
  }
}

/**
 * Drop the in-memory key. Called on app lock, user switch and transcript deletion
 * so decrypted state does not outlive the reason it existed (section 10.1).
 */
export function forgetContentKey() {
  if (_cachedKey) _cachedKey.fill(0);
  _cachedKey = null;
}

export function _setContentKeyForTests(key) {
  _cachedKey = Buffer.isBuffer(key) ? key : null;
}

export function _resetContentCryptoForTests() {
  _cachedKey = null;
  _keytarRef = undefined;
  _keytarLoadError = null;
}
