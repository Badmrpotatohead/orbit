// ============================================================
// Orbit — Vault Restore (from a recovery-passphrase-sealed backup)
// ============================================================
// Restore takes a backup file produced by src/vault-backup.js and
// makes the live vault be that backup's contents again.
//
// For a version-2 backup with a recovery block, restore:
//   1. unwraps the master password with the user's recovery passphrase
//   2. INDEPENDENTLY verifies that key decrypts the embedded snapshot
//   3. writes the snapshot into vault.json
//   4. re-enters the proven atomic re-key path — rekeyVault() from
//      #2156 (commit 785e5aa) — which writes the keychain, verifies a
//      readback, atomically renames, and re-pins. Restore does NOT
//      reimplement that sequence.
//
// version-1 backups (and version-2 with recovery:null) carry no
// recovery key; restore reports that rather than crashing.
//
// This module is the single restore→rekeyVault call site. It does not
// modify vault.js / vault-key.js / vault-pin.js.

import {
  closeSync,
  existsSync,
  copyFileSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import { vaultPath } from './paths.js';
import { tryDecryptVault } from './vault-cipher.js';
import { unwrapMasterPassword } from './vault-recovery.js';
import { rekeyVault } from './vault.js';
import { getCachedMasterPassword, getVaultMasterPassword, getVaultMasterPasswordFileLegacy } from './vault-key.js';
import { normalizeBackupEntry } from './vault-backup.js';
import { log } from './logger.js';
import { parseVaultEnvelopeText, writeVaultFileAtomic } from './vault-file-integrity.js';

function restoreFailure(originalError, state, rollbackError = null) {
  const stateMessage = {
    'old-bytes-restored': 'old vault bytes were restored',
    'prior-absence-restored': 'the prior absence of vault.json was restored',
    'new-bytes-published': 'new vault bytes remain published',
    'final-state-unknown': 'the final vault.json state is unknown',
  }[state];
  const rollbackMessage = rollbackError
    ? ` Rollback also failed (${rollbackError.message}).`
    : '';
  const error = new Error(
    `restore: re-key failed — ${stateMessage}. Original failure: ${originalError.message}.${rollbackMessage}`,
    { cause: originalError },
  );
  error.code = 'VAULT_RESTORE_REKEY_FAILED';
  error.vaultState = state;
  error.oldBytesRestored = state === 'old-bytes-restored';
  error.priorAbsenceRestored = state === 'prior-absence-restored';
  error.newBytesPublished = state === 'new-bytes-published';
  error.finalStateUnknown = state === 'final-state-unknown';
  if (rollbackError) error.rollbackError = rollbackError;
  return error;
}

function verifiedRollbackArtifact(ops, now) {
  if (!ops.existsSync(vaultPath)) {
    return { existed: false, bytes: null, path: null };
  }

  const previousBytes = ops.readFileSync(vaultPath);
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const artifactPath = `${vaultPath}.pre-restore-${stamp}-${process.pid}-${Math.random().toString(16).slice(2)}.bak`;
  let descriptor = null;
  try {
    ops.copyFileSync(vaultPath, artifactPath, fsConstants.COPYFILE_EXCL);
    descriptor = ops.openSync(artifactPath, 'r+');
    ops.fsyncSync(descriptor);
    ops.closeSync(descriptor);
    descriptor = null;
    const verifiedBytes = ops.readFileSync(artifactPath);
    if (!Buffer.isBuffer(verifiedBytes) || !verifiedBytes.equals(previousBytes)) {
      throw new Error('pre-restore backup readback did not match the live vault');
    }
    log('[vault-restore] durable pre-restore backup written: ' + artifactPath);
    return { existed: true, bytes: previousBytes, path: artifactPath };
  } catch (cause) {
    try { if (descriptor !== null) ops.closeSync(descriptor); } catch { /* best effort */ }
    try { if (ops.existsSync(artifactPath)) ops.unlinkSync(artifactPath); } catch { /* best effort */ }
    const error = new Error(
      `restore: could not create and verify a durable rollback artifact; nothing was changed (${cause.message}).`,
      { cause },
    );
    error.code = 'VAULT_RESTORE_ROLLBACK_UNAVAILABLE';
    error.vaultState = 'old-bytes-intact';
    error.rollbackAvailable = false;
    throw error;
  }
}

function restoreRollbackArtifact(plan, ops) {
  const artifactBytes = ops.readFileSync(plan.path);
  if (!Buffer.isBuffer(artifactBytes) || !artifactBytes.equals(plan.bytes)) {
    throw new Error('rollback artifact no longer matches the verified pre-restore bytes');
  }

  const temporary = `${vaultPath}.restore-rollback-${process.pid}-${Math.random().toString(16).slice(2)}`;
  let descriptor = null;
  try {
    ops.copyFileSync(plan.path, temporary, fsConstants.COPYFILE_EXCL);
    descriptor = ops.openSync(temporary, 'r+');
    ops.fsyncSync(descriptor);
    ops.closeSync(descriptor);
    descriptor = null;
    const temporaryBytes = ops.readFileSync(temporary);
    if (!Buffer.isBuffer(temporaryBytes) || !temporaryBytes.equals(plan.bytes)) {
      throw new Error('rollback temporary file did not match the verified pre-restore bytes');
    }
    ops.renameSync(temporary, vaultPath);
    const restoredBytes = ops.readFileSync(vaultPath);
    if (!Buffer.isBuffer(restoredBytes) || !restoredBytes.equals(plan.bytes)) {
      throw new Error('restored vault did not match the verified pre-restore bytes');
    }
  } catch (error) {
    try { if (descriptor !== null) ops.closeSync(descriptor); } catch { /* best effort */ }
    try { if (ops.existsSync(temporary)) ops.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}

function observeFailedRestore(plan, publishedBytes, ops) {
  if (!ops.existsSync(vaultPath)) {
    return plan.existed ? 'final-state-unknown' : 'prior-absence-restored';
  }
  let currentBytes;
  try { currentBytes = ops.readFileSync(vaultPath); }
  catch { return 'final-state-unknown'; }
  if (plan.existed && Buffer.isBuffer(currentBytes) && currentBytes.equals(plan.bytes)) {
    return 'old-bytes-restored';
  }
  if (Buffer.isBuffer(currentBytes) && currentBytes.equals(publishedBytes)) {
    return 'new-bytes-published';
  }
  return 'final-state-unknown';
}

/**
 * List backup files in <orbitDir>/vault-backups, newest first, with a
 * lightweight header summary (version + whether a recovery key is
 * present). Malformed files are skipped, never thrown on.
 */
export function listVaultBackups(orbitDir) {
  const dir = join(orbitDir, 'vault-backups');
  if (!existsSync(dir)) return [];
  let files;
  try {
    files = readdirSync(dir).filter(f => f.startsWith('vault-backup-') && f.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const path = join(dir, f);
    let normalized = null;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      normalized = normalizeBackupEntry({ ...parsed, file: f, path });
    } catch {
      normalized = null;
    }
    if (normalized) out.push({ ...normalized, path });
  }
  // ISO-timestamped filenames sort lexicographically; newest first.
  return out.sort((a, b) => b.file.localeCompare(a.file));
}

/**
 * Restore the live vault from a backup file.
 *
 * @param {string} backupFilePath  absolute path to a vault-backup-*.json
 * @param {string} [recoveryPassphrase]  required for version-2 sealed backups
 * @param {{fsOps?:object, rekeyVaultFn?:Function, writeVaultFileAtomicFn?:Function, now?:Function}} [testOverrides]
 *   Test-only failure injection. Production callers leave this omitted.
 * @returns {Promise<{ok:boolean, restored:boolean, version:number, message:string}>}
 */
export async function restoreVaultFromBackup(backupFilePath, recoveryPassphrase, testOverrides = {}) {
  const ops = {
    closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync,
    renameSync, unlinkSync,
    ...(testOverrides.fsOps || {}),
  };
  const rekeyVaultFn = testOverrides.rekeyVaultFn || rekeyVault;
  const writeVaultFileAtomicFn = testOverrides.writeVaultFileAtomicFn || writeVaultFileAtomic;
  const now = testOverrides.now || (() => new Date());

  if (!backupFilePath || !existsSync(backupFilePath)) {
    throw new Error('restore: backup file not found: ' + backupFilePath);
  }
  let backup;
  try {
    backup = JSON.parse(readFileSync(backupFilePath, 'utf8'));
  } catch (e) {
    throw new Error('restore: backup file is not valid JSON (' + e.message + ').');
  }
  const version = Number(backup.version) || 1;
  if (!backup.vault || typeof backup.vault !== 'string') {
    throw new Error('restore: backup contains no vault snapshot.');
  }
  let embedded;
  try {
    embedded = JSON.parse(backup.vault);
  } catch {
    throw new Error('restore: the embedded vault snapshot is not valid JSON.');
  }

  const hasRecovery = version >= 2 && !!backup.recovery && typeof backup.recovery === 'object';
  let liveVaultDamaged = !existsSync(vaultPath);
  if (!liveVaultDamaged) {
    try { parseVaultEnvelopeText(readFileSync(vaultPath, 'utf8'), vaultPath); }
    catch (error) { liveVaultDamaged = error?.code === 'VAULT_DAMAGED'; }
  }

  // ── version-1, or version-2 with recovery:null — no recovery key ──
  let unwrapped;
  if (!hasRecovery) {
    // A damaged live file can engage the normal write gate. Recovery is
    // read-only until the backup has independently decrypted, so obtain the
    // saved candidate without asking the damaged live file to authorize it.
    unwrapped = getCachedMasterPassword();
    if (!unwrapped) {
      try { unwrapped = getVaultMasterPasswordFileLegacy(); } catch { unwrapped = null; }
    }
    if (!unwrapped) {
      try { unwrapped = await getVaultMasterPassword(); } catch { unwrapped = null; }
    }
    if (!unwrapped || !tryDecryptVault(embedded, unwrapped)) {
      return {
        ok: false,
        restored: false,
        version,
        message:
          'This backup has no recovery key' +
          (version >= 2
            ? ' (it was saved before a recovery passphrase was set)'
            : ' (legacy version-1 backup)') +
          ', and your current vault key does not open it. It cannot be restored.',
      };
    }
    if (!liveVaultDamaged) {
      return {
        ok: true,
        restored: false,
        version,
        message:
          'Legacy backup — it has no recovery key, but it opens with your ' +
          'current vault key. Nothing needs to be restored unless the live ' +
          'vault is damaged.',
      };
    }
  } else {
    // ── version-2 sealed backup — unwrap with the recovery passphrase ──
    if (!recoveryPassphrase) {
      throw new Error('restore: this backup needs your recovery passphrase.');
    }
    try {
      unwrapped = unwrapMasterPassword(backup.recovery, recoveryPassphrase);
    } catch {
      throw new Error(
        'restore: wrong recovery passphrase — the backup could not be unsealed. ' +
        'Nothing was changed.',
      );
    }
  }
  // INDEPENDENT verification — the unwrapped key must decrypt the
  // embedded snapshot before anything touches the live vault.
  if (!tryDecryptVault(embedded, unwrapped)) {
    throw new Error(
      "restore: the unsealed key does not decrypt this backup's vault " +
      'snapshot. Nothing was changed.',
    );
  }

  // No live byte is replaced until a flushed, byte-for-byte verified rollback
  // artifact exists. Prior absence is itself the rollback plan: remove any
  // newly published vault if the later re-key does not complete.
  const rollbackPlan = verifiedRollbackArtifact(ops, now);
  const publishedBytes = Buffer.from(backup.vault, 'utf8');

  // Write the backup snapshot into vault.json, then re-enter the proven
  // atomic re-key path (#2156 rekeyVault). currentPassword is the
  // unwrapped key (vault.json now holds the snapshot under it); repin
  // makes the restored key the pinned anchor.
  await writeVaultFileAtomicFn(vaultPath, backup.vault, { log });
  try {
    await rekeyVaultFn(unwrapped, { repin: true, currentPassword: unwrapped });
  } catch (originalError) {
    let rollbackError = null;
    try {
      if (rollbackPlan.existed) restoreRollbackArtifact(rollbackPlan, ops);
      else if (ops.existsSync(vaultPath)) ops.unlinkSync(vaultPath);
    } catch (error) {
      rollbackError = error;
    }
    const state = observeFailedRestore(rollbackPlan, publishedBytes, ops);
    throw restoreFailure(originalError, state, rollbackError);
  }

  return {
    ok: true,
    restored: true,
    version,
    message: 'Vault restored from backup and re-keyed; the restored key is pinned.',
  };
}
