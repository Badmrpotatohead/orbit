import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { __sivantsDispatcherTest } from '../src/server.js';

// #7528/1d0446eee split this seam: callGeminiReview is now the included-queued-review
// wrapper (it requires a prompt identity and runs through runIncludedPromptReview),
// while the review generation this test scripts — the Sivants dispatch and the
// task-text-only prompt it builds — lives in generatePromptReview.

const rubricChecks = {
  SELF_CONSISTENT: 'PASS — the task has one consistent implementation path.',
  FAILURE_VISIBLE: 'PASS — the task names a failing test result.',
  SHIP_VERIFIABLE: 'PASS — the task requires a commit hash.',
  EXPOSURE: 'COULD NOT VERIFY — existing middleware cannot be assessed from task text.',
  PLAIN_LANGUAGE: 'NOT_APPLICABLE',
};

test('six Apollo reviews complete without resolving or sending a context bundle', async () => {
  const sentPrompts = [];
  const unreachableContext = {};
  Object.defineProperties(unreachableContext, {
    fileContext: { get() { throw new Error('Memtrace unavailable'); } },
    projectContext: { get() { throw new Error('Memtrace unavailable'); } },
  });

  const options = {
    project: 'orbit',
    contextBundle: unreachableContext,
    resolvePromptReviewModelFn: () => 'deepseek-v4-pro',
    resolvePromptReviewApiKeyFn: () => null,
    callSivantsFn: async (_callType, body) => {
      sentPrompts.push(body.contents[0].parts[0].text);
      return {
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({ verdict: 'READY', findings: [], patches: [], rubricChecks }),
            }],
          },
        }],
      };
    },
  };

  const reviewedTasks = Array.from({ length: 6 }, (_, index) => `Task-only review ${index + 1}`);
  const results = [];
  for (const task of reviewedTasks) {
    results.push(await __sivantsDispatcherTest.generatePromptReview(task, { model: 'deepseek-v4-pro' }, options));
  }

  assert.deepEqual(results.map(result => result.verdict), Array(6).fill('READY'));
  assert.equal(sentPrompts.length, 6);
  sentPrompts.forEach((prompt, index) => {
    assert.match(prompt, /Your only evidence is the task text/);
    assert.match(prompt, new RegExp(`Task to review:\\n${reviewedTasks[index]}$`));
    assert.doesNotMatch(prompt, /Review evidence bundle|Project context \(rules|resolved-facts block|Memtrace unavailable/);
  });
});
