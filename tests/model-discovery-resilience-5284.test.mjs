import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-model-discovery-5284-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

writeFileSync(join(tempOrbitDir, 'curated-models-cache.json'), JSON.stringify({
  version: 1,
  fetchedAt: '2026-07-16T00:00:00.000Z',
  sourceUrl: 'https://api.sivants.com/api/models/curated/v1',
  curatedModels: {
    deepseek: ['deepseek-v4-pro'],
    minimax: ['MiniMax-M3'],
    xai: ['grok-4'],
    zhipu: ['glm-4.5'],
    anthropic: ['claude-hidden'],
  },
}), 'utf8');

const {
  CURATED_MODELS_CACHE_VERSION,
  applyModelStateMigration,
  refreshProviderModelState,
} = await import(`../src/config.js?prompt5284=${Date.now()}`);

test.after(() => rmSync(tempOrbitDir, { recursive: true, force: true }));

test('a failed provider refresh preserves its catalog and curated state', () => {
  const config = {
    settings: {
      modelLists: { deepseek: ['deepseek-v4-pro'] },
      modelState: {
        deepseek: [{
          id: 'deepseek-v4-pro', provider: 'deepseek', category: 'chat',
          enabled: true, curated: true, lastSeenAt: '2026-07-15T00:00:00.000Z',
          deprecated: false, notifiedAt: null, dismissedAt: null,
        }],
      },
    },
  };

  refreshProviderModelState(config, 'deepseek', [], { fetchSucceeded: false });

  assert.deepEqual(config.settings.modelLists.deepseek, ['deepseek-v4-pro']);
  assert.equal(config.settings.modelState.deepseek[0].curated, true);
  assert.equal(config.settings.modelState.deepseek[0].deprecated, false);
});

test('a successful provider refresh still updates normally', () => {
  const config = { settings: { modelState: {} } };

  refreshProviderModelState(config, 'openai', ['gpt-live'], {
    curatedModels: { openai: ['gpt-live'] },
    fetchSucceeded: true,
  });

  assert.deepEqual(config.settings.modelLists.openai, ['gpt-live']);
  assert.deepEqual(config.settings.modelState.openai.map(({ id, curated, deprecated }) => ({ id, curated, deprecated })), [
    { id: 'gpt-live', curated: true, deprecated: false },
  ]);
});

test('only a successful empty provider response may retire a catalog', () => {
  const config = {
    settings: {
      modelLists: { openai: ['gpt-retired'] },
      modelState: {
        openai: [{
          id: 'gpt-retired', provider: 'openai', category: 'chat',
          enabled: true, curated: true, lastSeenAt: '2026-07-15T00:00:00.000Z',
          deprecated: false, discoveryStatus: 'confirmed', notifiedAt: null, dismissedAt: null,
        }],
      },
    },
  };

  refreshProviderModelState(config, 'openai', [], {
    curatedModels: { openai: [] },
    fetchSucceeded: true,
  });

  assert.deepEqual(config.settings.modelLists.openai, ['gpt-retired']);
  assert.equal(config.settings.modelState.openai[0].curated, false);
  assert.equal(config.settings.modelState.openai[0].deprecated, true);
});

test('migration restores empty providers from the validated curated cache without re-enabling hidden models', () => {
  const config = {
    settings: {
      modelLists: { deepseek: [], minimax: [], xai: [], zhipu: [] },
      modelHideList: ['claude-hidden'],
      modelState: {
        anthropic: [{
          id: 'claude-hidden', provider: 'anthropic', category: 'chat',
          enabled: false, curated: false, lastSeenAt: '2026-07-15T00:00:00.000Z',
          deprecated: false, notifiedAt: null, dismissedAt: null,
        }],
      },
    },
  };

  applyModelStateMigration(config);

  for (const [provider, id] of Object.entries({
    deepseek: 'deepseek-v4-pro', minimax: 'MiniMax-M3', xai: 'grok-4', zhipu: 'glm-4.5',
  })) {
    const model = config.settings.modelState[provider].find((entry) => entry.id === id);
    assert.ok(model, `${provider} is restored`);
    assert.equal(model.curated, true, `${provider} remains curated`);
    assert.equal(model.deprecated, false, `${provider} is not falsely retired before live confirmation`);
    assert.equal(model.discoveryStatus, 'unconfirmed', `${provider} records its unconfirmed cache state`);
    assert.ok(config.settings.modelLists[provider].includes(id), `${provider} legacy list is restored`);
  }
  assert.deepEqual(config.settings.modelState.anthropic.map(({ id, enabled, curated }) => ({ id, enabled, curated })), [
    { id: 'claude-hidden', enabled: false, curated: false },
  ]);
});
