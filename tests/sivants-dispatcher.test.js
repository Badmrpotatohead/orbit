import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { __sivantsDispatcherTest } from '../src/server.js';
import { sanitizeSivantsModels, SIVANTS_MODEL_DEFAULTS } from '../src/config.js';

const pricing = {
  'claude-haiku-5-5': { input: 0.10, output: 0.50 },
  'gpt-6-luna': { input: 0.20, output: 1.20 },
  'gemini-3.8-flash': { input: 0.25, output: 1.50 },
  'deepseek-v4-flash': { input: 0.14, output: 0.28 },
  'deepseek-v4-pro': { input: 0.435, output: 0.87 },
};

function baseDeps(overrides = {}) {
  return {
    loadConfigFn: () => ({ sivants_models: { plain: 'deepseek-v4-pro', tools: 'deepseek-v4-pro' } }),
    getSivantsModelFn: (callType, cfg) => cfg.sivants_models[callType] || 'gemini-3.8-flash',
    deepseekEnabledFn: () => false,
    resolveProviderFn: (model) => model.startsWith('deepseek-') ? 'deepseek' : 'google',
    recordApiUsageFn: () => {},
    logFn: () => {},
    // Pinned so these cases test what they claim to - flag-off dispatch and verbatim
    // body forwarding - rather than silently tracking whatever APOLLO_DEFAULT_MODEL
    // happens to be. They used to inherit the global default, so restoring
    // 'gpt-5.6-luna' as the Apollo default broke them with "not present in
    // DEFAULT_API_PRICING" against this file's three-entry stub, which is a fact
    // about the stub, not about the dispatcher.
    defaultModel: 'gemini-3.8-flash',
    pricing,
    ...overrides,
  };
}

test('integrity triage scopes low Luna reasoning and a non-zero reasoning floor to its request', () => {
  // integrity_triage no longer calls a model; the payload builder is still covered with the same scoped options.
  const dispatchConfig = {
    generationConfig: { maxOutputTokens: 512, temperature: 0.2 },
    options: { reasoningEffort: 'low', minReasoningOutputTokens: 1024 },
  };
  const requestBody = {
    contents: [{ role: 'user', parts: [{ text: 'Explain one deterministic flag.' }] }],
    generationConfig: dispatchConfig.generationConfig,
  };
  const triagePayload = __sivantsDispatcherTest.buildOpenAiSivantsProxyPayload(
    'gpt-5.6-luna',
    requestBody,
    { callType: 'integrity_triage', ...dispatchConfig.options },
  );
  const defaultPayload = __sivantsDispatcherTest.buildOpenAiSivantsProxyPayload(
    'gpt-5.6-luna',
    requestBody,
    { callType: 'other' },
  );

  // #7171 — the fix IS reasoningEffort: 'low'. A raised or non-zero
  // minReasoningOutputTokens with no reasoningEffort override changes nothing,
  // because buildOpenAiSivantsProxyPayload defaults Luna to 'high' reasoning
  // whenever the caller does not pass its own reasoningEffort.
  assert.equal(dispatchConfig.generationConfig.maxOutputTokens, 512);
  assert.equal(triagePayload.reasoning_effort, 'low');
  assert.equal(triagePayload.max_tokens, 1024);
  assert.equal(defaultPayload.reasoning_effort, 'high');
  assert.equal(defaultPayload.max_tokens, 512);
});

test('sanitizeSivantsModels allows null and auto values to use dispatch tier map', () => {
  assert.deepEqual(
    sanitizeSivantsModels(null, pricing),
    Object.fromEntries(Object.keys(SIVANTS_MODEL_DEFAULTS).map((callType) => [callType, null])),
  );

  const models = sanitizeSivantsModels({
    qa_check: 'auto',
    'code-impact': 'default',
    apollo_review: 'gemini-3.8-flash',
  }, pricing);
  assert.equal(models.qa_check, null);
  assert.equal(models.code_impact, null);
  assert.equal(models.apollo_review, 'gemini-3.8-flash');

  const migratedModels = sanitizeSivantsModels({
    qa_check: 'gemini-3.8-flash',
    code_impact: 'gemini-3.8-flash',
  }, pricing);
  assert.equal(migratedModels.qa_check, 'gemini-3.8-flash');
  assert.equal(migratedModels.code_impact, 'gemini-3.8-flash');
});

