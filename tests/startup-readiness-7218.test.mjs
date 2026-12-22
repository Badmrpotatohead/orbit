// #7218 — "Server booting" is driven by the real startup lifecycle, and
// startup latency is measured at each boundary instead of being inferred from
// the first successful HTTP response.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';
import vm from 'node:vm';

import {
  createStartupLifecycle,
  resolveLaunchEpoch,
  DEFAULT_STARTUP_DEADLINE_MS,
  PHASE_BOOTSTRAP_LISTENING,
  PHASE_ESSENTIAL_READINESS,
} from '../src/startup-lifecycle.js';
import { deriveServerHealthStatus } from '../src/health-liveness-cache.js';
import { createBindFirstApp } from '../src/startup-resilience.js';
import { isServerStartupHealth } from '../src/server-manager.js';
import { getStartupScreenState, STARTUP_GRACE_MS } from '../electron/startup-grace.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const startupStatusSource = readFileSync(new URL('../src/modules/server-startup-status.js', import.meta.url), 'utf8');

function lifecycleAt(clock, options = {}) {
  return createStartupLifecycle({
    generation: 'gen-a',
    launchEpochMs: 0,
    launchEpochSource: 'launcher',
    now: () => clock.t,
    ...options,
  });
}

// ── Startup lifecycle ───────────────────────────────────────────────────────

test('cold startup records every boundary separately and never equates them', () => {
  const clock = { t: 0 };
  const lifecycle = lifecycleAt(clock);

  clock.t = 900;
  lifecycle.markBootstrapListening({ source: 'bind-first-listen' });
  let snapshot = lifecycle.snapshot();
  assert.equal(snapshot.booting, true, 'a bound port is not a usable dashboard');
  assert.equal(snapshot.outstandingPhase, PHASE_ESSENTIAL_READINESS);
  assert.equal(snapshot.marks[PHASE_BOOTSTRAP_LISTENING], 900);
  assert.equal(snapshot.marks[PHASE_ESSENTIAL_READINESS], null);

  clock.t = 1_200;
  lifecycle.markFirstApiResponse();
  snapshot = lifecycle.snapshot();
  assert.equal(snapshot.booting, true, 'a successful HTTP response is not readiness');

  clock.t = 20_400;
  lifecycle.markEssentialReadiness();
  snapshot = lifecycle.snapshot();
  assert.equal(snapshot.booting, false);
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.phase, 'ready');
  assert.equal(snapshot.durations.launchToListenMs, 900);
  assert.equal(snapshot.durations.launchToFirstResponseMs, 1_200);
  assert.equal(snapshot.durations.launchToEssentialMs, 20_400);
  assert.equal(snapshot.durations.listenToEssentialMs, 19_500);
  assert.equal(snapshot.coversProcessLaunch, true);
});

test('optional background work and a dashboard that never paints cannot hold booting', () => {
  const clock = { t: 0 };
  const lifecycle = lifecycleAt(clock);
  clock.t = 500;
  lifecycle.markBootstrapListening();
  clock.t = 9_000;
  lifecycle.markEssentialReadiness();
  clock.t = 10 * 60_000;
  const snapshot = lifecycle.snapshot();
  assert.equal(snapshot.booting, false);
  assert.equal(snapshot.stalled, false);
  assert.equal(snapshot.marks['dashboard-ready'], null, 'dashboard ack is recorded, not required');
});

test('a failed initialization becomes an actionable stall at the bounded deadline', () => {
  const clock = { t: 0 };
  const lifecycle = lifecycleAt(clock, { deadlineMs: 30_000 });
  clock.t = 400;
  lifecycle.markBootstrapListening();

  clock.t = 29_999;
  assert.equal(lifecycle.snapshot().stalled, false);
  clock.t = 30_000;
  const stalled = lifecycle.snapshot();
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.booting, true);
  assert.equal(stalled.outstandingPhase, PHASE_ESSENTIAL_READINESS);
  assert.ok(stalled.outstandingLabel);
  assert.equal(stalled.remainingMs, 0);
});

