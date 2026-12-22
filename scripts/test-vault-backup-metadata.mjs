import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  decorateBackupsForApi,
  normalizeBackupEntry,
  readBackupEntryFile,
} from '../src/vault-backup.js';
import { listVaultBackups } from '../src/vault-restore.js';
import { buildVaultSafetyChecks } from '../src/vault-safety-checks.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-vault-backup-test-'));

try {
  const legacy = normalizeBackupEntry({
    file: 'vault-backup-2026-05-20T03-00-00-000Z.json',
    version: 2,
    createdAt: '2026-05-20T03:00:00.000Z',
    recovery: null,
  });
  assert.equal(legacy.kind, 'manual');
  assert.equal(legacy.sizeBytes, 0);
  assert.equal(legacy.location, 'Local');
  assert.equal(legacy.phraseLoadedAtBackup, false);

  const malformedPath = join(root, 'vault-backup-bad.json');
  writeFileSync(malformedPath, '{not json', 'utf8');
  assert.equal(await readBackupEntryFile(malformedPath), null);

  assert.deepEqual(decorateBackupsForApi([]), []);

  const backupDir = join(root, 'vault-backups');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(
    join(backupDir, 'vault-backup-2026-05-21T03-00-00-000Z.json'),
    JSON.stringify({
      version: 2,
      createdAt: '2026-05-21T03:00:00.000Z',
      kind: 'auto',
      sizeBytes: 11,
      location: 'Local',
      phraseLoadedAtBackup: true,
      vault: '{"ok":true}',
      recovery: { salt: 's', iv: 'i', tag: 't', wrappedKey: 'w' },
    }),
    'utf8',
  );
  writeFileSync(
    join(backupDir, 'vault-backup-2026-05-22T03-00-00-000Z.json'),
    JSON.stringify({
      version: 2,
      createdAt: '2026-05-22T03:00:00.000Z',
      kind: 'manual',
      sizeBytes: 12,
      location: 'Local',
      phraseLoadedAtBackup: false,
      vault: '{"ok":true}',
      recovery: null,
    }),
    'utf8',
  );
  writeFileSync(join(backupDir, 'vault-backup-2026-05-23T03-00-00-000Z.json'), '{bad', 'utf8');

  const backups = listVaultBackups(root);
  assert.equal(backups.length, 2);
  const response = decorateBackupsForApi(backups);
  assert.equal(response.length, 2);
  assert.equal(response[0].file, 'vault-backup-2026-05-22T03-00-00-000Z.json');
  assert.equal(response[0].isLatest, true);
  assert.equal(response[1].isLatest, false);

  const checks = buildVaultSafetyChecks({
    recoveryStatus: { passphraseSet: true },
    autobackupStatus: { schedule: 'weekly' },
    backups: response,
  });
  // The newest backup (manual, made without the phrase) decides the check,
  // even though an older auto-backup carried the phrase.
  const newestUnsealed = checks.find(c => c.id === 'last_backup_encrypted');
  assert.equal(newestUnsealed.pass, false);
  assert.equal(newestUnsealed.status, 'Most recent backup was made without the recovery phrase loaded.');

  // A newer manual backup made with the phrase clears an older unsealed auto-backup.
  const sealedManualChecks = buildVaultSafetyChecks({
    recoveryStatus: { passphraseSet: true },
    autobackupStatus: { schedule: 'daily' },
    backups: [
      { file: 'vault-backup-2026-10-10T10-26-00-000Z.json', kind: 'manual', phraseLoadedAtBackup: true },
      { file: 'vault-backup-2026-10-09T23-39-00-000Z.json', kind: 'auto', phraseLoadedAtBackup: false },
    ],
  });
  const sealedManual = sealedManualChecks.find(c => c.id === 'last_backup_encrypted');
  assert.equal(sealedManual.pass, true);
  assert.equal(sealedManual.action, null);

  const noBackupChecks = buildVaultSafetyChecks({
    recoveryStatus: { passphraseSet: false },
    autobackupStatus: { schedule: 'off' },
    backups: [],
  });
  const lastBackup = noBackupChecks.find(c => c.id === 'last_backup_encrypted');
  assert.equal(lastBackup.pass, false);
  assert.equal(lastBackup.status, 'No backups found.');

  const manualPostShape = { ok: true, backup: { ...normalizeBackupEntry({ kind: 'manual', sizeBytes: 3, location: 'Local' }), isLatest: true } };
  assert.equal(manualPostShape.backup.kind, 'manual');
  assert.equal(manualPostShape.backup.isLatest, true);
} finally {
  rmSync(root, { recursive: true, force: true });
}
