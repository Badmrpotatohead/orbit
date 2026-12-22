import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

import {
  buildFreshRelaunchArgs,
  FRESH_RELAUNCH_ARG_PREFIX,
  FRESH_RELAUNCH_READY_MESSAGE,
  freshRelaunchParentPid,
  spawnFreshOrbitInstance,
} from '../src/fresh-relaunch.js';
import {
  classifyServerFailure,
  createServerFailureRecord,
  scopeServerFailureDetails,
} from '../src/server-failure-record.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const routerSource = readFileSync(new URL('../src/modules/sse-router.js', import.meta.url), 'utf8');
const downStateSource = readFileSync(new URL('../src/modules/server-down-state.js', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4321;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr.destroy = () => {};
  child.disconnect = () => {};
  child.unref = () => {};
  child.kill = () => {};
  return child;
}

test('server DOWN detector requires two failed probes and a closed SSE stream', async () => {
  const dom = new JSDOM('<!doctype html><body><main><button>stale action</button></main></body>', { runScripts: 'outside-only' });
  dom.window._getCachedDataAgeLabel = () => '12 seconds ago';
  dom.window.state = { serverState: 'online' };
  dom.window.renderServerStateIndicators = () => {};
  dom.window.renderServerStatusBar = () => {};
  dom.window._updateConnectivityDots = () => {};
  dom.window.orbit = {
    server: {
      getFailureDetails: async () => ({
        cause: 'Out of memory',
        diedAt: '2026-08-25T12:00:00.000Z',
        supervisorFailure: 'Restart supervisor refused respawn.',
        currentExitRecord: true,
        liveness: { processExited: true },
      }),
      relaunchOrbit: async () => ({ ok: false, error: 'spawn failed', output: '[REDACTED:bearer-token]' }),
    },
  };
  dom.window.eval(downStateSource);

  const detector = dom.window.OrbitServerDownState;
  assert.equal(detector.PROBE_FAILURES_BEFORE_DOWN, 2);
  assert.equal(detector.PROBE_INTERVAL_MS, 5_000);
  detector.recordSseState(false);
  detector.recordProbe({ ok: false });
  assert.equal(detector.isDown(), false);
  detector.recordProbe({ ok: false });
  await new Promise(resolve => dom.window.setTimeout(resolve, 0));
  assert.equal(detector.isDown(), true);

  await new Promise(resolve => dom.window.setTimeout(resolve, 0));
  const takeover = dom.window.document.getElementById('orbit-server-down-takeover');
  assert.ok(takeover);
  assert.equal(takeover.querySelectorAll('button').length, 1);
  assert.equal(dom.window.document.querySelector('main').inert, true);
  assert.equal(dom.window.document.activeElement.id, 'orbit-server-down-relaunch');
  assert.match(takeover.textContent, /Out of memory/);
  assert.match(takeover.textContent, /Last refreshed 12 seconds ago/);

  takeover.querySelector('button').click();
  await new Promise(resolve => dom.window.setTimeout(resolve, 0));
  assert.match(dom.window.document.getElementById('orbit-server-down-output').textContent, /spawn failed/);
  detector.recordProbe({ ok: true });
  assert.equal(takeover.hidden, true);
  assert.equal(dom.window.document.querySelector('main').inert, false);
  dom.window.close();
});

test('server DOWN decision matrix keeps a live or uncertain server non-blocking', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  dom.window.eval(downStateSource);
  const { classifyFailureState } = dom.window.OrbitServerDownState;
  assert.equal(classifyFailureState({ liveness: { processAlive: true } }), 'busy', 'alive + slow health is busy');
  assert.equal(classifyFailureState({ liveness: { listenerReachable: true } }), 'busy', 'alive + fast TCP listener is busy');
  assert.equal(classifyFailureState({ currentExitRecord: true, liveness: { processExited: true } }), 'down', 'dead + current exit record takes over');
  assert.equal(classifyFailureState({ liveness: { processExited: true } }), 'down', 'dead + no record takes over only after a confirmed process exit');
  assert.equal(classifyFailureState({ liveness: {} }), 'recovering', 'unverified liveness remains non-blocking');
  dom.window.close();
});

