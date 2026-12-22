import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROVIDER_KEY_ALIASES,
  getCanonicalProviderName,
  getProviderApiKey,
  getProviderApiKeyAsync,
  normalizeProviderKeyName,
} from '../src/provider-key-aliases.js';

test('DeepSeek aliases normalize to one canonical provider', () => {
  const aliases = ['deepseek', 'deepseek_api_key', 'deepseek-api', 'deepseek-api-key', 'DEEPSEEK_API_KEY'];
  for (const alias of aliases) {
    assert.equal(getCanonicalProviderName(alias), 'deepseek');
  }
  assert.equal(normalizeProviderKeyName('deepseek_api_key'), normalizeProviderKeyName('DEEPSEEK-API-KEY'));
  assert.deepEqual(PROVIDER_KEY_ALIASES.deepseek, aliases);
});

test('OpenRouter has a canonical vault entry and key aliases', () => {
  const aliases = ['openrouter', 'openrouter_api_key', 'openrouter-api', 'openrouter-api-key', 'OPENROUTER_API_KEY'];
  for (const alias of aliases) {
    assert.equal(getCanonicalProviderName(alias), 'openrouter');
  }
  assert.deepEqual(PROVIDER_KEY_ALIASES.openrouter, aliases);
});

test('provider key lookup resolves every separator and case variant', () => {
  for (const provider of ['deepseek', 'openrouter', 'minimax', 'xai', 'zhipu']) {
    for (const alias of PROVIDER_KEY_ALIASES[provider]) {
      const key = getProviderApiKey((service) => normalizeProviderKeyName(service) === normalizeProviderKeyName(alias) ? `${provider}-secret` : null, provider);
      assert.equal(key, `${provider}-secret`, `${provider} alias ${alias}`);
    }
  }
});

test('async provider key lookup uses the same canonical aliases', async () => {
  const key = await getProviderApiKeyAsync(async (service) => (
    normalizeProviderKeyName(service) === normalizeProviderKeyName('deepseek_api_key') ? 'vaulted-deepseek-key' : null
  ), 'deepseek');
  assert.equal(key, 'vaulted-deepseek-key');
});
