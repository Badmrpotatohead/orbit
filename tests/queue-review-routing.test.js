import test from 'node:test';
import assert from 'node:assert/strict';

import { shouldReviewQueuedPrompt } from '../src/routes/queue.js';

test('manual queue review gate triggers for medium/high prompts', () => {
  assert.equal(shouldReviewQueuedPrompt('Prompt body\ncomplexity: medium', null), true);
  assert.equal(shouldReviewQueuedPrompt('Prompt body\ncomplexity: high', null), true);
  assert.equal(shouldReviewQueuedPrompt('Prompt body', 'medium'), true);
  assert.equal(shouldReviewQueuedPrompt('Prompt body', 'high'), true);
});

test('manual queue review gate skips low or unspecified prompts', () => {
  assert.equal(shouldReviewQueuedPrompt('Prompt body\ncomplexity: low', null), false);
  assert.equal(shouldReviewQueuedPrompt('Prompt body', 'low'), false);
  assert.equal(shouldReviewQueuedPrompt('Prompt body', null), false);
});
