import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

mkdirSync('.orbit/tmp', { recursive: true });
process.env.ORBIT_CONFIG_DIR = mkdtempSync(join(process.cwd(), '.orbit/tmp/flash-lite-retirement-config-'));
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({
  projectsRoot: process.env.ORBIT_CONFIG_DIR, projects: {}, settings: {},
}));
import { MODEL_REGISTRY, deriveModelViews, isRetiredModel } from '../src/model-registry.js';
const {
  applyBenchmarkReviewDefaults, applyModelStateMigration, getAvailableSivantsModels, getCuratedModels,
  getSelectableModelCatalog, isSivantsCoveredModel, migrateCoordinatorAdvisorSettings,
  normalizeOrbitAiSettings, normalizePromptReviewModel, refreshCuratedModelCandidates,
  normalizeModelState, refreshProviderModelState, resolveValidatedTierModel,
  getConfigPath, loadConfig, resetConfigCacheForTests,
} = await import('../src/config.js');
import { resolveIncludedApolloChatModel } from '../src/apollo-chat-model.js';
const { GOOGLE_BYOK_MODELS } = await import('../src/apollo-model-catalog.js');
const {
  __sivantsDispatcherTest, _resetGeminiDisabledForTests, _runGeminiBootSchemaCheck,
  geminiDisabledReasons, resolveInUseDirectGeminiModels,
} = await import('../src/server.js');
const { chatOnce, mountChatRoutes } = await import('../src/chat.js');

const retired = ['gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3.5-flash-lite'];
const body = { contents: [{ role: 'user', parts: [{ text: 'Check the source.' }] }] };

test('retired models cannot reappear through registries, stored model state, pricing or covered choices', () => {
  for (const model of retired) {
    assert.equal(isRetiredModel(model), true);
    assert.equal(isSivantsCoveredModel(model), false);
    assert.equal(normalizePromptReviewModel(model), 'claude-haiku-5-5');
  }
  assert.equal(isRetiredModel('gemini-3.8-flash'), false);
  assert.ok(Object.values(MODEL_REGISTRY).flat().every(row => !isRetiredModel(row.id)));
  assert.ok(Object.values(deriveModelViews().curatedModels).flat().every(id => !isRetiredModel(id)));
  assert.ok(GOOGLE_BYOK_MODELS.every(row => !isRetiredModel(row.id)));
  assert.deepEqual(getAvailableSivantsModels({ [retired[1]]: {}, 'claude-haiku-5-5': {} }), ['claude-haiku-5-5']);
  assert.deepEqual(getSelectableModelCatalog({ settings: { modelState: { google: [{ id: retired[1], enabled: true }] } } }), []);
});

test('saved retired tiers, advisor and benchmark selections resolve to supported models with matching providers', () => {
  const tiers = normalizeOrbitAiSettings({ low_tier_model: retired[1], high_tier_model: retired[1], review_fallback_model: retired[1] });
  assert.equal(tiers.low_tier_model, 'gpt-6-luna');
  assert.equal(tiers.high_tier_model, 'gpt-6-luna');
  assert.equal(tiers.review_fallback_model, 'claude-haiku-5-5');
  const config = { settings: { coordinatorAdvisorModel: retired[1] }, benchmarkReview: {
    provider: 'google', model: retired[1], fallbackProvider: 'google', fallbackModel: retired[1],
  } };
  migrateCoordinatorAdvisorSettings(config);
  applyBenchmarkReviewDefaults(config);
  assert.equal(config.settings.coordinatorAdvisorModel, 'gpt-6-luna');
  assert.equal(config.benchmarkReview.provider, 'openai');
  assert.equal(config.benchmarkReview.model, 'gpt-6-luna');
  assert.equal(config.benchmarkReview.fallbackProvider, 'anthropic');
  assert.equal(config.benchmarkReview.fallbackModel, 'claude-haiku-5-5');
  assert.equal(resolveIncludedApolloChatModel({}).model, 'claude-haiku-5-5');
});

test('desktop agent detection cannot seed Flash Lite and preserves existing tier choices', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('      // Auto-seed default model tiers');
  const end = source.indexOf('\n    });', start);
  assert.ok(start >= 0 && end > start);
  const run = cfg => vm.runInNewContext(source.slice(start, end), {
    cfg, skip: false, detection: { agents: [{ id: 'antigravity' }] }, orbitStartupLog: () => {},
  });
  const fresh = {}; run(fresh);
  assert.deepEqual(Object.values(fresh.modelTiers).map(tier => [tier.provider, tier.model]), [
    ['google', 'gemini-3.8-flash'], ['google', 'gemini-3.8-flash'], ['google', 'gemini-3.8-flash'],
  ]);
  const existing = { modelTiers: { low: { provider: 'anthropic', model: 'claude-haiku-5-5' } } };
  run(existing);
  assert.equal(existing.modelTiers.low.model, 'claude-haiku-5-5');
  assert.equal(Object.keys(existing.modelTiers).length, 1);
});

