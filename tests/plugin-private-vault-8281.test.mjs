import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'plugin-private-vault-8281-'));
process.env.ORBIT_CONFIG_DIR = root;
const vault = await import('../src/vault.js');
const { vaultPath, vaultKeyPath } = await import('../src/paths.js');
const { encryptVault } = await import('../src/vault-cipher.js');
const { createPluginAPI } = await import('../src/plugins/plugin-loader.js');
const { orbitVaultSearch } = await import('../src/vault-mcp.js');
const { resolveVaultEnv } = await import('../src/vault-boundary.js');
const { isMcpToolAllowedForAuthorization } = await import('../src/mcp-project-auth.js');

test.after(() => { vault.clearVaultRuntimeCache(); rmSync(root, { recursive: true, force: true }); });

test('private plugin vault values remain available to the person and operator search, outside project vaultEnv', async () => {
  const password = 'isolated-plugin-vault-fixture-password';
  writeFileSync(vaultKeyPath, password);
  writeFileSync(vaultPath, JSON.stringify(encryptVault({ schemaVersion: 2, secrets: {} }, password)));
  const api = createPluginAPI('orbit-triage', {}, { secretScope: 'private' });
  const result = await api.setSecret('TOKEN', 'fake-private-value');
  assert.equal(result.ok, true);
  assert.equal(api.getSecret('TOKEN'), 'fake-private-value');
  const entry = vault.listSecrets().find(item => item.service === 'orbit-triage.token');
  assert.equal(entry.project_id, 'orbit-triage');
  assert.equal(vault.getSecret(entry.service, entry.project_id), 'fake-private-value', 'vault UI can select the exact scope');
  assert.equal(orbitVaultSearch({ query: entry.service }).value, 'fake-private-value', 'operator search uses the selected entry scope');
  assert.equal(vault.isKeyAvailableForProject(entry, 'orbit'), false);
  assert.equal(vault.getSecret(entry.service, 'orbit'), null);
  assert.equal(vault.getSecret(entry.service), null, 'unscoped get is global only');
  assert.match(resolveVaultEnv({ PLUGIN_TOKEN: entry.service }, { getSecret: vault.getSecret, projectSlug: 'orbit' }).error, /not found/);
  for (const tool of ['orbit_vault_get', 'orbit_vault_search']) {
    assert.equal(isMcpToolAllowedForAuthorization(tool, { authority: 'project-agent' }), false);
    assert.equal(isMcpToolAllowedForAuthorization(tool, { authority: 'operator' }), true);
  }
  const legacy = createPluginAPI('orbit-reach', {}, {});
  await legacy.setSecret('TOKEN', 'fake-legacy-value');
  assert.equal(vault.listSecrets().find(item => item.service === 'orbit-reach.token').project_id, 'orbit');
  assert.equal(legacy.getSecret('TOKEN'), 'fake-legacy-value');
});