test('resolveSivantsDispatchModel uses tier map for configurable low-tier calls and honors explicit Gemini', () => {
  const diskConfig = {
    sivants_models: {
      qa_check: null,
      apollo_review: 'gemini-3.8-flash',
    },
  };

  assert.equal(
    __sivantsDispatcherTest.resolveSivantsDispatchModel('qa_check', diskConfig, {
      deepseekEnabled: true,
      pricing,
    }),
    'claude-haiku-5-5',
  );
  assert.equal(
    __sivantsDispatcherTest.resolveSivantsDispatchModel('apollo_review', diskConfig, {
      deepseekEnabled: true,
      pricing,
    }),
    'gemini-3.8-flash',
  );
});

// #8582 — daily_summary is agent work: the dispatcher refuses it before any
// transport is chosen, on every tier setting, and nothing is recorded.
test('daily_summary is refused before any transport and never reaches a provider', async () => {
  const body = { contents: [{ role: 'user', parts: [{ text: 'Summarize.' }] }] };
  let transportCalls = 0;
  const usage = [];
  const deps = baseDeps({
    loadConfigFn: () => ({ settings: { orbit_ai: { low_tier_model: 'deepseek-flash' } } }),
    deepseekEnabledFn: () => true,
    callOpenAiSivantsFn: async () => { transportCalls += 1; return {}; },
    callGeminiApiFn: async () => { transportCalls += 1; return {}; },
    recordApiUsageFn: (row) => usage.push(row),
  });
  await assert.rejects(__sivantsDispatcherTest.callSivantsWithDeps('daily_summary', body, {}, deps), (err) => err.code === 'AGENT_WORK_ONLY');
  assert.equal(transportCalls, 0);
  assert.deepEqual(usage, []);
});

test('Haiku background helpers are pinned independently of tier settings while apollo_review stays on High tier', () => {
  const diskConfig = {
    settings: {
      orbit_ai: {
        low_tier_model: 'deepseek-v4-flash',
        high_tier_model: 'deepseek-v4-pro',
      },
    },
    sivants_models: {
      semantic_diff: null,
      qa_check: null,
      apollo_review: null,
    },
  };

  assert.equal(
    __sivantsDispatcherTest.resolveSivantsDispatchModel('semantic_diff', diskConfig, {
      deepseekEnabled: true,
      pricing,
    }),
    'claude-haiku-5-5',
  );
  assert.equal(
    __sivantsDispatcherTest.resolveSivantsDispatchModel('qa_check', diskConfig, {
      deepseekEnabled: true,
      pricing,
    }),
    'claude-haiku-5-5',
  );
  assert.equal(
    __sivantsDispatcherTest.resolveSivantsDispatchModel('apollo_review', diskConfig, {
      deepseekEnabled: true,
      pricing,
    }),
    'deepseek-v4-pro',
  );
});

test('Haiku helpers disable thinking, pass semantic low effort, and stop after Luna fails', async () => {
  const calls = [];
  await assert.rejects(__sivantsDispatcherTest.callSivantsWithDeps('semantic_diff', {
    contents: [{ role: 'user', parts: [{ text: 'Compare the requested work.' }] }],
  }, { callType: 'semantic_diff' }, baseDeps({
    resolveProviderFn: model => model.startsWith('claude') ? 'anthropic' : 'openai',
    callAnthropicSivantsFn: async (model, _body, options) => {
      calls.push(['anthropic', model, options.thinking, options.effort]);
      throw new Error('Anthropic unavailable');
    },
    callOpenAiSivantsFn: async (model) => {
      calls.push(['openai', model]);
      throw new Error('OpenAI unavailable');
    },
    callGeminiApiFn: async () => assert.fail('No third provider may be called'),
  })), /Anthropic unavailable.*OpenAI unavailable/);
  assert.deepEqual(calls, [
    ['anthropic', 'claude-haiku-5-5', { type: 'disabled' }, 'low'],
    ['openai', 'gpt-6-luna'],
  ]);
});

test('a successful Haiku helper records one Sivants-backed usage row for the model that answered', async () => {
  const usage = [];
  const result = await __sivantsDispatcherTest.callSivantsWithDeps('semantic_diff', {
    contents: [{ role: 'user', parts: [{ text: 'Classify this signal.' }] }],
  }, { project: 'orbit', sessionId: 'haiku-helper-session' }, baseDeps({
    resolveProviderFn: (model) => model === 'claude-haiku-5-5' ? 'anthropic' : 'google',
    callAnthropicSivantsFn: async () => ({
      candidates: [{ content: { parts: [{ text: 'classified' }] } }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 3 },
    }),
    recordApiUsageFn: (row) => usage.push(row),
  }));

  assert.equal(result.candidates[0].content.parts[0].text, 'classified');
  assert.deepEqual(usage, [{
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    callType: 'semantic_diff',
    project: 'orbit',
    sessionId: 'haiku-helper-session',
    billingSource: 'sivants',
    response: result,
  }]);
});

