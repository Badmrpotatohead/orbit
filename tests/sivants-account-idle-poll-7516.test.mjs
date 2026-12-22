import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const sidebar = readFileSync(new URL('../src/modules/settings-sidebar.js', import.meta.url), 'utf8');
const mcpTokens = readFileSync(new URL('../src/modules/mcp-tokens.js', import.meta.url), 'utf8');
const electronSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
}

function listNodesHandler() {
  return sliceBetween(
    electronSource,
    "ipcMain.handle('sivants:listNodes'",
    "ipcMain.handle('sivants:setPrimaryNode'",
  );
}

function getNodeMcpStatusHandler() {
  return sliceBetween(
    electronSource,
    "ipcMain.handle('sivants:getNodeMcpStatus'",
    "ipcMain.handle('sivants:listMcpTokens'",
  );
}

function authHeaderFor(scope, endpoint) {
  const at = scope.indexOf(`\${SIVANTS_API}${endpoint}\``);
  assert.ok(at > -1, `expected a request to ${endpoint}`);
  const call = scope.slice(at);
  const end = call.indexOf('signal:');
  assert.ok(end > -1, `expected an abort signal on the ${endpoint} request`);
  return call.slice(0, end);
}

function loadNodesPollHelpers({ hidden = false, loggedIn = true, isElectron = true } = {}) {
  const visibilityListeners = [];
  let intervalId = 0;
  const intervals = new Map();
  const refreshes = [];
  const document = {
    get hidden() { return hidden; },
    set hidden(value) { hidden = !!value; },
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
    setInterval: (fn) => {
      const id = ++intervalId;
      intervals.set(id, fn);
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

test('dashboard startup does not start the nodes poll timer', () => {
  const startup = sliceBetween(
    dashboard,
    '// Initialize Sivants panel at startup',
    '// Pre-flight Apollo auth on startup',
  );
  assert.match(startup, /sivantsPanelInit\(\)/);
  assert.doesNotMatch(startup, /_sivantsStartNodesPolling/);
  assert.doesNotMatch(startup, /_sivantsSetAccountPanelVisible\(true\)/);

  const { context } = loadNodesPollHelpers();
  context._sivantsStartNodesPolling();
  assert.equal(context._sivantsNodesPollTimer, null);
  assert.equal(context._sivantsAccountPanelVisible, false);
});

test('opening Settings → Account starts the nodes poll, and leaving, closing, or hiding stops it', () => {
  const accountInit = sliceBetween(settings, "} else if (_settingsSubTab === 'account') {", "} else if (_settingsSubTab === 'intelligence') {");
  assert.match(accountInit, /_sivantsSetAccountPanelVisible\(true\)/);
  assert.match(accountInit, /sivantsPanelInit\(\)/);

  const leaveAccount = sliceBetween(settings, 'function _settingsSetSubTab(id) {', '// Stop the MCP log poll');
  assert.match(leaveAccount, /_sivantsSetAccountPanelVisible\(false\)/);

  const flipOut = sliceBetween(sidebar, 'function flipOut() {', 'const panel = document.getElementById');
  assert.match(flipOut, /_sivantsSetAccountPanelVisible\(false\)/);

  const closeDrawer = sliceBetween(dashboard, 'function closeSidebarDrawer(name) {', "if (name === 'vault'");
  assert.match(closeDrawer, /_sivantsSetAccountPanelVisible\(false\)/);

  const { context, document, visibilityListeners } = loadNodesPollHelpers();
  context._sivantsSetAccountPanelVisible(true);
  assert.equal(context._sivantsAccountPanelVisible, true);
  assert.ok(context._sivantsNodesPollTimer, 'opening Account must start the 30s poll');

  context._sivantsSetAccountPanelVisible(false);
  assert.equal(context._sivantsNodesPollTimer, null);

  context._sivantsSetAccountPanelVisible(true);
  assert.ok(context._sivantsNodesPollTimer, 'returning to Account must resume the poll');
  document.hidden = true;
  assert.equal(visibilityListeners.length, 1);
  visibilityListeners[0]();
  assert.equal(context._sivantsNodesPollTimer, null);

  document.hidden = false;
  visibilityListeners[0]();
  assert.ok(context._sivantsNodesPollTimer, 'becoming visible again must resume the poll');
});

test('sivants:listNodes sends the API key, not the JWT, to /nodes', () => {
  const handler = listNodesHandler();
  assert.match(authHeaderFor(handler, '/api/nodes'), /Bearer \$\{apiKey\}/);
  assert.match(authHeaderFor(handler, '/nodes'), /Bearer \$\{apiKey\}/);
  assert.doesNotMatch(authHeaderFor(handler, '/nodes'), /Bearer \$\{jwt\}/);
  assert.doesNotMatch(handler, /_getSivantsVaultKey\('sivants-jwt'\)/);
});

test('sivants:getNodeMcpStatus requests /node-mcp-v2/node-mcp-status', () => {
  const handler = getNodeMcpStatusHandler();
  assert.match(handler, /\$\{SIVANTS_API\}\/node-mcp-v2\/node-mcp-status/);
  assert.doesNotMatch(handler, /\$\{SIVANTS_API\}\/node-mcp-status`/);
});

test('MCP status pill poll stops while the window is hidden and resumes when visible', async () => {
  let hidden = false;
  const visibilityListeners = [];
  let intervalId = 0;
  const intervals = new Map();
  const statusCalls = [];
  const document = {
    get hidden() { return hidden; },
    set hidden(value) { hidden = !!value; },
    getElementById: (id) => (id === 'mcp-node-status-pill' ? { id } : null),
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
    setInterval: (fn) => {
      const id = ++intervalId;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id) => { intervals.delete(id); },
    Promise,
  };
  vm.runInNewContext(mcpTokens, context);
  await context.mcpAccountPanelInit();
  assert.equal(context._mcpAccountMounted, true);
  assert.equal(intervals.size, 1);
  assert.ok(statusCalls.length >= 1);

  document.hidden = true;
  visibilityListeners.forEach((fn) => fn());
  assert.equal(intervals.size, 0);

  document.hidden = false;
  visibilityListeners.forEach((fn) => fn());
  assert.equal(intervals.size, 1);

  context.mcpAccountPanelDispose();
  assert.equal(context._mcpAccountMounted, false);
  assert.equal(intervals.size, 0);
  assert.equal(visibilityListeners.length, 0);
});

test('Connected Machines refresh, primary, rename, and remove actions remain wired', () => {
  const machines = sliceBetween(dashboard, 'async function sivantsRefreshNodes(options = {}) {', 'function _sivantsApplyHelperResult');
  assert.match(machines, /async function sivantsSetPrimaryNode/);
  assert.match(dashboard, /onclick="sivantsRefreshNodes\(\)"/);
  assert.match(dashboard, /onclick="sivantsSetPrimaryNode\(/);
  assert.match(dashboard, /sivantsRenameNode|sivantsConfirmRename|_sivantsNodeRename/);
  assert.match(dashboard, /sivantsRemoveNode|sivantsConfirmRemove|_sivantsNodePendingRemoveId/);
});
