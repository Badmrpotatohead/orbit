import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemtraceSpawnEnvBreaker } from '../src/memtrace-spawn-env-breaker.js';

test('backs off spawn-env failures at 30s, 1m, 2m, then 5m cap', () => {
  let t = 1_000;
  const breaker = createMemtraceSpawnEnvBreaker({ now: () => t });

  assert.equal(breaker.shouldAttempt().ok, true);
  let result = breaker.recordFailure({ type: 'http', status: 503, code: 'internal_secret_unavailable' });
  assert.equal(result.snapshot.consecutiveFailures, 1);
  assert.equal(result.snapshot.nextAttemptAt, t + 30_000);
  assert.equal(breaker.shouldAttempt().ok, false);

  t += 30_000;
  assert.equal(breaker.shouldAttempt().ok, true);
  result = breaker.recordFailure({ type: 'http', status: 503, code: 'internal_secret_unavailable' });
  assert.equal(result.snapshot.nextAttemptAt, t + 60_000);

  t += 60_000;
  result = breaker.recordFailure({ type: 'http', status: 503, code: 'internal_secret_unavailable' });
  assert.equal(result.snapshot.nextAttemptAt, t + 120_000);

  t += 120_000;
  result = breaker.recordFailure({ type: 'http', status: 503, code: 'internal_secret_unavailable' });
  assert.equal(result.snapshot.nextAttemptAt, t + 300_000);
});

test('opens after five failures and suppresses attempts until half-open', () => {
  let t = 0;
  const breaker = createMemtraceSpawnEnvBreaker({ now: () => t });

  for (const advance of [0, 30_000, 60_000, 120_000, 300_000]) {
    t += advance;
    assert.equal(breaker.shouldAttempt().ok, true);
    breaker.recordFailure({ type: 'fetch', message: 'connect ECONNREFUSED' });
  }

  let snap = breaker.snapshot();
  assert.equal(snap.state, 'open');
  assert.equal(snap.degraded, true);
  assert.equal(snap.openedUntil, t + 1_800_000);
  assert.equal(breaker.shouldAttempt().ok, false);

  t = snap.openedUntil;
  const attempt = breaker.shouldAttempt();
  assert.equal(attempt.ok, true);
  assert.equal(attempt.transition, 'half-open');
  assert.equal(breaker.snapshot().state, 'half-open');
});

test('closes after successful half-open attempt', () => {
  let t = 0;
  const breaker = createMemtraceSpawnEnvBreaker({ now: () => t });

  for (const advance of [0, 30_000, 60_000, 120_000, 300_000]) {
    t += advance;
    breaker.shouldAttempt();
    breaker.recordFailure({ type: 'http', status: 503 });
  }

  t = breaker.snapshot().openedUntil;
  assert.equal(breaker.shouldAttempt().transition, 'half-open');
  const closed = breaker.recordSuccess();
  assert.equal(closed.transition, 'closed');
  assert.equal(closed.snapshot.state, 'closed');
  assert.equal(closed.snapshot.degraded, false);
  assert.equal(closed.snapshot.consecutiveFailures, 0);
});

test('reports repeated identical failure details only once', () => {
  const breaker = createMemtraceSpawnEnvBreaker({ now: () => 0 });

  breaker.shouldAttempt();
  assert.equal(
    breaker.recordFailure({ type: 'http', status: 503, code: 'internal_secret_unavailable' }).shouldLogFailure,
    true,
  );

  assert.equal(
    breaker.recordFailure({ type: 'http', status: 503, code: 'internal_secret_unavailable' }).shouldLogFailure,
    false,
  );

  assert.equal(
    breaker.recordFailure({ type: 'http', status: 500, code: 'remote_error' }).shouldLogFailure,
    true,
  );
});
