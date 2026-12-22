import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const source = await readFile(new URL('../src/modules/boards-panel.js', import.meta.url), 'utf8');
const summary = id => ({ id, title: `Board ${id}`, project: id, item_counts: {} });
const detail = id => ({ meta: summary(id), html: '<article data-board-item="item">Item</article>', ledger: { items: { item: { slug: 'item', status: 'open' } }, history: [] } });
const response = data => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => data });
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(t) {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost/' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const pending = [];
  const toasts = [];
  window.fetch = (url, options = {}) => new Promise((resolve, reject) => pending.push({ url, options, resolve: data => resolve(response(data)), reject }));
  window.showToast = (...args) => toasts.push(args);
  window.confirm = () => true;
  window.eval(source.replace('  window.boardsPanel =', '  window.testPanel = { panelState, selectBoard, refreshSelectedBoard, organizeBoardFromIndex, handleAction };\n  window.boardsPanel ='));
  const root = window.document.getElementById('root');
  window.closeRightPanel = () => root.remove();
  const take = (url, method = 'GET') => {
    const index = pending.findIndex(req => req.url === url && (req.options.method || 'GET') === method);
    assert.notEqual(index, -1, `missing ${method} ${url}`);
    return pending.splice(index, 1)[0];
  };
  const lists = (ids = ['A', 'B'], archived = ['old']) => {
    take('/boards').resolve(ids.map(summary));
    take('/boards/archive').resolve(archived.map(summary));
  };
  const action = (name, extra = {}) => window.testPanel.handleAction({ dataset: { boardsAction: name, ...extra } });
  const snapshot = () => createHash('sha256').update(JSON.stringify({ ...window.testPanel.panelState, root: undefined, dom: root.innerHTML, toasts })).digest('hex');
  window.boardsPanel.init(root);
  return { window, root, pending, toasts, take, lists, action, snapshot, ...window.testPanel };
}

for (const fails of [false, true]) {
  test(`index close/reopen ignores stale ${fails ? 'failure' : 'success'} and finally`, async t => {
    const h = harness(t);
    const oldIndex = h.take('/boards');
    const oldArchive = h.take('/boards/archive');
    await h.action('close');
    h.window.document.body.append(h.root);
    h.window.boardsPanel.init(h.root);
    const before = h.snapshot();
    if (fails) oldIndex.reject(new Error('stale index failure'));
    else oldIndex.resolve([summary('stale')]);
    oldArchive.resolve([summary('stale archive')]);
    await settle();
    assert.equal(h.snapshot(), before);
    h.lists(['fresh'], ['fresh archive']);
    await settle();
    assert.match(h.root.textContent, /Board fresh/);
    assert.doesNotMatch(h.root.textContent, /stale/);
  });

  test(`A then B selection ignores A ${fails ? 'failure' : 'success'} after B and inspector`, async t => {
    const h = harness(t); h.lists(); await settle();
    const a = h.selectBoard('A');
    const old = h.take('/boards/A');
    const b = h.selectBoard('B'); h.take('/boards/B').resolve(detail('B')); await b;
    await h.action('inspect', { slug: 'item' });
    const before = h.snapshot();
    if (fails) old.reject(new Error('stale selection failure')); else old.resolve(detail('A'));
    await a;
    assert.equal(h.snapshot(), before);
  });

  test(`refresh then newer selection ignores stale ${fails ? 'failure' : 'success'}`, async t => {
    const h = harness(t); h.lists(); await settle();
    const a = h.selectBoard('A'); h.take('/boards/A').resolve(detail('A')); await a;
    // Exercise the real mutation -> refresh -> success notification chain.
    const mutation = h.action('activate');
    h.take('/boards/acceptance', 'POST').resolve({ acceptance: 'one-use' }); await settle();
    const write = h.take('/boards/A/activate', 'POST');
    assert.equal(write.options.headers['X-Orbit-Board-Acceptance'], 'one-use');
    write.resolve({ ok: true }); await settle();
    const refresh = h.take('/boards/A');
    const oldIndex = h.take('/boards'); const oldArchive = h.take('/boards/archive');
    const b = h.selectBoard('B'); h.take('/boards/B').resolve(detail('B')); await b;
    await h.action('inspect', { slug: 'item' });
    const before = h.snapshot();
    if (fails) refresh.reject(new Error('stale refresh failure')); else refresh.resolve(detail('A'));
    oldIndex.resolve([summary('stale')]); oldArchive.resolve([summary('stale archive')]);
    await mutation;
    assert.equal(h.snapshot(), before);
  });

  test(`removed panel ignores pending index ${fails ? 'failure' : 'success'}`, async t => {
    const h = harness(t);
    const index = h.take('/boards'); const archive = h.take('/boards/archive');
    h.root.remove(); const before = h.snapshot();
    if (fails) index.reject(new Error('removed')); else index.resolve([summary('removed')]);
    archive.resolve([]); await settle();
    assert.equal(h.snapshot(), before);
  });
}

