// #8626 — prompt review returned REVIEW_UNAVAILABLE ("review returned no text for
// model gpt-6-luna") on 13 of 14 reviews, with completion_tokens = 1536 exactly on
// every failure. Two defects: an empty 200 never reached review_fallback_model, and
// the review's reasoning floor never reached the own-key route that #8581 sends
// reviews down whenever the person holds an OpenAI key.
import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

mkdirSync('.orbit/tmp', { recursive: true });
const directory = mkdtempSync(join(process.cwd(), '.orbit/tmp/review-empty-8626-'));
process.env.ORBIT_CONFIG_DIR = directory;
process.env.SIVANTS_JWT = 'jwt-fixture-8626';
writeFileSync(join(directory, 'config.json'), JSON.stringify({ projectsRoot: directory, projects: {}, settings: {} }));

const { __sivantsDispatcherTest } = await import('../src/server.js');
const { formatReviewFallbackAttribution } = await import('../src/prompt-review-flow.js');
const { modelProvider } = await import('../src/ai-access-gate.js');

const {
  callSivantsWithDeps, generatePromptReview,
  APOLLO_REVIEW_MAX_OUTPUT_TOKENS, APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS,
} = __sivantsDispatcherTest;

// The operator's ChrisPC settings.orbit_ai on 2026-11-29.
const CONFIG = { settings: { orbit_ai: { low_tier_model: 'gpt-6-luna', high_tier_model: 'gpt-6-luna', review_fallback_model: 'claude-haiku-5-5' } } };
const PROMPT = '## Task\nRename the helper.\n## FAILURE CONDITIONS\n- The helper keeps its old name.';
const READY_TEXT = JSON.stringify({ verdict: 'READY', findings: [], patches: [] });

const geminiShaped = (text, finishReason, completionTokens) => ({
  candidates: [{ content: { parts: text ? [{ text }] : [] }, finishReason }],
  usageMetadata: { promptTokenCount: 4500, candidatesTokenCount: completionTokens },
});

function runReview({ deps = {}, options = {} } = {}) {
  const logs = [];
  const usage = [];
  const promise = generatePromptReview(PROMPT, {}, {
    includedReview: true,
    project: 'orbit',
    sessionId: 'orbit--q8626',
    reviewInvocationId: 'review-invocation-8626',
    loadConfigFn: () => CONFIG,
    resolvePromptReviewModelFn: () => 'gpt-6-luna',
    declaredNonterminalDependencies: [],
    readQueueRows: () => [],
    readCompletionLogEntries: () => [],
    completionFacts: [],
    callSivantsFn: (callType, body, callOptions) => callSivantsWithDeps(callType, body, callOptions, {
      loadConfigFn: () => CONFIG,
      deepseekEnabledFn: () => false,
      logFn: (line) => logs.push(line),
      recordApiUsageFn: (row) => usage.push(row),
      ...deps,
    }),
    ...options,
  });
  return { promise, logs, usage };
}

// A gate that routes each call to the person's own key for the call model's
// provider, the way createAiAccessGate does when both keys are saved.
function ownKeyGate(keys) {
  const decide = async ({ callType, model } = {}) => {
    const preferred = modelProvider(model);
    const provider = keys.includes(preferred) ? preferred : keys[0];
    return { allowed: true, route: 'own_key', provider, key: `sk-own-${provider}`, callType };
  };
  return { decide, authorize: decide, onProviderFailure: async () => {} };
}

test('Sivants route: a 200 with no text from Luna is redispatched to review_fallback_model (Haiku)', async () => {
  const anthropicCalls = [];
  const { promise, logs, usage } = runReview({ deps: {
    callOpenAiSivantsFn: async () => geminiShaped('', 'stop', 812),
    callAnthropicSivantsFn: async (model) => { anthropicCalls.push(model); return geminiShaped(READY_TEXT, 'end_turn', 90); },
  } });
  const result = await promise;
  assert.deepEqual(anthropicCalls, ['claude-haiku-5-5']);
  assert.equal(result.verdict, 'READY');
  assert.equal(result.reviewAttribution, formatReviewFallbackAttribution('claude-haiku-5-5'));
  assert.ok(logs.some((line) => /empty-output .*model=gpt-6-luna .*stop_reason=stop .*completion_tokens=812/.test(line)), logs.join('\n'));
  assert.deepEqual(usage.map((row) => row.model), ['gpt-6-luna', 'claude-haiku-5-5'], 'both spent calls are recorded');
});

