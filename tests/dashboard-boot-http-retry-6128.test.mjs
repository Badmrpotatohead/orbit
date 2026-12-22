// Prompt #6128 — boot-time dashboard HTTP failures are transient only while starting.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const mainSource = readFileSync(path.join(process.cwd(), 'electron', 'main.js'), 'utf8');
const preloadSource = readFileSync(path.join(process.cwd(), 'electron', 'preload.cjs'), 'utf8');
const loadingSource = readFileSync(path.join(process.cwd(), 'electron', 'loading.html'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = mainSource.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  const end = mainSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `${endMarker} must follow ${startMarker}`);
  return mainSource.slice(start, end).trim();
}

const classifySource = sourceBetween(
  'function _dashboardFailureCanRetryUntilHealthy(',
  '\n\nfunction _surfaceDashboardRetryGiveUp(',
);

function classify(status, serverState) {
  const context = vm.createContext({});
  vm.runInContext(`${classifySource}\nglobalThis.classify = _dashboardFailureCanRetryUntilHealthy;`, context);
  return context.classify(status == null ? null : { status }, serverState);
}

function createTimelineHarness({ recoveryAtMs = Infinity, wallClockCapMs = 10 * 60 * 1_000 } = {}) {
  let nowMs = 0;
  let loaded = false;
  const timers = [];
  const giveUps = [];
  const state = {
    inFlight: false,
    window: {},
    port: 4853,
    retryPolicy: {
      timer: null,
      attempts: 0,
      hardAttemptCeiling: 5,
      wallClockCapMs,
      startedAt: null,
      retryUntilHealthy: true,
      state: 'idle',
    },
  };
  const context = vm.createContext({
    DASHBOARD_LOAD_RETRY_BASE_MS: 1_000,
    DASHBOARD_LOAD_RETRY_MAX_MS: 30_000,
    _dashboardLoadState: state,
    orbitStartupLog() {},
    _surfaceDashboardRetryGiveUp(reason) { giveUps.push(reason); },
    Date: { now: () => nowMs },
    setTimeout(callback, delayMs) {
      const timer = { callback, delayMs, unref() {} };
      timers.push(timer);
      return timer;
    },
    loadDashboard() {
      if (nowMs >= recoveryAtMs) {
        loaded = true;
        state.retryPolicy.state = 'idle';
        state.retryPolicy.timer = null;
        return;
      }
      state.retryPolicy.timer = null;
      context.schedule();
    },
  });
  const scheduleSource = sourceBetween(
    'function _scheduleDashboardLoadRetry(',
    '\n\n// #4808',
  );
  vm.runInContext(`${scheduleSource}\nglobalThis.schedule = _scheduleDashboardLoadRetry;`, context);

  return {
    giveUps,
    state,
    get loaded() { return loaded; },
    schedule: () => context.schedule(),
    runNext() {
      const timer = timers.shift();
      assert.ok(timer, 'a retry timer must be scheduled');
      nowMs += timer.delayMs;
      timer.callback();
    },
    get pendingTimers() { return timers.length; },
  };
}

test('starting root 404 keeps retrying past attempt five and loads after recovery at t=40s', () => {
  assert.equal(classify(404, 'starting'), true);
  const harness = createTimelineHarness({ recoveryAtMs: 40_000 });
  harness.schedule();
  while (!harness.loaded && harness.pendingTimers) harness.runNext();
  assert.equal(harness.loaded, true);
  assert.ok(harness.state.retryPolicy.attempts > harness.state.retryPolicy.hardAttemptCeiling);
  assert.deepEqual(harness.giveUps, []);
});

test('404 is terminal-policy eligible once healthy, and 401/403 never receive the exemption', () => {
  assert.equal(classify(404, 'healthy'), false);
  assert.equal(classify(503, 'healthy'), false);
  assert.equal(classify(401, 'starting'), false);
  assert.equal(classify(403, 'starting'), false);
  assert.equal(classify(503, 'starting'), true);
});

test('a root that never recovers stops at the wall-clock cap and surfaces why', () => {
  const harness = createTimelineHarness({ wallClockCapMs: 5_000 });
  harness.schedule();
  while (harness.pendingTimers) harness.runNext();
  assert.equal(harness.loaded, false);
  assert.equal(harness.state.retryPolicy.state, 'gave-up');
  assert.deepEqual(harness.giveUps, ['startup retry time limit reached']);
});

test('startup surface distinguishes retrying from terminal failure', () => {
  assert.match(mainSource, /orbit:startupNavigationRetrying/);
  assert.match(mainSource, /Still starting — dashboard returned HTTP/);
  assert.match(mainSource, /Orbit stopped retrying/);
  assert.match(preloadSource, /onStartupNavigationRetrying/);
  assert.match(loadingSource, /function showStartupRetry\(msg\)/);
  assert.match(loadingSource, /Still starting — retrying…/);
  assert.match(loadingSource, /onStartupNavigationFailed/);
});
