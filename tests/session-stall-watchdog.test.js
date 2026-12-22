import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWaitLoopStallState,
  isWaitOnlyAssistantMessage,
  markMeaningfulProgress,
  recordAssistantMessage,
  resolveWaitLoopStallConfig,
} from '../src/session-stall-watchdog.js';

test('wait-only classifier matches the stall loop phrasing and ignores normal updates', () => {
  assert.equal(isWaitOnlyAssistantMessage("I'll wait for the search task to complete."), true);
  assert.equal(isWaitOnlyAssistantMessage('Waiting for the search task to complete.'), true);
  assert.equal(isWaitOnlyAssistantMessage('I can continue with the edits now.'), false);
  assert.equal(isWaitOnlyAssistantMessage('Tool call is running.'), false);
});

test('wait-loop state stalls after consecutive wait-only messages with no meaningful progress', () => {
  const state = createWaitLoopStallState(0);
  let result = recordAssistantMessage(state, "I'll wait for the search task to complete.", {
    now: 10_000,
    messageCount: 3,
    windowMs: 60_000,
  });
  assert.equal(result.stalled, false);
  result = recordAssistantMessage(state, 'Waiting for the search task to complete.', {
    now: 40_000,
    messageCount: 3,
    windowMs: 60_000,
  });
  assert.equal(result.stalled, false);
  result = recordAssistantMessage(state, "I'll wait for the search task to complete.", {
    now: 61_000,
    messageCount: 3,
    windowMs: 60_000,
  });
  assert.equal(result.stalled, true);
  assert.equal(result.consecutiveWaitOnlyMessages, 3);
});

test('meaningful progress resets the wait-only counter and prevents a false stall', () => {
  const state = createWaitLoopStallState(0);
  recordAssistantMessage(state, "I'll wait for the search task to complete.", {
    now: 10_000,
    messageCount: 2,
    windowMs: 30_000,
  });
  markMeaningfulProgress(state, 20_000);
  const result = recordAssistantMessage(state, "I'll wait for the search task to complete.", {
    now: 55_000,
    messageCount: 2,
    windowMs: 30_000,
  });
  assert.equal(result.stalled, false);
  assert.equal(result.consecutiveWaitOnlyMessages, 1);
});

test('stall config resolves sane defaults and clamps out-of-range values', () => {
  assert.deepEqual(resolveWaitLoopStallConfig({}), {
    messageCount: 3,
    windowMs: 60_000,
  });
  assert.deepEqual(resolveWaitLoopStallConfig({
    sessionWaitLoopStallMessageCount: 0,
    sessionWaitLoopStallWindowSeconds: 5,
  }), {
    messageCount: 1,
    windowMs: 10_000,
  });
  assert.deepEqual(resolveWaitLoopStallConfig({
    sessionWaitLoopStallMessageCount: 99,
    sessionWaitLoopStallWindowSeconds: 9_999,
  }), {
    messageCount: 25,
    windowMs: 3_600_000,
  });
});
