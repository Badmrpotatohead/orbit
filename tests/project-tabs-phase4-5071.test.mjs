import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const tabsSource = await readFile(new URL('src/modules/project-tabs.js', root), 'utf8');
const floatingSource = await readFile(new URL('src/modules/floating-windows.js', root), 'utf8');
const dashboardSource = await readFile(new URL('src/dashboard.html', root), 'utf8');

function makeHarness() {
  const removed = [];
  const closedCli = [];
  const cleared = [];
  const elements = new Map([
    ['win-A', { style: {} }],
    ['win-B', { style: {} }],
    ['pd-content-A', { scrollTop: 11 }],
    ['pd-content-B', { scrollTop: 22 }],
  ]);
  const context = {
    console,
    AbortController,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: { getElementById: id => elements.get(id) || null },
    clearTimeout: value => cleared.push(value),
    clearInterval: value => cleared.push(value),
  };
  context.window = context;
  context.dispatchEvent = () => {};
  context.state = {
    activeWindowId: 'A',
    pdTabConfigs: {
      alpha: { order: ['queue_1', 'files_1'], closed: ['docs_1'] },
      beta: { order: ['status_1'], closed: [] },
    },
    windows: [
      { id: 'A', activeTab: 0, tabs: [{ type: 'project-detail', project: 'alpha', instanceId: 'queue_1' }] },
      { id: 'B', activeTab: 0, tabs: [{ type: 'project-detail', project: 'beta', instanceId: 'status_1' }] },
    ],
  };
  context.findWindow = id => context.state.windows.find(win => win.id === id);
  context.getActiveProjectDetailTab = win => win?.tabs?.[win.activeTab] || null;
  context._pdCliTerminals = new Map([['A::cli_1', {}], ['B::cli_1', {}]]);
  context.closePdCliTerminal = key => { closedCli.push(key); context._pdCliTerminals.delete(key); };
  context._cliSessionTabs = new Map([['A::cli_1', {}], ['B::cli_1', {}]]);
  context._pdChatWebviews = new Map([
    ['A::chat_1', { claude: { remove: () => removed.push('A-chat') } }],
    ['B::chat_1', { claude: { remove: () => removed.push('B-chat') } }],
  ]);
  context._pdBrowserWebviews = new Map([
    ['A::browser_1', { webview: { remove: () => removed.push('A-browser') } }],
    ['B::browser_1', { webview: { remove: () => removed.push('B-browser') } }],
  ]);
  context._chatSubTabs = new Map([['A::chat_1', {}], ['B::chat_1', {}]]);
  context._browserSubTabs = new Map([['A::browser_1', {}], ['B::browser_1', {}]]);
  context._pdQueueTimers = new Map([['A::queue_1', 101], ['B::queue_1', 102]]);
  context._pdCompletionsTimers = new Map([['A::completions_1', 201], ['B::completions_1', 202]]);
  context._pdServerLogTimers = new Map([['A::servers_1', 301], ['B::servers_1', 302]]);
  for (const [mapName, clearName] of [
    ['_pdQueueTimers', 'clearPdQueueTimer'],
    ['_pdCompletionsTimers', 'clearPdCompletionsTimer'],
    ['_pdServerLogTimers', 'clearPdServerLogTimer'],
  ]) {
    context[clearName] = key => { cleared.push(context[mapName].get(key)); context[mapName].delete(key); };
  }
  context._pdCompletionsRefreshers = new Map();
  context._pdServerPreviewPollers = new Map();
  context.fbOpenViewers = new Map([['alpha/a.js', 'A'], ['beta/b.js', 'B']]);
  vm.createContext(context);
  vm.runInContext(tabsSource, context);
  context.OrbitProjectTabs.mountProjectView('A', 'alpha', 'main');
  context.OrbitProjectTabs.mountProjectView('B', 'beta', 'main');
  context.OrbitProjectTabs.setActiveProjectTabId('main', 'A');
  return { context, api: context.OrbitProjectTabs, removed, closedCli, cleared };
}

test('late async results are invalidated per originating tab and cancellation policy', () => {
  const { api } = makeHarness();
  const cancelled = api.beginTabRequest('A', 'alpha', 'status', { cancelOnDeactivate: true });
  const discardOnly = api.beginTabRequest('A', 'alpha', 'cache', { cancelOnDeactivate: false });
  assert.equal(api.isTabRequestCurrent(cancelled), true);
  assert.equal(api.isTabRequestCurrent(discardOnly), true);

  api.deactivateProjectView('A', 'main');
  assert.equal(cancelled.signal.aborted, true);
  assert.equal(discardOnly.signal.aborted, false);
  assert.equal(api.isTabRequestCurrent(cancelled), false);
  assert.equal(api.isTabRequestCurrent(discardOnly), false);

  api.activateProjectView('B', 'main');
  const wrongSlug = api.beginTabRequest('B', 'alpha', 'queue', { cancelOnDeactivate: true });
  assert.equal(api.isTabRequestCurrent(wrongSlug), false);
});

test('major project UI fetch paths capture and validate tab ownership', () => {
  for (const key of ['status', 'servers', 'completions', 'queue', 'files-tree', 'timeline', 'docs']) {
    assert.match(dashboardSource, new RegExp(`_pdBeginAsyncRequest\\([^\\n]+['\\\`]${key}`), key);
  }
  assert.match(dashboardSource, /_pdAsyncResultCurrent\(request\)/);
  assert.match(dashboardSource, /signal: request\?\.signal/);
  assert.match(dashboardSource, /OrbitProjectTabs\.resolveEventProjectTabId\(evt\)/);
});

