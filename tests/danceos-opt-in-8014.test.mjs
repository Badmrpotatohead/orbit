// #8014 — DanceOS is opt-in: its MCP tools and its Integrations entry only
// appear while the vault holds a DanceOS (Reach) key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '..');
const tempRoot = join(repoRoot, '.orbit', 'tmp', 'danceos-opt-in-8014');
const tempOrbitDir = join(tempRoot, 'orbit-config');
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { encryptVault } = await import('../src/vault-cipher.js');
const { vaultKeyPath, vaultPath } = await import('../src/paths.js');
const { clearVaultRuntimeCache, deleteSecret, setSecret, vaultFileStamp } = await import('../src/vault.js');
const { danceosToolsEnabled } = await import('../src/danceos.js');

const password = 'fixture-8014'; // throwaway temp-vault fixture

test.before(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');
});

test.after(() => {
  clearVaultRuntimeCache();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('DanceOS tools are enabled only while a DanceOS key exists', async () => {
  assert.equal(vaultFileStamp(), null, 'no vault file yet');
  assert.equal(danceosToolsEnabled(), false);

  const empty = { schemaVersion: 2, secretIndex: { fields: ['service', 'project_id'] }, secrets: {} };
  writeFileSync(vaultPath, JSON.stringify(encryptVault(empty, password), null, 2), 'utf8');
  clearVaultRuntimeCache();
  assert.equal(danceosToolsEnabled(), false, 'vault without a DanceOS key');

  await setSecret('openai', 'unrelated', 'OpenAI');
  assert.equal(danceosToolsEnabled(), false, 'unrelated keys do not enable DanceOS');

  await setSecret('danceos::read', 'reach-read-key', 'DanceOS read');
  assert.equal(danceosToolsEnabled(), true, 'a scope-split key enables DanceOS after the vault changes');

  await deleteSecret('danceos::read');
  assert.equal(danceosToolsEnabled(), false, 'removing the key hides DanceOS again');
});

test('every MCP tool listing reconciles the held-aside DanceOS tools', () => {
  const src = readFileSync(join(repoRoot, 'src/mcp-server.js'), 'utf8');
  assert.match(src, /const _danceosToolDefs = registeredTools\.filter\(\(t\) => DANCEOS_TOOL_SPECS\[t\.name\]\)/);
  assert.match(src, /function _syncDanceosTools\(\)[\s\S]*?danceosToolsEnabled\(\)/);
  // Listings must go through the reconciling hook, never bare plugin settling.
  assert.doesNotMatch(src, /await whenPluginsSettled\(\);\s*\n\s*(const session|res\.json\(\{ tools: registeredTools|const localAuthorization)/);
  assert.equal((src.match(/await _whenToolsSettled\(\);/g) || []).length, 3, 'tools/list, /mcp-tools, /mcp-local tools/list');
  assert.equal((src.match(/_syncOptInTools\(\);\s*\n\s*const gatewayResult = await handleAgentGatewayTool/g) || []).length, 2, 'orbit_list_tools / orbit_call gateways');
  assert.match(src, /function _syncOptInTools\(\) \{\s*_syncDanceosTools\(\);\s*_syncOptInPluginTools\(\);/, 'gateways and listings reconcile DanceOS and opt-in plugin tools');
  assert.match(src, /`p\$\{_optInPluginTools\.map/, 'tools/list profile cache keys on opt-in plugin tool membership');
  assert.match(src, /_danceosToolsListed \? 'd1' : 'd0'/, 'tools/list profile cache keys on DanceOS membership');
});

test('Integrations does not offer DanceOS without a key', () => {
  const src = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');
  const start = src.indexOf("if (entry.key === 'danceos') {");
  assert.notEqual(start, -1);
  const branch = src.slice(start, src.indexOf('} else {', start));
  assert.match(branch, /if \(!hasKey\) continue;/);
});
