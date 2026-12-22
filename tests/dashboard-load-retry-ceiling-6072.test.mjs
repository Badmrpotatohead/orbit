// #6072/#6073 — regression coverage for the dashboard load retry policy.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const mainSource = readFileSync(path.join(process.cwd(), 'electron', 'main.js'), 'utf8');

function sourceFunction(name, nextMarker) {
  const start = mainSource.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in electron/main.js`);
  const end = mainSource.indexOf(nextMarker, start);
  assert.notEqual(end, -1, `${name} must end before ${nextMarker.trim()}`);
  return mainSource.slice(start, end).trim();
}

function createRetryPolicyHarness() {
  const ceilingMatch = mainSource.match(/const DASHBOARD_LOAD_RETRY_CEILING = (\d+);/);
  assert.ok(ceilingMatch, 'DASHBOARD_LOAD_RETRY_CEILING must be declared');
  const wallClockMatch = mainSource.match(/const DASHBOARD_LOAD_RETRY_WALL_CLOCK_CAP_MS = 10 \* 60 \* 1_000;/);
  assert.ok(wallClockMatch, 'the retry policy must declare its ten-minute wall-clock cap');

  const retryTimers = [];
  let nowMs = 0;
  const state = {
    inFlight: false,
    window: {},
    port: 4310,
    retryPolicy: {
      timer: null,
      attempts: 0,
      hardAttemptCeiling: Number(ceilingMatch[1]),
      wallClockCapMs: 10 * 60 * 1_000,
      startedAt: null,
      retryUntilHealthy: false,
      state: 'idle',
    },
  };
  const context = vm.createContext({
    DASHBOARD_LOAD_RETRY_BASE_MS: 1_000,
    DASHBOARD_LOAD_RETRY_MAX_MS: 30_000,
    _dashboardLoadState: state,
    orbitStartupLog() {},
    _surfaceDashboardRetryGiveUp() {},
    loadDashboard() {},
    Date: { now: () => nowMs },
    setTimeout(callback, delayMs) {
      const timer = { callback, delayMs, unref() {} };
      retryTimers.push(timer);
      return timer;
    },
  });

  vm.runInContext(
    `${sourceFunction('_scheduleDashboardLoadRetry', '\n\n// #4808')}\n` +
      'globalThis.scheduleDashboardLoadRetry = _scheduleDashboardLoadRetry;',
    context,
    { filename: 'electron/main.js#_scheduleDashboardLoadRetry' },
  );

  return {
    ceiling: state.retryPolicy.hardAttemptCeiling,
    state,
    recordHttpError() {
      // Non-transient HTTP errors remain subject to the hard attempt ceiling.
      state.retryPolicy.retryUntilHealthy = false;
      context.scheduleDashboardLoadRetry();
    },
    recordStartingFailure() {
      state.retryPolicy.retryUntilHealthy = true;
      context.scheduleDashboardLoadRetry();
    },
    runScheduledRetry() {
      const timer = retryTimers.shift();
      assert.ok(timer, 'an expected retry must have been scheduled');
      timer.callback();
    },
    advanceToWallClockCap() {
      nowMs = state.retryPolicy.startedAt + state.retryPolicy.wallClockCapMs;
    },
  };
}

test('consecutive dashboard HTTP errors stop at DASHBOARD_LOAD_RETRY_CEILING', () => {
  const harness = createRetryPolicyHarness();

  // The initial failure schedules attempt 1. Each scheduled attempt also
  // returns an HTTP error, through attempt N (the ceiling).
  for (let attempt = 1; attempt <= harness.ceiling; attempt += 1) {
    harness.recordHttpError();
    assert.equal(harness.state.retryPolicy.attempts, attempt);
    harness.runScheduledRetry();
  }

  // The HTTP error from attempt N must be terminal, not schedule attempt N+1.
  harness.recordHttpError();
  assert.equal(
    harness.state.retryPolicy.timer,
    null,
    `DASHBOARD_LOAD_RETRY_CEILING (${harness.ceiling}) must not schedule retry ${harness.ceiling + 1}`,
  );
  assert.equal(harness.state.retryPolicy.state, 'gave-up');
});

test('server-starting patience can exceed the attempt ceiling but not the wall-clock cap', () => {
  const harness = createRetryPolicyHarness();

  for (let attempt = 1; attempt <= harness.ceiling + 2; attempt += 1) {
    harness.recordStartingFailure();
    assert.equal(harness.state.retryPolicy.attempts, attempt);
    harness.runScheduledRetry();
  }

  harness.advanceToWallClockCap();
  harness.recordStartingFailure();
  assert.equal(harness.state.retryPolicy.timer, null);
  assert.equal(harness.state.retryPolicy.state, 'gave-up');
});

test('only startup-transient HTTP failures can acquire the exemption and success resets the policy', () => {
  assert.match(
    mainSource,
    /dashboardHttpError\.status === 404 \|\| dashboardHttpError\.status === 503/,
    'the exemption must remain restricted to root 404 and 503 responses',
  );
  assert.match(mainSource, /Object\.assign\(retryPolicy, \{[\s\S]*?attempts: 0,[\s\S]*?startedAt: null,[\s\S]*?retryUntilHealthy: false,[\s\S]*?state: 'idle'/);
});