for (const finishReason of ['length', 'max_tokens', 'incomplete']) {
  test(`Sivants route: a ${finishReason} stop with no text from Luna is redispatched to Haiku`, async () => {
    const anthropicCalls = [];
    const { promise, logs } = runReview({ deps: {
      callOpenAiSivantsFn: async () => geminiShaped('', finishReason, 1536),
      callAnthropicSivantsFn: async (model) => { anthropicCalls.push(model); return geminiShaped(READY_TEXT, 'end_turn', 90); },
    } });
    const result = await promise;
    assert.deepEqual(anthropicCalls, ['claude-haiku-5-5']);
    assert.equal(result.verdict, 'READY');
    assert.equal(result.reviewAttribution, formatReviewFallbackAttribution('claude-haiku-5-5'));
    const expectedStop = finishReason === 'incomplete' ? 'incomplete' : 'max_tokens';
    assert.ok(logs.some((line) => line.includes(`stop_reason=${expectedStop}`) && line.includes('completion_tokens=1536')), logs.join('\n'));
  });
}

test('own-key route (#8581): an empty Luna answer on the OpenAI key falls back to Haiku on the Anthropic key', async () => {
  const ownKeyCalls = [];
  const { promise } = runReview({ deps: {
    aiAccessGate: ownKeyGate(['openai', 'anthropic']),
    callOwnKeyProviderFn: async (provider, key, model) => {
      ownKeyCalls.push([provider, model]);
      return provider === 'openai' ? geminiShaped('', 'length', 1536) : geminiShaped(READY_TEXT, 'end_turn', 90);
    },
  } });
  const result = await promise;
  assert.deepEqual(ownKeyCalls, [['openai', 'gpt-6-luna'], ['anthropic', 'claude-haiku-5-5']]);
  assert.equal(result.verdict, 'READY');
  assert.equal(result.reviewAttribution, formatReviewFallbackAttribution('claude-haiku-5-5'));
});

test('when the fallback is empty too, the review stays unavailable and names both models', async () => {
  const { promise } = runReview({ deps: {
    callOpenAiSivantsFn: async () => geminiShaped('', 'length', 1536),
    callAnthropicSivantsFn: async () => geminiShaped('', 'end_turn', 0),
  } });
  const result = await promise;
  assert.equal(result.verdict, 'REVIEW_UNAVAILABLE');
  assert.match(result.skipReason, /gpt-6-luna returned no text \(max_tokens\); fallback claude-haiku-5-5 returned no text/);
});

test('an empty answer never falls back to the model that just failed', async () => {
  // Own key for OpenAI only: the Haiku fallback would resolve back to Luna on that key.
  const ownKeyCalls = [];
  const { promise } = runReview({ deps: {
    aiAccessGate: ownKeyGate(['openai']),
    callOwnKeyProviderFn: async (provider, key, model) => { ownKeyCalls.push([provider, model]); return geminiShaped('', 'length', 1536); },
  } });
  const result = await promise;
  assert.deepEqual(ownKeyCalls, [['openai', 'gpt-6-luna']]);
  assert.equal(result.verdict, 'REVIEW_UNAVAILABLE');
  assert.match(result.skipReason, /gpt-6-luna returned no text \(max_tokens\)/);

  // Sivants route: a fallback setting equal to the primary is replaced, never reused.
  const calls = [];
  await callSivantsWithDeps('apollo_review', { contents: [{ role: 'user', parts: [{ text: 'x' }] }] }, {
    callType: 'apollo_review', model: 'claude-haiku-5-5', anthropicFallbackModel: 'claude-haiku-5-5',
  }, {
    loadConfigFn: () => CONFIG, deepseekEnabledFn: () => false, logFn: () => {}, recordApiUsageFn: () => {},
    callAnthropicSivantsFn: async (model) => { calls.push(model); return geminiShaped('', 'end_turn', 0); },
    callOpenAiSivantsFn: async (model) => { calls.push(model); return geminiShaped(READY_TEXT, 'stop', 50); },
  });
  assert.deepEqual(calls, ['claude-haiku-5-5', 'gpt-6-luna']);
});

