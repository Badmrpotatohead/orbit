import test from 'node:test';
import assert from 'node:assert/strict';

import { completionProjectionRetryDecision } from '../src/completion-projection-retry.js';

test('completion projection retries stop and surface the actual diff on the third failure', () => {
  const outcome = {
    state: 'retryable-failure',
    code: 'COMPLETION_PROJECTION_UNATTRIBUTED_RESIDUE',
    error: 'unattributed residue',
    targetState: {
      status: ' M COMPLETION_LOG.md',
      diff: 'diff --git a/COMPLETION_LOG.md b/COMPLETION_LOG.md\n+operator line',
    },
  };
  assert.equal(completionProjectionRetryDecision({ attempt: 1, outcome }).retry, true);
  assert.equal(completionProjectionRetryDecision({ attempt: 2, outcome }).retry, true);
  const exhausted = completionProjectionRetryDecision({ attempt: 3, outcome });
  assert.equal(exhausted.retry, false);
  assert.equal(exhausted.escalated, true);
  assert.match(exhausted.operatorMessage, /operator attention after 3 failed retries/);
  assert.match(exhausted.diff, /\+operator line/);
});
