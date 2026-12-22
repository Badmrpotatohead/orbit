import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lintPromptReviewStructure,
  performQueuedPromptReview,
} from '../src/prompt-review-flow.js';

test('markdown section headings remain recognized', () => {
  const lint = lintPromptReviewStructure('## Verification\n## FAILURE CONDITIONS');

  assert.equal(lint.hasVerificationSection, true);
  assert.equal(lint.hasFailureConditionsSection, true);
  assert.equal(lint.missingFailureConditionsEscalated, false);
});

test('bare standalone section headings are recognized case-insensitively', () => {
  const lint = lintPromptReviewStructure(
    'verification\n\nFaIlUrE CoNdItIoNs:',
  );

  assert.equal(lint.hasVerificationSection, true);
  assert.equal(lint.hasFailureConditionsSection, true);
  assert.equal(lint.missingFailureConditionsEscalated, false);
});

test('section headings with extra words remain unrecognized', () => {
  const lint = lintPromptReviewStructure(
    'VERIFICATION STEPS\n\n## Verification and QA\n\nFAILURE CONDITIONS DETAILS\n\n## Failure Conditions and QA',
  );

  assert.equal(lint.hasVerificationSection, false);
  assert.equal(lint.hasFailureConditionsSection, false);
  assert.equal(lint.missingFailureConditionsEscalated, true);
});

test('missing sections add advisory lint without replacing a successful verdict', async () => {
  let updatedReview = null;
  let updatedStatus = null;

  const result = await performQueuedPromptReview({
    promptId: 5930,
    promptContent: 'A prompt with neither required section.',
    project: 'orbit',
    reviewOverallTimeoutMs: 100,
    callGeminiReview: async () => ({
      verdict: 'READY',
      fullText: 'The prompt looks good.',
    }),
    updatePromptReview: (_promptId, verdict, reviewText) => {
      updatedReview = { verdict, reviewText };
    },
    queueUpdateStatus: (_promptId, status) => {
      updatedStatus = status;
    },
  });

  assert.equal(result.verdict, 'READY');
  assert.equal(updatedReview.verdict, 'READY');
  assert.equal(JSON.parse(updatedReview.reviewText).findings[0].severity, 'OPTIONAL');
  assert.equal(updatedStatus, 'pending_approval');
});
