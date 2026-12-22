import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const policy = require('../src/modules/pipeline-action-policy.cjs');
const pipeline = readFileSync(resolve(__dirname, '../src/modules/pipeline.js'), 'utf8');

// Reviews are advisory, always. #5961 added a mandatory acknowledge gate so a
// prompt could not be approved past a review; when Apollo was down that gate
// blocked everything, and #5992 only downgraded it to "advisory" while keeping
// the card, the flag and a 45s grace window. A prompt never needs a review to
// run, so no review state may hold up approval.
const approving = extra => policy.evaluatePipelineAction('approve', {
  status: 'pending_approval',
  queueRowId: 1,
  ...extra,
}, { now: Date.now() });

test('a review still in flight does not block approval', () => {
  assert.equal(approving({ reviewRunning: true }).allowed, true);
  assert.equal(approving({ reviewStatus: 'pending' }).allowed, true);
});

test('an unacknowledged manual-review verdict does not block approval', () => {
  for (const reviewVerdict of ['manual_config_required', 'manual_security_required', 'HIGH_RISK', 'NEEDS_FIX']) {
    const decision = approving({ reviewVerdict, reviewAck: 0, reviewSkipped: 0, reviewAckSuggested: 1 });
    assert.equal(decision.allowed, true, `${reviewVerdict} must not block approval`);
  }
});

test('nothing in the policy waits on a review any more', () => {
  const source = readFileSync(resolve(__dirname, '../src/modules/pipeline-action-policy.cjs'), 'utf8');

  assert.doesNotMatch(source, /REVIEW_DELAY_MS/);
  assert.doesNotMatch(source, /function reviewInFlight/);
  assert.doesNotMatch(source, /function reviewAcknowledged/);
  assert.doesNotMatch(source, /Waiting on review/);
});

test('the acknowledge pill and its client handler are gone', () => {
  assert.doesNotMatch(pipeline, /_rpManualReviewRequiredCardHtml/);
  assert.doesNotMatch(pipeline, /Acknowledge — approval unlocks/);
  assert.doesNotMatch(pipeline, /function rpAcknowledgeReview/);
});

test('nothing writes the flag that used to drive the pill', () => {
  for (const file of ['../src/queue.js', '../src/server.js', '../src/mcp-server.js', '../src/routes/queue.js']) {
    const source = readFileSync(resolve(__dirname, file), 'utf8');
    assert.doesNotMatch(source, /setReviewAckSuggested/, `${file} still references the flag writer`);
  }
});

test('a non-review block still works', () => {
  assert.equal(policy.evaluatePipelineAction('approve', { status: 'running', queueRowId: 1 }, {}).allowed, false);
});
