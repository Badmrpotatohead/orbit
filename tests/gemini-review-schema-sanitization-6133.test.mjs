import test from 'node:test';
import assert from 'node:assert/strict';

import { performQueuedPromptReview } from '../src/prompt-review-flow.js';
import { __sivantsDispatcherTest } from '../src/server.js';

const {
  buildReviewPrompt,
  buildReviewResponseSchema,
  buildReviewResponseShape,
  callGeminiReview,
} = __sivantsDispatcherTest;

const REVIEW_MODEL = 'gemini-3.1-flash-lite-6133-test';
const VALID_REVIEW = {
  findings: [],
  patches: [],
  rubricChecks: {
    TASK_CLEAR: 'PASS — task is concrete.',
    SELF_CONSISTENT: 'PASS — task is internally consistent.',
    EXPOSURE: 'PASS — no risky data handling is described.',
    PLAIN_LANGUAGE: 'NOT_APPLICABLE',
  },
  complexityAssessment: { declared: 'low', recommended: 'SAME' },
  verdict: 'READY',
};

const GEMINI_FORBIDDEN_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$ref',
  'default',
  'title',
  'pattern',
  'examples',
  'format',
]);

function assertNoForbiddenKeys(value, path = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenKeys(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.equal(GEMINI_FORBIDDEN_SCHEMA_KEYS.has(key), false, `forbidden Gemini schema key at ${path}.${key}`);
    assertNoForbiddenKeys(child, `${path}.${key}`);
  }
}

function installGeminiStub(t, requests) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(VALID_REVIEW) }] } }] }),
    };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
}

function callDirectReview(promptContent) {
  return callGeminiReview(promptContent, { model: REVIEW_MODEL }, {
    resolvePromptReviewModelFn: () => REVIEW_MODEL,
    resolvePromptReviewApiKeyFn: () => 'test-key',
  });
}

test('the local review contract remains strict while its prompt shape remains unchanged', () => {
  const contract = buildReviewResponseSchema();
  assert.equal(contract.properties.rubricChecks.additionalProperties, false);

  const renderedShape = JSON.stringify(buildReviewResponseShape(), null, 2);
  assert.match(buildReviewPrompt('Fix prompt body', REVIEW_MODEL), new RegExp(renderedShape.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('Gemini review payload sanitization removes forbidden schema keys recursively', async (t) => {
  const requests = [];
  installGeminiStub(t, requests);

  const result = await callDirectReview('Fix prompt body');

  assert.equal(result.verdict, 'READY');
  assert.equal(requests.length, 1);
  const sentSchema = requests[0].generationConfig.responseSchema;
  assertNoForbiddenKeys(sentSchema);
  assert.equal(Object.hasOwn(sentSchema.properties.rubricChecks, 'additionalProperties'), false);
  assert.equal(buildReviewResponseSchema().properties.rubricChecks.additionalProperties, false);
});

test('a queued prompt receives the parsed review before entering pending_approval', async (t) => {
  const requests = [];
  installGeminiStub(t, requests);

  let queueStatus = 'pending_review';
  let storedReview = null;
  const result = await performQueuedPromptReview({
    promptId: 6133,
    promptContent: 'Fix prompt body\n\n## Verification\n- Run the review.\n\n## FAILURE CONDITIONS\n- Review is unavailable.',
    project: 'orbit',
    reviewCfg: { model: REVIEW_MODEL },
    callGeminiReview: (content, config, options) => callGeminiReview(content, config, {
      ...options,
      resolvePromptReviewModelFn: () => REVIEW_MODEL,
      resolvePromptReviewApiKeyFn: () => 'test-key',
    }),
    queueUpdateStatus: (_promptId, status) => { queueStatus = status; },
    updatePromptReview: (_promptId, verdict, reviewText) => {
      storedReview = { verdict, reviewText };
    },
    getQueueEntry: () => ({ status: queueStatus }),
    reviewOverallTimeoutMs: 5_000,
  });

  assert.equal(result.ok, true);
  assert.equal(queueStatus, 'pending_approval');
  assert.equal(storedReview.verdict, 'READY');
  assert.match(storedReview.reviewText, /\"verdict\":\"READY\"/);
  assert.doesNotMatch(storedReview.reviewText, /Review unavailable/i);
  assert.equal(requests.length, 1);
});
