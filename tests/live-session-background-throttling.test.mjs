import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createLiveSessionBackgroundThrottlingController } = require('../electron/live-session-background-throttling.cjs');

test('live terminal sessions temporarily disable background throttling and restore it after grace', () => {
  const calls = [];
  const timers = [];
  const window = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      setBackgroundThrottling: (enabled) => calls.push(enabled),
    },
  };
  const controller = createLiveSessionBackgroundThrottlingController({
    getWindow: () => window,
    graceMs: 25,
    log: () => {},
    setTimeoutFn: (fn) => { timers.push(fn); return fn; },
    clearTimeoutFn: () => {},
  });

  controller.setActiveSessionCount(1);
  assert.deepEqual(calls, [false]);
  controller.setActiveSessionCount(0);
  assert.equal(timers.length, 1);
  timers[0]();
  assert.deepEqual(calls, [false, true]);
});

test('a new active session cancels the pending idle restore', () => {
  const calls = [];
  const timers = [];
  let cancelled = null;
  const controller = createLiveSessionBackgroundThrottlingController({
    getWindow: () => ({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, setBackgroundThrottling: (enabled) => calls.push(enabled) },
    }),
    log: () => {},
    setTimeoutFn: (fn) => { timers.push(fn); return fn; },
    clearTimeoutFn: (timer) => { cancelled = timer; },
  });

  controller.setActiveSessionCount(1);
  controller.setActiveSessionCount(0);
  controller.setActiveSessionCount(1);
  assert.equal(cancelled, timers[0]);
  assert.deepEqual(calls, [false]);
});