test('the boot readiness gate stays the dashboard acknowledgment authority', async () => {
  const clock = { t: 0 };
  let openGate = () => {};
  const gate = {
    status: () => 'open',
    whenOpen: () => new Promise(resolve => { openGate = resolve; }),
  };
  const lifecycle = lifecycleAt(clock);
  assert.equal(lifecycle.bindBootReadinessGate(gate), true);
  clock.t = 5_000;
  lifecycle.markBootstrapListening();
  lifecycle.markEssentialReadiness();
  assert.equal(lifecycle.snapshot().marks['dashboard-ready'], null);

  clock.t = 8_500;
  openGate({ trigger: 'paint-signal', elapsedMs: 3_500 });
  await new Promise(resolve => setImmediate(resolve));
  const snapshot = lifecycle.snapshot();
  assert.equal(snapshot.marks['dashboard-ready'], 8_500);
  assert.equal(snapshot.gate.trigger, 'paint-signal');
  assert.equal(snapshot.durations.essentialToDashboardReadyMs, 3_500);
});

test('an unstamped launch epoch is reported as process-start, never as launcher time', () => {
  const resolved = resolveLaunchEpoch({ env: {}, now: () => 10_000, processUptimeMs: () => 2_000 });
  assert.equal(resolved.launchEpochMs, 8_000);
  assert.equal(resolved.launchEpochSource, 'process-start');
  const stamped = resolveLaunchEpoch({ env: { ORBIT_LAUNCH_EPOCH_MS: '4242' }, now: () => 10_000 });
  assert.equal(stamped.launchEpochMs, 4_242);
  assert.equal(stamped.launchEpochSource, 'launcher');

  const lifecycle = createStartupLifecycle({ generation: 'g', env: {}, now: () => 10_000, processUptimeMs: () => 2_000 });
  assert.equal(lifecycle.snapshot().coversProcessLaunch, false);
});

test('the default startup deadline is bounded and is not a two-minute exemption', () => {
  assert.ok(DEFAULT_STARTUP_DEADLINE_MS < 120_000, 'no unconditional two-minute grace period');
});

// ── Health status derivation ────────────────────────────────────────────────

function pressureFixture(overrides = {}) {
  return {
    pressure: {
      responsiveness: { status: 'within-budget', averageMs: 0, maxMs: 0 },
      components: { activeAgents: 0, eventLoop: { maxMs: 0, blockCount: 0, blocksOver250Ms: 0 } },
    },
    dashboardPolls: { p95Ms: 0, missedCount: 0 },
    healthChecks: { consecutiveFailures: 0 },
    queueRunner: { alive: true },
    now: () => 1_000_000,
    ...overrides,
  };
}

test('booting owns the label while raw critical pressure stays in diagnostics', () => {
  const result = deriveServerHealthStatus({
    ...pressureFixture({
      dashboardPolls: { p95Ms: 7_000, missedCount: 3 },
      healthChecks: { consecutiveFailures: 4 },
    }),
    startup: { booting: true, stalled: false, outstandingPhase: PHASE_ESSENTIAL_READINESS, elapsedMs: 12_000 },
  });
  assert.equal(result.status, 'booting');
  assert.equal(result.pressureStatus, 'critical', 'raw pressure verdict is preserved');
  assert.ok(result.degradedReasons.includes('health-probe-missed'));
  assert.ok(result.degradedReasons.some(reason => reason.startsWith('p95-response-')));
  assert.equal(result.operatorImpact.healthProbeFailures, 4);
});

test('a stalled startup is reported as startup-stalled, not as booting', () => {
  const result = deriveServerHealthStatus({
    ...pressureFixture(),
    startup: { booting: true, stalled: true, outstandingPhase: PHASE_ESSENTIAL_READINESS, elapsedMs: 95_000 },
  });
  assert.equal(result.status, 'startup-stalled');
  assert.equal(result.startup.stalled, true);
});

test('a runtime stall after readiness is ordinary slow/critical, never booting', () => {
  const slow = deriveServerHealthStatus({
    ...pressureFixture({ dashboardPolls: { p95Ms: 2_500, missedCount: 0 } }),
    startup: { booting: false, stalled: false, ready: true },
  });
  assert.equal(slow.status, 'degraded');

  const critical = deriveServerHealthStatus({
    ...pressureFixture({ dashboardPolls: { p95Ms: 9_000, missedCount: 3 } }),
    startup: { booting: false, stalled: false, ready: true },
  });
  assert.equal(critical.status, 'critical');
});