test('health and SSE contracts prevent stale green state and meet the 30-second ceiling', () => {
  assert.match(dashboardSource, /LOCAL_HEALTH_STARTUP_GRACE_MS = 4_000/);
  assert.match(dashboardSource, /LOCAL_HEALTH_POLL_INTERVAL_MS = 5_000/);
  assert.match(dashboardSource, /LOCAL_PROBE_TIMEOUT_MS = 4000/);
  assert.match(dashboardSource, /LOCAL_PROBE_RECENCY_WINDOW_MS = 30_000/);
  assert.match(dashboardSource, /LOCAL_PROBE_SLOW_RESPONSE_THRESHOLD_MS = 2_000/);
  assert.match(dashboardSource, /LOCAL_PROBE_MAX_EXTENDED_TIMEOUT_MS = 18_000/);
  assert.doesNotMatch(dashboardSource.slice(
    dashboardSource.indexOf('async function _probeLocalHealth()'),
    dashboardSource.indexOf('function _updateConnectivityDots()'),
  ), /document\.hidden/);
  assert.match(dashboardSource, /_localHealthPollingTimer = setInterval\(_probeLocalHealth, LOCAL_HEALTH_POLL_INTERVAL_MS\)/);
  assert.match(dashboardSource, /_localHealthState = false;[\s\S]*?OrbitServerDownState\?\.recordProbe/);
  assert.match(dashboardSource, /_hasFreshLocalHealthProbe\(\) \? GREEN : RED/);
  assert.match(routerSource, /OrbitServerDownState\?\.recordSseState\(true\)/);
  assert.match(dashboardSource, /recentHealthSuccess\s*\?\s*LOCAL_PROBE_MAX_EXTENDED_TIMEOUT_MS\s*:\s*LOCAL_PROBE_TIMEOUT_MS/);
});

test('supervisor failure details are generation-scoped and suppress stale exit evidence while live', () => {
  const staleRecord = createServerFailureRecord({
    generation: 'yesterday',
    code: 4294930435,
    diedAt: '2026-08-30T13:00:00.000Z',
    output: 'old boot stderr',
  });
  const liveDetails = scopeServerFailureDetails({
    record: staleRecord,
    generation: 'today',
    liveness: { processAlive: true, pid: 67396, lastHealthSuccessAt: '2026-08-31T13:00:00.000Z' },
    state: 'online',
  });
  assert.equal(liveDetails.currentExitRecord, false);
  assert.equal(liveDetails.historicalFailureSuppressed, true);
  assert.equal(liveDetails.code, undefined);
  assert.equal(liveDetails.diedAt, undefined);
  assert.equal(liveDetails.output, undefined);

  const deadDetails = scopeServerFailureDetails({
    record: staleRecord,
    generation: 'yesterday',
    liveness: { processExited: true },
    state: 'offline',
  });
  assert.equal(deadDetails.currentExitRecord, true);
  assert.equal(deadDetails.code, 4294930435);

  assert.match(mainSource, /getServerFailureDetails\(\)/);
  const managerSource = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
  assert.match(managerSource, /let _serverGeneration = null/);
  assert.match(managerSource, /generation: _serverGeneration/);
  assert.match(managerSource, /record\.generation === _serverGeneration/);
  assert.match(managerSource, /scopeServerFailureDetails\(/);
});

test('server exit evidence classifies OOM and redacts secrets before persistence', () => {
  assert.equal(classifyServerFailure({ output: 'FATAL ERROR: Reached heap limit Allocation failed' }), 'Out of memory');
  const record = createServerFailureRecord({
    reason: 'child exited',
    output: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz.1234',
  });
  assert.doesNotMatch(record.output, /abcdefghijklmnopqrstuvwxyz/);
  assert.match(record.output, /REDACTED:bearer-token/);
});

test('fresh relaunch uses a parent handoff arg and reports a redacted spawn failure', async () => {
  const args = buildFreshRelaunchArgs(['orbit.exe', '--dev', `${FRESH_RELAUNCH_ARG_PREFIX}9`], 77);
  assert.deepEqual(args, ['--dev', `${FRESH_RELAUNCH_ARG_PREFIX}77`]);
  assert.equal(freshRelaunchParentPid(['orbit.exe', `${FRESH_RELAUNCH_ARG_PREFIX}77`]), 77);

  const child = fakeChild();
  const resultPromise = spawnFreshOrbitInstance({
    execPath: 'missing-orbit.exe',
    argv: ['orbit.exe'],
    spawnImpl: () => {
      queueMicrotask(() => child.emit('error', new Error('spawn failed sk-abcdefghijklmnopqrstuvwxyz123456')));
      return child;
    },
    timeoutMs: 100,
  });
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.error, /abcdefghijklmnopqrstuvwxyz/);
  assert.match(result.error, /REDACTED:sk-key/);
});

