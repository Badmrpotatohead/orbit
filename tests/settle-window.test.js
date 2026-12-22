// tests/settle-window.test.js
//
// Tests for the depends_on settle window (src/queue-settle.js).
// Required by Prompt #1891-race:
//   1. Settle window: entry does not spawn before ORBIT_DEPENDS_ON_SETTLE_MS elapses
//   4. Settle window override: ORBIT_DEPENDS_ON_SETTLE_MS=0 disables the window entirely

import test from 'node:test';
import assert from 'node:assert/strict';
import { createDependsOnSettle } from '../src/queue-settle.js';

function withEnv(key, value, fn) {
  const saved = process.env[key];
  process.env[key] = value;
  try {
    return fn();
  } finally {
    if (saved == null) delete process.env[key];
    else process.env[key] = saved;
  }
}

test('settle window: entry is settling immediately after record and clears after settle_ms', async () => {
  await withEnv('ORBIT_DEPENDS_ON_SETTLE_MS', '50', async () => {
    const settle = createDependsOnSettle();
    settle.record(42);
    assert.strictEqual(settle.isSettling(42), true, 'should be settling immediately after record');
    await new Promise(r => setTimeout(r, 70));
    assert.strictEqual(settle.isSettling(42), false, 'should no longer be settling after settle_ms elapsed');
  });
});

test('settle window: ORBIT_DEPENDS_ON_SETTLE_MS=0 causes no settle window (immediate spawn)', () => {
  withEnv('ORBIT_DEPENDS_ON_SETTLE_MS', '0', () => {
    const settle = createDependsOnSettle();
    settle.record(99);
    assert.strictEqual(settle.isSettling(99), false, 'settle_ms=0 must not create a window');
  });
});
