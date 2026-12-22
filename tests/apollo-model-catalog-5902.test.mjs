import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANTHROPIC_MODELS,
  OPENAI_MODELS,
  GOOGLE_BYOK_MODELS,
  APOLLO_BYOK_FALLBACK_MODELS,
  appendApolloByokGroup,
  appendApolloByokModels,
} from '../src/apollo-model-catalog.js';

function subscriptionModels() {
  return [
    { id: 'gemini-3.1-flash-lite', provider: 'google', requiresKey: false, group: 'Included in Sivants subscription' },
    { id: 'deepseek-flash', provider: 'deepseek', requiresKey: false, group: 'Included in Sivants subscription' },
  ];
}

test('a subscription model is never duplicated in its provider BYOK group', () => {
  const models = subscriptionModels();
  appendApolloByokModels(models, 'google', 'Google (BYOK)', GOOGLE_BYOK_MODELS);
  assert.equal(models.filter((model) => model.provider === 'google' && model.id === 'gemini-3.1-flash-lite').length, 1);
  assert.equal(models.some((model) => model.provider === 'google' && model.requiresKey), true);
});

test('providers without keys render exactly one placeholder', () => {
  const models = subscriptionModels();
  for (const provider of Object.keys(APOLLO_BYOK_FALLBACK_MODELS)) {
    appendApolloByokGroup(models, provider, false, APOLLO_BYOK_FALLBACK_MODELS[provider]);
  }
  for (const provider of Object.keys(APOLLO_BYOK_FALLBACK_MODELS)) {
    const group = models.filter((model) => model.provider === provider && model.requiresKey);
    assert.equal(group.length, 1);
    assert.equal(group[0].isPlaceholder, true);
  }
});

test('providers with keys render models and no placeholder', () => {
  const models = subscriptionModels();
  for (const provider of Object.keys(APOLLO_BYOK_FALLBACK_MODELS)) {
    appendApolloByokGroup(models, provider, true, APOLLO_BYOK_FALLBACK_MODELS[provider]);
  }
  for (const provider of Object.keys(APOLLO_BYOK_FALLBACK_MODELS)) {
    const byok = models.filter((model) => model.provider === provider && model.requiresKey);
    const expected = APOLLO_BYOK_FALLBACK_MODELS[provider].filter((model) => !(
      provider === 'google' && model.id === 'gemini-3.1-flash-lite'
    ));
    assert.deepEqual(byok.map((model) => model.id), expected.map((model) => model.id));
    assert.equal(byok.some((model) => model.isPlaceholder), false);
  }
});

test('each provider fallback list contains unique, non-empty ids', () => {
  for (const models of [ANTHROPIC_MODELS, OPENAI_MODELS, GOOGLE_BYOK_MODELS]) {
    const ids = models.map((model) => model.id);
    assert.equal(ids.every((id) => typeof id === 'string' && id.trim().length > 0), true);
    assert.equal(new Set(ids).size, ids.length);
  }
});

test('Google BYOK fallback exposes Gemini 3.8 Flash as the current Flash model', () => {
  assert.equal(GOOGLE_BYOK_MODELS.some((model) => model.id === 'gemini-3.8-flash'), true);
  assert.equal(GOOGLE_BYOK_MODELS.some((model) => model.id === 'gemini-3.7-flash'), true);
  assert.equal(GOOGLE_BYOK_MODELS.some((model) => model.id === 'gemini-3.5-flash'), false);
});

test('OpenAI BYOK fallback exposes GPT-6.3 Astra ahead of earlier GPT-6 models', () => {
  assert.deepEqual(OPENAI_MODELS[0], { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' });
  assert.deepEqual(OPENAI_MODELS[1], { id: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra' });
  assert.deepEqual(OPENAI_MODELS[2], { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' });
  assert.deepEqual(OPENAI_MODELS[3], { id: 'gpt-6-astra', displayName: 'GPT-6 Astra' });
});

test('OpenAI BYOK fallback labels GPT-6.1 Sol without replacing GPT-6 Sol', () => {
  assert.equal(OPENAI_MODELS.some((model) => model.id === 'gpt-6.1-terra' && model.displayName === 'GPT-6.1 Terra'), true);
  assert.equal(OPENAI_MODELS.some((model) => model.id === 'gpt-6.1-sol' && model.displayName === 'GPT-6.1 Sol'), true);
  assert.equal(OPENAI_MODELS.some((model) => model.id === 'gpt-6-sol' && model.displayName === 'GPT-6 Sol'), true);
});

test('Anthropic BYOK fallback labels Claude Sonnet 5.5 without replacing Sonnet 5', () => {
  assert.equal(ANTHROPIC_MODELS.some((model) => model.id === 'claude-sonnet-5-5' && model.displayName === 'Claude Sonnet 5.5'), true);
  assert.equal(ANTHROPIC_MODELS.some((model) => model.id === 'claude-sonnet-5' && model.displayName === 'Claude Sonnet 5'), true);
});

test('Anthropic BYOK fallback exposes Claude Haiku 5.5 alongside Haiku 4.5', () => {
  assert.equal(ANTHROPIC_MODELS.some((model) => model.id === 'claude-haiku-5-5' && model.displayName === 'Claude Haiku 5.5'), true);
  assert.equal(ANTHROPIC_MODELS.some((model) => model.id === 'claude-haiku-4-5' && model.displayName === 'Claude Haiku 4.5'), true);
});