test('fresh relaunch waits for an acknowledged new process before quitting zombies', async () => {
  const child = fakeChild();
  const resultPromise = spawnFreshOrbitInstance({
    execPath: 'orbit.exe',
    argv: ['orbit.exe'],
    spawnImpl: (_exec, args) => {
      assert.match(args.at(-1), new RegExp(`^${FRESH_RELAUNCH_ARG_PREFIX}`));
      queueMicrotask(() => child.emit('message', { type: FRESH_RELAUNCH_READY_MESSAGE, pid: child.pid }));
      return child;
    },
    timeoutMs: 100,
  });
  assert.deepEqual(await resultPromise, { ok: true, pid: 4321, output: null });
  assert.match(mainSource, /spawnFreshOrbitInstance\(\)/);
  assert.match(mainSource, /setTimeout\(\(\) => \{ void performQuit\(\); \}, 150\)/);
  assert.doesNotMatch(mainSource, /\['idle', 'offline', 'starting'\]\.includes\(currentState\) \? 'online'/);
});

test('a single missed health probe does not claim unreachable (two-miss rule)', () => {
  // The 4s probe timeout is shorter than a real spawn-wave event-loop stall
  // (measured 10-17s), so one miss usually means BUSY. Pre-fix the failure
  // branch flipped _localHealthState=false and flagged '/status' stale on the
  // FIRST miss — banner said "Server unreachable" constantly during stalls
  // while data refreshed "0 seconds ago".
  const probeFn = dashboardSource.slice(dashboardSource.indexOf('async function _probeLocalHealth'), dashboardSource.indexOf('function _updateConnectivityDots'));
  const failBranch = probeFn.slice(probeFn.indexOf('_localProbeConsecutiveFailures++'));
  assert.match(failBranch, /if \(_localProbeConsecutiveFailures >= 2\) \{[\s\S]{0,80}_localHealthState = false;[\s\S]{0,120}\} else \{[\s\S]{0,40}_localHealthState = null;/);
  assert.ok(failBranch.indexOf("_setDataSourceStale('/status', true)") > failBranch.indexOf('>= 2'),
    'the stale flag must sit inside the two-miss branch');
});

test('the stale-data banner needs sustained staleness, not a single missed fetch', () => {
  // A single failed/timed-out data fetch during a busy server recovers on the
  // next poll; flashing "Server busy" per miss reads as constant errors. The
  // banner may appear only after staleness persists through a grace window,
  // and must hide immediately on recovery.
  assert.match(dashboardSource, /_STALE_BANNER_GRACE_MS = 6000/);
  assert.match(dashboardSource, /_staleBannerShowTimer = setTimeout\([\s\S]{0,120}_STALE_BANNER_GRACE_MS\)/);
  const render = dashboardSource.slice(
    dashboardSource.indexOf('function _renderStaleBanner()'),
    dashboardSource.indexOf('function _renderStaleBanner_now()'),
  );
  assert.match(render, /clearTimeout\(_staleBannerShowTimer\)/);
  assert.match(render, /_hideStaleNotice\(\)/);
  const hideNotice = dashboardSource.slice(
    dashboardSource.indexOf('function _hideStaleNotice()'),
    dashboardSource.indexOf('function _ensureStaleNotice()'),
  );
  assert.match(hideNotice, /indicator\.style\.display = 'none'/);
  // The mark/clear entry point routes through the gated renderer and no
  // longer toggles the indicator directly.
  const setter = dashboardSource.slice(
    dashboardSource.indexOf('function _setDataSourceStale(key, stale)'),
    dashboardSource.indexOf('function _syncPendingWindowAccents()'),
  );
  assert.match(setter, /_renderStaleBanner\(\)/);
  assert.doesNotMatch(setter, /style\.display/);
});
