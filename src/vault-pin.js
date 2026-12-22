// ============================================================
// Orbit — Vault Key Pin (user-designated master-key anchor)
// ============================================================
// "Pinning" the vault key records a one-way verifier of the master
// password the user has explicitly chosen. From then on Orbit refuses
// to start, write, or re-key the vault under any password whose
// verifier does not match the pin — the key can never be silently
// regenerated or overwritten by a random initVault path.
//
// The pin file (~/.orbit/vault-key-pin.json) stores ONLY:
//   { pinnedAt, verifier, pinSalt, keychainService, keychainAccount,
//     vaultFingerprint }
// `verifier` is scrypt(masterPassword, pinSalt) — one-way, NOT the
// password, safe in plaintext. The plaintext master password is never
// written here. See context/audits/audit-vault-key-drift.md.

import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { vaultPinPath, vaultPath } from './paths.js';
import { scryptVerifier } from './vault-cipher.js';
import { KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT } from './vault-key.js';

/**
 * sha256 fingerprint of the live vault.json's salt+iv. A cheap sanity
 * value recorded at pin time — lets a later check notice the vault
 * file itself was swapped. Returns null when vault.json is absent or
 * unreadable.
 */
export function getVaultFingerprint() {
  try {
    if (!existsSync(vaultPath)) return null;
    const stored = JSON.parse(readFileSync(vaultPath, 'utf8'));
    if (!stored || !stored.salt || !stored.iv) return null;
    return createHash('sha256')
      .update(String(stored.salt) + ':' + String(stored.iv))
      .digest('hex');
  } catch {
    return null;
  }
}

/**
 * Read and parse the pin file. Returns null when no pin exists or the
 * file is unreadable / malformed.
 */
export function readPin() {
  if (!existsSync(vaultPinPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(vaultPinPath, 'utf8'));
    if (!parsed || typeof parsed.verifier !== 'string' || typeof parsed.pinSalt !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** True when a (well-formed) pin file exists. */
export function pinExists() {
  return readPin() !== null;
}

/**
 * Write the pin file from the given master password. A fresh 32-byte
 * random salt is generated; only the one-way verifier is persisted.
 *
 * @param {string} masterPassword
 * @returns {object} the written pin payload
 */
export function writePin(masterPassword) {
  if (!masterPassword || typeof masterPassword !== 'string') {
    throw new Error('writePin: master password must be a non-empty string');
  }
  const pinSalt = randomBytes(32);
  const payload = {
    pinnedAt: new Date().toISOString(),
    verifier: scryptVerifier(masterPassword, pinSalt),
    pinSalt: pinSalt.toString('hex'),
    keychainService: KEYCHAIN_SERVICE,
    keychainAccount: KEYCHAIN_ACCOUNT,
    vaultFingerprint: getVaultFingerprint(),
  };
  writeFileSync(vaultPinPath, JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

/**
 * Compare a candidate password against the pin verifier.
 * @returns {'match'|'mismatch'|'absent'}
 */
export function verifyPin(candidatePassword) {
  const pin = readPin();
  if (!pin) return 'absent';
  if (!candidatePassword) return 'mismatch';
  let computed;
  try {
    computed = scryptVerifier(candidatePassword, pin.pinSalt);
  } catch {
    return 'mismatch';
  }
  return computed === pin.verifier ? 'match' : 'mismatch';
}

/**
 * Remove the pin file. Destructive — drops the safety anchor. Callers
 * (CLI `orbit vault unpin`, Settings) must require explicit user
 * confirmation. Best-effort; returns true if no pin remains afterward.
 */
export function removePin() {
  try {
    if (existsSync(vaultPinPath)) unlinkSync(vaultPinPath);
  } catch {
    /* best-effort */
  }
  return !existsSync(vaultPinPath);
}