test('newer index load wins even when older lists finish last', async t => {
  const h = harness(t);
  const index = h.take('/boards'); const archive = h.take('/boards/archive');
  const newer = h.window.boardsPanel.reload(); h.lists(['new'], ['new archive']); await newer;
  const before = h.snapshot(); index.resolve([summary('old')]); archive.resolve([]); await settle();
  assert.equal(h.snapshot(), before);
});

test('selection invalidates pending index and organize requests', async t => {
  const h = harness(t);
  const index = h.take('/boards'); const archive = h.take('/boards/archive');
  const organize = h.organizeBoardFromIndex('A'); const old = h.take('/boards/A');
  const b = h.selectBoard('B'); const before = h.snapshot();
  index.resolve([]); archive.resolve([]); old.resolve(detail('A')); await organize; await settle();
  assert.equal(h.snapshot(), before);
  h.take('/boards/B').resolve(detail('B')); await b;
  assert.equal(h.panelState.board.meta.id, 'B');
});

test('host project getter changes during an index request use the current filter on commit', async t => {
  const h = harness(t);
  let project = 'A'; h.window.getActiveProjectForHighlight = () => project;
  await h.action('scope', { scope: 'project' });
  // Reload after choosing the scope, then simulate a host getter change.
  h.lists(); await settle();
  const load = h.window.boardsPanel.reload(); project = 'B'; h.lists(); await load;
  assert.match(h.root.textContent, /Board B/);
  assert.doesNotMatch(h.root.textContent, /Board A/);
});

for (const name of ['index-activate', 'index-delete', 'restore', 'save-organize', 'save-source', 'activate', 'purge']) {
  for (const fails of [false, true]) {
    test(`${name} keeps accepted writes but fences stale ${fails ? 'failure' : 'success'} after reopening`, async t => {
      const h = harness(t); h.lists(); await settle();
      if (['save-organize', 'save-source', 'activate'].includes(name)) {
        const a = h.selectBoard('A'); h.take('/boards/A').resolve(detail('A')); await a;
      }
      h.window.confirmModal = (_title, _message, _label, confirm) => confirm();
      const operation = h.action(name, { boardId: name === 'restore' || name === 'purge' ? 'old' : 'A' });
      const acceptance = h.take('/boards/acceptance', 'POST');
      // Navigate while acceptance itself is pending. The authorized write must
      // still execute with its original endpoint and one-use token.
      await h.action('close'); h.window.document.body.append(h.root); h.window.boardsPanel.init(h.root);
      h.lists(['new'], ['new archive']); await settle();
      const before = h.snapshot();
      acceptance.resolve({ acceptance: 'accepted-original-action' }); await settle();
      assert.equal(h.pending.length, 1);
      const write = h.pending.shift();
      assert.equal(write.options.headers['X-Orbit-Board-Acceptance'], 'accepted-original-action');
      assert.match(write.url, /\/boards\/(A|old)(?:\/|$)/);
      if (fails) write.reject(new Error('stale write failed')); else write.resolve({ ok: true });
      await operation; await settle();
      assert.equal(h.snapshot(), before);
      assert.equal(h.pending.length, 0, 'stale mutation must not start a reload');
    });
  }
}