test('stored and freshly discovered retired models cannot revive or bypass retirement as a custom tier', () => {
  const config = { settings: {
    modelState: { google: [{ id: retired[1], enabled: true, curated: true }] },
    modelLists: { google: [retired[1]] },
  } };
  assert.equal(applyModelStateMigration(config), true);
  assert.deepEqual(config.settings.modelLists.google, []);
  assert.deepEqual(config.settings.modelState.google, []);
  assert.equal(applyModelStateMigration(config), false, 'retirement migration must settle after one pass');
  refreshProviderModelState(config, 'google', [...retired, 'gemini-3.8-flash'], {
    curatedModels: { google: [...retired, 'gemini-3.8-flash'] },
  });
  assert.ok(config.settings.modelState.google.every(row => !isRetiredModel(row.id)));
  assert.deepEqual(normalizeModelState({ google: [{ id: retired[1], enabled: true }] }).google, []);
  const tier = resolveValidatedTierModel(config, 'low', { provider: 'google', custom: retired[1] });
  assert.equal(tier.allowed, false);
  assert.equal(tier.reason, 'retired-model');
});

test('a remote catalog cannot reintroduce retired Flash Lite candidates', async () => {
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ models: { google: [...retired, 'gemini-3.8-flash'] } }) });
  try {
    const result = await refreshCuratedModelCandidates({ sourceUrl: 'https://catalog.fixture.invalid/retirement' });
    assert.equal(result.ok, true);
    assert.deepEqual(getCuratedModels().google, ['gemini-3.8-flash']);
  } finally { globalThis.fetch = nativeFetch; }
});

test('the existing config reader persists retirement once and subsequent reads leave the file unchanged', () => {
  const settled = loadConfig();
  settled.settings.modelState.google = [{ id: retired[1], enabled: true, curated: true }];
  settled.settings.modelLists.google = [retired[1]];
  writeFileSync(getConfigPath(), JSON.stringify(settled));
  resetConfigCacheForTests();
  const migrated = loadConfig();
  assert.ok(migrated.settings.modelState.google.every(row => !isRetiredModel(row.id)));
  assert.ok(JSON.parse(readFileSync(getConfigPath())).settings.modelState.google.every(row => !isRetiredModel(row.id)));
  const saved = readFileSync(getConfigPath(), 'utf8');
  resetConfigCacheForTests(); loadConfig();
  assert.equal(readFileSync(getConfigPath(), 'utf8'), saved);
});

test('Haiku/Luna and retired settings do not initiate any Google boot request, including when signed out', async () => {
  _resetGeminiDisabledForTests();
  const config = { promptReview: { model: retired[1] }, settings: {
    apolloChatIncludedModel: 'claude-haiku-5-5', coordinatorAdvisorModel: retired[1],
    orbit_ai: { low_tier_model: retired[1], high_tier_model: retired[1] },
  }, sivants_models: { apollo_review: retired[1] } };
  for (const hasSivantsSession of [true, false]) {
    assert.deepEqual(resolveInUseDirectGeminiModels(config, { hasSivantsSession }), []);
    await _runGeminiBootSchemaCheck({ force: true, config, hasSivantsSession,
      apiKey: 'intentionally-invalid-fixture', validateOnce: async () => assert.fail('Unused Google key must never be tested') });
  }
  assert.deepEqual(geminiDisabledReasons(), {});
});

test('Haiku helpers fall back once to Luna, preserve attribution, and never invoke Google', async () => {
  const calls = [];
  const result = await __sivantsDispatcherTest.callSivantsWithDeps('semantic_diff', body, {}, {
    loadConfigFn: () => ({}), deepseekEnabledFn: () => false, logFn: () => {}, recordApiUsageFn: () => {},
    callAnthropicSivantsFn: async model => { calls.push(model); throw new Error('Haiku unavailable'); },
    callOpenAiSivantsFn: async model => { calls.push(model); return { candidates: [{ content: { parts: [{ text: 'Luna answered.' }] } }] }; },
    callGeminiApiFn: async () => assert.fail('Flash Lite must never be called'),
  });
  assert.deepEqual(calls, ['claude-haiku-5-5', 'gpt-6-luna']);
  assert.equal(result._sivantsFallback.model, 'gpt-6-luna');
  assert.equal(result._sivantsFallback.fromModel, 'claude-haiku-5-5');
});

test('explicit retired chat requests fail before credentials, spend or network are touched', async () => {
  await assert.rejects(chatOnce({ provider: 'google', model: retired[1], messages: [] }), /has been removed/);
  const app = express(); app.use(express.json());
  mountChatRoutes(app, { config: {}, getSecret: () => assert.fail('No credential read') });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/apollo/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', model: retired[1], messages: [{ role: 'user', content: 'Hello' }] }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /has been removed/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
