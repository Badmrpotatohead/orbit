import assert from 'node:assert/strict';
import test from 'node:test';

import { getStartupScreenState } from '../electron/startup-grace.js';

test('degraded server state is treated as reachable but slow', () => {
  const state = getStartupScreenState({
    now: 1_000,
    launchStartedAt: 0,
    signInComplete: true,
    serverState: 'degraded',
    sandboxRunning: false,
    graceWindowMs: 30_000,
    serverOnlineGraceMs: 5_000
  });

  assert.equal(state.phase, 'degraded');
  assert.equal(state.dotColor, '#f59e0b');
  assert.equal(state.label, 'Loading Orbit slowly\u2026');
  assert.equal(state.graceActive, false);
  assert.equal(state.failureMessage, null);
});
