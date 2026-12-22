import test from 'node:test';
import assert from 'node:assert/strict';

import { STARTUP_GRACE_MS, getStartupScreenState } from '../electron/startup-grace.js';

const APP_READY_AT = 1_000_000;

function stateAt(offsetMs, serverState) {
  return getStartupScreenState({
    appReadyAt: APP_READY_AT,
    now: APP_READY_AT + offsetMs,
    serverState,
  });
}

test('startup grace stress: 5s, 15s, 30s, 60s boot delays stay in grace until online', () => {
  for (const delayMs of [5_000, 15_000, 30_000, 60_000]) {
    const justBeforeOnline = stateAt(delayMs - 1, 'starting');
    assert.equal(justBeforeOnline.phase, 'grace', `delay ${delayMs}ms should still be in grace before boot completes`);
    assert.equal(justBeforeOnline.label, 'Starting…');
    assert.notEqual(justBeforeOnline.dotColor, '#ef4444');

    const online = stateAt(delayMs, 'online');
    assert.equal(online.phase, 'online', `delay ${delayMs}ms should transition cleanly to online`);
    assert.equal(online.label, 'Loading Orbit…');
  }
});

test('startup grace stress: neutral dot stays gray/amber during grace', () => {
  const idle = stateAt(1, null);
  const starting = stateAt(1, 'starting');

  assert.equal(idle.phase, 'grace');
  assert.equal(idle.dotColor, '#9e9e9e');
  assert.equal(starting.phase, 'grace');
  assert.equal(starting.dotColor, '#f59e0b');
});

test('startup grace stress: genuine failure after 90s shows Startup failed', () => {
  const failed = stateAt(STARTUP_GRACE_MS + 1, 'error');
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.label, 'Startup failed');
  assert.equal(failed.dotColor, '#ef4444');
});

test('startup grace stress: elapsed time alone never fails startup', () => {
  const stillStarting = stateAt(5 * 60_000, 'starting');
  assert.equal(stillStarting.phase, 'grace');
  assert.equal(stillStarting.graceActive, false);
  assert.equal(stillStarting.label, 'Still starting…');
  assert.notEqual(stillStarting.dotColor, '#ef4444');
});

test('startup grace stress: terminal server states fail immediately', () => {
  for (const serverState of ['error', 'crashed', 'port-conflict']) {
    const failed = stateAt(1_000, serverState);
    assert.equal(failed.phase, 'failed', `${serverState} should fail immediately`);
    assert.equal(failed.dotColor, '#ef4444');
  }
});
