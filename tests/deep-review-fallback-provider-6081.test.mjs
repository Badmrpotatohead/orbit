import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { __sivantsDispatcherTest } from '../src/server.js';

const serverSource = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');

test('all three DeepSeek review fallbacks resolve through Google', async () => {
  const constantValues = new Map(
    [...serverSource.matchAll(/const (SIVANTS_PROMPT_REVIEW_(?:PRIMARY|FALLBACK)_MODEL) = '([^']+)'/g)]
      .map(([, name, value]) => [name, value]),
  );
  const fallbackConstants = [...serverSource.matchAll(/deepseekFallbackModel:\s*(SIVANTS_PROMPT_REVIEW_FALLBACK_MODEL)/g)]
    .map(([, name]) => name);

  assert.equal(fallbackConstants.length, 3, 'expected both review dispatches and integrity triage to set a DeepSeek fallback');
  for (const constantName of fallbackConstants) {
    const model = constantValues.get(constantName);
    assert.equal(__sivantsDispatcherTest.resolveSivantsProviderFromModel(model), 'google');
  }

  const responseText = JSON.stringify({ verdict: 'READY', findings: [], patches: [] });
  const calls = [];
  const result = await __sivantsDispatcherTest.callGeminiReview('Review this prompt deeply.', {}, {
    isDeepReview: true,
    resolvePromptReviewModelFn: () => 'gpt-5.6-luna',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: (_callType, body, options) => __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', body, {
      ...options,
      model: 'deepseek-v4-pro',
    }, {
      loadConfigFn: () => ({}),
      deepseekEnabledFn: () => true,
      logFn: () => {},
      recordApiUsageFn: () => {},
      callDeepseekApiFn: async (model) => {
        calls.push(['deepseek', model]);
        throw new __sivantsDispatcherTest.DeepseekUnavailableError('DeepSeek unavailable', {
          code: 'deepseek_unreachable',
        });
      },
      callGeminiApiFn: async (model) => {
        calls.push(['google', model]);
        return { candidates: [{ content: { parts: [{ text: responseText }] } }] };
      },
    }),
  });

  assert.deepEqual(calls, [
    ['deepseek', 'deepseek-v4-pro'],
    ['google', 'gemini-3.1-flash-lite'],
  ]);
  assert.equal(result.verdict, 'READY');
});
