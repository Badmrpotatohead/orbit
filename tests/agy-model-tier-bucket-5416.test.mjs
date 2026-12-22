// #5416 — The "Google (AGY CLI)" tier option is stored as provider 'google' but
// must resolve its model list from the separate `antigravity` curated bucket.
// #6049 retired the Google CLI runner switch: Antigravity is now the only
// runner, so the previously-covered "plain Gemini API runner reads the 'google'
// bucket" case is unreachable and its test was dropped. Non-google providers
// must still resolve against their own bucket.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dashboardSource = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf8');
const bucketHelperStart = dashboardSource.indexOf('function _modelTierShowsAgyEffort(');
const bucketHelperEnd = dashboardSource.indexOf('\nfunction _modelTiersContent', bucketHelperStart);
const functionStart = dashboardSource.indexOf('function _mtModelOptionsHtml(');
// Bounded tightly to this one function (not the distant _mtLudicrousConfirm
// marker used elsewhere).
const functionEnd = dashboardSource.indexOf('\nfunction _mtFallbackModelOptionsHtml', functionStart);

assert.ok(bucketHelperStart >= 0 && bucketHelperEnd > bucketHelperStart, 'curated-bucket resolver must be present');
assert.ok(functionStart >= 0 && functionEnd > functionStart, 'model-option renderer must be present');

function renderOptions({ provider = 'google', modelListsByBucket, curatedFallback, stateEntriesByBucket = {} }) {
  const factory = new Function(
    'getModelListForProvider',
    'LUDICROUS_ELIGIBLE_MODELS',
    'MODEL_HIDE_PROVIDERS',
    'getModelStateForProvider',
    'EMERGENCY_CURATED_MODELS_FALLBACK',
    'getStableModelDefaultForProvider',
    'esc',
    `${dashboardSource.slice(bucketHelperStart, bucketHelperEnd)}
${dashboardSource.slice(functionStart, functionEnd)}; return _mtModelOptionsHtml;`,
  );
  const optionRenderer = factory(
    (bucket) => modelListsByBucket[bucket] || [],
    [],
    ['anthropic', 'google', 'openai', 'deepseek', 'minimax', 'xai', 'zhipu'],
    (bucket) => stateEntriesByBucket[bucket] || [],
    curatedFallback,
    (bucket) => (curatedFallback[bucket] || [])[0] || '',
    (value) => String(value),
  );
  return optionRenderer(provider, '', 'medium');
}

test('the Google (AGY CLI) tier resolves its model list from the antigravity bucket', () => {
  const html = renderOptions({
    modelListsByBucket: {
      google: ['gemini-3.1-flash-lite'],
      antigravity: ['gemini-3.1-flash-lite', 'gemini-3.1-pro', 'gemini-3.7-flash', 'gemini-3.8-flash'],
    },
    curatedFallback: {
      google: ['gemini-3.1-flash-lite'],
      antigravity: ['gemini-3.1-flash-lite', 'gemini-3.1-pro', 'gemini-3.7-flash', 'gemini-3.8-flash'],
    },
  });
  assert.match(html, /gemini-3\.1-flash-lite/);
  assert.match(html, /gemini-3\.1-pro/);
  assert.match(html, /gemini-3\.7-flash/);
  assert.match(html, /gemini-3\.8-flash/);
});

test('a non-google provider still resolves from its own bucket', () => {
  const html = renderOptions({
    provider: 'deepseek',
    modelListsByBucket: {
      deepseek: ['deepseek-chat'],
      antigravity: ['gemini-3.1-flash-lite', 'gemini-3.1-pro', 'gemini-3.7-flash', 'gemini-3.8-flash'],
    },
    curatedFallback: {
      deepseek: ['deepseek-chat'],
      antigravity: ['gemini-3.1-flash-lite', 'gemini-3.1-pro', 'gemini-3.7-flash', 'gemini-3.8-flash'],
    },
  });
  assert.match(html, /deepseek-chat/);
  assert.doesNotMatch(html, /gemini-3\.1-pro\b/);
  assert.doesNotMatch(html, /gemini-3\.6-flash/);
});