for (const [label, error] of [
  ['payment required', Object.assign(new Error('payment required'), { status: 402 })],
  ['AI access required', Object.assign(new Error('Independent checks are off'), { code: 'AI_ACCESS_REQUIRED' })],
]) {
  test(`${label} is never sent to the fallback model`, async () => {
    const anthropicCalls = [];
    await assert.rejects(callSivantsWithDeps('apollo_review', { contents: [{ role: 'user', parts: [{ text: 'x' }] }] }, {
      callType: 'apollo_review', model: 'gpt-6-luna', openaiFallbackModel: 'claude-haiku-5-5',
    }, {
      loadConfigFn: () => CONFIG, deepseekEnabledFn: () => false, logFn: () => {}, recordApiUsageFn: () => {},
      callOpenAiSivantsFn: async () => { throw error; },
      callAnthropicSivantsFn: async (model) => { anthropicCalls.push(model); return geminiShaped(READY_TEXT, 'end_turn', 1); },
    }));
    assert.deepEqual(anthropicCalls, []);
  });
}

// The 1536 cause. Capture the max token cap actually sent for an apollo_review on
// each route the review can take.
function captureFetch(t, reply) {
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    sent.push({ url: String(url), body });
    return new Response(JSON.stringify(reply(String(url), body)), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = original; });
  return sent;
}

test('Sivants proxy route: the review sends the 2048 reasoning floor to /ai/llm-proxy', async (t) => {
  const sent = captureFetch(t, () => ({ text: READY_TEXT, finishReason: 'stop', usage: { inputTokens: 4500, outputTokens: 700 } }));
  const result = await runReview({ deps: { callOpenAiSivantsFn: undefined } }).promise;
  assert.equal(result.verdict, 'READY', result.skipReason);
  const proxy = sent.filter((r) => r.url === 'https://api.sivants.com/ai/llm-proxy');
  assert.equal(proxy.length, 1);
  assert.equal(proxy[0].body.callType, 'apollo_review');
  assert.equal(proxy[0].body.max_tokens, APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS);
  assert.equal(proxy[0].body.reasoning_effort, 'low');
});

test('own-key route: the review sends the reasoning floor and low effort to the OpenAI key, not the bare 1536 answer cap', async (t) => {
  const sent = captureFetch(t, () => ({ choices: [{ message: { content: READY_TEXT }, finish_reason: 'stop' }], usage: { prompt_tokens: 4500, completion_tokens: 700 } }));
  const result = await runReview({ deps: { aiAccessGate: ownKeyGate(['openai', 'anthropic']) } }).promise;
  assert.equal(result.verdict, 'READY', result.skipReason);
  const openai = sent.filter((r) => r.url === 'https://api.openai.com/v1/chat/completions');
  assert.equal(openai.length, 1, sent.map((r) => r.url).join(', '));
  assert.equal(APOLLO_REVIEW_MAX_OUTPUT_TOKENS, 1536);
  assert.equal(openai[0].body.max_completion_tokens, APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS,
    `own-key apollo_review sent max_completion_tokens=${openai[0].body.max_completion_tokens}`);
  assert.equal(openai[0].body.reasoning_effort, 'low');
});

test('saved review keys: direct OpenAI and Anthropic review calls also carry the reasoning floor', async (t) => {
  const sent = captureFetch(t, (url) => (url.includes('api.openai.com')
    ? { output_text: READY_TEXT, usage: { input_tokens: 4500, output_tokens: 700 } }
    : { content: [{ type: 'text', text: READY_TEXT }], usage: { input_tokens: 4500, output_tokens: 700 } }));
  for (const model of ['gpt-6-luna', 'claude-haiku-5-5']) {
    const result = await generatePromptReview(PROMPT, {}, {
      project: 'orbit', sessionId: 'orbit--q8626', loadConfigFn: () => CONFIG,
      resolvePromptReviewModelFn: () => model, resolvePromptReviewApiKeyFn: () => 'sk-review-key',
      declaredNonterminalDependencies: [], readQueueRows: () => [], readCompletionLogEntries: () => [], completionFacts: [],
    });
    assert.equal(result.verdict, 'READY', `${model}: ${result.skipReason}`);
  }
  const openai = sent.find((r) => r.url === 'https://api.openai.com/v1/responses');
  const anthropic = sent.find((r) => r.url === 'https://api.anthropic.com/v1/messages');
  assert.ok(openai.body.max_output_tokens >= APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS, `openai max_output_tokens=${openai.body.max_output_tokens}`);
  assert.ok(anthropic.body.max_tokens >= APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS, `anthropic max_tokens=${anthropic.body.max_tokens}`);
});
