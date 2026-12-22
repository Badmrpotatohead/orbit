import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getSelectableModelCatalog, refreshProviderModelState } from '../src/config.js';
import { STABLE_ANTIGRAVITY_MODELS } from '../src/shared/gemini-models.js';

test('catalog projection flattens provider arrays and filters curated Antigravity entries', () => {
  const config = {
    settings: {
      modelState: {
        google: [{ id: 'gemini-api-model', provider: 'google', curated: true, enabled: true }],
        antigravity: [
          { id: 'gemini-3.1-flash-lite', curated: true, enabled: true },
          { id: 'gemini-3.1-pro', curated: true, enabled: true },
          { id: 'gemini-3.6-flash', provider: 'antigravity', curated: true, enabled: true },
          { id: 'hidden-agy', curated: true, enabled: false },
          { id: 'audio-agy', curated: true, enabled: true, category: 'audio' },
        ],
      },
    },
  };

  const curatedAgy = getSelectableModelCatalog(config, {
    curatedOnly: true,
    providers: ['antigravity'],
    categories: ['chat'],
  });

  assert.deepEqual(curatedAgy.map(({ id, provider }) => ({ id, provider })), [
    { id: 'gemini-3.1-flash-lite', provider: 'antigravity' },
    { id: 'gemini-3.1-pro', provider: 'antigravity' },
    { id: 'gemini-3.6-flash', provider: 'antigravity' },
  ]);
});

test('Antigravity stable refresh keeps all three curated CLI models active', () => {
  const config = {
    settings: {
      modelState: {
        antigravity: [{
          id: 'gemini-3.1-pro', provider: 'antigravity', category: 'chat',
          curated: true, enabled: true, deprecated: false,
        }],
      },
    },
  };

  refreshProviderModelState(config, 'antigravity', [...STABLE_ANTIGRAVITY_MODELS], {
    curatedModels: { antigravity: [...STABLE_ANTIGRAVITY_MODELS] },
    fetchSucceeded: true,
  });

  assert.deepEqual(config.settings.modelState.antigravity
    .filter(({ curated, deprecated }) => curated && !deprecated)
    .map(({ id, deprecated }) => ({ id, deprecated }))
    .sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'gemini-3.1-flash-lite', deprecated: false },
    { id: 'gemini-3.1-pro', deprecated: false },
    { id: 'gemini-3.7-flash', deprecated: false },
  ]);
});

test('Tier Routing and Model Selection share the Antigravity model-state bucket', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

  assert.match(dashboard, /MODEL_HIDE_PROVIDERS\s*=\s*\[[^\]]*'antigravity'/);
  assert.match(dashboard, /function getAllModelStateEntries\(\)[\s\S]*?MODEL_HIDE_PROVIDERS/);
  assert.match(dashboard, /function findModelStateEntry\(id\)[\s\S]*?MODEL_HIDE_PROVIDERS/);
  assert.match(dashboard, /function resetModelStateToDefaults\(\)[\s\S]*?MODEL_HIDE_PROVIDERS/);
  assert.match(dashboard, /function _mtFallbackModelOptionsHtml\(cfg\)[\s\S]*?const bucket = _mtCuratedBucketForProvider\(p\)[\s\S]*?getModelListForProvider\(bucket\)/);
  assert.match(dashboard, /function _mtModelOptionsHtml\(provider, currentModel, tierKey\)[\s\S]*?const bucket = _mtCuratedBucketForProvider\(provider\)/);
});

test('settings refresh uses the stable Antigravity list instead of Google API discovery', () => {
  const settingsRoute = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');

  assert.match(settingsRoute, /results\.antigravity\s*=\s*\[\.\.\.stableGeminiModels\]/);
  assert.match(settingsRoute, /responseModelLists\.antigravity\s*=\s*\[\.\.\.stableGeminiModels\]/);
  assert.doesNotMatch(settingsRoute, /results\.antigravity\s*=\s*googleModels/);
  assert.doesNotMatch(settingsRoute, /responseModelLists\.antigravity\s*=\s*\[\.\.\.results\.google\]/);
});
