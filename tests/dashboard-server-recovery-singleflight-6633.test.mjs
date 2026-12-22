import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = readFileSync(path.join(process.cwd(), 'src', 'dashboard.html'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboardSource.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  const end = dashboardSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `${endMarker} must follow ${startMarker}`);
  return dashboardSource.slice(start, end).trim();
}

const recoverySource = sourceBetween(
  'var _serverAvailabilityClass = null;',
  '\nasync function fetchAll()',
);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createHarness(fetchAll = async () => {}) {
  const calls = {
    fetchAll: 0,
    renderAllWindows: 0,
    renderIndicators: 0,
    renderStatusBar: 0,
    sseConnect: 0,
    sseClose: 0,
    codeOutputConnect: 0,
    warnings: 0,
  };
  const context = vm.createContext({
    state: { serverState: null, codeOutput: { project: null } },
    fetchAll() {
      calls.fetchAll += 1;
      return fetchAll();
    },
    renderAllWindows() { calls.renderAllWindows += 1; },
    renderServerStateIndicators() { calls.renderIndicators += 1; },
    renderServerStatusBar() { calls.renderStatusBar += 1; },
    _sseRouter: {
      connect() { calls.sseConnect += 1; },
      close() { calls.sseClose += 1; },
    },
    _codeOutputConnect() { calls.codeOutputConnect += 1; },
    console: { warn() { calls.warnings += 1; } },
  });
  vm.runInContext(recoverySource, context);
  return { calls, context };
}

test('online and degraded flapping remains one availability generation and one recovery', async () => {
  const { calls, context } = createHarness();

  assert.equal(context._applyServerStateLifecycle('online'), true);
  assert.equal(context._applyServerStateLifecycle('degraded'), false);
  assert.equal(context._applyServerStateLifecycle('online'), false);
  await context._serverRecoveryInFlight;

  assert.equal(context._serverAvailabilityGeneration, 1);
  assert.equal(calls.fetchAll, 1);
  assert.equal(calls.renderAllWindows, 1);
  assert.equal(calls.sseConnect, 1);
  assert.equal(calls.sseClose, 0);
  assert.equal(calls.renderIndicators, 3, 'diagnostic state still updates on every event');
  assert.equal(calls.renderStatusBar, 3, 'status text still reflects online/degraded changes');
});

test('concurrent recovery calls for the same generation share one fetch and render', async () => {
  const pending = deferred();
  const { calls, context } = createHarness(() => pending.promise);
  context._serverAvailabilityClass = 'available';
  context._serverAvailabilityGeneration = 1;

  const first = context._scheduleServerAvailableRecovery(1);
  const second = context._scheduleServerAvailableRecovery(1);
  assert.equal(first, second, 'same-generation callers must join the in-flight recovery');

  await Promise.resolve();
  assert.equal(calls.fetchAll, 1);
  pending.resolve();
  await first;

  assert.equal(calls.fetchAll, 1);
  assert.equal(calls.renderAllWindows, 1);
  assert.equal(context._serverRecoveryPendingGeneration, 0);
});

test('a real outage during recovery schedules exactly one newer-generation replay', async () => {
  const firstFetch = deferred();
  const secondFetch = deferred();
  const fetches = [firstFetch, secondFetch];
  const { calls, context } = createHarness(() => fetches.shift().promise);

  assert.equal(context._applyServerStateLifecycle('online'), true);
  assert.equal(context._applyServerStateLifecycle('offline'), true);
  assert.equal(context._applyServerStateLifecycle('degraded'), true);
  assert.equal(context._applyServerStateLifecycle('online'), false);

  const firstRecovery = context._serverRecoveryInFlight;
  await Promise.resolve();
  assert.equal(calls.fetchAll, 1);
  firstFetch.resolve();
  await firstRecovery;
  await Promise.resolve();

  const replay = context._serverRecoveryInFlight;
  assert.ok(replay, 'new available generation must replay after the stale recovery settles');
  assert.equal(calls.fetchAll, 2);
  secondFetch.resolve();
  await replay;

  assert.equal(calls.fetchAll, 2);
  assert.equal(calls.renderAllWindows, 1, 'the stale pre-outage response must not render');
  assert.equal(calls.sseConnect, 2);
  assert.equal(calls.sseClose, 1);
  assert.equal(context._serverAvailabilityGeneration, 3);
});

test('IPC and initial getState paths share the availability-class lifecycle gate', () => {
  const listenerStart = dashboardSource.indexOf('window.orbit.onServerStateChanged?.');
  const listenerEnd = dashboardSource.indexOf('\n    });', listenerStart);
  const listenerBlock = dashboardSource.slice(listenerStart, listenerEnd);
  assert.match(listenerBlock, /_applyServerStateLifecycle\(newState\)/);

  const getStateStart = dashboardSource.indexOf('window.orbit.server?.getState?.()');
  const getStateEnd = dashboardSource.indexOf('\n    });', getStateStart);
  const getStateBlock = dashboardSource.slice(getStateStart, getStateEnd);
  assert.match(getStateBlock, /_applyServerStateLifecycle\(s\)/);
  assert.doesNotMatch(dashboardSource, /_lastHandledServerState/);
});