test('callSivants flag OFF forces flash proxy model and forwards plain Gemini body verbatim', async () => {
  const geminiBody = {
    contents: [{ role: 'user', parts: [{ text: 'Summarize this.' }] }],
    generationConfig: { maxOutputTokens: 123, temperature: 0.2 },
  };
  const calls = [];

  await __sivantsDispatcherTest.callSivantsWithDeps('plain', geminiBody, { signal: 'sig' }, baseDeps({
    callGeminiApiFn: async (model, body, options) => {
      calls.push({ model, body, options });
      return { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
    },
    callDeepseekApiFn: async () => {
      throw new Error('deepseek branch must be unreachable while flag is off');
    },
  }));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'gemini-3.8-flash');
  assert.equal(calls[0].body, geminiBody);
  assert.deepEqual(calls[0].options, { signal: 'sig', callType: 'plain' });
});

test('callSivants flag OFF forwards tool-bearing Gemini body verbatim', async () => {
  const geminiBody = {
    contents: [{ role: 'user', parts: [{ text: 'Use a tool.' }] }],
    tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
  };
  let forwardedBody = null;

  await __sivantsDispatcherTest.callSivantsWithDeps('tools', geminiBody, {}, baseDeps({
    callGeminiApiFn: async (_model, body) => {
      forwardedBody = body;
      return { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
    },
  }));

  assert.equal(forwardedBody, geminiBody);
});

test('callSivants flag ON translates non-tool Gemini body to OpenAI body for DeepSeek', async () => {
  const geminiBody = {
    systemInstruction: { parts: [{ text: 'Be brief.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Question' }] },
      { role: 'model', parts: [{ text: 'Answer draft' }] },
    ],
    generationConfig: { maxOutputTokens: 456, temperature: 0.4 },
  };
  const usageRecords = [];
  let deepseekCall = null;

  const result = await __sivantsDispatcherTest.callSivantsWithDeps('plain', geminiBody, { project: 'orbit' }, baseDeps({
    deepseekEnabledFn: () => true,
    callGeminiApiFn: async () => {
      throw new Error('gemini branch must be unreachable while DeepSeek is selected');
    },
    callDeepseekApiFn: async (model, body, options) => {
      deepseekCall = { model, body, options };
      return {
        choices: [{ message: { content: 'deepseek text' } }],
        usage: { prompt_tokens: 10, completion_tokens: 3 },
      };
    },
    recordApiUsageFn: (record) => usageRecords.push(record),
  }));

  assert.equal(deepseekCall.model, 'deepseek-v4-pro');
  assert.deepEqual(deepseekCall.body, {
    model: 'deepseek-v4-pro',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Question' },
      { role: 'assistant', content: 'Answer draft' },
    ],
    max_tokens: 456,
    temperature: 0.4,
  });
  assert.equal(deepseekCall.options.project, 'orbit');
  assert.equal(result.candidates[0].content.parts[0].text, 'deepseek text');
  assert.equal(usageRecords[0].provider, 'deepseek');
  assert.equal(usageRecords[0].model, 'deepseek-v4-pro');
  assert.equal(usageRecords[0].callType, 'plain');
});

test('callSivants fallback catches typed DeepSeek unavailable error and re-dispatches original Gemini body', async () => {
  const geminiBody = { contents: [{ role: 'user', parts: [{ text: 'Fallback please.' }] }] };
  let fallbackCall = null;

  const result = await __sivantsDispatcherTest.callSivantsWithDeps('plain', geminiBody, { callType: 'plain' }, baseDeps({
    resolveProviderFn: __sivantsDispatcherTest.resolveSivantsProviderFromModel,
    deepseekEnabledFn: () => true,
    callDeepseekApiFn: async () => {
      throw new __sivantsDispatcherTest.DeepseekUnavailableError('not configured', {
        status: 503,
        code: 'deepseek_not_configured',
      });
    },
    callAnthropicSivantsFn: async (model, body, options) => {
      fallbackCall = { model, body, options };
      return { candidates: [{ content: { parts: [{ text: 'fallback text' }] } }] };
    },
  }));

  assert.equal(fallbackCall.model, 'claude-haiku-5-5');
  assert.equal(fallbackCall.body, geminiBody);
  assert.equal(fallbackCall.options.callType, 'plain');
  assert.equal(result.candidates[0].content.parts[0].text, 'fallback text');
});

