import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const dir = mkdtempSync(join(tmpdir(), 'orbit-picker-8158-'));
process.env.ORBIT_CONFIG_DIR = dir;
const config = await import('../src/config.js');
const { curatedPickerModels, ANTHROPIC_MODELS, OPENAI_MODELS } = await import('../src/apollo-model-catalog.js');
const { toolCapableModelsFor, assertModelSupportsTools } = await import('../src/agent-sessions/runner-model-catalog.js');
const cachePath = join(dir, 'curated-models-cache.json');
const originalFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }); });

function cache(models) {
  writeFileSync(cachePath, JSON.stringify({ version: 1, fetchedAt: 'valid-cache', sourceUrl: 'https://example.invalid', curatedModels: models }));
}
function ids(models) { return models.map(model => model.id); }

// The cache must work even before any refresh/network request has occurred.
test('validated startup cache supplies new models and display names', () => {
  cache({ anthropic: [{ id: 'claude-haiku-6', displayName: 'Haiku Six' }] });
  const models = toolCapableModelsFor({ runnerId: 'claude' }).models;
  assert.deepEqual(ids(models).slice(0, 2), ['__agent_default', 'claude-haiku-6']);
  assert.equal(models[1].displayName, 'Haiku Six');
});

test('live refresh merges in curated order, filters provider ids, and preserves defaults', async () => {
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ curatedModels: {
    anthropic: ['claude-haiku-6', { id: 'claude-sonnet-5-5', displayName: 'Server Sonnet' }, 'gpt-9-nova', 'claude-haiku-6'],
    openai: ['gpt-9-nova', 'claude-haiku-6', 'o3', 'o4-mini'],
  } }) });
  let changes = 0;
  const unsubscribe = config.onCuratedModelsChanged(() => changes++);
  assert.equal((await config.refreshCuratedModelCandidates()).source, 'remote');
  unsubscribe();
  assert.equal(changes, 1);
  const claude = toolCapableModelsFor({ runnerId: 'claude' });
  assert.equal(claude.defaultModelId, '__agent_default');
  assert.deepEqual(ids(claude.models).slice(0, 3), ['__agent_default', 'claude-haiku-6', 'claude-sonnet-5-5']);
  assert.equal(claude.models[1].displayName, 'Claude Haiku 6');
  assert.equal(claude.models[2].displayName, 'Server Sonnet');
  assert.equal(new Set(ids(claude.models)).size, claude.models.length);
  assert.ok(!ids(claude.models).includes('gpt-9-nova'));
  assert.equal(assertModelSupportsTools({ runnerId: 'claude', modelId: 'claude-haiku-6' }).ok, true);
  assert.equal(assertModelSupportsTools({ runnerId: 'claude', modelId: 'gpt-9-nova' }).ok, false);
  const codex = toolCapableModelsFor({ runnerId: 'codex', home: dir });
  assert.equal(codex.models[0].id, 'gpt-9-nova');
  assert.equal(codex.models[0].displayName, 'GPT-9 Nova');
  assert.ok(!ids(codex.models).includes('claude-haiku-6'));
  assert.equal(assertModelSupportsTools({ runnerId: 'codex', modelId: 'gpt-9-nova' }).ok, true);
  for (const provider of ['anthropic', 'openai']) {
    const apollo = curatedPickerModels(provider);
    const builtIn = provider === 'anthropic' ? ANTHROPIC_MODELS : OPENAI_MODELS;
    assert.equal(apollo[0].id, provider === 'anthropic' ? 'claude-haiku-6' : 'gpt-9-nova');
    for (const model of builtIn) assert.ok(ids(apollo).includes(model.id));
  }
  assert.equal(curatedPickerModels('anthropic').find(m => m.id === 'claude-opus-5-5').displayName, 'Claude Opus 5.5');
});

