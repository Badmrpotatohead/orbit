import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'orbit-vault-merge-8104-'));
process.env.ORBIT_CONFIG_DIR = root;
const vault = await import('../src/vault.js');
const { vaultPath, vaultKeyPath } = await import('../src/paths.js');
const { encryptVault, decryptVault } = await import('../src/vault-cipher.js');
test.after(() => { vault.clearVaultRuntimeCache(); rmSync(root, { recursive: true, force: true }); });

test('real vault writes persist updatedAt, fall back for legacy entries and read exact disabled scopes', async () => {
  const password = 'test-password-for-isolated-merge-fixture';
  mkdirSync(root, { recursive: true }); writeFileSync(vaultKeyPath, password);
  const legacyDate = '2026-01-01';
  writeFileSync(vaultPath, JSON.stringify(encryptVault({ schemaVersion: 2, secrets: {
    legacy: { service: 'legacy', key: 'fake-legacy-secret', label: 'Legacy', project_id: null,
      projects: [], createdAt: legacyDate, disabled: false },
  } }, password)));
  assert.equal(vault.listSecrets().find(e => e.service === 'legacy').updatedAt, legacyDate);
  await vault.setSecret('legacy', 'fake-updated-secret', 'Updated');
  let record = vault.getVaultMergeRecord('legacy');
  assert.ok(Number.isFinite(Date.parse(record.updatedAt))); assert.equal(record.createdAt, legacyDate);
  await vault.setSecret('legacy', 'fake-project-secret', 'Scoped', 'orbit', { disabled: true });
  assert.equal(vault.getVaultMergeRecord('legacy', 'orbit').disabled, true);
  assert.equal(vault.getVaultMergeRecord('legacy', 'missing'), null);
  assert.equal(vault.getVaultMergeRecord('legacy').key, 'fake-updated-secret');
  const before = vault.getVaultMergeRecord('legacy', 'orbit').updatedAt;
  await new Promise(resolve => setTimeout(resolve, 5));
  await vault.disableSecret('legacy', false, 'orbit');
  assert.notEqual(vault.getVaultMergeRecord('legacy', 'orbit').updatedAt, before);
  await vault.setSecret('memtrace_license_key', 'fake-machine-license');
  assert.equal(vault.listSecrets().find(e => e.service === 'memtrace_license_key').machineSpecific, true);
  const stored = readFileSync(vaultPath, 'utf8');
  assert.equal(stored.includes('fake-updated-secret'), false);
  const decoded = decryptVault(JSON.parse(stored), password);
  assert.ok(decoded.secrets['legacy::project::orbit'].updatedAt);
  const direct = vault.loadVault();
  const priorUpdate = direct.secrets.legacy.updatedAt;
  await new Promise(resolve => setTimeout(resolve, 5));
  direct.secrets.legacy.key = 'fake-direct-write-secret';
  await vault.saveVault(direct);
  assert.notEqual(vault.getVaultMergeRecord('legacy').updatedAt, priorUpdate);
  const created = await vault.getOrCreateSecretRecord('generated', () => ({ key: 'fake-generated-secret' }));
  assert.ok(created.record.updatedAt);
});

test('parallel awaited mutations preserve every secret under the existing vault lock', async () => {
  const results = await Promise.all(['parallel-one', 'parallel-two', 'parallel-three', 'parallel-four']
    .map(service => vault.setSecret(service, `fake-${service}`)));
  assert.ok(results.every(result => result.ok));
  for (const service of ['parallel-one', 'parallel-two', 'parallel-three', 'parallel-four']) {
    assert.equal(vault.getSecretRecord(service).key, `fake-${service}`);
  }
  await Promise.all([vault.deleteSecret('parallel-one'), vault.disableSecret('parallel-two', true),
    vault.setSecret('parallel-five', 'fake-parallel-five')]);
  assert.equal(vault.getSecretRecord('parallel-one'), null);
  assert.equal(vault.getVaultMergeRecord('parallel-two').disabled, true);
  assert.equal(vault.getSecretRecord('parallel-five').key, 'fake-parallel-five');
});