test('callSivants DeepSeek fallback records the model that actually ran', async () => {
  const geminiBody = { contents: [{ role: 'user', parts: [{ text: 'Review please.' }] }] };

  const result = await __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', geminiBody, {
    callType: 'apollo_review',
    deepseekFallbackModel: 'gemini-3.8-flash',
  }, baseDeps({
    deepseekEnabledFn: () => true,
    callDeepseekApiFn: async () => {
      throw new __sivantsDispatcherTest.DeepseekUnavailableError('DeepSeek upstream timed out (provider not responding)', {
        code: 'deepseek_timeout',
      });
    },
    callGeminiApiFn: async (model) => ({
      candidates: [{ content: { parts: [{ text: 'VERDICT: READY' }] } }],
      model,
    }),
  }));

  assert.equal(result.model, 'gemini-3.8-flash');
  assert.deepEqual(result._sivantsFallback, {
    fromProvider: 'deepseek',
    fromModel: 'deepseek-v4-pro',
    model: 'gemini-3.8-flash',
    reason: 'DeepSeek upstream timed out (provider not responding)',
    code: 'deepseek_timeout',
  });
});

test('DeepSeek proxy fetch errors are classified without blaming the local server', () => {
  assert.deepEqual(
    __sivantsDispatcherTest.classifyDeepseekProxyFetchError(Object.assign(new Error('aborted'), { name: 'AbortError' })),
    {
      code: 'deepseek_timeout',
      message: 'DeepSeek upstream timed out (provider not responding)',
    },
  );
  assert.deepEqual(
    __sivantsDispatcherTest.classifyDeepseekProxyFetchError(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' })),
    {
      code: 'deepseek_unreachable',
      message: 'DeepSeek upstream unreachable',
    },
  );
});

test('DeepSeek adapter translates tool-bearing Gemini bodies with ordered same-name correlation', () => {
  const request = __sivantsDispatcherTest.geminiBodyToOpenAiRequest('deepseek-v4-pro', {
    contents: [
      { role: 'user', parts: [{ text: 'Read both files.' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'orbit_read_file', args: { path: 'a.md' } } },
          { functionCall: { name: 'orbit_read_file', args: { path: 'b.md' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'orbit_read_file', response: { output: 'A' } } },
          { functionResponse: { name: 'orbit_read_file', response: { output: 'B' } } },
        ],
      },
    ],
    tools: [{
      functionDeclarations: [{
        name: 'orbit_read_file',
        description: 'Read a file.',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      }],
    }],
  });

  assert.equal(request.stream, false);
  assert.deepEqual(request.tools, [{
    type: 'function',
    function: {
      name: 'orbit_read_file',
      description: 'Read a file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  }]);
  assert.equal(request.messages[1].tool_calls[0].id, 'gemini_call_0_orbit_read_file');
  assert.equal(request.messages[1].tool_calls[1].id, 'gemini_call_1_orbit_read_file');
  assert.equal(request.messages[2].tool_call_id, 'gemini_call_0_orbit_read_file');
  assert.equal(request.messages[3].tool_call_id, 'gemini_call_1_orbit_read_file');
  assert.equal(request.messages[2].content, '{"output":"A"}');
  assert.equal(request.messages[3].content, '{"output":"B"}');
});

test('DeepSeek adapter returns Gemini functionCall parts for malformed OpenAI tool args without crashing', () => {
  const result = __sivantsDispatcherTest.openAiResponseToGeminiResponse({
    choices: [{
      message: {
        content: null,
        tool_calls: [{
          id: 'call_bad_json',
          type: 'function',
          function: { name: 'lookup', arguments: '{"missing":' },
        }],
      },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  });

  assert.deepEqual(result.candidates[0].content.parts, [{
    functionCall: {
      name: 'lookup',
      id: 'call_bad_json',
      args: { _rawArguments: '{"missing":' },
    },
  }]);
  assert.deepEqual(result._deepseekToolBridge.toolCallIdsByPosition, ['call_bad_json']);
});

test('direct callGeminiApi invocations are allowlisted to callSivants only', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const lines = source.split(/\r?\n/);
  const invocationLines = lines
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => /\bcallGeminiApi\(/.test(line) && !/function\s+callGeminiApi\(/.test(line));
  assert.deepEqual(invocationLines, []);
  assert.match(source, /function _callSivantsWithDeps\(/);
  assert.match(source, /callGeminiApiFn\(model, geminiBody, \{\s*\.\.\.options,\s*callType: usageCallType\s*\}\)/);
  assert.match(source, /dispatchFallbackByProvider\(fallbackModel, \{\s*signal: fallbackSignal/);
});
