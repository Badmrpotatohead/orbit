import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { __sivantsDispatcherTest } from '../src/server.js';

// #7528/1d0446eee split this seam in two: callGeminiReview is now a thin
// "included queued review" wrapper that demands a prompt identity and runs the
// review through runIncludedPromptReview, while the generation ladder these tests
// exercise — timeout budget, model pinning, the JSON-schema → JSON → unconstrained
// fallback cache, and dispatch attribution — lives in generatePromptReview, which
// the wrapper calls. The assertions below are unchanged in intent; only the
// function under test moved.

const VALID_REVIEW_RESPONSE = {
  verdict: 'READY',
  findings: [],
  patches: [],
  rubricChecks: {
    TASK_CLEAR: 'PASS — task instructions are concrete.',
    SELF_CONSISTENT: 'PASS — task instructions are internally consistent.',
    EXPOSURE: 'PASS — task describes no risky data handling.',
    PLAIN_LANGUAGE: 'NOT_APPLICABLE',
  },
  complexityAssessment: { declared: 'UNSTATED', recommended: 'SAME' },
  rewrittenPrompt: '',
};

test('callGeminiReview honors explicit DeepSeek timeout beyond the old 30s cutoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const responseText = JSON.stringify({
    verdict: 'READY',
    findings: [],
    patches: [],
  });

  const reviewPromise = __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model: 'deepseek-v4-pro' }, {
    timeoutMs: 60_000,
    resolvePromptReviewModelFn: () => 'deepseek-v4-pro',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: async (_callType, _body, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted before DeepSeek completed'), { name: 'AbortError' }));
      }, { once: true });
      setTimeout(() => {
        resolve({ candidates: [{ content: { parts: [{ text: responseText }] } }] });
      }, 31_000);
    }),
  });

  await Promise.resolve();
  t.mock.timers.tick(31_000);
  const result = await reviewPromise;

  assert.equal(result.verdict, 'READY');
  assert.equal(result.model, 'deepseek-v4-pro');
});

test('callGeminiReview with isDeepReview pins the configured high-tier model through options.model', async () => {
  // 1d0446eee made the configured ladder authoritative. 3956bf83f updated
  // the expected model but left a Flash-Lite prohibition tied to host config.
  const config = { settings: { orbit_ai: { high_tier_model: 'gpt-5.6-luna' } } };
  // #4713 — regression guard. A Deep Review request must pin deepseek-v4-pro
  // explicitly in the options object handed to the dispatcher. Previously the
  // model was only set locally and never forwarded, so the dispatcher
  // re-resolved apollo_review to the standard Flash-Lite path and silently ran
  // Deep Review on the wrong model.
  let receivedModel = 'UNSET';
  let receivedMaxOutputTokens = -1;
  let receivedGenerationConfig = null;
  const responseText = JSON.stringify({ verdict: 'READY', findings: [], patches: [] });

  const result = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model: 'gemini-3.1-flash-lite' }, {
    isDeepReview: true,
    loadConfigFn: () => config,
    // Standard resolution would hand back Flash-Lite; the fix must override it.
    resolvePromptReviewModelFn: () => 'gemini-3.1-flash-lite',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: async (_callType, _body, options) => {
      receivedModel = options.model;
      receivedMaxOutputTokens = _body.generationConfig.maxOutputTokens;
      receivedGenerationConfig = _body.generationConfig;
      return { candidates: [{ content: { parts: [{ text: responseText }] } }] };
    },
  });

  const configuredHighTier = __sivantsDispatcherTest.resolveSivantsReviewLadder(config, 'apollo_review').primary;
  assert.equal(typeof configuredHighTier, 'string');
  assert.ok(configuredHighTier.length > 0, 'deep review must have a configured high-tier model');
  assert.equal(receivedModel, configuredHighTier);
  assert.notEqual(receivedModel, 'gemini-3.1-flash-lite');
  assert.equal(receivedMaxOutputTokens, 8192);
  assert.equal(Object.hasOwn(receivedGenerationConfig, 'responseMimeType'), false);
  assert.equal(Object.hasOwn(receivedGenerationConfig, 'responseSchema'), false);
  assert.equal(result.verdict, 'READY');
});

