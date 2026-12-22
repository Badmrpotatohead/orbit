import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\b(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const paramsClose = source.indexOf(')', match.index);
  const open = source.indexOf('{', paramsClose);
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return source.slice(match.index, index);
}

test('main.js registers focus and blur along with show, hide, minimize, restore for operator visibility', () => {
  const match = mainSource.match(/for\s*\(\s*const\s+eventName\s+of\s*\[([^\]]+)\]\s*\)\s*\{\s*win\.on\(eventName,\s*_publishDashboardOperatorVisibility\);/);
  assert.ok(match, 'must bind _publishDashboardOperatorVisibility to window events');
  const events = match[1].split(',').map((s) => s.trim().replace(/['"]/g, ''));
  assert.deepEqual(events, ['show', 'hide', 'minimize', 'restore', 'focus', 'blur']);
});

test('simulated blur then focus publishes operator visibility and triggers immediate pipeline refresh', () => {
  // Simulate main process window and publisher
  const windowEmitter = new EventEmitter();
  let isWinVisible = true;
  let isWinMinimized = false;
  const webContentsEvents = [];

  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => isWinVisible,
    isMinimized: () => isWinMinimized,
    webContents: {
      isDestroyed: () => false,
      send: (channel, ...args) => webContentsEvents.push({ channel, args }),
    },
    on: (evt, handler) => windowEmitter.on(evt, handler),
  };

  function _dashboardOperatorVisible() {
    try {
      return Boolean(fakeWin && !fakeWin.isDestroyed() && fakeWin.isVisible() && !fakeWin.isMinimized());
    } catch {
      return false;
    }
  }

  function _publishDashboardOperatorVisibility() {
    if (!fakeWin || fakeWin.isDestroyed() || fakeWin.webContents?.isDestroyed?.()) return;
    fakeWin.webContents.send('window:operator-visibility-changed', _dashboardOperatorVisible());
  }

  for (const eventName of ['show', 'hide', 'minimize', 'restore', 'focus', 'blur']) {
    fakeWin.on(eventName, _publishDashboardOperatorVisibility);
  }

  // Simulate renderer context with dashboard.html functions
  const context = {
    document: { hidden: false },
    window: {},
    _rpPipelineSurfaceIsActive: () => true,
    _rpPipelineData: [],
    _rightPanels: ['pipeline'],
    rpPipelineRender: () => {},
    restoreQueueLedgerState: () => {},
    stopQueueLedgerPolling: () => {},
    _rpPipelineDesiredIntervalMs: () => 5000,
    POLL_OFFSET_RP_PIPELINE: 250,
    _rpPipelineStartTimer: null,
    _rpPipelineTimer: null,
    _rpPipelineTimerMs: 0,
    reconcileCliTabsWithLiveSessions: () => {},
    refreshes: [],
    setTimeout: (fn) => setTimeout(fn, 10000),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn) => setInterval(fn, 10000),
    clearInterval: (id) => clearInterval(id),
  };

  context._rpOperatorCanSeeWindow = () => {
    const visibility = context.window.orbit?.operatorVisibility;
    return typeof visibility?.isVisible === 'function'
      ? visibility.isVisible()
      : !context.document.hidden;
  };

  context.rpPipelineRefresh = (opts) => {
    context.refreshes.push(opts || 'immediate');
  };

  // Wire preload bridge
  let currentVisibility = true;
  const visibilityListeners = new Set();
  context.window.orbit = {
    operatorVisibility: {
      isVisible: () => currentVisibility,
      subscribe: (cb) => {
        visibilityListeners.add(cb);
        cb(currentVisibility);
        return () => visibilityListeners.delete(cb);
      },
    },
  };

  vm.runInNewContext(`
    ${extractFunction(dashboardSource, 'stopRpPipelinePolling')}
    ${extractFunction(dashboardSource, 'startRpPipelinePolling')}
    ${dashboardSource.slice(dashboardSource.indexOf('window.orbit?.operatorVisibility?.subscribe?.('), dashboardSource.indexOf('window.addEventListener(\'hashchange\''))}
  `, context);

  // Initial state: 1 immediate refresh triggered upon initial subscribe
  assert.equal(context.refreshes.length, 1);
  context.refreshes.length = 0;
  webContentsEvents.length = 0;

  // 1. Simulate blur (app switch away, but window still visible and not minimized)
  windowEmitter.emit('blur');
  assert.equal(webContentsEvents.length, 1);
  assert.equal(webContentsEvents[0].channel, 'window:operator-visibility-changed');
  assert.equal(webContentsEvents[0].args[0], true); // main reports visible=true

  // 2. Simulate return to Orbit window via focus
  webContentsEvents.length = 0;
  windowEmitter.emit('focus');

  assert.equal(webContentsEvents.length, 1);
  assert.equal(webContentsEvents[0].channel, 'window:operator-visibility-changed');
  assert.equal(webContentsEvents[0].args[0], true);

  // Deliver the IPC to renderer preload listener
  currentVisibility = true;
  for (const cb of visibilityListeners) cb(true);

  // Exactly one immediate pipeline refresh occurred on focus return
  assert.equal(context.refreshes.length, 1);
  assert.equal(context.refreshes[0], 'immediate');

  context.stopRpPipelinePolling();
});

test('hide/restore cycle behaves consistently without duplicate refresh', () => {
  const context = {
    document: { hidden: false },
    window: {},
    _rpPipelineSurfaceIsActive: () => true,
    _rpPipelineData: [],
    _rightPanels: ['pipeline'],
    rpPipelineRender: () => {},
    restoreQueueLedgerState: () => {},
    stopQueueLedgerPolling: () => {},
    _rpPipelineDesiredIntervalMs: () => 5000,
    POLL_OFFSET_RP_PIPELINE: 250,
    _rpPipelineStartTimer: null,
    _rpPipelineTimer: null,
    _rpPipelineTimerMs: 0,
    refreshes: [],
    setTimeout: (fn) => setTimeout(fn, 10000),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn) => setInterval(fn, 10000),
    clearInterval: (id) => clearInterval(id),
  };

  let currentVisibility = true;
  const visibilityListeners = new Set();
  context.window.orbit = {
    operatorVisibility: {
      isVisible: () => currentVisibility,
      subscribe: (cb) => {
        visibilityListeners.add(cb);
        cb(currentVisibility);
        return () => visibilityListeners.delete(cb);
      },
    },
  };

  context._rpOperatorCanSeeWindow = () => {
    const visibility = context.window.orbit?.operatorVisibility;
    return typeof visibility?.isVisible === 'function'
      ? visibility.isVisible()
      : !context.document.hidden;
  };

  context.rpPipelineRefresh = (opts) => {
    context.refreshes.push(opts || 'immediate');
  };

  vm.runInNewContext(`
    ${extractFunction(dashboardSource, 'stopRpPipelinePolling')}
    ${extractFunction(dashboardSource, 'startRpPipelinePolling')}
    ${dashboardSource.slice(dashboardSource.indexOf('window.orbit?.operatorVisibility?.subscribe?.('), dashboardSource.indexOf('window.addEventListener(\'hashchange\''))}
  `, context);

  // Clear initial subscribe refresh
  context.refreshes.length = 0;

  // Window hidden
  currentVisibility = false;
  for (const cb of visibilityListeners) cb(false);
  assert.equal(context.refreshes.length, 0);
  assert.equal(context._rpPipelineTimer, null);
  assert.equal(context._rpPipelineStartTimer, null);

  // Window restored
  currentVisibility = true;
  for (const cb of visibilityListeners) cb(true);

  // Exactly one refresh on restore
  assert.deepEqual(context.refreshes, ['immediate']);

  context.stopRpPipelinePolling();
});

