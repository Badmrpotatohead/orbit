import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { callModel } from '../src/benchmark-egress.js';
import { chatOnce } from '../src/chat.js';

const OPENAI_STREAM = [
  'data: {"choices":[{"delta":{"content":"Orbit "}}]}',
  '',
  'data: {"choices":[{"delta":{"content":"usage"}}]}',
  '',
  'data: {"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":5,"total_tokens":22}}',
  '',
  'data: [DONE]',
  '',
].join('\n');

async function withOpenAIStream(callback) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(OPENAI_STREAM, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    return await callback(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('OpenAI streamed chat requests terminal usage and chatOnce returns it without changing text delivery', async () => {
  await withOpenAIStream(async (requests) => {
    const result = await chatOnce({
      provider: 'openai', model: 'gpt-4o', apiKey: 'test-openai-key',
      messages: [{ role: 'user', content: 'Reply briefly.' }],
    });

    assert.equal(result.text, 'Orbit usage');
    assert.deepEqual(result.usage, { input: 17, output: 5 });
    assert.deepEqual(JSON.parse(requests[0].options.body).stream_options, { include_usage: true });
  });
});

test('benchmark OpenAI egress normalizes streamed usage and computes its real returned-token cost', async () => {
  await withOpenAIStream(async () => {
    const result = await callModel({
      provider: 'openai', model: 'gpt-4o', apiKey: 'test-openai-key',
      messages: [{ role: 'user', content: 'Reply briefly.' }],
    });

    assert.equal(result.ok, true);
    assert.equal(result.text, 'Orbit usage');
    assert.deepEqual(result.usage, { input: 17, output: 5 });
    assert.equal(result.costUSD, 0.0000925);
  });
});

test('OpenAI live chat returns nonzero streamed usage when explicitly enabled with a vaulted key', {
  skip: process.env.ORBIT_OPENAI_LIVE_TEST === '1' ? false : 'set ORBIT_OPENAI_LIVE_TEST=1 to call OpenAI with the local vault key',
}, async () => {
  const { getSecret, isVaultInitialized } = await import('../src/vault.js');
  if (!isVaultInitialized()) {
    test.skip('Vault is not initialized in this environment');
    return;
  }
  const apiKey = getSecret('openai') || getSecret('OPENAI_API_KEY');
  if (!apiKey) {
    test.skip('No OpenAI key is available in the vault');
    return;
  }
  const result = await chatOnce({
    provider: 'openai', model: 'gpt-4o', apiKey,
    messages: [{ role: 'user', content: 'Reply with exactly: Orbit OpenAI usage check' }],
  });
  assert.ok(result.text.trim());
  assert.ok(result.usage.input > 0, JSON.stringify(result.usage));
  assert.ok(result.usage.output > 0, JSON.stringify(result.usage));
});
