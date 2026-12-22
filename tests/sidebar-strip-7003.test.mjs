import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

import { JSDOM } from 'jsdom';

const dashboardPath = new URL('../src/dashboard.html', import.meta.url);

async function dashboardSource() {
  return readFile(dashboardPath, 'utf8');
}

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `could not isolate ${startMarker}`);
  return source.slice(start, end);
}

test('checkout-behind state leaves version uncolored without hash text', async () => {
  const source = await dashboardSource();
  const dom = new JSDOM('<span id="sidebar-version">v2.7003</span>');
  const context = vm.createContext({
    document: dom.window.document,
    _localNodeSyncStatus: {
      state: 'pulled_not_restarted',
      currentHeadShort: '0123456789abcdef',
      processHeadShort: 'fedcba9876543210',
      canonicalBranch: 'master',
      behind: 2,
    },
  });
  const helper = sourceBetween(source, 'function _sidebarCheckoutIndicatorView', 'function _nodeSyncStatusView');
  vm.runInContext(`${helper}\nglobalThis.render = _renderSidebarCheckoutIndicator;`, context);
  context.render();

  const version = dom.window.document.getElementById('sidebar-version');
  assert.equal(version.textContent, 'v2.7003');
  assert.equal(version.dataset.checkoutState, 'pulled_not_restarted');
  assert.equal(version.style.color, '');
  assert.match(version.title, /^A newer build is integrated - restart Orbit to load it\./);
  assert.match(version.title, /Checkout 0123456789abcdef; running process fedcba9876543210; canonical branch master; 2 commits behind master\./);
  assert.equal(dom.window.document.getElementById('sidebar-version-badge'), null);
  assert.equal(dom.window.document.getElementById('sidebar-checkout-indicator'), null);
  assert.doesNotMatch(dom.window.document.body.textContent, /RESTART TO LOAD|[0-9a-f]{8}/i);
});

test('sidebar health map uses consistent operator wording while preserving severity colors and reasons', async () => {
  const source = await dashboardSource();
  const dom = new JSDOM('<div id="server-status-dot"></div><span id="server-status-label"></span><div id="server-status-buttons"></div>');
  const context = vm.createContext({
    document: dom.window.document,
    window: {},
    state: { serverState: 'online' },
    _localHealthState: true,
    _localHealthOperatorState: 'ok',
    _localHealthDegradedReasons: [],
    _isRestarting: false,
    _restartTimeoutId: null,
    _pulseTimeout: null,
    _effectiveRendererServerState: () => 'online',
    _hasFreshLocalHealthProbe: () => true,
    _updateConnectivityDots() {},
    clearTimeout() {},
    setTimeout() { return 1; },
    showToast() {},
  });
  const presentation = sourceBetween(source, 'const _SERVER_STATUS_PRESENTATION_LABELS', '// ── Server state indicators');
  const renderer = sourceBetween(source, 'function renderServerStatusBar()', '// ── Servers tab');
  vm.runInContext(`${presentation}\n${renderer}\nglobalThis.render = renderServerStatusBar;`, context);

  const label = dom.window.document.getElementById('server-status-label');
  const dot = dom.window.document.getElementById('server-status-dot');
  for (const [status, expectedText, expectedColor, reasons] of [
    ['ok', 'Server online', 'rgb(34, 197, 94)', []],
    ['working', 'Server online', 'rgb(56, 189, 248)', []],
    ['busy', 'Server online', 'rgb(56, 189, 248)', []],
    ['degraded', 'Server online', 'rgb(245, 158, 11)', ['memory-pressure']],
    ['slow', 'Server slow', 'rgb(245, 158, 11)', ['p95-response-2400ms']],
    ['critical', 'Server critical', 'rgb(239, 68, 68)', ['queue-runner-hung-200s']],
  ]) {
    context._localHealthOperatorState = status;
    context._localHealthDegradedReasons = reasons;
    context.render();
    assert.equal(label.textContent, expectedText);
    assert.equal(dot.style.background, expectedColor);
    assert.equal(label.title, reasons.length ? `${expectedText}: ${reasons.join(', ')}` : expectedText);
    assert.equal(label.getAttribute('aria-label'), label.title);
  }
  context.state.serverState = 'offline';
  context._localHealthOperatorState = null;
  context._effectiveRendererServerState = () => 'offline';
  context.render();
  assert.equal(label.textContent, 'Server offline');
  assert.equal(dot.style.background, 'rgb(239, 68, 68)');
  assert.equal(label.title, 'Server offline');
});

test('initial and fallback server-status surfaces never present unstarted or critical state with contradictory copy', async () => {
  const source = await dashboardSource();
  const initialMarkup = source.match(/<span id="server-status-label"[\s\S]*?<\/span>/)?.[0];
  assert.ok(initialMarkup, 'initial server status label markup should exist');
  const initial = new JSDOM(initialMarkup).window.document.getElementById('server-status-label');
  assert.equal(initial.textContent, 'Checking server…');
  assert.equal(initial.getAttribute('aria-label'), 'Checking server…');
  assert.equal(initial.title, 'Checking server…');

  const dom = new JSDOM('<div class="orbit-server-dependent"><span class="server-offline-msg"></span></div>');
  const context = vm.createContext({
    document: dom.window.document,
    window: {},
    state: { serverState: 'critical' },
    _localHealthDegradedReasons: ['stall-burst-8s'],
    _effectiveRendererServerState: () => 'critical',
  });
  const presentation = sourceBetween(source, 'const _SERVER_STATUS_PRESENTATION_LABELS', '// ── Server state indicators');
  const indicators = sourceBetween(source, 'function renderServerStateIndicators()', '// ── Server status bar');
  vm.runInContext(`${presentation}\n${indicators}\nglobalThis.render = renderServerStateIndicators;`, context);
  context.render();
  const fallback = dom.window.document.querySelector('.server-offline-msg');
  assert.equal(fallback.textContent, 'Server critical');
  assert.equal(fallback.getAttribute('aria-label'), 'Server critical: stall-burst-8s');
  assert.equal(fallback.title, 'Server critical: stall-burst-8s');
});

test('shipped server-status UI has no obsolete operator labels', async () => {
  const [dashboard, settingsSidebar, serverDownState] = await Promise.all([
    dashboardSource(),
    readFile(new URL('../src/modules/settings-sidebar.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/server-down-state.js', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(`${dashboard}\n${settingsSidebar}\n${serverDownState}`, /Server (?:degraded|working|busy)/);
});

test('sidebar shows the package release version while the server retains its internal build', async () => {
  const [source, versionSource, runtimeSource, serverSource] = await Promise.all([
    dashboardSource(),
    readFile(new URL('../src/version-availability.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/orbit-runtime-version.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/server.js', import.meta.url), 'utf8'),
  ]);
  assert.match(versionSource, /return Number\.isSafeInteger\(number\) && number > 0 \? `2\.\$\{number\}` : null;/);
  assert.match(runtimeSource, /\^\(\\d\+\)\\\.\(\\d\+\)\(\?:\\\.\(\\d\+\)\)\?\$/);
  assert.match(serverSource, /const running = _startupVersion/);
  assert.match(serverSource, /releaseVersion: pkg.version/);
  assert.match(source, /_verEl.textContent = state.releaseVersion/);
  assert.match(source, /_verEl.dataset.internalBuild = _running/);
});