test('no startup snapshot leaves the existing pressure verdict untouched', () => {
  const result = deriveServerHealthStatus(pressureFixture());
  assert.equal(result.status, 'ok');
  assert.equal(result.pressureStatus, 'ok');
  assert.equal(result.startup, null);
});

// ── Bind-first listener and the supervisor ──────────────────────────────────

test('the bind-first listener reports booting with its startup lifecycle', async t => {
  let ready = false;
  const clock = { t: 0 };
  const lifecycle = lifecycleAt(clock, { deadlineMs: 20_000 });
  clock.t = 300;
  lifecycle.markBootstrapListening();
  const app = createBindFirstApp(express, {
    getPhase: () => 'queue-init',
    getReady: () => ready,
    getStartupSnapshot: () => lifecycle.snapshot(),
  });
  const server = await new Promise((resolve, reject) => {
    const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
    candidate.on('error', reject);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/health`;

  clock.t = 4_000;
  const booting = await (await fetch(url)).json();
  assert.equal(booting.status, 'booting');
  assert.equal(booting.ready, false);
  assert.equal(booting.startup.outstandingPhase, PHASE_ESSENTIAL_READINESS);
  assert.equal(isServerStartupHealth(booting), true, 'a 200 here must not be promoted to readiness');

  clock.t = 25_000;
  const stalled = await (await fetch(url)).json();
  assert.equal(stalled.status, 'startup-stalled');
  assert.equal(isServerStartupHealth(stalled), true);
});

test('the supervisor still treats the legacy starting status as startup', () => {
  assert.equal(isServerStartupHealth({ ok: true, status: 'starting' }), true);
  assert.equal(isServerStartupHealth({ ok: true, status: 'booting' }), true);
  assert.equal(isServerStartupHealth({ ok: true, status: 'startup-stalled' }), true);
  assert.equal(isServerStartupHealth({ ok: true, status: 'ok', ready: true }), false);
});

// ── Renderer presentation (headless DOM) ────────────────────────────────────

// ── Renderer presentation (headless DOM) ────────────────────────────
//
// A minimal DOM harness rather than a browser: this project skips live visual
// verification, and the renderer code under test only touches element lookup,
// text, style, class and attribute APIs. Running it for real still proves the
// label, the title and the accessibility text come from one source.

function makeElement({ id = '', className = '' } = {}) {
  const attributes = new Map();
  const element = {
    id,
    className,
    textContent: '',
    innerHTML: '',
    title: '',
    hidden: false,
    style: {},
    children: [],
    classList: {
      _set: new Set(),
      add(name) { this._set.add(name); },
      remove(name) { this._set.delete(name); },
      contains(name) { return this._set.has(name); },
    },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    removeAttribute(name) { attributes.delete(name); },
    querySelector(selector) {
      return element.children.find(child => SELECTOR(child.className) === selector) || null;
    },
  };
  return element;
}

function SELECTOR(className) {
  return '.' + className;
}

function createRendererContext() {
  const byId = new Map();
  const byClass = new Map();
  const register = element => {
    if (element.id) byId.set(element.id, element);
    if (element.className) {
      const key = SELECTOR(element.className);
      if (!byClass.has(key)) byClass.set(key, []);
      byClass.get(key).push(element);
    }
    return element;
  };
  const document = {
    getElementById: id => byId.get(id) || null,
    querySelector: selector => (byClass.get(selector) || [])[0] || null,
    querySelectorAll: selector => byClass.get(selector) || [],
    dispatchEvent: () => true,
    createElement: () => makeElement(),
  };
  const sandbox = {
    document,
    console,
    setTimeout,
    clearTimeout,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(startupStatusSource, context);
  return { context, sandbox, register };
}

function loadStatusModule() {
  const { sandbox } = createRendererContext();
  return { window: sandbox };
}

test('every startup surface shares one label, title and accessibility text', () => {
  const dom = loadStatusModule();
  const api = dom.window.OrbitServerStartupStatus;
  const startup = {
    booting: true,
    stalled: false,
    outstandingPhase: PHASE_ESSENTIAL_READINESS,
    outstandingLabel: 'Finishing essential initialization',
    elapsedMs: 14_000,
    deadlineMs: 90_000,
  };
  const booting = api.presentation('booting', { startup });
  assert.equal(booting.label, 'Server booting');
  assert.equal(booting.title, 'Server booting: Finishing essential initialization · 14s elapsed');
  assert.equal(booting.ariaLabel, booting.title);
  assert.equal(booting.dotColor, '#f59e0b');
  assert.equal(booting.pulse, true);

  const stalled = api.presentation('startup-stalled', { startup: { ...startup, stalled: true, elapsedMs: 95_000 } });
  assert.equal(stalled.label, 'Startup stalled');
  assert.match(stalled.title, /no progress past the 90s startup deadline/);
  assert.equal(stalled.dotColor, '#ef4444');

  // The legacy transport state and the lifecycle state must read identically.
  assert.equal(api.presentation('starting', { startup }).label, 'Server booting');

  const critical = api.presentation('critical', { reasons: ['stall-burst-9s'] });
  assert.equal(critical.label, 'Server critical');
  assert.equal(critical.title, 'Server critical: stall-burst-9s');
});

test('the renderer leaves booting for a generation once the server reports readiness', () => {
  const dom = loadStatusModule();
  const api = dom.window.OrbitServerStartupStatus;
  const model = api.createModel();

  api.applyHealth(model, { status: 'booting', startup: { generation: 'boot-1', booting: true, stalled: false } });
  assert.equal(api.isBooting(model), true);

  api.applyHealth(model, { status: 'ok', startup: { generation: 'boot-1', booting: false, ready: true } });
  assert.equal(api.isBooting(model), false);

  // A late/duplicated booting payload for a generation already seen ready must
  // not drag the badge back into booting.
  api.applyHealth(model, { status: 'booting', startup: { generation: 'boot-1', booting: true } });
  assert.equal(api.isBooting(model), false);

  // A restart is a new generation and gets its own startup story.
  api.applyHealth(model, { status: 'booting', startup: { generation: 'boot-2', booting: true, stalled: false } });
  assert.equal(api.isBooting(model), true);
  assert.equal(model.generation, 'boot-2');
});

test('a crashed or unreachable listener never keeps reading as booting', () => {
  const dom = loadStatusModule();
  const api = dom.window.OrbitServerStartupStatus;
  const model = api.createModel();
  api.applyHealth(model, { status: 'booting', startup: { generation: 'boot-9', booting: true } });
  assert.equal(api.resolveStatus({ model, reachable: true }), 'booting');

  api.markUnreachable(model);
  assert.equal(api.isBooting(model), false);
  assert.equal(api.resolveStatus({ model, reachable: false }), 'unreachable');
  assert.equal(api.presentation('unreachable').label, 'Server offline');
});

test('resolveStatus prefers unreachable, then startup, then the health verdict', () => {
  const dom = loadStatusModule();
  const api = dom.window.OrbitServerStartupStatus;
  const model = api.createModel();
  assert.equal(api.resolveStatus({ model, restarting: true }), 'restarting');
  assert.equal(api.resolveStatus({ model, reachable: false, healthStatus: 'ok' }), 'unreachable');
  assert.equal(api.resolveStatus({ model, freshProbe: true, healthStatus: 'critical' }), 'critical');
  assert.equal(api.resolveStatus({ model, freshProbe: false, transportStatus: 'offline' }), 'offline');
});

test('the dashboard status renderers agree with the shared vocabulary', () => {
  const vocabularyStart = dashboardSource.indexOf('// ── Shared operator-facing server status wording');
  const vocabularyEnd = dashboardSource.indexOf('// ── Servers tab ─', vocabularyStart);
  assert.ok(vocabularyStart > 0 && vocabularyEnd > vocabularyStart);
  const block = dashboardSource.slice(vocabularyStart, vocabularyEnd);

  const { context, sandbox, register } = createRendererContext();
  const dot = register(makeElement({ id: 'server-status-dot' }));
  const label = register(makeElement({ id: 'server-status-label' }));
  label.textContent = 'Checking server…';
  label.title = 'Checking server…';
  label.setAttribute('aria-label', 'Checking server…');
  register(makeElement({ id: 'server-status-buttons' }));
  const dependent = register(makeElement({ className: 'orbit-server-dependent' }));
  const placeholder = makeElement({ className: 'server-offline-msg' });
  dependent.children.push(placeholder);

  vm.runInContext([
    "var state = { serverState: 'starting' };",
    'var _localHealthState = true;',
    'var _localHealthLastSuccessAt = Date.now();',
    "var _localHealthOperatorState = 'booting';",
    'var _localHealthDegradedReasons = [];',
    'var _isRestarting = false;',
    'var _pulseTimeout = null;',
    'var _restartTimeoutId = null;',
    'var _serverStartupModel = OrbitServerStartupStatus.createModel();',
    'function _serverStartupSnapshot() { return _serverStartupModel.snapshot || null; }',
    'function _isServerBooting() { return OrbitServerStartupStatus.isBooting(_serverStartupModel); }',
    'function _hasFreshLocalHealthProbe() { return _localHealthState === true; }',
    'function _updateConnectivityDots() {}',
    'function showToast() {}',
    'function userSafeErrorMessage(error) { return String(error); }',
  ].join('\n'), context);
  vm.runInContext(block, context);

  sandbox.OrbitServerStartupStatus.applyHealth(sandbox._serverStartupModel, {
    status: 'booting',
    startup: {
      generation: 'boot-1',
      booting: true,
      stalled: false,
      outstandingPhase: 'essential-readiness',
      outstandingLabel: 'Finishing essential initialization',
      elapsedMs: 18_000,
      deadlineMs: 90_000,
    },
  });
  sandbox.renderServerStatusBar();
  sandbox.renderServerStateIndicators();

  assert.equal(label.textContent, 'Server booting');
  assert.equal(label.title, label.getAttribute('aria-label'));
  assert.match(label.title, /Finishing essential initialization/);
  assert.equal(dot.style.background, '#f59e0b');
  assert.equal(placeholder.textContent, 'Server booting');
  assert.equal(placeholder.title, placeholder.getAttribute('aria-label'));
  assert.equal(placeholder.textContent, label.textContent, 'placeholder and badge must not drift');
  assert.equal(dependent.style.display, 'flex', 'server-dependent panels stay masked while booting');

  // A 200 from a bind-first listener must not be promoted to online.
  assert.equal(sandbox.state.serverState, 'starting');

  // Essential readiness for the same generation: back to the normal vocabulary.
  sandbox.OrbitServerStartupStatus.applyHealth(sandbox._serverStartupModel, {
    status: 'critical',
    startup: { generation: 'boot-1', booting: false, ready: true },
  });
  vm.runInContext("state.serverState = 'online'; _localHealthOperatorState = 'critical'; _localHealthDegradedReasons = ['stall-burst-9s'];", context);
  sandbox.renderServerStatusBar();
  assert.equal(label.textContent, 'Server critical');
  assert.equal(label.title, 'Server critical: stall-burst-9s');
  assert.equal(label.title, label.getAttribute('aria-label'));

  // A runtime wedge after readiness reads as offline, never as booting.
  vm.runInContext('_localHealthState = false;', context);
  sandbox.renderServerStatusBar();
  assert.equal(label.textContent, 'Server offline');
});

test('the initial dashboard markup matches its own tooltip and accessibility text', () => {
  const markup = /<span id="server-status-label"[^>]*>/.exec(dashboardSource)?.[0];
  assert.ok(markup, 'the sidebar status label must exist in the initial markup');
  const aria = /aria-label="([^"]*)"/.exec(markup)?.[1];
  const title = /title="([^"]*)"/.exec(markup)?.[1];
  assert.equal(aria, title);
  assert.ok(dashboardSource.includes('<script src="modules/server-startup-status.js"></script>'));
  const scriptIndex = dashboardSource.indexOf('<script src="modules/server-startup-status.js"></script>');
  const usageIndex = dashboardSource.indexOf('// ── Shared operator-facing server status wording');
  assert.ok(scriptIndex < usageIndex, 'the vocabulary must load before the inline status renderers');
});

// ── Startup splash ──────────────────────────────────────────────────────────

test('the startup splash names the outstanding phase and bounds the stall', () => {
  const booting = getStartupScreenState({
    appReadyAt: 0,
    now: 5_000,
    serverState: 'starting',
    startup: { booting: true, stalled: false, outstandingPhase: 'essential-readiness', outstandingLabel: 'Finishing essential initialization', elapsedMs: 5_000 },
  });
  assert.equal(booting.phase, 'booting');
  assert.equal(booting.label, 'Server booting');
  assert.equal(booting.dotColor, '#f59e0b');
  assert.equal(booting.failureMessage, null);

  const stalled = getStartupScreenState({
    appReadyAt: 0,
    now: 95_000,
    serverState: 'starting',
    startup: { booting: true, stalled: true, outstandingPhase: 'essential-readiness', outstandingLabel: 'Finishing essential initialization', elapsedMs: 95_000, deadlineMs: 90_000 },
  });
  assert.equal(stalled.phase, 'stalled');
  assert.equal(stalled.label, 'Startup stalled');
  assert.equal(stalled.dotColor, '#ef4444');
  assert.match(stalled.failureMessage, /after 95s/);
});

test('the splash keeps its elapsed-time fallback when no snapshot is reported', () => {
  const grace = getStartupScreenState({ appReadyAt: 0, now: 1_000, serverState: 'starting' });
  assert.equal(grace.phase, 'grace');
  assert.equal(grace.label, 'Starting…');
  const late = getStartupScreenState({ appReadyAt: 0, now: STARTUP_GRACE_MS + 1, serverState: 'starting' });
  assert.equal(late.label, 'Still starting…');
  const online = getStartupScreenState({ appReadyAt: 0, now: 1_000, serverState: 'online', startup: { booting: true } });
  assert.equal(online.phase, 'online', 'a healthy server outranks a stale booting snapshot');
});

test('a crashed server outranks a booting snapshot on the splash', () => {
  const failed = getStartupScreenState({
    appReadyAt: 0,
    now: 4_000,
    serverState: 'crashed',
    startup: { booting: true, stalled: false, elapsedMs: 4_000 },
  });
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.label, 'Startup failed');
});

test('the desktop launch anchor is reported only for the first server generation', () => {
  const firstGeneration = createStartupLifecycle({
    generation: 'gen-1',
    launchEpochMs: 5_000,
    launchEpochSource: 'launcher',
    now: () => 25_000,
    env: { ORBIT_APP_LAUNCH_EPOCH_MS: '1000', ORBIT_SERVER_RESTART_ATTEMPT: '0' },
  });
  firstGeneration.markBootstrapListening();
  firstGeneration.markEssentialReadiness();
  const first = firstGeneration.snapshot();
  assert.equal(first.durations.launchToEssentialMs, 20_000);
  assert.equal(first.durations.appLaunchToEssentialMs, 24_000);
  assert.equal(first.restartAttempt, 0);

  const restarted = createStartupLifecycle({
    generation: 'gen-2',
    launchEpochMs: 5_000,
    launchEpochSource: 'launcher',
    now: () => 25_000,
    env: { ORBIT_APP_LAUNCH_EPOCH_MS: '1000', ORBIT_SERVER_RESTART_ATTEMPT: '2' },
  });
  restarted.markEssentialReadiness();
  const second = restarted.snapshot();
  assert.equal(second.durations.appLaunchToEssentialMs, null, 'a restart is never measured from the app launch');
  assert.equal(second.appLaunchEpochMs, null);
  assert.equal(second.restartAttempt, 2);
});

test('the first successful API response is recorded before readiness, as its own boundary', async t => {
  const clock = { t: 0 };
  const lifecycle = lifecycleAt(clock);
  clock.t = 700;
  lifecycle.markBootstrapListening();
  const app = createBindFirstApp(express, {
    getPhase: () => 'queue-init',
    getReady: () => false,
    getStartupSnapshot: () => lifecycle.snapshot(),
    onServed: ({ path }) => lifecycle.markFirstApiResponse({ source: `bind-first:${path}` }),
  });
  const server = await new Promise((resolve, reject) => {
    const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
    candidate.on('error', reject);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  clock.t = 1_100;
  await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  const snapshot = lifecycle.snapshot();
  assert.equal(snapshot.durations.launchToFirstResponseMs, 1_100);
  assert.equal(snapshot.booting, true, 'the first response is reachability, not readiness');
  assert.equal(snapshot.marks['essential-readiness'], null);
});
