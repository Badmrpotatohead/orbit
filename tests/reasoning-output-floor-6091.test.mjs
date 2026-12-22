import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { __sivantsDispatcherTest } from '../src/server.js';

test('OpenAI transport preserves a small non-review output budget without an explicit floor', () => {
  assert.equal(
    __sivantsDispatcherTest.resolveOpenAiSivantsMaxTokens({
      generationConfig: { maxOutputTokens: 160 },
    }, { callType: 'presence_check' }),
    160,
  );
  assert.equal(
    __sivantsDispatcherTest.resolveOpenAiSivantsMaxTokens({
      generationConfig: { maxOutputTokens: 160 },
    }, { callType: 'apollo_review' }),
    160,
    'call type alone must not infer a transport floor',
  );
});

test('non-deep Apollo review hands its reasoning floor to the OpenAI provider', () => {
  const requestBody = {
    contents: [{ role: 'user', parts: [{ text: 'Review this prompt.' }] }],
    generationConfig: { maxOutputTokens: __sivantsDispatcherTest.APOLLO_REVIEW_MAX_OUTPUT_TOKENS },
  };
  const payload = __sivantsDispatcherTest.buildOpenAiSivantsProxyPayload('gpt-5.6-luna', requestBody, {
    callType: 'apollo_review',
    minReasoningOutputTokens: __sivantsDispatcherTest.APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS,
    reasoningEffort: 'low',
  });

  assert.equal(__sivantsDispatcherTest.APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS, 2048);
  assert.equal(payload.max_tokens, __sivantsDispatcherTest.APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS);
  assert.ok(payload.max_tokens >= __sivantsDispatcherTest.APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS);
  assert.equal(payload.reasoning_effort, 'low');
});

test('review fallback dispatch also uses the bounded low-effort policy', async () => {
  let dispatchedOptions = null;
  const responseText = JSON.stringify({ verdict: 'READY', findings: [], patches: [] });

  const result = await __sivantsDispatcherTest.callReviewFallback('Review fallback prompt.', null, {
    callSivantsFn: async (_callType, _body, options) => {
      dispatchedOptions = options;
      return { candidates: [{ content: { parts: [{ text: responseText }] } }] };
    },
  });

  assert.equal(
    dispatchedOptions.minReasoningOutputTokens,
    __sivantsDispatcherTest.APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS,
  );
  assert.equal(dispatchedOptions.reasoningEffort, 'low');
  assert.equal(result.verdict, 'READY');
});
