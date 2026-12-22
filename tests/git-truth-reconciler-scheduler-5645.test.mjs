import assert from 'node:assert/strict';
import test from 'node:test';

import {
  startGitTruthReconcilerScheduler,
  stopGitTruthReconcilerScheduler,
} from '../src/git-truth-reconciler-scheduler.js';

const flushAsyncWork = () => new Promise(resolve => setImmediate(resolve));

function fakeTimers() {
  const timeouts = [];
  const intervals = [];
  return {
    setTimeoutFn(callback, delay) {
      const timer = { callback, delay, unref() {} };
      timeouts.push(timer);
      return timer;
    },
    clearTimeoutFn(timer) { timer.cleared = true; },
    setIntervalFn(callback, delay) {
      const timer = { callback, delay, unref() {} };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn(timer) { timer.cleared = true; },
    timeouts,
    intervals,
  };
}

test('boot-time git-truth failure retries with bounded backoff and returns to normal cadence', async () => {
  stopGitTruthReconcilerScheduler();
  const timers = fakeTimers();
  const logs = [];
  let attempts = 0;
  const scheduler = startGitTruthReconcilerScheduler({
    initialDelayMs: 0,
    intervalMs: 60_000,
    loadConfigFn: () => ({ projects: {}, settings: { gitTruthReconciler: {} } }),
    getDbFn: () => ({}),
    setVerdictFn: () => {},
    createReconcilerFn: () => ({
      async sweep() {
        attempts += 1;
        if (attempts === 1) throw new Error('unable to read committed trees for transient-object');
        return { scanned: 2, healed: 0, conflicts: 0, diagnostics: 0 };
      },
    }),
    logger: message => logs.push(message),
    ...timers,
  });

  await flushAsyncWork();
  assert.match(logs.join('\n'), /sweep=startup failed: unable to read committed trees/);
  const retry = timers.timeouts.find(timer => timer.delay === 60_000);
  assert.ok(retry, 'first transient failure schedules a one-minute retry');

  retry.callback();
  await flushAsyncWork();
  assert.equal(attempts, 2);
  assert.match(logs.join('\n'), /sweep=retry-1 scanned=2 healed=0 conflicts=0 diagnostics=0 runBranchReports=explicit-only/);
  assert.equal(timers.timeouts.filter(timer => timer.delay === 5 * 60_000).length, 0, 'success clears the next retry tier');

  timers.intervals[0].callback();
  await flushAsyncWork();
  assert.match(logs.join('\n'), /sweep=scheduled scanned=2 healed=0 conflicts=0 diagnostics=0 runBranchReports=explicit-only/);
  scheduler.stop();
});

test('explicit git-truth kill switch stays off and emits a diagnostic', async () => {
  stopGitTruthReconcilerScheduler();
  const timers = fakeTimers();
  const logs = [];
  const result = startGitTruthReconcilerScheduler({
    loadConfigFn: () => ({ settings: { gitTruthReconciler: { enabled: false } } }),
    logger: message => logs.push(message),
    ...timers,
  });
  assert.ok(result, 'the scheduler remains armed so a later config re-enable can recover');
  await flushAsyncWork();
  assert.match(logs.join('\n'), /skipped=disabled sweep=startup \(explicit kill-switch\)/);
  result.stop();
});

test('startup, interval, retry, and runNow triggers cannot bypass a closed boot gate', async () => {
  stopGitTruthReconcilerScheduler();
  const timers = fakeTimers();
  const held = new Map();
  let gateRequests = 0;
  let attempts = 0;
  const gate = {
    request(name, task) {
      gateRequests += 1;
      if (!held.has(name)) held.set(name, task);
      return Promise.resolve({ held: true });
    },
  };
  const scheduler = startGitTruthReconcilerScheduler({
    intervalMs: 60_000,
    bootReadinessGate: gate,
    loadConfigFn: () => ({ projects: {}, settings: { gitTruthReconciler: {} } }),
    getDbFn: () => ({}),
    setVerdictFn: () => {},
    createReconcilerFn: () => ({
      async sweep() {
        attempts += 1;
        return { scanned: 0, healed: 0, conflicts: 0, diagnostics: 0 };
      },
    }),
    ...timers,
  });
  timers.intervals[0].callback();
  await scheduler.run('runNow');
  assert.equal(attempts, 0);
  assert.equal(gateRequests, 3);
  await held.get('git-truth')();
  assert.equal(attempts, 1, 'all closed-gate triggers must coalesce into one first run');
  scheduler.stop();
});
