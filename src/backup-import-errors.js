// Safe, stable error classes for the desktop backup import flow.  These
// messages are deliberately independent of filesystem and crypto errors so a
// malformed backup cannot disclose paths, parser details, or passphrases.

export const BACKUP_IMPORT_ERROR_CLASSES = Object.freeze({
  FILE_NOT_FOUND: 'file-not-found',
  UNREADABLE_FILE: 'unreadable-file',
  NOT_ORBIT_BACKUP: 'not-orbit-backup',
  MISSING_MANIFEST: 'missing-manifest',
  INVALID_MANIFEST: 'invalid-manifest',
  TRUNCATED_ARCHIVE: 'truncated-archive',
  INVALID_ARCHIVE: 'invalid-archive',
  WRONG_PASSPHRASE: 'wrong-passphrase',
});

const BACKUP_IMPORT_ERROR_MESSAGES = Object.freeze({
  [BACKUP_IMPORT_ERROR_CLASSES.FILE_NOT_FOUND]: 'Backup file could not be found. Choose the file again.',
  [BACKUP_IMPORT_ERROR_CLASSES.UNREADABLE_FILE]: 'Backup file could not be read. Check its permissions and try again.',
  [BACKUP_IMPORT_ERROR_CLASSES.NOT_ORBIT_BACKUP]: 'This file is not an Orbit backup.',
  [BACKUP_IMPORT_ERROR_CLASSES.MISSING_MANIFEST]: 'This backup is missing its manifest and cannot be imported.',
  [BACKUP_IMPORT_ERROR_CLASSES.INVALID_MANIFEST]: 'This backup has an invalid manifest and cannot be imported.',
  [BACKUP_IMPORT_ERROR_CLASSES.TRUNCATED_ARCHIVE]: 'This backup appears incomplete or truncated.',
  [BACKUP_IMPORT_ERROR_CLASSES.INVALID_ARCHIVE]: 'This backup archive is invalid and cannot be imported.',
  [BACKUP_IMPORT_ERROR_CLASSES.WRONG_PASSPHRASE]: 'Wrong passphrase — could not decrypt backup.',
});

const ENVELOPE_MAGIC = 'ORBT';
const ENVELOPE_HEADER_BYTES = 65;
// Even an empty ZIP has an end-of-central-directory record.  A shorter
// encrypted payload cannot contain a complete archive, regardless of key.
const MIN_ZIP_BYTES = 22;

export function backupImportError(errorClass) {
  const safeClass = BACKUP_IMPORT_ERROR_MESSAGES[errorClass]
    ? errorClass
    : BACKUP_IMPORT_ERROR_CLASSES.INVALID_ARCHIVE;
  return {
    ok: false,
    errorClass: safeClass,
    error: BACKUP_IMPORT_ERROR_MESSAGES[safeClass],
  };
}

export function backupImportErrorMessage(result) {
  if (result?.errorClass && BACKUP_IMPORT_ERROR_MESSAGES[result.errorClass]) {
    return BACKUP_IMPORT_ERROR_MESSAGES[result.errorClass];
  }
  // Keep the pre-classification response shape compatible without displaying
  // arbitrary native IPC text in the renderer.
  if (result?.wrongPassphrase) return BACKUP_IMPORT_ERROR_MESSAGES[BACKUP_IMPORT_ERROR_CLASSES.WRONG_PASSPHRASE];
  if (result?.error === 'Passphrase is required') return 'Passphrase is required.';
  if (result?.error === 'Invalid backup: missing manifest.json') return BACKUP_IMPORT_ERROR_MESSAGES[BACKUP_IMPORT_ERROR_CLASSES.MISSING_MANIFEST];
  if (result?.error === 'Archive manifest is invalid') return BACKUP_IMPORT_ERROR_MESSAGES[BACKUP_IMPORT_ERROR_CLASSES.INVALID_MANIFEST];
  return 'Could not analyze this backup. Check the file and try again.';
}

export function classifyBackupImportReadError(error) {
  return backupImportError(error?.code === 'ENOENT'
    ? BACKUP_IMPORT_ERROR_CLASSES.FILE_NOT_FOUND
    : BACKUP_IMPORT_ERROR_CLASSES.UNREADABLE_FILE);
}

export function classifyBackupImportEnvelope(fileBuf) {
  if (!Buffer.isBuffer(fileBuf) || fileBuf.length < 4) {
    return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.TRUNCATED_ARCHIVE);
  }
  if (fileBuf.subarray(0, 4).toString('ascii') !== ENVELOPE_MAGIC) {
    return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.NOT_ORBIT_BACKUP);
  }
  if (fileBuf.length < ENVELOPE_HEADER_BYTES + MIN_ZIP_BYTES) {
    return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.TRUNCATED_ARCHIVE);
  }
  if (fileBuf[4] !== 0x01) {
    return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.NOT_ORBIT_BACKUP);
  }
  return null;
}

export function classifyBackupImportManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.INVALID_MANIFEST);
  }
  // orbitVersion/exportedAt were added after the first backup format.  Keep
  // them optional so supported legacy backups remain importable.
  if (manifest.projectSlugs !== undefined && (!Array.isArray(manifest.projectSlugs)
    || manifest.projectSlugs.some((slug) => typeof slug !== 'string'))) {
    return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.INVALID_MANIFEST);
  }
  return null;
}

export function classifyBackupImportArchiveError(error) {
  const message = String(error?.message || '').toLowerCase();
  return backupImportError(/unexpected end|end of central directory|unexpected eof|unexpected end of input|incomplete|truncated/.test(message)
    ? BACKUP_IMPORT_ERROR_CLASSES.TRUNCATED_ARCHIVE
    : BACKUP_IMPORT_ERROR_CLASSES.INVALID_ARCHIVE);
}
