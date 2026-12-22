import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { callModel } from '../src/benchmark-egress.js';
import {
  applyBenchmarkEffortToRequestBody,
  buildProviderRequestBody,
  getBenchmarkEffortRequestMetadata,
  resolveBenchmarkEffortRequest,
} from '../src/provider-message-format.js';
import { BENCHMARK_EFFORT_REGISTRY } from '../src/benchmark-effort-registry.js';
import { buildRunDet } from '../src/benchmark-runresult.js';
import { benchmarkEffortCapabilitiesForUi } from '../src/routes/benchmark.js';
import { calculateCaptureProxyUsageCost } from '../src/model-prices.js';

const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'benchmark-request-bodies',
);
const FIXTURE_PROVIDERS = ['anthropic', 'deepseek', 'google', 'ollama', 'openai', 'xai'];

async function loadFixture(provider) {
  return JSON.parse(await readFile(join(FIXTURE_DIR, `${provider}-default-v1.json`), 'utf8'));
}

function fixtureModel(provider, fixture, body) {
  if (provider !== 'google') return body.model;
  return decodeURIComponent(fixture.endpoint.match(/\/models\/([^:]+):/)?.[1] || '');
}

function fixtureBuildOptions(provider, fixture) {
  const body = fixture.body;
  const model = fixtureModel(provider, fixture, body);
  if (provider === 'anthropic') {
    return {
      model,
      providerMessages: body.messages,
      systemPrompt: body.system,
      stream: body.stream,
    };
  }
  if (provider === 'google') {
    return {
      model,
      providerMessages: body.contents,
      systemPrompt: body.systemInstruction?.parts?.[0]?.text || '',
      stream: fixture.endpoint.includes('streamGenerateContent'),
    };
  }
  const system = body.messages?.[0]?.role === 'system' ? body.messages[0].content : '';
  return {
    model,
    providerMessages: system ? body.messages.slice(1) : body.messages,
    systemPrompt: system,
    stream: body.stream,
    ...(Object.prototype.hasOwnProperty.call(body, 'temperature') ? { temperature: body.temperature } : {}),
  };
}

test('default and omitted effort preserve every frozen provider body byte-for-byte', async () => {
  for (const provider of FIXTURE_PROVIDERS) {
    const frozen = await loadFixture(provider);
    for (const fixture of frozen.fixtures) {
      const options = fixtureBuildOptions(provider, fixture);
      const expected = JSON.stringify(fixture.body);
      assert.equal(
        JSON.stringify(buildProviderRequestBody(provider, options)),
        expected,
        `${provider}/${fixture.name}: omitted effort changed the body`,
      );
      assert.equal(
        JSON.stringify(buildProviderRequestBody(provider, { ...options, effort: 'default' })),
        expected,
        `${provider}/${fixture.name}: provider default changed the body`,
      );
    }
  }
});

test('confirmed canonical tiers use only the Part 1 registry native mapping', () => {
  const cases = [
    ['anthropic', 'claude-opus-4-7', 'high', (body) => body.output_config?.effort],
    ['anthropic', 'claude-sonnet-5-5', 'medium', (body) => body.output_config?.effort],
    ['anthropic', 'claude-haiku-5-5', 'medium', (body) => body.output_config?.effort],
    ['openai', 'gpt-6-astra', 'medium', (body) => body.reasoning_effort],
    ['openai', 'gpt-6.1-terra', 'none', (body) => body.reasoning_effort],
    ['openai', 'gpt-6.1-sol', 'max', (body) => body.reasoning_effort],
    ['openai', 'gpt-5.6-sol', 'medium', (body) => body.reasoning_effort],
    ['google', 'gemini-3.1-pro-preview', 'low', (body) => body.generationConfig?.thinkingConfig?.thinkingLevel],
    ['xai', 'grok-4.6', 'high', (body) => body.reasoning_effort],
    ['xai', 'grok-4.7', 'high', (body) => body.reasoning_effort],
    ['deepseek', 'deepseek-v4-pro', 'high', (body) => body.reasoning_effort],
  ];
  for (const [provider, model, effort, readNative] of cases) {
    const body = {};
    const applied = applyBenchmarkEffortToRequestBody(provider, { model, effort }, body);
    assert.equal(applied.requestBody, body);
    assert.equal(applied.effortRequestApplied, true);
    assert.equal(applied.effortRequested, effort);
    assert.deepEqual(Object.keys(applied.effortRequestParams).sort(), [
      'canonicalTier',
      'providerMode',
      'providerValue',
    ]);
    assert.equal(readNative(body), applied.effortRequestParams.providerValue);
  }
});

