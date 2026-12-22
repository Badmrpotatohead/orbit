import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '..');
const tempRoot = join(repoRoot, '.orbit', 'tmp', 'vault-label-normalization-6677');
const tempOrbitDir = join(tempRoot, 'orbit-config');
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { decryptVault, encryptVault } = await import('../src/vault-cipher.js');
const { vaultKeyPath, vaultPath } = await import('../src/paths.js');
const {
  clearVaultRuntimeCache,
  listSecrets,
  loadVault,
  loadVaultAsync,
  normalizeVaultLabel,
  setSecret,
} = await import('../src/vault.js');

const password = 'vault-label-normalization-6677-password';

test.before(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');
});

test.after(() => {
  clearVaultRuntimeCache();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('vault labels unwrap nested label objects without changing valid strings', () => {
  assert.equal(
    normalizeVaultLabel({ label: 'Google Play Service Account Key File Path' }, 'fallback'),
    'Google Play Service Account Key File Path',
  );
  assert.equal(normalizeVaultLabel('Existing label', 'fallback'), 'Existing label');
  assert.equal(normalizeVaultLabel({ unexpected: true }, 'fallback'), 'fallback');
});

test('vault load repairs existing malformed labels and the writer normalizes their shape', async () => {
  const existing = {
    schemaVersion: 2,
    secretIndex: { fields: ['service', 'project_id'] },
    secrets: {
      playstore_service_account_path: {
        service: 'playstore_service_account_path',
        key: 'path-secret',
        label: { label: 'Google Play Service Account Key File Path' },
      },
      playstore_service_account: {
        service: 'playstore_service_account',
        key: 'json-secret',
        label: { label: 'Google Play Service Account JSON' },
      },
      openai: {
        service: 'openai',
        key: 'other-secret',
        label: 'OpenAI API Key',
      },
    },
  };
  writeFileSync(vaultPath, JSON.stringify(encryptVault(existing, password), null, 2), 'utf8');
  clearVaultRuntimeCache();

  const originalBytes = readFileSync(vaultPath, 'utf8');
  assert.equal(loadVault().secrets.playstore_service_account_path.label, 'Google Play Service Account Key File Path');
  assert.equal(readFileSync(vaultPath, 'utf8'), originalBytes, 'synchronous reads normalize without publishing a migration');
  const loaded = await loadVaultAsync();
  const persistedAfterLoad = decryptVault(JSON.parse(readFileSync(vaultPath, 'utf8')), password);

  assert.equal(loaded.secrets.playstore_service_account_path.label, 'Google Play Service Account Key File Path');
  assert.equal(persistedAfterLoad.secrets.playstore_service_account_path.label, 'Google Play Service Account Key File Path');
  assert.equal(persistedAfterLoad.secrets.playstore_service_account.label, 'Google Play Service Account JSON');
  assert.equal(persistedAfterLoad.secrets.openai.label, 'OpenAI API Key');
  assert.deepEqual(
    Object.keys(persistedAfterLoad.secrets).sort(),
    ['openai', 'playstore_service_account', 'playstore_service_account_path'],
  );

  await setSecret('new_service', 'new-secret', { label: 'New nested label' });
  const persistedAfterWrite = decryptVault(JSON.parse(readFileSync(vaultPath, 'utf8')), password);

  assert.equal(persistedAfterWrite.secrets.new_service.label, 'New nested label');
  assert.equal(typeof persistedAfterWrite.secrets.new_service.label, 'string');
  assert.equal(listSecrets().find(entry => entry.service === 'new_service').label, 'New nested label');
});

test('dashboard vault filtering and sorting tolerate malformed labels', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = dashboard.indexOf('function vaultFilterSecrets(list, vs) {');
  const end = dashboard.indexOf('\nfunction vaultSecretCard(s) {', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const source = dashboard.slice(start, end);
  const vaultScopeKey = secret => secret.project_id ? `project:${secret.project_id}` : 'global';
  const vaultFilterSecrets = Function('vaultScopeKey', `${source}; return vaultFilterSecrets;`)(vaultScopeKey);
  const secrets = [
    { service: 'alpha', label: 'Alpha label' },
    {
      service: 'playstore_service_account_path',
      label: { label: 'Google Play Service Account Key File Path' },
    },
    {
      service: 'playstore_service_account',
      label: { label: 'Google Play Service Account JSON' },
    },
  ];

  assert.deepEqual(
    vaultFilterSecrets(secrets, { searchQuery: '', scopeFilter: 'all', sortBy: 'name', sortDir: 'asc' }).map(s => s.service),
    ['alpha', 'playstore_service_account', 'playstore_service_account_path'],
  );
  assert.deepEqual(
    vaultFilterSecrets(secrets, { searchQuery: 'alpha', scopeFilter: 'all', sortBy: 'name', sortDir: 'asc' }).map(s => s.service),
    ['alpha'],
  );
});
