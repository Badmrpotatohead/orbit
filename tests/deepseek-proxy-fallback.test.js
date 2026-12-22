import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { __sivantsDispatcherTest } from '../src/server.js';

const pricing = {
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.50 },
  'deepseek-v4-pro': { input: 0.435, output: 0.87 },
};

function baseDeps(overrides = {}) {
  return {
    loadConfigFn: () => ({ sivants_models: { apollo_review: 'deepseek-v4-pro' } }),
    deepseekEnabledFn: () => true,
    resolveProviderFn: (model) => model.startsWith('deepseek-') ? 'deepseek' : 'google',
    recordApiUsageFn: () => {},
    logFn: () => {},
    pricing,
    ...overrides,
  };
}

test('apollo_review DeepSeek is subscription-covered and consults no spend or chat cap', async () => {
  let spendGateConsults = 0;
  let chatCapConsults = 0;
  const gate = await __sivantsDispatcherTest.prepareDeepseekSpendSettlement('deepseek-v4-pro', {
    callType: 'apollo_review',
  }, {
    spendGateFn: {
      assertSivantsSpendAllowed: async () => {
        spendGateConsults++;
        throw new Error('review must not consult the metered spend gate');
      },
      assertApolloChatRollingAllowed: () => {
        chatCapConsults++;
        throw new Error('review must not consult the Apollo chat cap');
      },
    },
  });

  assert.equal(gate, null);
  assert.equal(spendGateConsults, 0);
  assert.equal(chatCapConsults, 0);
});

test('apollo_review explicit override dispatches to DeepSeek while healthy', async () => {
  const geminiBody = { contents: [{ role: 'user', parts: [{ text: 'Review please.' }] }] };
  let deepseekCalls = 0;
  let flashLiteCalls = 0;
  const logs = [];

  const result = await __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', geminiBody, {
    callType: 'apollo_review',
    model: 'deepseek-v4-pro',
    deepseekFallbackModel: 'gemini-3.1-flash-lite',
  }, baseDeps({
    callDeepseekApiFn: async (model, _body, options) => {
      deepseekCalls++;
      assert.equal(model, 'deepseek-v4-pro');
      assert.equal(options.callType, 'apollo_review');
      return {
        model: 'deepseek-v4-pro',
        choices: [{ message: { content: 'VERDICT: READY' }, finish_reason: 'stop' }],
      };
    },
    callGeminiApiFn: async () => {
      flashLiteCalls++;
      throw new Error('healthy DeepSeek review must not fall back');
    },
    logFn: (line) => logs.push(line),
  }));

  assert.equal(deepseekCalls, 1);
  assert.equal(flashLiteCalls, 0);
  assert.equal(result._sivantsProvider, 'deepseek');
  assert.equal(result.candidates[0].content.parts[0].text, 'VERDICT: READY');
  assert.ok(logs.some((line) => line.includes('[review:deepseek] dispatch') && line.includes('provider=deepseek')));
});

async function assertRemovedFlashLiteFallback(callDeepseekApiFn) {
  let fallbackCalls = 0;
  await assert.rejects(
    __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', { contents: [{ role: 'user', parts: [{ text: 'Review please.' }] }] }, {
      callType: 'apollo_review',
      deepseekFallbackModel: 'gemini-3.1-flash-lite',
    }, baseDeps({
      callDeepseekApiFn,
      callGeminiApiFn: async () => {
        fallbackCalls++;
        return { candidates: [{ content: { parts: [{ text: 'VERDICT: READY' }] } }] };
      },
    })),
    (error) => {
      assert.equal(error.name, 'SivantsFallbackError');
      assert.match(error.message, /DeepSeek/);
      assert.match(error.message, /Flash Lite has been removed from the fallback ladder/);
      assert.doesNotMatch(error.message, /Orbit server appears to be offline/i);
      return true;
    },
  );
  assert.equal(fallbackCalls, 0, 'retired Flash Lite fallback must not contact Gemini');
}

test('callSivants does not fall back to retired Gemini Flash Lite after DeepSeek timeout', async () => {
  await assertRemovedFlashLiteFallback(async () => {
    throw new __sivantsDispatcherTest.DeepseekUnavailableError('DeepSeek upstream timed out (provider not responding)', {
      code: 'deepseek_timeout',
    });
  });
});

test('apollo_review fails closed when DeepSeek returns no usable response and Flash Lite is retired', async () => {
  await assertRemovedFlashLiteFallback(async () => ({
    model: 'deepseek-v4-pro',
    choices: [{ message: { content: '' }, finish_reason: 'stop' }],
  }));
});

test('DeepSeek abort does not reuse or invoke the retired Flash Lite fallback', async () => {
  await assertRemovedFlashLiteFallback(async () => {
    throw new __sivantsDispatcherTest.DeepseekUnavailableError('DeepSeek upstream timed out', {
      code: 'deepseek_timeout',
    });
  });
});

test('DeepSeek HTTP 5xx does not invoke the retired Flash Lite fallback', async () => {
  await assertRemovedFlashLiteFallback(async () => {
    throw new __sivantsDispatcherTest.DeepseekUnavailableError('DeepSeek proxy error 503: upstream unavailable', {
      code: 'deepseek_upstream_5xx',
      status: 503,
    });
  });
});

test('double outage preserves provider failure without invoking retired Flash Lite', async () => {
  await assertRemovedFlashLiteFallback(async () => {
    throw new __sivantsDispatcherTest.DeepseekUnavailableError('DeepSeek upstream timed out', {
      code: 'deepseek_timeout',
    });
  });
});
test('DeepSeek proxy fetch errors are classified without blaming the local server', () => {
  assert.equal(__sivantsDispatcherTest.DEEPSEEK_PROXY_TIMEOUT_MS, 20_000);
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
