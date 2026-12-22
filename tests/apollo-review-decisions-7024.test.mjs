import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  normalizedApolloFindings,
  mergeReviewDecision,
  normalizeReviewDecisionPayload,
  selectedReviewPatches,
  stableReviewSignature,
} from '../src/apollo-review-decisions.js';

const review = JSON.stringify({
  verdict: 'NEEDS_FIX',
  findings: [
    { section: '## Task', message: 'Name the durable store', recommendation: 'Add the storage contract', patches: [{ anchor: '## Task', replacement: '## Task\nUse durable storage.' }] },
    { section: '## Verification', message: 'Test offline retry', recommendation: 'Add a focused test' },
  ],
  patches: [{ anchor: '## Task', replacement: '## Task\nUse durable storage.' }],
});

test('individual Apollo decisions have stable identities and preserve a superseded history', () => {
  const findings = normalizedApolloFindings(review);
  assert.equal(findings.length, 2);
  assert.deepEqual(normalizedApolloFindings(review).map(({ id }) => id), findings.map(({ id }) => id));
  const saved = normalizeReviewDecisionPayload({
    reviewText: review,
    decisions: [
      { findingId: findings[0].id, state: 'accepted' },
      { findingId: findings[1].id, state: 'rejected', rejectionReason: 'Not applicable' },
    ],
    savedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(saved.decisions.map(({ state }) => state), ['accepted', 'rejected']);
  const changed = review.replace('Test offline retry', 'Test retry after an offline save');
  const next = normalizeReviewDecisionPayload({ reviewText: changed, decisions: [], previousState: saved, savedAt: '2026-01-01T00:01:00.000Z' });
  assert.notEqual(next.reviewId, saved.reviewId);
  assert.equal(next.history.length, 1);
  assert.equal(next.history[0].decisions[0].state, 'accepted');
});

test('only exact structured Apollo patches can be staged; prose cannot manufacture a revision', () => {
  const [allowed] = selectedReviewPatches(review, [{ anchor: '## Task', replacement: '## Task\nUse durable storage.' }]);
  assert.deepEqual(allowed, { anchor: '## Task', replacement: '## Task\nUse durable storage.' });
  assert.deepEqual(selectedReviewPatches(review, [{ anchor: 'anything', replacement: 'invented wording' }]), []);
  assert.equal(stableReviewSignature(review), stableReviewSignature(review));
});

test('an individual decision merges immediately without depending on a prompt patch', () => {
  const findings = normalizedApolloFindings(review);
  const prior = normalizeReviewDecisionPayload({
    reviewText: review,
    decisions: [{ findingId: findings[0].id, state: 'accepted' }],
    savedAt: '2026-01-01T00:00:00.000Z',
  });
  const merged = mergeReviewDecision({
    reviewText: review,
    previousState: prior,
    decision: { findingId: findings[1].id, state: 'rejected', override: true },
    savedAt: '2026-01-01T00:01:00.000Z',
  });
  assert.deepEqual(merged.decisions.map(({ findingId, state }) => [findingId, state]), [
    [findings[0].id, 'accepted'],
    [findings[1].id, 'rejected'],
  ]);
  assert.equal(merged.decisions[1].provenance, 'operator_override');
});

test('the review-decision endpoint and mobile surface never route a decision through approval, cancellation, or launch', async () => {
  const [route, pwa, offline, desktop] = await Promise.all([
    readFile(new URL('../src/routes/queue.js', import.meta.url), 'utf8'),
    readFile(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../orbit-mobile/src/services/offlineQueue.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
  ]);
  const start = route.indexOf("app.post('/api/prompts/:id/apollo-review-decisions'");
  const end = route.indexOf("app.post('/api/prompts/:id/review-reconcile'", start);
  const endpoint = route.slice(start, end);
  assert.ok(start >= 0 && end > start, 'review decision endpoint exists before review reconciliation');
  assert.match(endpoint, /queueMergeMetadata\(id, \{ apolloReviewDecisions: decisionState \}\)/);
  assert.doesNotMatch(endpoint, /setReviewAck\(|queueUpdateStatus\(|approveEntry\(|cancelEntry\(|launchPrompt\(/);
  assert.match(pwa, /api\.saveApolloReviewDecision\(/);
  assert.match(pwa, /Decision saved/);
  assert.match(pwa, /Could not save this decision/);
  assert.match(pwa, /Retry/);
  assert.match(pwa, /applyApolloSuggestedChange/);
  assert.doesNotMatch(pwa, /Save Review Decisions/);
  assert.doesNotMatch(pwa, /Pending prompt changes/);
  assert.match(pwa, /Confirm override/);
  assert.match(pwa, /data-apollo-ready-no-findings/);
  assert.match(pwa, /data-apollo-review-complete/);
  assert.match(pwa, /Apollo: \{reviewVerdict \|\| 'Review'\} · \{unresolved\} unresolved/);
  assert.doesNotMatch(pwa, /Approval needed\. This prompt is ready/);
  assert.doesNotMatch(pwa, /awaiting approval/);
  assert.match(pwa, /approvalDecision\.showApprovalControls/);
  assert.match(pwa, /persistedApolloDecisions\(entry, entry\.reviewText\)/);
  assert.match(pwa, /fetchEntries\(\{ fresh: true \}\)/);
  assert.match(desktop, /_rpApolloReviewDecisionProgressHtml/);
  assert.match(desktop, /Apollo feedback: .*findings handled on another surface/);
  assert.doesNotMatch(offline.slice(offline.indexOf("case 'edit':"), offline.indexOf("case 'queue':")), /approveEntry/);
});
