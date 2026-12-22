// #5090 — Ludicrous dropdowns must never leak a provider's raw model catalog.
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
const functionEnd = dashboardSource.indexOf('\nfunction _mtLudicrousConfirm', functionStart);

assert.ok(bucketHelperStart >= 0 && bucketHelperEnd > bucketHelperStart, 'curated-bucket resolver must be present');
assert.ok(functionStart >= 0 && functionEnd > functionStart, 'model-option renderer must be present');

function renderOptionsWithState(provider, known, currentModel, stateEntries = [], tierKey = 'ludicrous') {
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
    () => known,
    ['claude-fable-5-2', 'claude-fable-5', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gemini-3.1-pro-preview'],
    ['anthropic', 'google', 'openai', 'deepseek', 'minimax', 'xai', 'zhipu'],
    () => stateEntries,
    { openai: ['gpt-5.6-luna'], anthropic: ['claude-fable-5-2', 'claude-fable-5'] },
    () => 'claude-fable-5-2',
    (value) => String(value),
  );
  return optionRenderer(provider, currentModel, tierKey);
}

function renderOptions(known, currentModel, tierKey = 'ludicrous') {
  return renderOptionsWithState('openai', known, currentModel, [], tierKey);
}

test('OpenAI Ludicrous options contain only the GPT-5.6 frontier family', () => {
  const html = renderOptions(['gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-audio', 'gpt-5.5'], 'gpt-5.6-luna');
  assert.match(html, /gpt-5\.6-luna/);
  assert.match(html, /gpt-5\.6-sol/);
  assert.match(html, /gpt-5\.6-terra/);
  assert.doesNotMatch(html, /gpt-5\.6-audio|gpt-5\.5/);
});

test('Gemini Ludicrous options contain only Gemini 3.1 Pro Preview', () => {
  const html = renderOptions(['gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-image'], 'gemini-3.1-pro-preview');
  assert.match(html, /gemini-3\.1-pro-preview/);
  assert.doesNotMatch(html, /gemini-3\.1-flash-lite|gemini-3\.1-pro-image/);
});

test('an empty Ludicrous allowlist never falls back to raw models or a stale selection', () => {
  const html = renderOptions(['gpt-5.6-audio', 'gpt-5.6-image'], 'gpt-5.6-audio');
  assert.match(html, /\(no models\)/);
  assert.doesNotMatch(html, /gpt-5\.6-audio|gpt-5\.6-image/);
});

test('non-Ludicrous provider filtering retains its curated behavior', () => {
  const html = renderOptions(['gpt-5.6-luna', 'gpt-5.6-image'], 'gpt-5.6-luna', 'medium');
  assert.match(html, /gpt-5\.6-luna/);
  assert.doesNotMatch(html, /gpt-5\.6-image/);
});

test('#7077 — Ludicrous tier options include user-curated chat models without hardcoded exclusion', () => {
  const stateEntries = [
    { id: 'claude-fable-5-2', curated: true, enabled: true, category: 'chat' },
    { id: 'claude-sonnet-4-6', curated: true, enabled: true, category: 'chat' },
    { id: 'claude-opus-4-8', curated: false, enabled: true, category: 'chat' },
    { id: 'claude-raw-audio', curated: false, enabled: true, category: 'audio' },
  ];
  const html = renderOptionsWithState('anthropic', ['claude-fable-5-2', 'claude-sonnet-4-6', 'claude-opus-4-8', 'claude-raw-audio'], 'claude-fable-5-2', stateEntries);
  assert.match(html, /claude-fable-5-2/);
  assert.match(html, /claude-sonnet-4-6/);
  assert.doesNotMatch(html, /claude-raw-audio/);
});
