import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

function extractFunction(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing ${marker}`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = brace; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${marker}`);
}

const renderFunction = dashboard.slice(
  dashboard.indexOf('function _renderSivantsConnectedMachines()'),
  dashboard.indexOf('\nfunction _renderSivantsLinuxHelperConnect(', dashboard.indexOf('function _renderSivantsConnectedMachines()')),
);
const commitFunction = dashboard.slice(
  dashboard.indexOf('async function sivantsCommitNodeLabel('),
  dashboard.indexOf('\nfunction sivantsAskRemoveNode(', dashboard.indexOf('async function sivantsCommitNodeLabel(')),
);
const mainRenameHandler = (() => {
  const marker = "ipcMain.handle('sivants:renameNode',";
  const start = main.indexOf(marker);
  assert.notEqual(start, -1);
  const asyncStart = main.indexOf('async', start);
  return extractFunction(main.slice(asyncStart), 'async');
})();

function makeHarness({ renameNode = async () => ({ ok: true }), afterRender, refreshNodes } = {}) {
  const nodes = [
    { node_id: 'legacy_shared_id', api_key_id: 'key-a', node_name: 'Alpha', subdomain: 'alpha' },
    { node_id: 'legacy_shared_id', api_key_id: 'key-b', node_name: 'Beta', subdomain: 'beta' },
  ];
  const state = {
    _sivantsAccountNodes: nodes,
    _sivantsNodeEditingId: '',
    _sivantsNodeRenamePendingId: '',
    _sivantsNodeRenameDrafts: {},
    _sivantsNodeActionErrors: {},
    _sivantsNodePendingRemoveId: '',
    _sivantsNodePrimaryPendingId: '',
    _sivantsNodesLoading: false,
    _sivantsNodesError: '',
    _sivantsProvisioningError: null,
    _sivantsLocalNodeId: '',
    _sivantsIsPrimaryNode: node => node.is_primary === true,
    _sivantsIsThisMachine: () => false,
    _sivantsNodeId: node => String(node?.node_id || ''),
    _sivantsNodeRowKey: node => node?.api_key_id ? `key:${node.api_key_id}` : String(node?.node_id || ''),
    _sivantsNodeLabel: node => node?.node_name || 'Unnamed machine',
    _sivantsNodeUrl: node => node?.subdomain || '',
    _sivantsNodeStatus: () => ({ label: 'Online', online: true, unknown: false }),
    _sivantsNodeCreatedAt: () => '2026-01-01',
    _sivantsNodeLastSeenAt: () => null,
    _sivantsRelativeTime: () => '',
    _sivantsFormatDate: () => 'Jan 1, 2026',
    _sivantsProvisioningDetail: () => '',
    _renderSivantsProvisioningBanner: () => '',
    _renderSivantsLinuxHelperConnect: () => '',
    _st2SectionLabel: label => label,
    sivantsRefreshNodes: async () => { await refreshNodes?.(state); },
    userSafeErrorMessage: error => error?.message || '',
    esc: value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'),
    // Realistic escape: ':' in row keys becomes '\:', which a raw id lookup must not use.
    CSS: { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, ch => '\\' + ch) },
    setTimeout,
    window: { orbit: { sivants: { renameNode } } },
    // Only the exact rendered id resolves, like a real DOM.
    document: { getElementById: id => (currentInput && id === currentInputId ? currentInput : null) },
    currentInput: null,
    rendered: '',
  };
  let currentInput = null;
  let currentInputId = 'sivants-node-label-input-key:key-b';
  state.sivantsPanelRender = () => {
    state.rendered = state._renderSivantsConnectedMachines();
    currentInput = afterRender?.(state, currentInput) ?? currentInput;
  };
  vm.createContext(state);
  vm.runInContext(`${renderFunction}\n${commitFunction}`, state);
  state._renderSivantsConnectedMachines = vm.runInContext('_renderSivantsConnectedMachines', state);
  state.setInput = (input, rowKey = 'key:key-b') => { currentInput = input; currentInputId = `sivants-node-label-input-${rowKey}`; };
  state.getInput = () => currentInput;
  return state;
}

