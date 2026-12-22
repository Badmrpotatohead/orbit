import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// #7682 — the machine list (GET /api/nodes) and the MCP status pill
// (/node-mcp-v2/node-mcp-status) must not run on a standing interval while
// nobody is looking at them. The panel opened by Settings → Account is the
// only surface allowed to hold a machine-list interval, and the pill is
// capped at one poll per minute while its element is mounted.

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const mcpTokens = readFileSync(new URL('../src/modules/mcp-tokens.js', import.meta.url), 'utf8');
const electronSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
}

function loadNodesPollHelpers({ visibilityState = 'visible', loggedIn = true, isElectron = true } = {}) {
  const visibilityListeners = [];
  let intervalId = 0;
  const intervals = new Map();
  const refreshes = [];
  const document = {
    visibilityState,
    addEventListener(type, fn) {
      if (type === 'visibilitychange') visibilityListeners.push(fn);
    },
    removeEventListener(type, fn) {
      if (type !== 'visibilitychange') return;
      const index = visibilityListeners.indexOf(fn);
      if (index >= 0) visibilityListeners.splice(index, 1);
    },
  };
  const context = {
    _sivantsNodesPollTimer: null,
    _sivantsAccountPanelVisible: false,
    _sivantsAccountPanelVisibilityAttached: false,
    _sivantsAccount: { loggedIn },
    window: { orbit: { isElectron } },
    document,
    sivantsRefreshNodes: (options) => { refreshes.push(options || {}); },
    setInterval: (fn, delay) => {
      const id = ++intervalId;
      intervals.set(id, { fn, delay });
      return id;
    },
    clearInterval: (id) => { intervals.delete(id); },
  };
  const source = sliceBetween(
    dashboard,
    'function _sivantsDocumentVisible()',
    'async function sivantsCopyNodeId',
  );
  vm.runInNewContext(source, context);
  return { context, document, visibilityListeners, intervals, refreshes };
}

function loadMcpPanel({ hidden = false } = {}) {
  const visibilityListeners = [];
  let intervalId = 0;
  const intervals = new Map();
  const statusCalls = [];
  const state = { pill: { id: 'mcp-node-status-pill' } };
  const document = {
    get hidden() { return hidden; },
    set hidden(value) { hidden = !!value; },
    getElementById: (id) => (id === 'mcp-node-status-pill' ? state.pill : null),
    addEventListener(type, fn) {
      if (type === 'visibilitychange') visibilityListeners.push(fn);
    },
    removeEventListener(type, fn) {
      if (type !== 'visibilitychange') return;
      const index = visibilityListeners.indexOf(fn);
      if (index >= 0) visibilityListeners.splice(index, 1);
    },
  };
  const context = {
    console: { debug() {} },
    document,
    window: {
      orbit: {
        sivants: {
          getNodeMcpStatus: async () => {
            statusCalls.push('poll');
            return { node_mcp_reachable: true, this_node_connected: true, active_sessions: 0 };
          },
        },
      },
    },
    setInterval: (fn, delay) => {
      const id = ++intervalId;
      intervals.set(id, { fn, delay });
      return id;
    },
    clearInterval: (id) => { intervals.delete(id); },
    Promise,
  };
  vm.runInNewContext(mcpTokens, context);
  return { context, document, visibilityListeners, intervals, statusCalls, state };
}

test('machine list polls only while the Connected Machines panel and the document are visible', () => {
  const { context, document, visibilityListeners, intervals, refreshes } = loadNodesPollHelpers();

  context._sivantsStartNodesPolling();
  assert.equal(context._sivantsNodesPollTimer, null, 'the closed panel must not start a standing interval');
  assert.equal(intervals.size, 0);
  assert.equal(context._sivantsAccountPanelVisible, false);

  context._sivantsSetAccountPanelVisible(true);
  assert.ok(context._sivantsNodesPollTimer, 'opening the panel starts the 30s poll');
  assert.equal(intervals.size, 1);
  const [timer] = [...intervals.values()];
  assert.equal(timer.delay, 30000);
  timer.fn();
  assert.equal(refreshes.length, 1, 'an open panel refreshes silently on each tick');
  assert.equal(refreshes[0].silent, true);

  document.visibilityState = 'hidden';
  visibilityListeners.forEach((fn) => fn());
  assert.equal(context._sivantsNodesPollTimer, null, 'hiding the window stops the interval');
  assert.equal(intervals.size, 0);

  document.visibilityState = 'visible';
  visibilityListeners.forEach((fn) => fn());
  assert.equal(intervals.size, 1, 'becoming visible again resumes the interval');

  context._sivantsSetAccountPanelVisible(false);
  assert.equal(context._sivantsNodesPollTimer, null, 'closing the panel stops the interval');
  assert.equal(intervals.size, 0);
});

