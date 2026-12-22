import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-vault-backup-retention-'));
process.env.ORBIT_CONFIG_DIR = orbitDir;

const { _pruneBackups, _runBackup } = await import('../src/vault-backup.js');
const { listVaultBackups, restoreVaultFromBackup } = await import('../src/vault-restore.js');
const { encryptVault } = await import('../src/vault-cipher.js');
const { vaultKeyPath, vaultPath } = await import('../src/paths.js');
const vaultModule = await import('../src/vault.js');

const password = 'vault-backup-retention-test-password';

function backupName(timestamp, suffix = 0) {
  const date = new Date(timestamp + suffix);
  return `vault-backup-${date.toISOString().replace(/[:.]/g, '-')}.json`;
}

function writeBackup(dir, timestamp, suffix = 0, payload = '{}') {
  writeFileSync(join(dir, backupName(timestamp, suffix)), payload, 'utf8');
}

function writeLiveVault() {
  const data = {
    schemaVersion: 2,
    secretIndex: { fields: ['service', 'project_id'] },
    secrets: {
      example: {
        service: 'example',
        key: 'example-value',
        label: 'example',
        project_id: null,
        projects: [],
        disabled: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastAccessed: null,
      },
    },
  };
  mkdirSync(orbitDir, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');
  writeFileSync(vaultPath, JSON.stringify(encryptVault(data, password), null, 2), 'utf8');
  vaultModule.clearVaultRuntimeCache();
}

writeLiveVault();

test.after(() => rmSync(orbitDir, { recursive: true, force: true }));

test('generational pruning preserves daily and weekly history through a same-minute burst', async () => {
  const dir = join(orbitDir, 'generational');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();

  for (let day = 0; day < 60; day += 1) {
    writeBackup(dir, now - (day * 24 * 60 * 60 * 1000));
  }
  for (let burst = 0; burst < 20; burst += 1) {
    writeBackup(dir, now - 30_000, burst);
  }

  await _pruneBackups(dir);
  const retained = readdirSync(dir).filter(file => file.endsWith('.json'));
  const priorDay = backupName(now - (24 * 60 * 60 * 1000));

  assert.ok(retained.includes(priorDay), 'the prior day generation must survive the burst');
  assert.ok(retained.length <= 18, `retention must remain bounded, got ${retained.length}`);
  assert.ok(retained.length >= 11, 'newest, daily, and weekly generations should all contribute');
});

test('seven writes over 25 minutes cannot evict the prior day backup', async () => {
  const dir = join(orbitDir, 'incident-shape');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const priorDay = backupName(now - (24 * 60 * 60 * 1000));
  writeBackup(dir, now - (24 * 60 * 60 * 1000));
  for (let write = 0; write < 7; write += 1) {
    writeBackup(dir, now - ((25 - (write * 4)) * 60 * 1000), write);
  }

  await _pruneBackups(dir);
  assert.ok(readdirSync(dir).includes(priorDay));
});

test('retained backups remain listable and readable by restore', async () => {
  const dir = join(orbitDir, 'vault-backups');
  mkdirSync(dir, { recursive: true });
  const embeddedVault = JSON.stringify(JSON.parse(readFileSync(vaultPath, 'utf8')));
  const payload = JSON.stringify({
    version: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    vault: embeddedVault,
    recovery: null,
  });
  const base = Date.now();
  for (let index = 0; index < 3; index += 1) writeBackup(dir, base - index, 0, payload);

  const backups = listVaultBackups(orbitDir);
  assert.equal(backups.length, 3);
  for (const backup of backups) {
    const result = await restoreVaultFromBackup(backup.path);
    assert.equal(result.ok, true);
  }
});

test('getSecret telemetry flush does not create another automatic backup', async () => {
  writeLiveVault();
  const initial = await _runBackup(orbitDir, { kind: 'manual' });
  assert.ok(initial?.file);
  const before = listVaultBackups(orbitDir).length;

  assert.equal(vaultModule.getSecret('example'), 'example-value');
  await new Promise(resolve => setTimeout(resolve, 5_750));

  assert.equal(listVaultBackups(orbitDir).length, before);
});
