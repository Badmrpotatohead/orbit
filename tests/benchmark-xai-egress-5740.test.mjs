import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PROVIDERS } from '../src/api-executor.js';
import { callModel, isPhase1Provider } from '../src/benchmark-egress.js';
import { BENCHMARK_VISION_MODELS, PHASE1_PROVIDERS, benchmarkModelSupportsImages } from '../src/benchmark-schema.js';
import { getProviderKeyAliases } from '../src/provider-key-aliases.js';

test('xAI is configured as an OpenAI-compatible Phase-1 provider', async () => {
  assert.deepEqual(PROVIDERS.xai, {
    baseUrl: 'https://api.x.ai',
    path: '/v1/chat/completions',
    keyAliases: getProviderKeyAliases('xai'),
  });
  assert.equal(isPhase1Provider('xai'), true);
  assert.ok(PHASE1_PROVIDERS.includes('xai'));

  const originalFetch = globalThis.fetch;
  let request = null;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'xAI completion' } }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await callModel({
      provider: 'xai',
      model: 'grok-4.6',
      messages: [{ role: 'user', content: 'Say hello' }],
      apiKey: 'test-xai-key',
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'xAI completion');
    assert.equal(result.provider, 'xai');
    assert.equal(request.url, 'https://api.x.ai/v1/chat/completions');
    assert.equal(request.options.headers.Authorization, 'Bearer test-xai-key');
    assert.deepEqual(JSON.parse(request.options.body), {
      model: 'grok-4.6', messages: [{ role: 'user', content: 'Say hello' }], stream: false, temperature: 0,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('xAI sends attached images using its verified Chat Completions content block', async () => {
  const originalFetch = globalThis.fetch;
  let request = null;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'red' } }],
      usage: {
        prompt_tokens: 227,
        completion_tokens: 1,
        prompt_tokens_details: { image_tokens: 6 },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await callModel({
      provider: 'xai',
      model: 'grok-4.6',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'What color is the image?' },
          { type: 'image', mimeType: 'image/png', data: 'real-base64-image-data' },
        ],
      }],
      apiKey: 'test-xai-key',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(JSON.parse(request.options.body).messages, [{
      role: 'user',
      content: [
        { type: 'text', text: 'What color is the image?' },
        {
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,real-base64-image-data' },
        },
      ],
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('grok-4.6 uses the registry-derived benchmark vision-capability gate', () => {
  assert.ok(BENCHMARK_VISION_MODELS.xai.includes('grok-4.6'));
  assert.equal(benchmarkModelSupportsImages({ provider: 'xai', model: 'grok-4.6' }), true);
});

test('xAI live egress returns a real completion when explicitly enabled and a vaulted key is available', {
  skip: process.env.ORBIT_XAI_LIVE_TEST === '1' ? false : 'set ORBIT_XAI_LIVE_TEST=1 to run against the xAI API',
}, async () => {
  const { getSecret, isVaultInitialized } = await import('../src/vault.js');
  if (!isVaultInitialized()) {
    test.skip('Vault is not initialized in this environment');
    return;
  }
  const result = await callModel({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [{ role: 'user', content: 'Reply with exactly: Orbit xAI check' }],
    getApiKey: getSecret,
    timeoutMs: 45_000,
  });
  assert.equal(result.ok, true, result.error || 'xAI did not return a completion');
  assert.ok(result.text.trim());
});