test('every machine row has an accessible pencil and keeps the name clickable', () => {
  const h = makeHarness();
  h.sivantsPanelRender();
  assert.equal((h.rendered.match(/aria-label="Rename machine"/g) || []).length, 2);
  assert.match(h.rendered, /<span[^>]*><button onclick="sivantsEditNodeLabel\('key:key-a'\)"/);
  assert.match(h.rendered, /material-symbols-rounded[^>]*>edit<\/span>/);
  h._sivantsNodeEditingId = 'key:key-b';
  h.sivantsPanelRender();
  assert.match(h.rendered, /onkeydown="if\(event\.key==='Enter'\)\{event\.preventDefault\(\);sivantsCommitNodeLabel\('key:key-b'\)/);
});

test('Save uses the selected row and sends the trimmed label when node IDs are shared', async () => {
  const calls = [];
  const h = makeHarness({ renameNode: async (...args) => { calls.push(args); return { ok: true }; } });
  h._sivantsNodeEditingId = 'key:key-b';
  h.setInput({ value: '  Beta Renamed  ' });
  await h.sivantsCommitNodeLabel('key:key-b');
  assert.deepEqual(calls, [['legacy_shared_id', 'Beta Renamed']]);
  assert.equal(h._sivantsAccountNodes[0].node_name, 'Alpha');
  assert.equal(h._sivantsAccountNodes[1].node_name, 'Beta Renamed');
});

test('a failed rename renders its error only on the selected row', async () => {
  const h = makeHarness({ renameNode: async () => ({ ok: false, error: 'No Sivants API key in vault' }) });
  h._sivantsNodeEditingId = 'key:key-b';
  h.setInput({ value: 'Beta Renamed' });
  await h.sivantsCommitNodeLabel('key:key-b');
  assert.equal(h._sivantsNodeActionErrors['key:key-b'], 'No Sivants API key in vault');
  assert.match(h.rendered, /Beta Renamed[\s\S]*No Sivants API key in vault/);
  assert.doesNotMatch(h.rendered.slice(h.rendered.indexOf('Alpha'), h.rendered.indexOf('Beta')), /No Sivants API key in vault/);
});

test('success leaves edit mode and displays the name returned by the refreshed node list', async () => {
  const h = makeHarness({
    renameNode: async () => ({ ok: true, node: { node_id: 'legacy_shared_id', node_name: 'Beta Renamed' } }),
    refreshNodes: state => {
      state._sivantsAccountNodes = [
        { node_id: 'legacy_shared_id', api_key_id: 'key-a', node_name: 'Alpha', subdomain: 'alpha' },
        { node_id: 'legacy_shared_id', api_key_id: 'key-b', node_name: 'Beta Renamed', subdomain: 'beta' },
      ];
      state.sivantsPanelRender();
    },
  });
  h._sivantsNodeEditingId = 'key:key-b';
  h.setInput({ value: 'Beta Renamed' });
  await h.sivantsCommitNodeLabel('key:key-b');
  assert.equal(h._sivantsNodeEditingId, '');
  assert.match(h.rendered, /Beta Renamed/);
  assert.doesNotMatch(h.rendered, /sivants-node-label-input-key:key-b/);
});

test('a panel re-render during the pending save does not cancel the submitted rename', async () => {
  let resolveRename;
  const calls = [];
  const h = makeHarness({ renameNode: (...args) => {
    calls.push(args);
    return new Promise(resolve => { resolveRename = resolve; });
  } });
  h._sivantsNodeEditingId = 'key:key-b';
  h.setInput({ value: 'Beta Renamed' });
  const pending = h.sivantsCommitNodeLabel('key:key-b');
  h.sivantsPanelRender(); // Replaces the edit UI while IPC is pending.
  h.setInput(null);
  assert.deepEqual(calls, [['legacy_shared_id', 'Beta Renamed']]);
  resolveRename({ ok: true, node: { node_id: 'legacy_shared_id', node_name: 'Beta Renamed' } });
  await pending;
  assert.equal(h._sivantsAccountNodes[1].node_name, 'Beta Renamed');
  assert.match(h.rendered, /Beta Renamed/);
});

test('main IPC accepts the API bare-row response and returns a normalized node', async () => {
  const fetchCalls = [];
  const handler = new Function(
    '_getCurrentSivantsApiKey', 'fetch', 'SIVANTS_API', '_normalizeSivantsNode',
    'AbortSignal', '_ipcUserFacingError', `return (${mainRenameHandler});`,
  )(
    async () => 'test-key',
    async (url, options) => {
      fetchCalls.push({ url, options });
      return { ok: true, json: async () => ({ node_id: 'node-1', node_name: 'Renamed', subdomain: 'renamed' }) };
    },
    'https://sivants.test',
    node => ({ ...node, node_id: node.node_id, node_name: node.node_name }),
    { timeout: () => undefined },
    error => error.message,
  );
  const result = await handler({}, 'node-1', 'Renamed');
  assert.equal(result.ok, true);
  assert.deepEqual(result.node, { node_id: 'node-1', node_name: 'Renamed', subdomain: 'renamed' });
  assert.equal(fetchCalls[0].options.method, 'PATCH');
});