test('new board creation finishes activation after close without reopening the old board', async t => {
  const h = harness(t); h.lists(); await settle();
  await h.action('new'); const creation = h.action('save-new');
  h.take('/boards/acceptance', 'POST').resolve({ acceptance: 'create' }); await settle();
  const write = h.take('/boards', 'POST');
  await h.action('close'); h.window.document.body.append(h.root); h.window.boardsPanel.init(h.root);
  h.lists(['current']); await settle(); const before = h.snapshot();
  write.resolve(detail('created')); await settle();
  h.take('/boards/acceptance', 'POST').resolve({ acceptance: 'activate' }); await settle();
  const activate = h.take('/boards/created/activate', 'POST');
  assert.equal(activate.options.headers['X-Orbit-Board-Acceptance'], 'activate');
  activate.resolve({ ok: true }); await creation;
  assert.equal(h.snapshot(), before); assert.equal(h.pending.length, 0);
});

test('purge confirmation retains the old generation when confirmed after navigation', async t => {
  const h = harness(t); h.lists(); await settle();
  let confirm;
  h.window.confirmModal = (_title, _message, _label, callback) => { confirm = callback; };
  await h.action('purge', { boardId: 'old' }); assert.equal(h.pending.length, 0);
  const reload = h.window.boardsPanel.reload(); h.lists(['new'], ['old']); await reload;
  const before = h.snapshot(); confirm();
  h.take('/boards/acceptance', 'POST').resolve({ acceptance: 'purge' }); await settle();
  h.take('/boards/old/purge', 'DELETE').resolve({ ok: true }); await settle();
  assert.equal(h.snapshot(), before);
});

test('current purge removes only the confirmed archive row and reports failure without removing it', async t => {
  const h = harness(t); h.lists(['A'], ['old', 'keep']); await settle();
  h.window.confirmModal = (_title, _message, _label, confirm) => confirm();
  for (const fails of [true, false]) {
    await h.action('purge', { boardId: 'old' });
    h.take('/boards/acceptance', 'POST').resolve({ acceptance: 'purge' }); await settle();
    const write = h.take('/boards/old/purge', 'DELETE');
    if (fails) write.reject(new Error('current purge failed')); else write.resolve({ ok: true });
    await settle();
    assert.deepEqual(Array.from(h.panelState.archivedBoards, row => row.id), fails ? ['old', 'keep'] : ['keep']);
    assert.equal(h.toasts.at(-1)[1], fails ? 'error' : 'success');
  }
});

test('closing while still connected fences results before the host removes the panel', async t => {
  const h = harness(t); h.window.closeRightPanel = () => {};
  await h.action('close'); const before = h.snapshot();
  h.lists(); await settle(); assert.equal(h.snapshot(), before);
});