test('offline refresh preserves cached display names; no cache retains built-in fallbacks', async () => {
  globalThis.fetch = async () => { throw new Error('offline'); };
  assert.equal((await config.refreshCuratedModelCandidates()).source, 'cache');
  assert.equal(curatedPickerModels('anthropic').find(m => m.id === 'claude-sonnet-5-5').displayName, 'Server Sonnet');
  rmSync(cachePath);
  assert.equal((await config.refreshCuratedModelCandidates()).source, 'emergency');
  for (const [provider, builtIn] of [['anthropic', ANTHROPIC_MODELS], ['openai', OPENAI_MODELS]]) {
    for (const model of builtIn) assert.ok(ids(curatedPickerModels(provider)).includes(model.id));
  }
  for (const runnerId of ['claude', 'codex']) assert.ok(toolCapableModelsFor({ runnerId, home: dir }).models.length > 1);
  cache({ anthropic: ['claude-sonnet-5-5'] });
  await config.refreshCuratedModelCandidates();
  assert.equal(curatedPickerModels('anthropic')[0].displayName, 'Claude Sonnet 5.5');
});

test('dashboard refresh invalidates caches and ignores stale in-flight runner responses', async () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const loader = html.slice(html.indexOf('async function _apolloAgentSessionLoadRunnerModels('), html.indexOf('function _apolloAgentSessionModelsFor('));
  const handler = html.match(/_sseRouter.on\('curated-models-updated', function\(\) \{([\s\S]*?)\n\}\);/)[1];
  let finish;
  let rendered = 0;
  let apolloRefreshed = 0;
  const sandbox = {
    _apolloRunnerModelsCache: {}, _apolloAgentSessionState: { view: 'setup' },
    _apolloAgentSessionRenderSetup: () => rendered++, getAvailableApolloModels: () => apolloRefreshed++,
    fetch: () => new Promise(resolve => { finish = resolve; }),
  };
  vm.createContext(sandbox);
  vm.runInContext(loader, sandbox);
  const pending = sandbox._apolloAgentSessionLoadRunnerModels('claude-code');
  vm.runInContext(handler, sandbox);
  assert.equal(apolloRefreshed, 1);
  assert.equal(rendered, 1);
  assert.deepEqual(Object.keys(sandbox._apolloRunnerModelsCache), []);
  finish({ json: async () => ({ models: [{ id: 'stale-model' }] }) });
  await pending;
  assert.deepEqual(Object.keys(sandbox._apolloRunnerModelsCache), []);
});


test('Apollo route offers current curated ids in both catalog and no-catalog branches', async () => {
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ anthropic: ['claude-haiku-6'], openai: ['gpt-9-nova'] }) });
  await config.refreshCuratedModelCandidates();
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function getAvailableApolloModels() {');
  const end = source.indexOf("  app.get('/api/apollo/models'", start);
  for (const useCatalog of [false, true]) {
    const sandbox = {
      loadConfig: () => ({ settings: useCatalog ? { modelState: { anthropic: [] } } : {} }),
      _apolloVaultKey: async () => 'test-key',
      APOLLO_SUBSCRIPTION_MODELS: [{ id: 'included', provider: 'openai', displayName: 'Included' }],
      APOLLO_SUBSCRIPTION_GROUP: 'Included',
      resolveIncludedApolloChatModel: () => ({ model: 'included' }),
      getSelectableModelCatalog: () => useCatalog ? [{ id: 'stale-catalog', provider: 'anthropic' }] : [],
      curatedPickerModels,
      GOOGLE_BYOK_MODELS: [],
      _apolloFetchGoogleModels: async () => [],
      _apolloByokModel: (provider, group, model) => ({ ...model, provider, group, requiresKey: true }),
    };
    vm.createContext(sandbox);
    vm.runInContext(source.slice(start, end), sandbox);
    const result = await sandbox.getAvailableApolloModels();
    assert.equal(result.models.find(model => model.provider === 'anthropic').id, 'claude-haiku-6');
    assert.ok(result.models.some(model => model.id === 'gpt-9-nova'));
    assert.equal(result.selectedModel.id, 'included');
  }
});

test('a live result arriving after the refresh timeout still updates pickers and notifies', async () => {
  let resolveFetch;
  globalThis.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
  const result = await config.refreshCuratedModelCandidates({ timeoutMs: 1 });
  assert.equal(result.source, 'cache');
  const changed = new Promise(resolve => {
    const unsubscribe = config.onCuratedModelsChanged(() => { unsubscribe(); resolve(); });
  });
  resolveFetch({ ok: true, json: async () => ({ anthropic: ['claude-haiku-7'] }) });
  await changed;
  assert.equal(toolCapableModelsFor({ runnerId: 'claude' }).models[1].id, 'claude-haiku-7');
  assert.equal(curatedPickerModels('anthropic')[0].id, 'claude-haiku-7');
});