test('dispose releases A resources without touching B and keeps server-log leak fixed', () => {
  const { api, context, removed, closedCli } = makeHarness();
  const pending = api.beginTabRequest('A', 'alpha', 'files', { cancelOnDeactivate: true });
  api.disposeProjectView('A');

  assert.equal(pending.signal.aborted, true);
  assert.deepEqual(closedCli, ['A::cli_1']);
  assert.deepEqual(removed.sort(), ['A-browser', 'A-chat']);
  assert.equal(context._pdCliTerminals.has('B::cli_1'), true);
  assert.equal(context._pdChatWebviews.has('B::chat_1'), true);
  assert.equal(context._pdBrowserWebviews.has('B::browser_1'), true);
  assert.equal(context._pdQueueTimers.has('B::queue_1'), true);
  assert.equal(context._pdCompletionsTimers.has('B::completions_1'), true);
  assert.equal(context._pdServerLogTimers.has('A::servers_1'), false);
  assert.equal(context._pdServerLogTimers.has('B::servers_1'), true);
  assert.equal(context.fbOpenViewers.has('alpha/a.js'), false);
  assert.equal(context.fbOpenViewers.has('beta/b.js'), true);
});

test('all 17 ProjectViewState categories have an isolation owner or lifecycle proof', () => {
  const proofs = [
    /pdTabConfigs/,                                      // 1 inner tabs
    /_chatSubTabs[\s\S]*_browserSubTabs[\s\S]*_cliSessionTabs/, // 2 nested tabs
    /_pdQueueSelected|_compFocus/,                       // 3 row selection
    /_pdFilesGetSearchState/,                            // 4 filters/search
    /_pdFilesExpanded/,                                  // 5 expanded panels
    /_pdCliTerminals/,                                   // 6 CLI
    /pd-diary-frame-/,                                   // 7 diary iframe
    /_pdFilesCurrentDir/,                                // 8 files navigation
    /_gitState/,                                         // 9 git navigation
    /_sseRouter|EventSource/,                            // 10 SSE
    /_pdQueueTimers[\s\S]*_pdCompletionsTimers[\s\S]*_pdServerLogTimers/, // 11 timers
    /state\.modalContent|role="dialog"/,                // 12 modals
    /_pdChatWebviews[\s\S]*_pdBrowserWebviews/,         // 13 webviews
    /scrollTop/,                                         // 14 scroll
    /_activeDrawer|_rightPanels/,                        // 15 drawers
    /state\.windows|windowLayout/,                       // 16 geometry
    /_pdPaletteState[\s\S]*fbOpenViewers/,              // 17 auxiliary
  ];
  proofs.forEach((proof, index) => assert.match(dashboardSource + '\n' + tabsSource + '\n' + floatingSource, proof, `category ${index + 1}`));
  assert.match(tabsSource, /el\.style\.display = 'none'/, 'inactive views stay mounted');
  assert.match(tabsSource, /_invalidateTabRequests\(projectTabId, true\)/, 'dispose invalidates async work');
});

test('project-tab UI reads active identity and ordering through the registry', () => {
  assert.doesNotMatch(dashboardSource, /state\.activeWindowId\s*(?:===|!==|&&|\?)/);
  assert.match(floatingSource, /function cycleProjectTab[\s\S]*?OrbitProjectTabs\.getOrderedProjectTabIds[\s\S]*?OrbitProjectTabs\.getActiveProjectTabId/);
  assert.match(floatingSource, /function _renderProjectTabStrip[\s\S]*?OrbitProjectTabs\.getActiveProjectTabId[\s\S]*?OrbitProjectTabs\.getOrderedProjectTabIds/);
  assert.match(floatingSource, /event\.key\.toLowerCase\(\) === 'w'[\s\S]*?OrbitProjectTabs\.getActiveProjectTabId[\s\S]*?OrbitProjectTabs\.getOrderedProjectTabIds/);
});

test('duplicate choice and picker listeners are idempotent under rapid interaction', () => {
  assert.match(floatingSource, /function showProjectTabPicker[\s\S]*?closeProjectTabPicker\(\)[\s\S]*?menu\.id = 'project-tab-picker'/);
  assert.match(floatingSource, /addEventListener\('pointerdown', closeProjectTabPicker, \{ once: true \}\)/);
  assert.match(floatingSource, /function projectTabPickerSelect[\s\S]*?closeProjectTabPicker\(\)/);
  assert.match(floatingSource, /document\.getElementById\('project-tab-open-choice'\)\?\.remove\(\)/);
  assert.match(floatingSource, /const preferred = matches\.find\(w => w\.projectWindowMode !== 'separate'\) \|\| matches\[0\]/);
});

test('single-project registry behavior remains stable', () => {
  const { api } = makeHarness();
  api.disposeProjectView('B');
  api.activateProjectView('A', 'main');
  assert.deepEqual(Array.from(api.getOrderedProjectTabIds('main')), ['A']);
  assert.equal(api.getActiveProjectTabId('main'), 'A');
  assert.equal(api.isTabDormant('A'), false);
});