test('host closeRightPanel invalidates cached work before the reopen animation frame', async t => {
  const h = harness(t);
  const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  h.window.eval("var _rightPanels = ['boards']; function renderRightPanels() {} function _invalidateTaskCaptureLoads() {}");
  h.window.eval(dashboard.slice(dashboard.indexOf('function closeRightPanel(name)'), dashboard.indexOf('function renderRightPanels()')));
  h.window.closeRightPanel('boards'); const before = h.snapshot();
  h.lists(); await settle(); assert.equal(h.snapshot(), before);
  const lifecycle = dashboard.slice(dashboard.indexOf("  if (name === 'boards') {"), dashboard.indexOf("  if (name === 'discord') {", dashboard.indexOf("  if (name === 'boards') {")));
  assert.match(lifecycle, /else\s*\{\s*window\.boardsPanel\?\.close\(\)/);
});

test('current archive failure reports once and clears busy; stale partial lists never commit', async t => {
  const h = harness(t);
  h.take('/boards').resolve([summary('partial')]);
  h.take('/boards/archive').reject(new Error('current archive failure')); await settle();
  assert.equal(h.panelState.busy, false);
  assert.equal(h.panelState.boards.length, 0);
  assert.deepEqual(h.toasts, [['current archive failure', 'error']]);
  const a = h.selectBoard('A'); h.take('/boards/A').reject(new Error('current board failure')); await a;
  assert.equal(h.panelState.view, 'index'); assert.equal(h.panelState.busy, false);
  assert.equal(h.toasts.length, 2);
});

test('returning to the same loaded board or navigating to history fences an older refresh', async t => {
  const h = harness(t); h.lists(); await settle();
  const a = h.selectBoard('A'); h.take('/boards/A').resolve(detail('A')); await a;
  for (const navigate of [() => h.selectBoard('A'), () => h.action('history')]) {
    const refresh = h.refreshSelectedBoard();
    const old = h.take('/boards/A'); const index = h.take('/boards'); const archive = h.take('/boards/archive');
    await navigate(); const before = h.snapshot();
    old.resolve(detail('outdated')); index.resolve([]); archive.resolve([]); await refresh;
    assert.equal(h.snapshot(), before);
  }
});

test('a replacement root owns its state when the old root request finishes', async t => {
  const h = harness(t); const oldIndex = h.take('/boards'); const oldArchive = h.take('/boards/archive');
  const replacement = h.window.document.createElement('div'); h.root.replaceWith(replacement);
  h.window.boardsPanel.init(replacement); h.lists(['replacement']); await settle();
  const before = replacement.innerHTML; const state = h.snapshot();
  oldIndex.resolve([summary('stale')]); oldArchive.resolve([]); await settle();
  assert.equal(replacement.innerHTML, before); assert.equal(h.snapshot(), state);
});

test('focusWindow updates an already loaded project-filtered Boards index', async t => {
  const h = harness(t);
  const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const floating = await readFile(new URL('../src/modules/floating-windows.js', import.meta.url), 'utf8');
  const registry = await readFile(new URL('../src/modules/project-tabs.js', import.meta.url), 'utf8');
  h.window.eval(registry);
  h.window.eval(`
    var state = { windows: ['A', 'B'].map(id => ({ id, activeTab: 0, tabs: [{ type: 'project-detail', project: id }] })), activeWindowId: 'A' };
    function findWindow(id) { return state.windows.find(win => win.id === id); }
    function getActiveProjectDetailTab(win) { return win.tabs[win.activeTab]; }
    function setWindowStackMode() {}
    function _leaveFullPageModeForProject() {}
    function saveChatStateForActiveTab() {}
    function loadChatStateForActiveTab() {}
    function allocateWindowZIndex() { return 1; }
  `);
  h.window.eval(dashboard.slice(dashboard.indexOf('function _activeProjectTabId()'), dashboard.indexOf('function _pdBeginAsyncRequest(')));
  h.window.eval(dashboard.slice(dashboard.indexOf('function getActiveProjectForHighlight()'), dashboard.indexOf('async function openProjectTerminalTab()')));
  h.window.eval(floating.slice(floating.indexOf('function focusWindow('), floating.indexOf('function bringWindowToFront(')));
  h.window.OrbitProjectTabs.registerProjectTab('A', 'A');
  h.window.OrbitProjectTabs.registerProjectTab('B', 'B');
  h.window.focusWindow('A'); h.lists(); await settle();
  await h.action('scope', { scope: 'project' }); assert.match(h.root.textContent, /Board A/);
  h.window.focusWindow('B');
  assert.equal(h.window.getActiveProjectForHighlight(), 'B');
  assert.match(h.root.textContent, /Board B/);
  assert.doesNotMatch(h.root.textContent, /Board A/);
  assert.equal(h.pending.length, 0, 'host focus only repaints the cached index');
  await h.action('scope', { scope: 'smart' }); h.window.focusWindow('A');
  assert.match(h.root.textContent, /Board A/); assert.doesNotMatch(h.root.textContent, /Board B/);
  await h.action('clear-filter'); const flat = h.snapshot(); h.window.focusWindow('B');
  assert.equal(h.snapshot(), flat, 'flat index remains cross-project');
  const a = h.selectBoard('A'); h.take('/boards/A').resolve(detail('A')); await a;
  await h.action('inspect', { slug: 'item' }); const selected = h.snapshot();
  h.window.focusWindow('A'); assert.equal(h.snapshot(), selected, 'host focus preserves selection and inspector');
});
