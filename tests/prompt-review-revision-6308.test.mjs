import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeReviewerRewrite,
  promptContentHash,
  reviewCarryForwardDecision,
} from '../src/prompt-review-revision.js';

const original = '[Orbit] Prompt #6308 — Review approval\ncomplexity: medium\n\n## Task\nKeep the review.\n';
const revised = '[Orbit] Prompt #6308 — Review approval\ncomplexity: medium\n\n## Task\nKeep the review and findings.';

function reviewText(source, proposal) {
  return JSON.stringify({
    verdict: 'NEEDS_FIX',
    findings: [{ severity: 'IMPORTANT', message: 'Keep the findings.' }],
    reviewedContentHash: promptContentHash(source),
    proposedContentHash: promptContentHash(proposal),
  });
}

test('hash-match carries the existing review verdict and findings forward', () => {
  const result = reviewCarryForwardDecision({
    originalContent: original,
    revisedContent: revised,
    reviewText: reviewText(original, revised),
  });

  assert.equal(result.carryForward, true);
  assert.equal(result.reason, undefined);
  assert.equal(result.proposalHash, promptContentHash(revised));
});

test('any content mismatch rejects carry-forward and requires a fresh review', () => {
  const result = reviewCarryForwardDecision({
    originalContent: original,
    revisedContent: `${revised}\nManual edit.`,
    reviewText: reviewText(original, revised),
  });

  assert.equal(result.carryForward, false);
  assert.equal(result.reason, 'reviewer-proposal-mismatch');
});

test('a manual edit before approval rejects carry-forward even if the final hash matches the proposal', () => {
  const manuallyEditedSource = original.replace('Keep the review.', 'Keep the review with an operator note.');
  const result = reviewCarryForwardDecision({
    originalContent: manuallyEditedSource,
    revisedContent: revised,
    reviewText: reviewText(original, revised),
  });

  assert.equal(result.carryForward, false);
  assert.equal(result.reason, 'review-source-changed');
});

test('legacy rewrite normalization produces the same hash used by approval', () => {
  const rewritten = '[Wrong title]\ncomplexity: high\n\n## Task\nKeep the review and findings.\n';
  const normalized = normalizeReviewerRewrite(original, rewritten);
  assert.equal(normalized, revised);
});
