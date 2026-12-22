import assert from 'node:assert/strict';
import test from 'node:test';

import { __sivantsDispatcherTest } from '../src/server.js';
import {
  PAID_LLM_VERIFICATION_CALL_TYPES,
  shouldDispatchPaidLlmVerification,
} from '../src/paid-llm-verification.js';
import { resolveVerdict } from '../src/queue.js';

const optedOutConfig = {
  projects: {
    'canary-a': { settings: { paidLlmVerification: false } },
  },
};

test('an opted-out project dispatches none of the four paid LLM verification call types', async () => {
  const dispatched = PAID_LLM_VERIFICATION_CALL_TYPES.filter(callType =>
    shouldDispatchPaidLlmVerification(optedOutConfig, 'canary-a', callType));
  assert.deepEqual(dispatched, []);

  let apolloDispatches = 0;
  const result = await __sivantsDispatcherTest.callGeminiReview('Review this prompt.', { model: 'gpt-5.6-luna' }, {
    project: 'canary-a',
    config: optedOutConfig,
    callSivantsFn: async () => { apolloDispatches += 1; throw new Error('must not dispatch'); },
  });
  assert.equal(apolloDispatches, 0);
  assert.equal(result.verdict, 'PAID_VERIFICATION_SKIPPED');
});

test('a project without the setting still dispatches all paid LLM verification call types', async () => {
  const defaultConfig = { projects: { production: { settings: {} } } };
  const dispatched = PAID_LLM_VERIFICATION_CALL_TYPES.filter(callType =>
    shouldDispatchPaidLlmVerification(defaultConfig, 'production', callType));
  assert.deepEqual(dispatched, PAID_LLM_VERIFICATION_CALL_TYPES);

  let apolloDispatches = 0;
  const result = await __sivantsDispatcherTest.callGeminiReview('Review this prompt.', { model: 'gpt-5.6-luna' }, {
    project: 'production',
    config: defaultConfig,
    callSivantsFn: async () => {
      apolloDispatches += 1;
      return { candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: 'READY', findings: [], patches: [] }) }] } }] };
    },
  });
  assert.equal(apolloDispatches, 1);
  assert.equal(result.verdict, 'READY');
});

test('a malformed paidLlmVerification setting preserves dispatch', () => {
  const malformedConfig = { projects: { production: { settings: { paidLlmVerification: 'false' } } } };
  for (const callType of PAID_LLM_VERIFICATION_CALL_TYPES) {
    assert.equal(shouldDispatchPaidLlmVerification(malformedConfig, 'production', callType), true);
  }
});

test('the opt-out leaves deterministic integrity flags and verdict resolution eligible', () => {
  assert.equal(shouldDispatchPaidLlmVerification(optedOutConfig, 'canary-a', 'integrity_flag_scan'), true);
  assert.equal(shouldDispatchPaidLlmVerification(optedOutConfig, 'canary-a', 'verdict_resolution'), true);
  assert.equal(resolveVerdict({ verdict: 'shipped', status: 'completed' }), 'shipped');
});
