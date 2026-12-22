import test from 'node:test';
import assert from 'node:assert/strict';
import { createVaultApprovalBridgeRetry } from '../src/startup-resilience.js';

test('vault approval bridge retry delays grow, jitter, cap, and reset after success', () => {
  const retry = createVaultApprovalBridgeRetry({
    random: () => 0.5,
  });

  assert.equal(retry.nextDelayMs(), 1_000);
  assert.equal(retry.recordFailure(new Error('fetch failed')).delayMs, 1_000);
  assert.equal(retry.recordFailure(new Error('fetch failed')).delayMs, 2_000);
  assert.equal(retry.recordFailure(new Error('fetch failed')).delayMs, 4_000);
  for (let index = 0; index < 10; index += 1) retry.recordFailure(new Error('fetch failed'));
  assert.equal(retry.nextDelayMs(), 30_000);

  const lowJitter = createVaultApprovalBridgeRetry({ random: () => 0 });
  const highJitter = createVaultApprovalBridgeRetry({ random: () => 1 });
  assert.equal(lowJitter.recordFailure(new Error('fetch failed')).delayMs, 750);
  assert.equal(highJitter.recordFailure(new Error('fetch failed')).delayMs, 1_250);

  retry.recordSuccess();
  assert.equal(retry.nextDelayMs(), 1_000);
});

test('vault approval bridge logs one line per error change and one recovery line', () => {
  let now = 10_000;
  const logs = [];
  const retry = createVaultApprovalBridgeRetry({
    now: () => now,
    random: () => 0.5,
    log: message => logs.push(message),
  });

  retry.recordFailure(new Error('fetch failed'));
  now += 1_000;
  retry.recordFailure(new Error('fetch failed'));
  now += 1_000;
  retry.recordFailure(new Error('SSE 503'));
  now += 2_000;
  retry.recordFailure(new Error('SSE 503'));

  assert.deepEqual(logs, [
    '[vault] approval event bridge reconnecting: fetch failed',
    '[vault] approval event bridge reconnecting: SSE 503',
  ]);

  now += 5_000;
  assert.deepEqual(retry.recordSuccess(), {
    outageDurationMs: 9_000,
    attempts: 5,
  });
  assert.equal(logs.length, 3);
  assert.equal(logs[2], '[vault] approval event bridge recovered after 9000ms (5 attempts)');

  retry.recordSuccess();
  assert.equal(logs.length, 3);
});
