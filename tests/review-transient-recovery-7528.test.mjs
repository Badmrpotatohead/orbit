import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import {
  buildSivantsProxyErrorDetails,
  proxyCorrelationIds,
} from '../src/sivants-proxy-error.js';
import {
  readStandardReview,
  readStandardReviewAttemptHistory,
  reserveStandardReviewRetry,
  runIncludedPromptReview,
  standardReviewDisposition,
} from '../src/prompt-review-store.js';

const promptContent = '[Orbit] Prompt #7528 — fixture\ncomplexity: high\n\n## Verification\n- fixture';

function fixture(t) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT,
    review_text TEXT, review_verdict TEXT, review_status TEXT, review_ack INTEGER, review_skipped INTEGER);
    INSERT INTO prompts (id, project, content, status) VALUES (1, 'orbit', '${promptContent.replaceAll("'", "''")}', 'pending_review');`);
  t.after(() => db.close());
  return db;
}

function transientReceipt(status = 502) {
  return {
    verdict: 'REVIEW_UNAVAILABLE',
    ...buildSivantsProxyErrorDetails({
      provider: 'openai',
      model: 'gpt-5.6-luna',
      callType: 'apollo_review',
      httpStatus: status,
      contentType: 'text/html; charset=UTF-8',
      correlationIds: { cfRay: 'abc123-EWR' },
    }),
  };
}

test('Cloudflare HTML is discarded while bounded diagnostic fields survive', () => {
  const html = '<html><title>sivants.com | 502: Bad gateway</title><body>Bearer secret-token prompt: private body</body></html>';
  const headers = { get(name) {
    return ({ 'content-type': 'text/html; charset=UTF-8', 'cf-ray': 'abc123-EWR', 'x-request-id': 'req_456' })[name] || null;
  } };
  const details = buildSivantsProxyErrorDetails({
    provider: 'openai',
    model: 'gpt-5.6-luna',
    callType: 'apollo_review',
    httpStatus: 502,
    contentType: headers.get('content-type'),
    correlationIds: proxyCorrelationIds(headers),
    parsedBody: null,
    rawBody: html,
  });
  assert.deepEqual({
    reasonCode: details.reasonCode,
    httpStatus: details.httpStatus,
    provider: details.provider,
    model: details.model,
    callType: details.callType,
    contentType: details.contentType,
    correlationIds: details.correlationIds,
    executionPhase: details.executionPhase,
    retryable: details.retryable,
    message: details.message,
  }, {
    reasonCode: 'REVIEW_SERVICE_TEMPORARILY_UNAVAILABLE',
    httpStatus: 502,
    provider: 'openai',
    model: 'gpt-5.6-luna',
    callType: 'apollo_review',
    contentType: 'text/html',
    correlationIds: { cfRay: 'abc123-EWR', requestId: 'req_456' },
    executionPhase: 'response_received',
    retryable: true,
    message: 'Review service temporarily unavailable (502). Your prompt is safe. Retry the review.',
  });
  const serialized = JSON.stringify(details);
  assert.doesNotMatch(serialized, /<html|Bad gateway|secret-token|private body|Bearer/i);
});

test('structured JSON failures retain only safe bounded provider detail', () => {
  const details = buildSivantsProxyErrorDetails({
    provider: 'openai', model: 'gpt-5.6-luna', callType: 'apollo_review', httpStatus: 400,
    contentType: 'application/json', correlationIds: {},
    parsedBody: { error: { code: 'invalid_request', message: 'Invalid option. Authorization: Bearer secret prompt: private body' } },
  });
  assert.equal(details.providerCode, 'invalid_request');
  assert.match(details.providerMessage, /Invalid option/);
  assert.doesNotMatch(details.providerMessage, /secret|private body/);
  assert.equal(details.retryable, false);
});

