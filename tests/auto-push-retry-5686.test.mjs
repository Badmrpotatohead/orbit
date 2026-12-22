import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autoPushFailureCategory,
  runBoundedAutoPushRetry,
  shouldRetryAutoPush,
} from '../src/auto-push-retry.js';

test('transient auto-push failures retry with bounded backoff and can recover', async () => {
  const waits = [];
  const failures = [];
  const results = [
    { ok: false, skipped: false, push: { category: 'remote-unavailable' } },
    { ok: false, skipped: false, push: { category: 'timeout' } },
    { ok: true, skipped: false },
  ];
  const result = await runBoundedAutoPushRetry({
    attempt: async () => results.shift(),
    wait: async ms => waits.push(ms),
    onFailure: (_failure, meta) => failures.push(meta),
  });

  assert.equal(result.ok, true);
  assert.equal(result.autoPushAttempts, 3);
  assert.deepEqual(waits, [1_000, 3_000]);
  assert.deepEqual(failures.map(item => item.category), ['remote-unavailable', 'timeout']);
});

test('publish target discovery failure is retried even when publisher called it skipped', async () => {
  let attempts = 0;
  const result = await runBoundedAutoPushRetry({
    attempt: async () => {
      attempts += 1;
      return attempts === 1
        ? { ok: false, skipped: true, statusMessage: 'Committed locally; push failed: publish target unresolved' }
        : { ok: true, skipped: false };
    },
    wait: async () => {},
  });

  assert.equal(autoPushFailureCategory({ statusMessage: 'publish target unresolved' }), 'no-upstream');
  assert.equal(result.ok, true);
  assert.equal(result.autoPushAttempts, 2);
});

test('persistent push failures stop immediately and retry count stays capped', async () => {
  for (const category of ['auth-failed', 'hook-refused', 'non-fast-forward', 'branch-protected', 'detached-head']) {
    let attempts = 0;
    const result = await runBoundedAutoPushRetry({
      attempt: async () => {
        attempts += 1;
        return { ok: false, skipped: false, push: { category } };
      },
      wait: async () => assert.fail(`persistent ${category} must not back off`),
    });
    assert.equal(attempts, 1);
    assert.equal(result.autoPushAttempts, 1);
    assert.equal(shouldRetryAutoPush(result), false);
  }
});

test('retry loop never exceeds the configured attempt cap', async () => {
  let attempts = 0;
  const waits = [];
  const result = await runBoundedAutoPushRetry({
    attempt: async () => {
      attempts += 1;
      return { ok: false, skipped: false, push: { category: 'remote-unavailable' } };
    },
    wait: async ms => waits.push(ms),
  });

  assert.equal(attempts, 3);
  assert.equal(result.autoPushAttempts, 3);
  assert.deepEqual(waits, [1_000, 3_000]);
});