test('Anthropic 5.5 none request bodies preserve model-specific thinking modes', () => {
  const cases = [
    ['claude-sonnet-5-5', 'between_tools'],
    ['claude-opus-5-5', 'between_tools'],
    ['claude-haiku-5-5', 'disabled'],
  ];
  for (const [model, expectedThinking] of cases) {
    const body = buildProviderRequestBody('anthropic', {
      model,
      providerMessages: [{ role: 'user', content: 'Return OK.' }],
      effort: 'none',
      stream: false,
    });
    assert.deepEqual(body.thinking, { type: expectedThinking }, model);
    assert.equal(body.output_config, undefined, model);
  }
});

test('GPT-6.1 Sol rejects unsupported none and minimal effort values', () => {
  const capability = BENCHMARK_EFFORT_REGISTRY.capabilities['openai:gpt-6.1-sol'];
  assert.deepEqual(capability.acceptedCanonicalTiers, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(capability.acceptedNativeValues, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(capability.reasoningDisableSupport, 'unsupported');
  assert.equal(capability.disableParameter, null);
  for (const effort of ['none', 'minimal']) {
    assert.deepEqual(
      resolveBenchmarkEffortRequest('openai', { model: 'gpt-6.1-sol', effort }),
      { effortRequestApplied: false, effortRequested: effort, effortSkipReason: 'invalid_tier' },
    );
  }
});

test('GPT-6.1 Terra accepts the six documented reasoning effort values', () => {
  const capability = BENCHMARK_EFFORT_REGISTRY.capabilities['openai:gpt-6.1-terra'];
  assert.deepEqual(capability.acceptedCanonicalTiers, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(capability.acceptedNativeValues, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  const request = resolveBenchmarkEffortRequest('openai', { model: 'gpt-6.1-terra', effort: 'none' });
  assert.equal(request.effortRequestApplied, true);
  assert.equal(request.requestPath, 'reasoning_effort');
  assert.deepEqual(request.effortRequestParams, {
    canonicalTier: 'none',
    providerMode: 'reasoning_disabled',
    providerValue: 'none',
  });
});

test('unsupported, unknown, and invalid selections leave request bodies unchanged with fixed reasons', () => {
  const cases = [
    ['ollama', 'qwen2.5-coder:32b', 'high', 'unsupported_provider'],
    ['google', 'gemini-unverified-preview', 'high', 'capability_unknown'],
    ['google', 'gemini-2.5-flash', 'low', 'invalid_tier'],
    ['openai', 'gpt-5.6-sol', 'extreme', 'invalid_tier'],
  ];
  for (const [provider, model, effort, reason] of cases) {
    const body = { sentinel: { unchanged: true } };
    const before = JSON.stringify(body);
    const result = applyBenchmarkEffortToRequestBody(provider, { model, effort }, body);
    assert.equal(JSON.stringify(body), before);
    assert.equal(result.effortRequested, effort);
    assert.equal(result.effortRequestApplied, false);
    assert.equal(result.effortSkipReason, reason);
    assert.equal(result.effortRequestParams, undefined);
  }
});

test('a rejected effort-bearing request fails once and preserves narrow effort context', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    return {
      ok: false,
      status: 400,
      text: async () => '{"error":{"message":"stale reasoning mapping"}}',
    };
  };
  try {
    const result = await callModel({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: 'test' }],
      effort: 'high',
      getApiKey: async () => 'test-key',
    });
    assert.equal(result.ok, false);
    assert.equal(requests.length, 1, 'must not silently retry without effort');
    assert.equal(requests[0].body.reasoning_effort, 'high');
    assert.match(result.error, /HTTP 400.*stale reasoning mapping/);
    assert.equal(result.effortRequested, 'high');
    assert.equal(result.effortRequestApplied, true);
    assert.deepEqual(Object.keys(result.effortRequestParams).sort(), [
      'canonicalTier',
      'providerMode',
      'providerValue',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('run det records request application separately from provider behavior', () => {
  const metadata = getBenchmarkEffortRequestMetadata('openai', {
    model: 'gpt-5.6-sol',
    effort: 'medium',
  });
  const det = buildRunDet({
    ...metadata,
    timingMs: { total: 0 },
    egress: { usage: { input: 0, output: 0 }, costUSD: 0 },
  });
  assert.equal(det.effortRequested, 'medium');
  assert.equal(det.effortRequestApplied, true);
  assert.deepEqual(det.effortRequestParams, metadata.effortRequestParams);
  assert.equal(Object.prototype.hasOwnProperty.call(det, 'effortApplied'), false);
});

test('Haiku 5.5 production request sends a real system field, none thinking, and a 128-token cap', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":128}}\n\n',
      'data: {"type":"message_stop"}\n\n',
    ].join(''), { status: 200 });
  };
  try {
    const result = await callModel({
      provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'test-key',
      messages: [{ role: 'user', content: 'Return JSON only.' }],
      systemPrompt: 'You are the production assistant.', effort: 'none', maxTokens: 128,
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.system, 'You are the production assistant.');
    assert.equal(requests[0].body.max_tokens, 128);
    assert.equal(requests[0].body.thinking.type, 'disabled');
    assert.deepEqual(requests[0].body.output_config.format.schema, { type: 'object', properties: { ok: { type: 'boolean' } } });
    assert.equal(result.stopReason, 'max_tokens');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Haiku 5.5 applies its published >100K input, output, and cache-read tier', () => {
  const priced = calculateCaptureProxyUsageCost({
    model: 'claude-haiku-5-5', promptTokens: 120_000, completionTokens: 1_000, cacheReadInputTokens: 20_000,
  });
  // $0.50/M input, $2.50/M output, $0.05/M cache read:
  // 100k uncached + 20k cached input, plus 1k output.
  assert.ok(Math.abs(priced.cost_usd - 0.0535) < 1e-12);
});

test('UI capability payload is registry-backed and excludes provider-native names', () => {
  const payload = benchmarkEffortCapabilitiesForUi();
  assert.deepEqual(
    payload.capabilities['openai:gpt-5.6-sol'].acceptedCanonicalTiers,
    ['none', 'low', 'medium', 'high'],
  );
  assert.deepEqual(payload.capabilities['openai:gpt-6-astra'].acceptedCanonicalTiers, ['low', 'medium', 'high']);
  assert.deepEqual(payload.capabilities['openai:gpt-6.1-sol'].acceptedCanonicalTiers, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(payload.capabilities['anthropic:claude-sonnet-5-5'].acceptedCanonicalTiers, ['none', 'low', 'medium', 'high']);
  assert.deepEqual(payload.capabilities['anthropic:claude-haiku-5-5'].acceptedCanonicalTiers, ['none', 'low', 'medium', 'high']);
  assert.equal(payload.capabilities['openai:gpt-6-astra'].selectable, true);
  assert.equal(payload.capabilities['google:gemini-2.5-flash'].selectable, false);
  assert.doesNotMatch(
    JSON.stringify(payload),
    /reasoning_effort|thinkingLevel|thinkingBudget|output_config|effortSupport|requestParameter/,
  );
});

test('live provider accepts a confirmed effort mapping', {
  skip: process.env.ORBIT_BENCH_LIVE_XAI === '1'
    ? false
    : 'set ORBIT_BENCH_LIVE_XAI=1 to run against the xAI API',
}, async () => {
  const { getSecret, isVaultInitialized } = await import('../src/vault.js');
  if (!isVaultInitialized()) {
    test.skip('Vault is not initialized in this environment');
    return;
  }
  const result = await callModel({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [{ role: 'user', content: 'Reply with exactly OK.' }],
    effort: 'low',
    getApiKey: getSecret,
    timeoutMs: 60_000,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.effortRequestApplied, true);
  assert.equal(result.effortRequestParams.providerValue, 'low');
});