test('transient retry reuses one logical invocation and preserves append-only attempt evidence', async t => {
  const db = fixture(t);
  const dispatchedKeys = [];
  await runIncludedPromptReview(db, {
    promptId: 1,
    content: promptContent,
    generate: async invocationId => {
      dispatchedKeys.push(invocationId);
      return transientReceipt();
    },
  });
  db.prepare("UPDATE prompts SET status = 'pending_approval'").run();
  const original = readStandardReview(db, 1);
  assert.equal(standardReviewDisposition(original).recoveryAction, 'retry');
  const reservation = reserveStandardReviewRetry(db, { promptId: 1, content: promptContent, hasSession: true });
  assert.equal(reservation.queued, true);
  assert.equal(reservation.idempotentRetry, true);
  assert.equal(reservation.invocationId, original.invocation_id);
  await runIncludedPromptReview(db, {
    promptId: 1,
    content: promptContent,
    retryInvocationId: reservation.invocationId,
    generate: async invocationId => {
      dispatchedKeys.push(invocationId);
      return { verdict: 'READY', fullText: 'Recovered original review result.' };
    },
  });
  assert.deepEqual(dispatchedKeys, [original.invocation_id, original.invocation_id]);
  const settled = readStandardReview(db, 1);
  assert.equal(settled.state, 'settled');
  assert.doesNotMatch(JSON.stringify(settled), /<html|Bad gateway|secret-token|private body/i);
  assert.equal(db.prepare('SELECT content FROM prompts WHERE id = 1').get().content, promptContent);
  assert.deepEqual(readStandardReviewAttemptHistory(db, 1).map(event => [event.attempt_number, event.state]), [
    [1, 'claimed'], [1, 'unknown'], [2, 'queued'], [2, 'claimed'], [2, 'settled'],
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_standard_review_history').get().count, 0,
    'same-key transient replay must not create a second logical included review');
});

test('repeated transient failure stays replayable and an idempotency conflict becomes terminal', async t => {
  const db = fixture(t);
  await runIncludedPromptReview(db, { promptId: 1, content: promptContent, generate: async () => transientReceipt() });
  db.prepare("UPDATE prompts SET status = 'pending_approval'").run();
  const originalKey = readStandardReview(db, 1).invocation_id;
  let reservation = reserveStandardReviewRetry(db, { promptId: 1, content: promptContent, hasSession: true });
  await runIncludedPromptReview(db, {
    promptId: 1, content: promptContent, retryInvocationId: reservation.invocationId,
    generate: async () => transientReceipt(429),
  });
  db.prepare("UPDATE prompts SET status = 'pending_approval'").run();
  assert.equal(standardReviewDisposition(readStandardReview(db, 1)).recoveryAction, 'retry');
  reservation = reserveStandardReviewRetry(db, { promptId: 1, content: promptContent, hasSession: true });
  assert.equal(reservation.invocationId, originalKey);
  await runIncludedPromptReview(db, {
    promptId: 1, content: promptContent, retryInvocationId: reservation.invocationId,
    generate: async () => ({
      verdict: 'REVIEW_UNAVAILABLE',
      ...buildSivantsProxyErrorDetails({
        provider: 'openai', model: 'gpt-5.6-luna', callType: 'apollo_review', httpStatus: 409,
        contentType: 'application/json', correlationIds: {}, parsedBody: { error: { code: 'idempotency_conflict' } },
      }),
    }),
  });
  db.prepare("UPDATE prompts SET status = 'pending_approval'").run();
  const disposition = standardReviewDisposition(readStandardReview(db, 1));
  assert.equal(disposition.reasonCode, 'REVIEW_IDEMPOTENCY_CONFLICT');
  assert.equal(disposition.recoveryAction, 'reconcile');
  assert.equal(disposition.retryable, false);
  assert.equal(disposition.idempotencyConflict, true);
});

test('proxy payload and approval UI retain the stable-key and honest action contract', async () => {
  const { __sivantsDispatcherTest } = await import('../src/server.js');
  const key = 'stable-review-invocation';
  const request = { contents: [{ role: 'user', parts: [{ text: 'review me' }] }], generationConfig: { maxOutputTokens: 100 } };
  assert.equal(__sivantsDispatcherTest.buildOpenAiSivantsProxyPayload('gpt-5.6-luna', request, {
    callType: 'apollo_review', idempotencyKey: key,
  }).idempotency_key, key);
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  for (const source of [pipeline, dashboard]) {
    assert.doesNotMatch(source, /Reconciliation required/);
    assert.match(source, /Retry review/);
    assert.match(source, /recoveryAction === 'retry'/);
  }
  assert.match(pipeline, /Retrying review…/);
  assert.match(pipeline, /const _reviewRetryDisabled = _reviewRetryState\?\.kind === 'loading'/);
  assert.match(pipeline, /\$\{_reviewRetryDisabled \? 'disabled' : ''\}/);
  assert.match(dashboard, /_reviewFailureCanRetry \? `<button[\s\S]*?>Retry review<\/button>` : ''/);
  assert.match(pipeline, /Open Deep Review/);
  assert.match(pipeline, /does not start a second included review/);
});
