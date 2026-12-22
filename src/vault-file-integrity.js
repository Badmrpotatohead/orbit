// ============================================================
// Orbit — Vault file integrity + atomic publication
// ============================================================
// The live vault path is never opened for writing. A complete encrypted
// envelope is written beside it, flushed, read back, validated, and only then
// atomically renamed over the live file.

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const VAULT_ENVELOPE_KEYS = Object.freeze(['v', 'salt', 'iv', 'tag', 'data']);
const MIN_FREE_SPACE_OVERHEAD_BYTES = 4096;

export class VaultDamagedError extends Error {
  constructor(message, { damageKind = 'unknown', path = null } = {}) {
    super(message);
    this.name = 'VaultDamagedError';
    this.code = 'VAULT_DAMAGED';
    this.vaultDamaged = true;
    this.damageKind = damageKind;
    this.path = path;
  }
}

export function inspectVaultEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, damageKind: 'missing-envelope', reason: 'expected an encrypted vault object' };
  }
  const missing = VAULT_ENVELOPE_KEYS.filter((key) => {
    if (!(key in value)) return true;
    if (key === 'v') return !Number.isInteger(value[key]) || value[key] < 1;
    return typeof value[key] !== 'string' || value[key].length === 0;
  });
  if (missing.length > 0) {
    return { ok: false, damageKind: 'missing-envelope-keys', reason: `missing or empty envelope keys: ${missing.join(', ')}`, missing };
  }
  return { ok: true };
}

export function parseVaultEnvelopeText(text, filePath = null) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') === 0) {
    throw new VaultDamagedError('Vault file is damaged (zero bytes).', { damageKind: 'zero-byte', path: filePath });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new VaultDamagedError('Vault file is damaged (invalid JSON).', { damageKind: 'invalid-json', path: filePath });
  }
  const inspection = inspectVaultEnvelope(parsed);
  if (!inspection.ok) {
    throw new VaultDamagedError(`Vault file is damaged (${inspection.reason}).`, {
      damageKind: inspection.damageKind,
      path: filePath,
    });
  }
  return parsed;
}

function availableBytes(statfs) {
  const blocks = typeof statfs.bavail === 'bigint' ? statfs.bavail : BigInt(statfs.bavail || 0);
  const blockSizeValue = statfs.bsize ?? statfs.frsize ?? 0;
  const blockSize = typeof blockSizeValue === 'bigint' ? blockSizeValue : BigInt(blockSizeValue || 0);
  return blocks * blockSize;
}

function makeRefusal(message, code) {
  const error = new Error(message);
  error.code = code;
  error.vaultWriteRefused = true;
  return error;
}

/**
 * Atomically publish one serialized encrypted vault envelope.
 * `beforePublish` and `fsOps` are test seams used by the kill/ENOSPC proofs.
 */
export async function writeVaultFileAtomic(filePath, serialized, {
  log = () => {},
  restrictFile = null,
  beforePublish = null,
  fsOps = {},
} = {}) {
  const ops = {
    closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync,
    statfsSync, statSync, unlinkSync, writeFileSync,
    ...fsOps,
  };
  const bytes = Buffer.byteLength(typeof serialized === 'string' ? serialized : '', 'utf8');
  if (bytes === 0) {
    const error = makeRefusal(`[vault] REFUSED destructive write to ${filePath}: serialized payload is empty.`, 'VAULT_WRITE_EMPTY');
    log(error.message);
    throw error;
  }
  // Validate before any filesystem mutation and repeat from disk after fsync.
  parseVaultEnvelopeText(serialized, filePath);

  let existingBytes = 0;
  if (ops.existsSync(filePath)) {
    existingBytes = Number(ops.statSync(filePath).size) || 0;
    if (existingBytes > 0 && bytes <= existingBytes * 0.10) {
      const error = makeRefusal(
        `[vault] REFUSED destructive write to ${filePath}: ${bytes} bytes would replace ${existingBytes} bytes (at most 10%).`,
        'VAULT_WRITE_SHRINK_REFUSED',
      );
      log(error.message);
      throw error;
    }
  }

  const freeBytes = availableBytes(ops.statfsSync(dirname(filePath)));
  const requiredBytes = BigInt(bytes + MIN_FREE_SPACE_OVERHEAD_BYTES);
  if (freeBytes < requiredBytes) {
    const error = makeRefusal(
      `[vault] REFUSED write to ${filePath}: insufficient free space (${freeBytes} available, ${requiredBytes} required).`,
      'ENOSPC',
    );
    log(error.message);
    throw error;
  }

  const temporary = join(
    dirname(filePath),
    `.${basename(filePath)}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  let descriptor = null;
  try {
    descriptor = ops.openSync(temporary, 'wx', 0o600);
    ops.writeFileSync(descriptor, serialized, 'utf8');
    ops.fsyncSync(descriptor);
    ops.closeSync(descriptor);
    descriptor = null;

    if (restrictFile && await restrictFile(temporary) !== true) {
      throw new Error('Unable to secure temporary vault file permissions.');
    }
    const verifiedText = ops.readFileSync(temporary, 'utf8');
    parseVaultEnvelopeText(verifiedText, temporary);
    if (Buffer.byteLength(verifiedText, 'utf8') !== bytes) {
      throw new Error('Temporary vault size changed before publish.');
    }
    if (typeof beforePublish === 'function') await beforePublish(temporary, filePath);
    ops.renameSync(temporary, filePath);
    return { ok: true, bytes, previousBytes: existingBytes };
  } catch (error) {
    try { if (descriptor !== null) ops.closeSync(descriptor); } catch { /* best effort */ }
    try { if (ops.existsSync(temporary)) ops.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}

export function findNewestUsableVaultBackup(orbitDir, { canUseEnvelope = () => true } = {}) {
  const backupDir = join(orbitDir, 'vault-backups');
  let files = [];
  try {
    files = readdirSync(backupDir)
      .filter((file) => /^vault-backup-.*\.json$/.test(file))
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return null;
  }
  for (const file of files) {
    try {
      const path = join(backupDir, file);
      const backup = JSON.parse(readFileSync(path, 'utf8'));
      if (typeof backup.vault !== 'string' || backup.vault.length === 0) continue;
      const envelope = parseVaultEnvelopeText(backup.vault, path);
      const recoveryKeys = ['salt', 'iv', 'tag', 'wrappedKey'];
      const hasRecovery = !!(Number(backup.version) >= 2
        && backup.recovery
        && typeof backup.recovery === 'object'
        && recoveryKeys.every((key) => typeof backup.recovery[key] === 'string' && backup.recovery[key].length > 0));
      if (!hasRecovery && !canUseEnvelope(envelope, backup)) continue;
      return {
        file,
        createdAt: typeof backup.createdAt === 'string' ? backup.createdAt : null,
        hasRecovery,
        sizeBytes: Buffer.byteLength(backup.vault, 'utf8'),
      };
    } catch {
      // Keep looking: malformed backups are not restore offers.
    }
  }
  return null;
}