test('nothing polls while the window reports not visible or hidden', () => {
  let intervalCallback = null;
  const context = {
    document: { hidden: false },
    window: {},
    _rpPipelineSurfaceIsActive: () => true,
    _rpPipelineData: [],
    _rightPanels: ['pipeline'],
    rpPipelineRender: () => {},
    restoreQueueLedgerState: () => {},
    stopQueueLedgerPolling: () => {},
    _rpPipelineDesiredIntervalMs: () => 5000,
    POLL_OFFSET_RP_PIPELINE: 250,
    _rpPipelineStartTimer: null,
    _rpPipelineTimer: null,
    _rpPipelineTimerMs: 0,
    refreshes: [],
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: (fn) => { intervalCallback = fn; return 2; },
    clearInterval: () => { intervalCallback = null; },
  };

  let currentVisibility = false;
  context.window.orbit = {
    operatorVisibility: {
      isVisible: () => currentVisibility,
      subscribe: (cb) => {
        cb(currentVisibility);
        return () => {};
      },
    },
  };

  context._rpOperatorCanSeeWindow = () => {
    const visibility = context.window.orbit?.operatorVisibility;
    return typeof visibility?.isVisible === 'function'
      ? visibility.isVisible()
      : !context.document.hidden;
  };

  context.rpPipelineRefresh = (opts) => {
    context.refreshes.push(opts || 'immediate');
  };

  vm.runInNewContext(`
    ${extractFunction(dashboardSource, 'stopRpPipelinePolling')}
    ${extractFunction(dashboardSource, 'startRpPipelinePolling')}
  `, context);

  // Start polling while window is not visible
  context.startRpPipelinePolling();
  assert.equal(context.refreshes.length, 0, 'no refresh when not visible');
  assert.equal(context._rpPipelineTimer, null, 'no interval started when not visible');

  // Even if an interval was running, if operator cannot see window, interval skips refresh
  currentVisibility = true;
  context.startRpPipelinePolling();
  assert.equal(context.refreshes.length, 1); // initial immediate refresh
  assert.ok(intervalCallback !== null);

  // Now window becomes hidden/covered
  currentVisibility = false;
  intervalCallback();
  assert.equal(context.refreshes.length, 1, 'interval must not refresh while operator cannot see window');

  // #7910d — the operator visibility helper is authoritative when present. A
  // stale document.hidden (a live terminal stream temporarily opts out of
  // background throttling) must not veto a visible operator.
  currentVisibility = true;
  context.document.hidden = true;
  intervalCallback();
  assert.equal(context.refreshes.length, 2, 'the helper is authoritative over a stale document.hidden');

  // document.hidden remains the fallback when no helper is installed at all.
  delete context.window.orbit;
  intervalCallback();
  assert.equal(context.refreshes.length, 2, 'document.hidden still vetoes when the helper is absent');

  context.stopRpPipelinePolling();
});
