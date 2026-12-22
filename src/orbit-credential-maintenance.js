// ============================================================
// Orbit — scoped OS credential maintenance
// ============================================================
// Scoped config directories used to put permanent, hash-suffixed account names
// in the OS credential store. The hashes cannot be reversed, so callers supply
// every config directory that is still live and this module hashes those paths
// before classifying credentials. Credential VALUES never leave keytar here.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const ORBIT_CREDENTIAL_SERVICE = 'com.sivants.orbit';
export const DEFAULT_VAULT_ACCOUNT = 'vault-master-password';
export const DEFAULT_RECOVERY_ACCOUNT = 'vault-recovery-passphrase';
export const CONTENT_KEY_ACCOUNT = 'agent-sessions-content-key';
export const SCOPED_CREDENTIAL_WARNING_THRESHOLD = 25;

const SCOPED_ACCOUNT = /^(vault-master-password|vault-recovery-passphrase):([a-f0-9]{12})$/;
const PROTECTED_ACCOUNTS = new Set([
  DEFAULT_VAULT_ACCOUNT,
  DEFAULT_RECOVERY_ACCOUNT,
  CONTENT_KEY_ACCOUNT,
]);

export function scopedConfigDirHash(configDir) {
  return createHash('sha256').update(resolve(String(configDir))).digest('hex').slice(0, 12);
}

export function classifyOrbitCredentials(credentials, { configDirs = [], pathExists = existsSync } = {}) {
  const liveHashes = new Set(
    configDirs
      .filter((configDir) => typeof configDir === 'string' && configDir && pathExists(configDir))
      .map(scopedConfigDirHash),
  );
  const result = { live: [], orphaned: [], protected: [], unknown: [] };
  for (const credential of credentials || []) {
    const account = String(credential?.account || '');
    const scoped = account.match(SCOPED_ACCOUNT);
    if (scoped) {
      result[liveHashes.has(scoped[2]) ? 'live' : 'orphaned'].push(account);
    } else if (PROTECTED_ACCOUNTS.has(account)) {
      result.protected.push(account);
    } else {
      result.unknown.push(account);
    }
  }
  return result;
}

export async function listOrbitCredentials({ keytar, service = ORBIT_CREDENTIAL_SERVICE } = {}) {
  if (!keytar || typeof keytar.findCredentials !== 'function') {
    return { ok: false, reason: 'credential-enumeration-unavailable', accounts: [] };
  }
  try {
    // keytar returns passwords too. Deliberately project only the account names.
    const credentials = await keytar.findCredentials(service);
    return { ok: true, accounts: (credentials || []).map(({ account }) => ({ account: String(account || '') })) };
  } catch (error) {
    return { ok: false, reason: `credential-enumeration-failed:${error?.message || 'unknown'}`, accounts: [] };
  }
}

export async function sweepScopedOrbitCredentials({ keytar, configDirs = [], deleteOrphans = false, logger = null } = {}) {
  const listed = await listOrbitCredentials({ keytar });
  if (!listed.ok) return { ...listed, classification: null, deleted: [] };
  const classification = classifyOrbitCredentials(listed.accounts, { configDirs });
  if (classification.unknown.length) {
    return { ok: false, reason: 'unrecognised-orbit-credential-account', classification, deleted: [] };
  }
  const deleted = [];
  if (deleteOrphans) {
    for (const account of classification.orphaned) {
      try {
        await keytar.deletePassword(ORBIT_CREDENTIAL_SERVICE, account);
        deleted.push(account);
      } catch (error) {
        logger?.(`[credential-maintenance] could not delete scoped credential ${account}: ${error?.message || 'unknown'}`);
        return { ok: false, reason: 'credential-delete-failed', classification, deleted };
      }
    }
  }
  return { ok: true, classification, deleted, dryRun: !deleteOrphans };
}

export async function removeLegacyScopedCredentialsForConfigDir({ keytar, configDir } = {}) {
  if (!keytar || typeof keytar.deletePassword !== 'function' || !configDir) return { ok: false, deleted: [] };
  const hash = scopedConfigDirHash(configDir);
  const accounts = [`${DEFAULT_VAULT_ACCOUNT}:${hash}`, `${DEFAULT_RECOVERY_ACCOUNT}:${hash}`];
  const deleted = [];
  for (const account of accounts) {
    try { await keytar.deletePassword(ORBIT_CREDENTIAL_SERVICE, account); deleted.push(account); } catch { /* teardown is best-effort */ }
  }
  return { ok: true, deleted };
}

// macOS is excluded on purpose. keytar's findCredentials() does not list the
// Keychain: it decrypts every item under the service, one SecItemCopyMatching
// per item. Scoped vault-master-password:<hash> items minted by other Orbit
// checkouts (worktrees, sandboxes, the /Applications build) carry an ACL that
// trusts *their* Electron binary, so each one raises a Keychain consent dialog
// for this binary. While a dialog is pending the Security framework holds the
// process-wide keychain lock, every other keytar call in the process blocks
// behind it, the vault worker times out and is terminate()d, and keytar's
// completion then runs inside a stopping Node environment where Napi::Error
// escapes as an uncaught C++ exception (SIGABRT). Observed 2026-09-03: every
// launch died 5-8s after boot until this check was gated. Windows Credential
// Manager, the store this warning exists for, enumerates without consent.
export function credentialEnumerationBlockedReason(platform = process.platform) {
  return platform === 'darwin' ? 'credential-enumeration-skipped-on-darwin' : null;
}

export async function warnIfScopedCredentialCountHigh({ keytar, logger = console.warn, threshold = SCOPED_CREDENTIAL_WARNING_THRESHOLD, platform = process.platform } = {}) {
  const blocked = credentialEnumerationBlockedReason(platform);
  if (blocked) return { ok: false, reason: blocked, accounts: [], count: null, warned: false };
  const listed = await listOrbitCredentials({ keytar });
  if (!listed.ok) return { ...listed, count: null, warned: false };
  const count = listed.accounts.length;
  if (count > threshold) {
    logger(`[credential-maintenance] ${count} Orbit OS credentials found (warning threshold ${threshold}). Legacy vault-master-password:<12-hex> scoped accounts are the likely cause; run node scripts/sweep-orbit-scoped-credentials.mjs --dry-run before the credential store fills.`);
    return { ok: true, count, warned: true };
  }
  return { ok: true, count, warned: false };
}
