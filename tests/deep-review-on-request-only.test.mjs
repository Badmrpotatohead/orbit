import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const pipeline = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
const mobileApi = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');

test('tier-3 escalation never queues an investigation prompt on its own', () => {
  // The only queueing path is gated behind an explicit requested flag; the
  // automatic callers pass nothing, so they land on the offer instead.
  assert.match(server, /async function _queueFrontierEvidenceTriage\(row, tierOne, apollo = null, \{ requested = false \} = \{\}\)/);
  assert.match(server, /if \(!requested\) return _offerDeepReviewEvidenceTriage\(refreshed, tierOne, apollo\)/);

  const offer = server.slice(
    server.indexOf('function _offerDeepReviewEvidenceTriage'),
    server.indexOf('async function _queueFrontierEvidenceTriage'),
  );
  assert.ok(offer.length > 0, 'offer helper must be defined before the queue helper');
  assert.doesNotMatch(offer, /queuePromptWithReviewPolicy/, 'the automatic tier must never enqueue a prompt');
  assert.match(offer, /headline: 'Deep review available — request it on this card'/);
  assert.match(offer, /deepReviewEvidence: \{ tierOne, apollo \}/);
});

test('automatic callers use the non-requesting form', () => {
  for (const call of [
    /_queueFrontierEvidenceTriage\(row, tierOne, null\)/,
    /_queueFrontierEvidenceTriage\(row, tierOne, apollo\)/,
  ]) {
    assert.match(server, call);
  }
  // Exactly one caller may pass requested: true — the human-confirmed route.
  const requested = server.match(/_queueFrontierEvidenceTriage\([^)]*\{ requested: true \}\)/g) || [];
  assert.equal(requested.length, 1);
});

test('the request route is human-confirmed and reuses parked evidence', () => {
  const start = server.indexOf("app.post('/api/queue/:id/request-deep-review'");
  assert.ok(start > 0, 'request-deep-review route must exist');
  const route = server.slice(start, server.indexOf("app.post('/api/queue/:id/resolve-reported'", start));
  assert.match(route, /req\.body\?\.confirm !== true/);
  assert.match(route, /triage\?\.decision !== 'deep_review_available'/);
  assert.match(route, /parked\.tierOne, parked\.apollo \|\| null, \{ requested: true \}/);
  assert.match(route, /decision: 'deep_review_requested'|'deep_review_requested'/);
});

test('a parked offer does not re-run Apollo on every scheduled pass', () => {
  assert.match(server, /currentTriage\?\.decision === 'deep_review_available'\s*\n\s*&& currentTriage\?\.workingDiffHash === tierOne\.workingDiffHash/);
});

test('the PWA card exposes the request button', () => {
  assert.match(pipeline, /data-orbit-deep-review-offer/);
  assert.match(pipeline, /Request deep review/);
  assert.match(pipeline, /handleRequestDeepReview/);
  assert.match(mobileApi, /requestDeepReview/);
  assert.match(mobileApi, /request-deep-review/);
});

test('the covered OpenAI dispatch logs failures and falls back off the OpenAI path', () => {
  assert.match(server, /const SIVANTS_PROMPT_REVIEW_FALLBACK_MODEL = 'gemini-3\.1-flash-lite'/);
  assert.match(server, /path=\/ai\/llm-proxy provider=openai model=\$\{model\}/);
  assert.match(server, /phase=openai-flash-lite-fallback/);
  assert.match(server, /fromProvider: 'openai'/);
  // Falling back from Luna to Luna would just repeat the failure. Anchor on the
  // dispatcher branch specifically — `provider === 'openai'` also appears in the
  // api-usage token extractor.
  const dispatchStart = server.indexOf('async function _callSivantsWithDeps');
  const dispatchBlock = server.slice(dispatchStart, server.indexOf("if (provider === 'deepseek') {", dispatchStart));
  assert.ok(dispatchStart > 0 && dispatchBlock.length > 0);
  assert.match(dispatchBlock, /options\.openaiFallbackModel \|\| SIVANTS_PROMPT_REVIEW_FALLBACK_MODEL/);
});
