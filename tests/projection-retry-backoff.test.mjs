// The orbit project's projection derive step threw on every pass. The batch was
// restored to pending and retried on a flat 100ms timer, forever: 2,257
// consecutive failures at 2-19s of real work each. That is enough sustained CPU
// burn to wedge the app and keep the HTTP server from binding on the next boot.

import test from 'node:test';
import assert from 'node:assert/strict';

const { CompletionProjectionDeltaController } = await import('../src/completion-projection-incremental.js');

function controller(overrides = {}) {
  return new CompletionProjectionDeltaController({
    derive: async () => ({ rows: [] }),
    currentInputHash: async () => 'hash',
    apply: async () => {},
    ...overrides,
  });
}

test('a repeatedly failing project backs off instead of spinning every 100ms', () => {
  const c = controller();
  assert.equal(c.retryDelayMs, 100, 'the prompt retry delay is unchanged for a first failure');

  c.failureCount = 1;
  assert.equal(c._retryDelayForFailureCount(), 100, 'one failure still retries promptly');

  c.failureCount = 2;
  const secondDelay = c._retryDelayForFailureCount();
  c.failureCount = 3;
  const thirdDelay = c._retryDelayForFailureCount();
  assert.ok(secondDelay > 100, `delay must grow after repeated failures (got ${secondDelay})`);
  assert.ok(thirdDelay > secondDelay, 'delay keeps growing while the project keeps failing');

  // The pathological case: thousands of consecutive failures must not still be
  // rescheduling on a sub-second timer.
  c.failureCount = 2257;
  const wedged = c._retryDelayForFailureCount();
  assert.ok(wedged >= 30_000, `a chronically failing project must yield the CPU (got ${wedged}ms)`);
  assert.equal(wedged, c.maxRetryDelayMs, 'backoff is capped rather than unbounded');
});

test('the cap is configurable and never below the base delay', () => {
  assert.equal(controller({ maxRetryDelayMs: 5_000 }).maxRetryDelayMs, 5_000);
  const clamped = controller({ retryDelayMs: 900, maxRetryDelayMs: 10 });
  assert.equal(clamped.maxRetryDelayMs, 900, 'a cap below the base delay collapses to the base delay');
});

test('a successful pass restores prompt retries', async () => {
  const c = controller();
  c.failureCount = 40;
  assert.equal(c._retryDelayForFailureCount(), c.maxRetryDelayMs);

  // _drain resets failureCount to 0 on a clean pass, which is what returns a
  // recovered project to the fast path.
  c.pending.rowIds.add(1);
  c.pending.reasons.add('test');
  await c._drain();
  assert.equal(c.failureCount, 0, 'a successful pass clears the failure streak');
  assert.equal(c._retryDelayForFailureCount(), 100, 'and the next retry is prompt again');
});

test('a failing pass records the error on the pass so it can be logged', async () => {
  const passes = [];
  const c = controller({
    derive: async () => { throw new Error('derive exploded'); },
    onPass: pass => { passes.push(pass); },
  });
  c.pending.rowIds.add(1);
  c.pending.reasons.add('test');
  await c._drain();

  assert.equal(passes.length, 1);
  assert.equal(passes[0].applied, false);
  assert.match(passes[0].error, /derive exploded/, 'the exception must reach the telemetry pass');
  c.stopped = true;
});
