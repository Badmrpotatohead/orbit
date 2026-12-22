import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldPublishPromptCompletionToPlugins } from '../src/plugins/prompt-completion-events.js';

test('Discord completion events publish only canonical shipped verdicts', () => {
  assert.equal(shouldPublishPromptCompletionToPlugins({ status: 'failed', verdict: 'shipped' }), true);
  assert.equal(shouldPublishPromptCompletionToPlugins({ status: 'completed', verdict: 'failed' }), false);
  assert.equal(shouldPublishPromptCompletionToPlugins({ status: 'completed', verdict: 'partial' }), false);
  assert.equal(shouldPublishPromptCompletionToPlugins({ status: 'completed', verdict: 'cancelled' }), false);
});
