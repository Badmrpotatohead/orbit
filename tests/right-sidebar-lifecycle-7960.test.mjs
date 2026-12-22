import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const floating = readFileSync(new URL('../src/modules/floating-windows.js', import.meta.url), 'utf8');
const registry = readFileSync(new URL('../src/modules/project-tabs.js', import.meta.url), 'utf8');
function region(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const locks = region(dashboard, 'function locksPanelProjectSlug()', "if (document.readyState === 'loading')")
  + region(dashboard, 'async function _refreshLocksPanel()', '// SANDBOX SESSIONS — HTML helper');
const files = region(dashboard, "var _gfbCurrentPath = ''", '// ── Files tab (project-detail inner tab)');
const plugins = region(dashboard, 'function _pluginTrayUnmountIframe()', '// #2157 — the Discord plugin panel');
const lifecycle = region(dashboard, 'function _invalidateTaskCaptureLoads(name)', 'function renderRightPanels()');
const hiddenClose = region(dashboard, 'function _redirectHiddenUiModeSurfaces()', 'function _titlebarDevToolsButtonHtml()');
const escapeHtml = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const settle = async () => { for (let n = 0; n < 5; n++) await new Promise(setImmediate); };

function host(t, surface) {
  const dom = new JSDOM('<body><span id="rp-locks-badge"></span><button id="rp-btn-locks"></button></body>');
  const document = dom.window.document;
  const root = document.createElement('section');
  root.innerHTML = surface === 'locks' ? '<div id="rp-locks-panel"></div>'
    : surface === 'filebrowser' ? '<input id="gfb-path-input"><div id="gfb-breadcrumbs"></div><div id="gfb-tree"></div><div id="gfb-viewer"></div>'
    : '<div id="plugin-tray-strip"></div><div id="plugin-tray-main"></div><span id="rp-plugins-count"></span>';
  document.body.append(root);
  const pending = [], frames = [], toasts = [], warnings = [], disposed = { window: 0, panel: 0 };
  let intervals = 0;
  const context = vm.createContext({
    document, MutationObserver: dom.window.MutationObserver, AbortController, URL,
    console: { ...console, warn: (...args) => warnings.push(args) },
    state: { activeWindowId: 'A', activeProject: { slug: 'A' }, statuses: [], settings: {}, windows: ['A', 'B'].map(id => ({ id, activeTab: 0, tabs: [{ type: 'project-detail', project: id }] })) },
    esc: escapeHtml, escHtml: escapeHtml, userSafeErrorMessage: error => error.message,
    showToast: (...args) => toasts.push(args),
    setInterval: () => ++intervals, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    requestAnimationFrame: callback => { frames.push(callback); return 1; },
    fetch: (url, options = {}) => new Promise((resolve, reject) => pending.push({ url: String(url), options, reject, resolve: (data, ok = true) => resolve({ ok, status: ok ? 200 : 500, json: async () => data }), response: resolve })),
    OrbitPluginBridge: { registerPanel() {}, unregisterByWindow: () => disposed.window++, unregisterPanel: () => disposed.panel++ },
    _pluginPrefGet: async () => null, _pluginPrefSet: async () => {}, _pluginIconHtml: () => '',
    _pluginApplySavedPanelWidth: async () => {}, discordPanel: { init() {} },
    _workspaceRemotePreviewLabel: () => '', _workspaceNativeViewRefusal: () => false,
    getFileIcon: () => '', formatFileSize: n => String(n), renderMarkdown: escapeHtml,
    getActiveProject: () => context.state.activeWindowId,
    findWindow: id => context.state.windows.find(win => win.id === id),
    getActiveProjectDetailTab: win => win.tabs[win.activeTab],
    _leaveFullPageModeForProject() {}, setWindowStackMode() {}, saveChatStateForActiveTab() {}, loadChatStateForActiveTab() {}, allocateWindowZIndex: () => 1,
    windowRenderZIndex: n => n,
    _pipelineOpenAllowedNow: () => true, _notePipelineOpened() {}, startRpPipelinePolling() {},
    renderRightPanels: () => { if (context._rightPanels.includes(surface)) document.body.append(root); else root.remove(); },
  });
  context.window = context; context.globalThis = context;
  vm.runInContext(`var _rightPanels = ['${surface}']; var _rpPanelCache = { '${surface}': {} }; var _activeDrawer = ''; var _pluginTray = { open: true, panels: [], activeId: null };`, context);
  vm.runInContext(registry, context);
  vm.runInContext(region(floating, 'function focusWindow(', 'function bringWindowToFront('), context);
  vm.runInContext(locks + files + plugins + lifecycle + hiddenClose, context);
  t.after(() => dom.window.close());
  function take(fragment) {
    const index = pending.findIndex(request => request.url.includes(fragment));
    assert.ok(index >= 0, `missing request ${fragment}; pending: ${pending.map(r => r.url)}`);
    return pending.splice(index, 1)[0];
  }
  async function flush() { while (frames.length) frames.shift()(); await settle(); }
  const close = path => path === 'toggle' ? context.toggleRightPanel(surface) : path === 'hidden' ? context._redirectHiddenUiModeSurfaces() : context.closeRightPanel(surface);
  return { context, document, dom, root, take, pending, flush, close, toasts, warnings, disposed, intervals: () => intervals };
}

for (const outcome of ['success', 'empty', 'error', 'abort']) {
  test(`Locks host A→B→A rejects stale ${outcome} and starts B immediately`, async t => {
    const h = host(t, 'locks'), c = h.context;
    c.renderLocksPanel(); const a = h.take('project=A');
    c.focusWindow('B'); const b = h.take('project=B'); const bc = h.take('count=1');
    b.resolve({ locks: [{ id: 'b', pattern: 'B.txt', project: 'B' }] }); bc.resolve({ total: 1 }); await settle();
    const before = h.document.getElementById('rp-locks-body').innerHTML;
    if (outcome === 'error' || outcome === 'abort') a.reject(Object.assign(new Error('stale A'), { name: outcome === 'abort' ? 'AbortError' : 'Error' }));
    else a.resolve({ locks: outcome === 'empty' ? [] : [{ pattern: 'A-late.txt' }] });
    await settle(); assert.equal(h.document.getElementById('rp-locks-body').innerHTML, before);
    assert.equal(c._locksLastProject, 'B'); assert.equal(c._locksLastCount, 1);
    c.focusWindow('A'); const aa = h.take('project=A'); const ac = h.take('count=1');
    aa.resolve({ locks: [] }); ac.resolve({ total: 0 }); await settle();
    assert.match(h.root.textContent, /No active file locks/);
    assert.equal(c._locksLastProject, 'A'); assert.equal(h.intervals(), 1);
    assert.equal(h.toasts.length, 0);
  });
}

for (const path of ['toggle', 'generic', 'hidden']) {
  test(`Locks ${path} close fences pending list/count through cached reopen`, async t => {
    const h = host(t, 'locks'), c = h.context;
    c.renderLocksPanel(); const old = h.take('project=A');
    const countPromise = c._refreshLocksCount(); const count = h.take('count=1');
    h.close(path); old.resolve({ locks: [{ pattern: 'stale' }] }); count.resolve({ total: 9 }); await countPromise;
    assert.equal(c._locksLastCount, undefined);
    c.toggleRightPanel('locks'); await h.flush(); c.renderLocksPanel();
    const fresh = h.take('project=A'); fresh.resolve({ locks: [] }); await settle();
    assert.match(h.root.textContent, /No active file locks/);
  });
  test(`Plugins ${path} close unregisters ownership exactly once and fences late iframe load`, async t => {
    const h = host(t, 'discord'), c = h.context;
    c._pluginTray.panels = [{ id: 'custom', url: '/fake-panel', tooltip: 'Fake' }];
    await c._pluginTraySelectPlugin('custom');
    const iframe = c._pluginTray.iframe;
    c.focusWindow('B'); c.focusWindow('A'); assert.equal(c._pluginTray.activeId, 'custom');
    h.close(path); assert.equal(c._pluginTray.open, false); assert.equal(iframe.isConnected, false);
    assert.deepEqual(h.disposed, { window: 1, panel: 1 });
    iframe.dispatchEvent(new h.dom.window.Event('load'));
    c.closeRightPanel('discord'); assert.deepEqual(h.disposed, { window: 1, panel: 1 });
    assert.equal(c._pluginTray.iframe, null); assert.equal(h.toasts.length, 0);
  });
  for (const outcome of ['success', 'error', 'empty']) {
    test(`Plugins pending ${outcome} cannot replace catalog after ${path} close/reopen`, async t => {
      const h = host(t, 'discord'), c = h.context;
      const first = c._pluginTrayLoadPanels('old'); const old = h.take('/api/plugins/panels');
      h.close(path); c.toggleRightPanel('discord'); await h.flush();
      const fresh = h.take('/api/plugins/panels'); fresh.resolve([{ id: 'new', url: '/fake-new' }]); await settle();
      const before = h.root.innerHTML;
      if (outcome === 'error') old.reject(new Error('stale catalog')); else old.resolve(outcome === 'empty' ? [] : [{ id: 'old', url: '/fake-old' }]);
      await first; assert.equal(h.root.innerHTML, before); assert.equal(c._pluginTray.activeId, 'new');
      assert.equal(h.toasts.length, 0);
    });
  }
  for (const outcome of ['success', 'error', 'empty', 'abort']) {
    test(`File Browser ${path} close/reopen keeps newer explicit B over old ${outcome}`, async t => {
      const h = host(t, 'filebrowser'), c = h.context;
      const first = c.gfbLoadTree('/A'); const old = h.take('path=%2FA');
      h.close(path); c.toggleRightPanel('filebrowser'); await h.flush();
      const cached = h.take('path=%2FA'); cached.resolve({ path: '/A', children: [] }); await settle();
      c.gfbNavigateTo('/B'); const b = h.take('path=%2FB'); b.resolve({ path: '/B', children: [] }); await settle();
      const before = h.root.innerHTML;
      if (outcome === 'error' || outcome === 'abort') old.reject(Object.assign(new Error('old tree'), { name: outcome === 'abort' ? 'AbortError' : 'Error' }));
      else old.resolve({ path: '/A', children: outcome === 'empty' ? [] : [{ name: 'stale.txt', type: 'file', path: '/A/stale.txt' }] });
      await first; assert.equal(h.root.innerHTML, before); assert.equal(c._gfbCurrentPath, '/B');
      c.focusWindow('B'); c.focusWindow('A'); assert.equal(c._gfbCurrentPath, '/B'); assert.equal(h.pending.length, 2, 'only ambient Locks counts are pending after host changes');
      assert.equal(h.toasts.length, 0);
    });
  }
}

test('File Browser latest file selection and navigation fence deferred content JSON and errors', async t => {
  const h = host(t, 'filebrowser'), c = h.context;
  const load = c.gfbLoadTree('/A');
  h.take('path=%2FA').resolve({ path: '/A', children: ['one', 'two'].map(name => ({ type: 'file', name: name + '.js', path: '/A/' + name + '.js' })) }); await load;
  const items = h.document.querySelectorAll('.fb-item'); items[0].click(); const first = h.take('/content');
  let jsonResolve; first.response({ ok: true, json: () => new Promise(resolve => { jsonResolve = resolve; }) }); await settle();
  items[1].click(); const second = h.take('/content'); second.resolve({ content: 'CURRENT FILE', language: 'js' }); await settle();
  jsonResolve({ content: 'STALE FILE' }); await settle(); assert.match(h.document.getElementById('gfb-viewer').textContent, /CURRENT FILE/);
  items[0].click(); const error = h.take('/content'); const next = c.gfbLoadTree('/B'); h.take('path=%2FB').resolve({ path: '/B', children: [] }); await next;
  error.reject(new Error('stale content')); await settle(); assert.match(h.document.getElementById('gfb-viewer').textContent, /Select a file/);
  assert.equal(c._gfbSelectedPath, null); assert.equal(h.toasts.length, 0);
});

test('File Browser home lookup, expansions and detached mounts cannot overwrite newer work', async t => {
  const h = host(t, 'filebrowser'), c = h.context;
  const home = c.gfbInit(); const oldHome = h.take('/homedir');
  const a = c.gfbLoadTree('/A'); h.take('path=%2FA').resolve({ path: '/A', children: [{ type: 'directory', name: 'dir', path: '/A/dir' }] }); await a;
  oldHome.resolve({ homedir: '/obsolete' }); await home; assert.equal(c._gfbCurrentPath, '/A');
  const item = h.document.querySelector('.fb-item'); item.click(); const oldExpansion = h.take('path=%2FA%2Fdir'); item.click(); item.click();
  const currentExpansion = h.take('path=%2FA%2Fdir'); currentExpansion.resolve({ children: [] }); await settle();
  oldExpansion.resolve({ children: [{ type: 'file', name: 'stale', path: '/A/dir/stale' }] }); await settle(); assert.doesNotMatch(h.root.textContent, /stale/);
  const pending = c.gfbLoadTree('/B'), detached = h.take('path=%2FB'); h.root.remove();
  detached.resolve({ path: '/B', children: [{ type: 'file', name: 'detached', path: '/B/detached' }] }); await pending;
  assert.doesNotMatch(h.root.textContent, /detached/);
});

test('Locks stale badge success/error/empty and finally cannot replace current B ownership', async t => {
  const h = host(t, 'locks'), c = h.context;
  c.renderLocksPanel(); h.take('project=A').resolve({ locks: [] }); await settle();
  for (const outcome of ['success', 'error', 'empty']) {
    const oldPromise = c._refreshLocksCount(), old = h.take('count=1');
    c.focusWindow('B'); const list = h.take('project=B'), count = h.take('count=1');
    const currentRequest = c._locksCountRequest;
    if (outcome === 'error') old.reject(new Error('stale count')); else old.resolve({ total: outcome === 'empty' ? 0 : 9 });
    await oldPromise; assert.equal(c._locksCountRequest, currentRequest, 'stale finally cannot release the current request');
    count.resolve({ total: 2 }); list.resolve({ locks: [{ pattern: 'B1' }, { pattern: 'B2' }] }); await settle();
    assert.equal(c._locksLastCount, 2); assert.equal(c._locksLastProject, 'B');
    assert.equal(h.warnings.length, 0);
    c.focusWindow('A'); h.take('project=A').resolve({ locks: [] }); h.take('count=1').resolve({ total: 0 }); await settle();
  }
});

for (const action of ['create', 'release']) {
  for (const outcome of ['success', 'error']) {
    test(`Locks ${action} fences stale ${outcome} notifications and follow-up loads`, async t => {
      const h = host(t, 'locks'), c = h.context;
      c.renderLocksPanel(); h.take('project=A').resolve({ locks: [{ id: 'A-lock', pattern: 'A.txt', project: 'A' }] }); await settle();
      h.document.getElementById('lock-pattern-input').value = 'A.txt';
      const acting = action === 'create' ? c.createLockFromPanel() : c.releaseLock('A-lock');
      const write = h.take(action === 'create' ? '/api/file-locks' : '/api/file-locks/A-lock');
      if (action === 'create') assert.equal(JSON.parse(write.options.body).project, 'A');
      c.focusWindow('B'); h.take('project=B').resolve({ locks: [] }); h.take('count=1').resolve({ total: 0 }); await settle();
      const paint = h.root.innerHTML, requests = h.pending.length;
      if (outcome === 'error') write.reject(new Error('old action')); else write.resolve({ ok: true });
      await acting; assert.equal(h.root.innerHTML, paint); assert.equal(h.pending.length, requests); assert.equal(h.toasts.length, 0);
    });
  }
}

test('Plugins delayed saved-selection continuation cannot resurrect a closed or newer tray', async t => {
  const h = host(t, 'discord'), c = h.context;
  let resolvePreference; c._pluginPrefGet = () => new Promise(resolve => { resolvePreference = resolve; });
  const loading = c._pluginTrayLoadPanels(); h.take('/api/plugins/panels').resolve([{ id: 'old', url: '/old' }]); await settle();
  c.closeRightPanel('discord'); c.toggleRightPanel('discord'); await h.flush();
  h.take('/api/plugins/panels').resolve([{ id: 'orbit-discord', url: '/new' }]); await settle();
  const before = h.root.innerHTML; resolvePreference('old'); await loading;
  assert.equal(h.root.innerHTML, before); assert.equal(c._pluginTray.activeId, 'orbit-discord');
});

test('File Browser late image failure cannot mutate its detached viewer', async t => {
  const h = host(t, 'filebrowser'), c = h.context;
  const load = c.gfbLoadTree('/A'); h.take('path=%2FA').resolve({ path: '/A', children: [{ name: 'one.png', type: 'file', path: '/A/one.png' }] }); await load;
  h.document.querySelector('.fb-item').click(); const image = h.document.querySelector('img'), parent = image.parentElement;
  const next = c.gfbLoadTree('/B'); h.take('path=%2FB').resolve({ path: '/B', children: [] }); await next;
  const before = parent.innerHTML; image.dispatchEvent(new h.dom.window.Event('error')); assert.equal(parent.innerHTML, before);
});

test('Locks count completion cannot write into a replacement badge mount', async t => {
  const h = host(t, 'locks'), c = h.context;
  const loading = c._refreshLocksCount(), old = h.take('count=1');
  const badge = h.document.getElementById('rp-locks-badge'); badge.replaceWith(badge.cloneNode(true));
  old.resolve({ total: 9 }); await loading;
  assert.equal(c._locksLastCount, undefined); assert.equal(h.document.getElementById('rp-locks-badge').textContent, '');
});
