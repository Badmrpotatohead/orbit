import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  BACKUP_IMPORT_ERROR_CLASSES,
  backupImportErrorMessage,
  classifyBackupImportArchiveError,
  classifyBackupImportEnvelope,
  classifyBackupImportManifest,
  classifyBackupImportReadError,
} from '../src/backup-import-errors.js';

const C = BACKUP_IMPORT_ERROR_CLASSES;
const MAIN_SOURCE = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

test('backup envelope fixtures receive distinct native IPC error classes', () => {
  assert.equal(classifyBackupImportReadError({ code: 'ENOENT' }).errorClass, C.FILE_NOT_FOUND);
  assert.equal(classifyBackupImportReadError({ code: 'EACCES' }).errorClass, C.UNREADABLE_FILE);
  assert.equal(classifyBackupImportEnvelope(Buffer.from('plain text')).errorClass, C.NOT_ORBIT_BACKUP);
  assert.equal(classifyBackupImportEnvelope(Buffer.from('ORBT')).errorClass, C.TRUNCATED_ARCHIVE);
  assert.equal(classifyBackupImportEnvelope(Buffer.concat([Buffer.from('ORBT'), Buffer.from([1]), Buffer.alloc(81)])).errorClass, C.TRUNCATED_ARCHIVE);
  assert.equal(classifyBackupImportEnvelope(Buffer.concat([Buffer.from('ORBT'), Buffer.from([2]), Buffer.alloc(82)])).errorClass, C.NOT_ORBIT_BACKUP);
  assert.equal(classifyBackupImportEnvelope(Buffer.concat([Buffer.from('ORBT'), Buffer.from([1]), Buffer.alloc(60)])).ok, false);
});

test('archive and manifest fixtures stay separate and do not expose parser details', () => {
  assert.equal(classifyBackupImportArchiveError(new Error('unexpected end of central directory')).errorClass, C.TRUNCATED_ARCHIVE);
  assert.equal(classifyBackupImportArchiveError(new Error('invalid zip structure')).errorClass, C.INVALID_ARCHIVE);
  assert.equal(classifyBackupImportManifest(null).errorClass, C.INVALID_MANIFEST);
  assert.equal(classifyBackupImportManifest({ projectSlugs: ['orbit'] }), null);
  assert.equal(classifyBackupImportManifest({ projectSlugs: ['legacy'], exportedAt: undefined }), null, 'supported legacy manifests remain valid');
  assert.equal(classifyBackupImportManifest({ projectSlugs: [42] }).errorClass, C.INVALID_MANIFEST);

  const results = [
    classifyBackupImportReadError({ code: 'EACCES' }),
    classifyBackupImportEnvelope(Buffer.from('plain text')),
    classifyBackupImportArchiveError(new Error('unexpected end of file')),
  ];
  for (const result of results) {
    assert.doesNotMatch(result.error, /[A-Za-z]:\\|\/|passphrase|secret|electron-ipc/i);
  }
});

test('renderer compatibility fallback never displays arbitrary native IPC text', () => {
  assert.equal(backupImportErrorMessage({ errorClass: C.FILE_NOT_FOUND }), 'Backup file could not be found. Choose the file again.');
  assert.equal(backupImportErrorMessage({ error: 'C:\\sensitive\\backup.orbitbackup: EACCES' }), 'Could not analyze this backup. Check the file and try again.');
  assert.equal(backupImportErrorMessage({ wrongPassphrase: true }), 'Wrong passphrase — could not decrypt backup.');
});

test('native backup IPC returns structured safe failures instead of prompt-launch copy', () => {
  const start = MAIN_SOURCE.indexOf("ipcMain.handle('backup:importAnalyze'");
  const end = MAIN_SOURCE.indexOf("/** Import step 3: apply the merge */", start);
  assert.ok(start >= 0 && end > start);
  const handler = MAIN_SOURCE.slice(start, end);
  assert.match(handler, /classifyBackupImportReadError/);
  assert.match(handler, /classifyBackupImportEnvelope/);
  assert.match(handler, /classifyBackupImportManifest/);
  assert.match(handler, /classifyBackupImportArchiveError/);
  assert.match(handler, /backupImportError\(/);
  assert.doesNotMatch(handler, /_ipcUserFacingError/);
});
