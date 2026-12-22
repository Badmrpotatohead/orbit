import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-model-state-4906-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const {
  CURATED_MODELS_CACHE_VERSION,
  MODEL_STATE_PROVIDERS,
  refreshCuratedModelCandidates,
  refreshProviderModelState,
} = await import(`../src/config.js?prompt4906=${Date.now()}`);

test.after(() => {
  rmSync(tempOrbitDir, { recursive: true, force: true });
});

test('refreshProviderModelState uses the fetched curated candidate snapshot for every provider', () => {
  const curatedModels = {
    anthropic: ['claude-opus-4-8'],
    openai: ['gpt-5.6-sol'],
    google: ['gemini-3.8-flash'],
    deepseek: ['deepseek-v4-pro'],
    minimax: ['MiniMax-M3'],
    antigravity: ['gemini-3.8-flash'],
  };
  const config = { settings: { modelState: {} } };

  for (const [provider, ids] of Object.entries(curatedModels)) {
    refreshProviderModelState(config, provider, ids, { curatedModels });
  }

  for (const provider of Object.keys(curatedModels)) {
    assert.equal(config.settings.modelState[provider].length, 1, provider);
    assert.equal(config.settings.modelState[provider][0].curated, true, provider);
    assert.equal(config.settings.modelState[provider][0].enabled, true, provider);
    assert.deepEqual(config.settings.modelLists[provider], curatedModels[provider], provider);
  }
  assert.ok(MODEL_STATE_PROVIDERS.includes('antigravity'));
});

test('refreshProviderModelState does not curate candidates missing from the provider live ids', () => {
  const config = { settings: { modelState: {} } };

  refreshProviderModelState(config, 'openai', ['gpt-live-non-curated'], {
    curatedModels: { openai: ['gpt-5.6-sol'] },
  });

  assert.deepEqual(config.settings.modelState.openai.map((m) => ({
    id: m.id,
    curated: m.curated,
    enabled: m.enabled,
  })), [
    { id: 'gpt-live-non-curated', curated: false, enabled: null },
  ]);
  assert.equal(config.settings.modelState.openai.some((m) => m.id === 'gpt-5.6-sol'), false);
});

test('refreshProviderModelState retires local curated status missing from the remote active set only', () => {
  const config = {
    modelTiers: {
      complex: { primaryModel: 'claude-opus-4-7', fallbackModel: 'claude-opus-4-8' },
    },
    settings: {
      modelState: {
        anthropic: [
          {
            id: 'claude-opus-4-7',
            provider: 'anthropic',
            category: 'chat',
            enabled: true,
            curated: true,
            lastSeenAt: '2026-07-01T00:00:00.000Z',
            deprecated: false,
            notifiedAt: '2026-07-02T00:00:00.000Z',
            dismissedAt: '2026-07-03T00:00:00.000Z',
          },
          {
            id: 'claude-sonnet-4-6',
            provider: 'anthropic',
            category: 'chat',
            enabled: false,
            curated: true,
            lastSeenAt: '2026-07-01T00:00:00.000Z',
            deprecated: false,
            notifiedAt: null,
            dismissedAt: null,
          },
          {
            id: 'claude-opus-4-8',
            provider: 'anthropic',
            category: 'chat',
            enabled: null,
            curated: true,
            lastSeenAt: '2026-07-01T00:00:00.000Z',
            deprecated: false,
            notifiedAt: null,
            dismissedAt: null,
          },
        ],
      },
    },
  };
  const tiersBefore = structuredClone(config.modelTiers);

  refreshProviderModelState(
    config,
    'anthropic',
    ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-opus-4-8'],
    { curatedModels: { anthropic: ['claude-opus-4-8'] } },
  );

  const byId = new Map(config.settings.modelState.anthropic.map((model) => [model.id, model]));
  assert.equal(byId.size, 3, 'retired entries remain in modelState');
  assert.equal(byId.get('claude-opus-4-7').curated, false);
  assert.equal(byId.get('claude-sonnet-4-6').curated, false);
  assert.equal(byId.get('claude-opus-4-8').curated, true);
  assert.equal(byId.get('claude-opus-4-7').enabled, true);
  assert.equal(byId.get('claude-sonnet-4-6').enabled, false);
  assert.equal(byId.get('claude-opus-4-7').notifiedAt, '2026-07-02T00:00:00.000Z');
  assert.equal(byId.get('claude-opus-4-7').dismissedAt, '2026-07-03T00:00:00.000Z');
  assert.deepEqual(config.modelTiers, tiersBefore);
});

test('refreshCuratedModelCandidates cache fallback feeds the default curated set', async () => {
  writeFileSync(join(tempOrbitDir, 'curated-models-cache.json'), JSON.stringify({
    version: CURATED_MODELS_CACHE_VERSION,
    fetchedAt: '2026-07-09T00:00:00.000Z',
    sourceUrl: 'https://api.sivants.com/api/models/curated/v1',
    curatedModels: {
      openai: ['gpt-5.6-sol'],
      anthropic: ['claude-opus-4-8'],
    },
  }), 'utf8');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  try {
    const result = await refreshCuratedModelCandidates({
      timeoutMs: 50,
      sourceUrl: 'https://example.invalid/api/models/curated/v1',
    });
    assert.equal(result.source, 'cache');

    const config = { settings: { modelState: {} } };
    refreshProviderModelState(config, 'openai', ['gpt-5.6-sol']);

    assert.equal(config.settings.modelState.openai[0].curated, true);
    assert.equal(config.settings.modelState.openai[0].enabled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