test('a machine-list tick that finds the panel closed retires the interval instead of fetching', () => {
  const { context, intervals, refreshes } = loadNodesPollHelpers();
  context._sivantsSetAccountPanelVisible(true);
  const [timer] = [...intervals.values()];

  context._sivantsAccountPanelVisible = false;
  context._sivantsNodesPollTimer = 999;
  timer.fn();

  assert.equal(context._sivantsNodesPollTimer, null);
  assert.deepEqual(refreshes, [], 'no sivants-api refresh may fire for a closed panel');
});

test('visibilityState is authoritative and document.hidden is only the fallback', () => {
  const { context, document } = loadNodesPollHelpers({ visibilityState: 'hidden' });
  assert.equal(context._sivantsDocumentVisible(), false);

  delete document.visibilityState;
  document.hidden = true;
  assert.equal(context._sivantsDocumentVisible(), false);
  document.hidden = false;
  assert.equal(context._sivantsDocumentVisible(), true);
});

test('opening Settings → Account fetches the machine list immediately', () => {
  const accountInit = sliceBetween(
    settings,
    "} else if (_settingsSubTab === 'account') {",
    "} else if (_settingsSubTab === 'intelligence') {",
  );
  assert.match(accountInit, /_sivantsSetAccountPanelVisible\(true\)/);
  assert.match(accountInit, /sivantsPanelInit\(\)/);

  const init = sliceBetween(
    dashboard,
    'async function sivantsPanelInit()',
    'function _sivantsApplyNodesResult',
  );
  assert.match(init, /window\.orbit\.sivants\.listNodes\?\.\(\)/, 'a panel open must fetch fresh nodes');

  const closeDrawer = sliceBetween(dashboard, 'function closeSidebarDrawer(name) {', 'function _closeSidebarDrawerDom(');
  assert.match(closeDrawer, /_sivantsSetAccountPanelVisible\(false\)/);
});

test('startup makes one nodes fetch and leaves ongoing refreshes to the relay push', () => {
  const startup = sliceBetween(
    dashboard,
    '// Initialize Sivants panel at startup',
    '// Pre-flight Apollo auth on startup',
  );
  assert.match(startup, /sivantsPanelInit\(\)/);
  assert.doesNotMatch(startup, /_sivantsStartNodesPolling/);
  assert.doesNotMatch(startup, /_sivantsSetAccountPanelVisible\(true\)/);

  const init = sliceBetween(
    dashboard,
    'async function sivantsPanelInit()',
    'function _sivantsApplyNodesResult',
  );
  assert.match(init, /onNodesUpdate/, 'the relay node:status push refreshes the roster');
  assert.match(init, /_sivantsRelayStatus\.nodes = nodes/);
});

test('the MCP status pill polls no faster than 60s and only while the pill is visible', async () => {
  const { context, document, visibilityListeners, intervals, statusCalls, state } = loadMcpPanel();
  await context.mcpAccountPanelInit();
  assert.equal(context._mcpAccountMounted, true);
  assert.equal(intervals.size, 1);
  assert.ok(statusCalls.length >= 1, 'opening the panel refreshes the pill immediately');

  const [timer] = [...intervals.values()];
  assert.ok(timer.delay >= 60000, `pill poll must not run faster than 60s (got ${timer.delay}ms)`);

  state.pill = null;
  timer.fn();
  assert.equal(intervals.size, 0, 'a tick with the pill gone retires the timer');

  state.pill = { id: 'mcp-node-status-pill' };
  context._mcpStartStatusPolling();
  assert.equal(intervals.size, 1);
  document.hidden = true;
  visibilityListeners.forEach((fn) => fn());
  assert.equal(intervals.size, 0, 'hiding the window stops the pill poll');

  const before = statusCalls.length;
  document.hidden = false;
  visibilityListeners.forEach((fn) => fn());
  assert.equal(intervals.size, 1, 'becoming visible again resumes the pill poll');
  assert.ok(statusCalls.length > before, 'returning to the window refreshes the pill immediately');

  context.mcpAccountPanelDispose();
  assert.equal(intervals.size, 0);
  assert.equal(visibilityListeners.length, 0);
});

test('the MCP status pill does not poll while the window is hidden', async () => {
  const { context, intervals } = loadMcpPanel({ hidden: true });
  await context.mcpAccountPanelInit();
  assert.equal(intervals.size, 0);
});

test('sivants:getNodeMcpStatus requests /node-mcp-v2/node-mcp-status', () => {
  const handler = sliceBetween(
    electronSource,
    "ipcMain.handle('sivants:getNodeMcpStatus'",
    "ipcMain.handle('sivants:listMcpTokens'",
  );
  assert.match(handler, /\$\{SIVANTS_API\}\/node-mcp-v2\/node-mcp-status/);
  assert.doesNotMatch(handler, /\$\{SIVANTS_API\}\/node-mcp-status`/);
});
