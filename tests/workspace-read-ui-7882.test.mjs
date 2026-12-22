import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const MAC = '22222222-2222-4222-8222-222222222222';
const MAIN = '11111111-1111-4111-8111-111111111111';

function functionSource(name, next) {
  const start = dashboard.indexOf(`function ${name}(`);
  const end = dashboard.indexOf(next, start);
  assert.ok(start >= 0 && end > start, `${name} source found`);
  return dashboard.slice(start, end);
}

test('failed selected-node reads show an actionable error and late failures cannot replace another node', () => {
  const host = { innerHTML: '' };
  const mac = { nodeId: MAC, nodeLabel: 'Mac', isLocal: false, availability: 'online', generation: 0 };
  const main = { nodeId: MAIN, nodeLabel: 'Main PC', isLocal: true, availability: 'online', generation: 0 };
  let selected = mac;
  const context = vm.createContext({
    window: { OrbitSelectedWorkspace: {
      snapshot: () => selected,
      isCurrent: captured => captured.nodeId === selected.nodeId && captured.generation === selected.generation,
      nodes: () => [mac, main],
    } },
    document: {
      getElementById: id => id === 'workspace-node-selector' ? host : null,
      body: { classList: { toggle() {} } },
    },
    esc: value => String(value).replaceAll('<', '&lt;'),
    escJsAttr: value => String(value).replaceAll("'", "\\'"),
    renderSidebar() {},
    _workspaceReadFailure: null,
  });
  vm.runInContext(functionSource('_renderWorkspaceNodeSelector', '\nfunction _workspaceNodeSelect(')
    + functionSource('_workspaceSetReadFailure', '\nasync function _retrySelectedWorkspaceReads('), context);
  context._workspaceSetReadFailure(mac, 'projects', {
    status: 502, data: { message: 'Relay rejected workspace tool' },
  });
  assert.match(host.innerHTML, /role="alert"/);
  assert.match(host.innerHTML, /Could not load projects from Mac: Relay rejected workspace tool/);
  assert.match(host.innerHTML, /Retry/);
  selected = main;
  context._renderWorkspaceNodeSelector();
  assert.doesNotMatch(host.innerHTML, /Relay rejected workspace tool/);
  context._workspaceSetReadFailure(mac, 'projects', { status: 502, error: 'late failure' });
  assert.doesNotMatch(host.innerHTML, /late failure/);
  assert.equal(context._workspaceReadFailure.nodeId, MAC);
});

test('account read errors display connection failure instead of a sign-in form', () => {
  const host = { innerHTML: '' };
  const context = vm.createContext({
    document: { getElementById: id => id === 'sivants-panel-content' ? host : null },
    window: {},
    _sivantsAccount: null,
    _sivantsLoading: false,
    _sivantsAccountError: 'Controller IPC unavailable',
    updateSidebarTrialBanner() {}, updateTrialBanner() {}, updateBottomTrialIndicator() {},
    esc: value => String(value).replaceAll('<', '&lt;'),
    _renderSivantsLoginForm: () => 'Sign in with Google',
  });
  vm.runInContext(functionSource('sivantsPanelRender', '\nfunction _renderSivantsLoginForm('), context);
  context.sivantsPanelRender();
  assert.match(host.innerHTML, /Could not check this controller’s account/);
  assert.match(host.innerHTML, /Controller IPC unavailable/);
  assert.doesNotMatch(host.innerHTML, /Sign in with Google/);
  context._sivantsLoading = true;
  context._sivantsAccountError = '';
  context.sivantsPanelRender();
  assert.match(host.innerHTML, /Checking this controller’s account/);
  assert.doesNotMatch(host.innerHTML, /Sign in with Google/);
});

test('Basic and Advanced changes save the selected-node display preference', () => {
  let remote = true;
  const saved = [];
  let machineSettingsWrites = 0;
  const context = vm.createContext({
    window: { OrbitSelectedWorkspace: {
      snapshot: () => ({ isLocal: !remote }),
      saveDisplayMode: mode => { saved.push(mode); return true; },
    } },
    state: { settings: {} },
    saveSettingsDebounced: () => { machineSettingsWrites += 1; },
    applyUiMode() {}, _syncPipelineDensityWithUiMode() {}, renderAllWindows() {},
  });
  vm.runInContext(functionSource('setUiMode', '\nfunction taskbarClockTick('), context);
  context.setUiMode('advanced');
  context.setUiMode('basic');
  assert.deepEqual(saved, ['advanced', 'basic']);
  assert.equal(context.state.settings.uiMode, 'basic');
  assert.equal(machineSettingsWrites, 0);
  remote = false;
  context.setUiMode('advanced');
  assert.equal(machineSettingsWrites, 1);
});