test('callGeminiReview without isDeepReview does not inject a model override (Flash-Lite path unchanged)', async () => {
  // #4713 FAILURE CONDITION guard — the standard (non-deep) review path must NOT
  // start pinning a model; it should leave options.model unset so the dispatcher
  // resolves via the normal tier path.
  let modelKeyPresent = 'UNSET';
  let receivedMaxOutputTokens = -1;
  const responseText = JSON.stringify({ verdict: 'READY', findings: [], patches: [] });

  await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model: 'gemini-3.1-flash-lite' }, {
    isDeepReview: false,
    resolvePromptReviewModelFn: () => 'gemini-3.1-flash-lite',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: async (_callType, _body, options) => {
      modelKeyPresent = Object.prototype.hasOwnProperty.call(options, 'model');
      receivedMaxOutputTokens = _body.generationConfig.maxOutputTokens;
      return { candidates: [{ content: { parts: [{ text: responseText }] } }] };
    },
  });

  assert.equal(modelKeyPresent, false);
  assert.equal(receivedMaxOutputTokens, 1536);
});

test('callGeminiReview constrains direct Gemini output with the prompt-derived JSON schema', async (t) => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(VALID_REVIEW_RESPONSE) }] } }],
    }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model: 'gemini-3.1-flash-lite-schema-test' }, {
    resolvePromptReviewModelFn: () => 'gemini-3.1-flash-lite-schema-test',
    resolvePromptReviewApiKeyFn: () => 'test-key',
  });

  assert.equal(result.verdict, 'READY');
  assert.equal(requests.length, 1);
  const config = requests[0].generationConfig;
  assert.equal(config.responseMimeType, 'application/json');
  assert.deepEqual(config.responseSchema.required, ['findings', 'patches', 'rubricChecks', 'complexityAssessment', 'verdict', 'rewrittenPrompt']);
  assert.deepEqual(config.responseSchema.properties.findings.items.required, ['severity', 'category', 'message', 'anchor']);
  assert.equal(config.responseSchema.properties.rubricChecks.properties.EXPOSURE.type, 'STRING');
  assert.match(config.responseSchema.properties.rubricChecks.properties.PLAIN_LANGUAGE.description, /NOT_APPLICABLE/);
  assert.equal(result.rubricChecks.EXPOSURE, VALID_REVIEW_RESPONSE.rubricChecks.EXPOSURE);
});

test('callGeminiReview keeps JSON mode when Gemini rejects the response schema', async (t) => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) {
      return { ok: false, status: 400, json: async () => ({ error: { message: 'responseSchema is not supported for this model' } }) };
    }
    return { ok: true, status: 200, json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(VALID_REVIEW_RESPONSE) }] } }],
    }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model: 'gemini-3.1-flash-lite-schema-rejected-test' }, {
    resolvePromptReviewModelFn: () => 'gemini-3.1-flash-lite-schema-rejected-test',
    resolvePromptReviewApiKeyFn: () => 'test-key',
  });

  assert.equal(result.verdict, 'READY');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].generationConfig.responseMimeType, 'application/json');
  assert.equal(requests[1].generationConfig.responseMimeType, 'application/json');
  assert.equal(Object.hasOwn(requests[1].generationConfig, 'responseSchema'), false);
});

test('callGeminiReview caches the JSON-mode fallback and does not retry the rejected schema', async (t) => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) {
      return { ok: false, status: 400, json: async () => ({ error: { message: 'responseSchema is not supported for this model' } }) };
    }
    return { ok: true, status: 200, json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(VALID_REVIEW_RESPONSE) }] } }],
    }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const model = 'gemini-3.1-flash-lite-cache-test';
  const options = {
    resolvePromptReviewModelFn: () => model,
    resolvePromptReviewApiKeyFn: () => 'test-key',
  };
  const firstResult = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model }, options);
  const secondResult = await __sivantsDispatcherTest.generatePromptReview('Fix another prompt', { model }, options);

  assert.equal(firstResult.verdict, 'READY');
  assert.equal(secondResult.verdict, 'READY');
  assert.equal(requests.length, 3);
  assert.equal(Object.hasOwn(requests[0].generationConfig, 'responseSchema'), true);
  assert.equal(requests[1].generationConfig.responseMimeType, 'application/json');
  assert.equal(Object.hasOwn(requests[1].generationConfig, 'responseSchema'), false);
  assert.equal(requests[2].generationConfig.responseMimeType, 'application/json');
  assert.equal(Object.hasOwn(requests[2].generationConfig, 'responseSchema'), false);
});

test('callGeminiReview falls back to unconstrained only when Gemini rejects JSON mode', async (t) => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length < 3) {
      const message = requests.length === 1
        ? 'responseSchema is not supported for this model'
        : 'responseMimeType is not supported for this model';
      return { ok: false, status: 400, json: async () => ({ error: { message } }) };
    }
    return { ok: true, status: 200, json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(VALID_REVIEW_RESPONSE) }] } }],
    }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const model = 'gemini-3.1-flash-lite-unconstrained-test';
  const result = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model }, {
    resolvePromptReviewModelFn: () => model,
    resolvePromptReviewApiKeyFn: () => 'test-key',
  });

  assert.equal(result.verdict, 'READY');
  assert.equal(requests.length, 3);
  assert.equal(Object.hasOwn(requests[0].generationConfig, 'responseSchema'), true);
  assert.equal(requests[1].generationConfig.responseMimeType, 'application/json');
  // #8626 — a direct call on a saved review key carries the reasoning floor.
  assert.deepEqual(requests[2].generationConfig, {
    maxOutputTokens: __sivantsDispatcherTest.APOLLO_REVIEW_MIN_REASONING_OUTPUT_TOKENS,
    temperature: 0.2,
  });
});

test('callGeminiReview applies the same cached fallback through the Sivants dispatcher', async () => {
  const calls = [];
  const model = 'gemini-3.1-flash-lite-dispatcher-fallback-test';
  const callSivantsFn = async (_callType, body) => {
    calls.push(body);
    if (calls.length === 1) {
      throw Object.assign(new Error('responseSchema is not supported for this model'), { status: 400 });
    }
    return { candidates: [{ content: { parts: [{ text: JSON.stringify(VALID_REVIEW_RESPONSE) }] } }] };
  };
  const options = {
    resolvePromptReviewModelFn: () => model,
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn,
  };

  const firstResult = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model }, options);
  const secondResult = await __sivantsDispatcherTest.generatePromptReview('Fix another prompt', { model }, options);

  assert.equal(firstResult.verdict, 'READY');
  assert.equal(secondResult.verdict, 'READY');
  assert.equal(calls.length, 3);
  assert.equal(Object.hasOwn(calls[0].generationConfig, 'responseSchema'), true);
  assert.equal(calls[1].generationConfig.responseMimeType, 'application/json');
  assert.equal(Object.hasOwn(calls[1].generationConfig, 'responseSchema'), false);
  assert.equal(calls[2].generationConfig.responseMimeType, 'application/json');
  assert.equal(Object.hasOwn(calls[2].generationConfig, 'responseSchema'), false);
});

test('callGeminiReview attributes a successful primary dispatch by its model', async () => {
  const responseText = JSON.stringify({ verdict: 'READY', findings: [], patches: [] });
  const result = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', {}, {
    resolvePromptReviewModelFn: () => 'gpt-5.6-luna',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: async () => ({
      candidates: [{ content: { parts: [{ text: responseText }] } }],
    }),
  });

  assert.equal(result.reviewAttribution, 'Reviewed by gpt-5.6-luna');
});

test('deep review empty-response fallback is attributed and an unstructured outage degrades safely', async () => {
  const responseText = JSON.stringify({ verdict: 'READY', findings: [], patches: [] });
  const fallbackResult = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model: 'gemini-3.1-flash-lite' }, {
    isDeepReview: true,
    resolvePromptReviewModelFn: () => 'gemini-3.1-flash-lite',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: async () => ({
      candidates: [{ content: { parts: [{ text: responseText }] } }],
      _sivantsFallback: {
        fromProvider: 'deepseek',
        fromModel: 'deepseek-v4-pro',
        model: 'gemini-3.1-flash-lite',
        reason: 'DeepSeek returned empty/unconvertible text',
        code: 'deepseek_empty_response',
      },
    }),
  });

  assert.equal(fallbackResult.verdict, 'READY');
  assert.equal(fallbackResult.reviewAttribution, 'Reviewed on gemini-3.1-flash-lite fallback after the primary review did not complete.');

  const unavailableResult = await __sivantsDispatcherTest.generatePromptReview('Fix prompt body', { model: 'gemini-3.1-flash-lite' }, {
    isDeepReview: true,
    resolvePromptReviewModelFn: () => 'gemini-3.1-flash-lite',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: async () => {
      throw new Error('DeepSeek failed: timeout; Flash-Lite fallback failed: HTTP 503');
    },
  });

  assert.equal(unavailableResult.verdict, 'REVIEW_UNAVAILABLE');
  // #7528 (b2a4cf5f4) replaced "return the raw error message as fullText" with a
  // structured-reason contract: only an error carrying a reasonCode may surface its
  // message, and an unstructured failure degrades to one safe user-facing sentence.
  // Provider text must not leak into the review card, and the copy must never blame
  // the local server. The double-outage guarantee itself is still asserted, at the
  // layer that now composes it — tests/deepseek-proxy-fallback.test.js ::
  // 'double outage preserves both real errors and never claims Orbit is offline'.
  assert.match(unavailableResult.fullText, /could not complete this request/i);
  assert.doesNotMatch(unavailableResult.fullText, /DeepSeek failed: timeout/);
  assert.doesNotMatch(unavailableResult.fullText, /Flash-Lite fallback failed: HTTP 503/);
  assert.doesNotMatch(unavailableResult.fullText, /Orbit server appears to be offline/i);
});
