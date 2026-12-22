import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
function region(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `source region: ${start}`);
  return source.slice(from, to);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const response = body => ({ ok: true, json: async () => body });
const abortError = () => Object.assign(new Error('cancelled'), { name: 'AbortError' });
const settle = async () => { await new Promise(setImmediate); };
const task = (id, extra = {}) => ({ id, text: id, createdAt: 100, done: false, ...extra });
const mobile = id => ({ id, capturedAt: '2026-01-02', tags: ['tag'], notes: id });
const desktop = id => ({ filename: id, path: id, thumbPath: `${id}-thumb`, timestamp: '2026-01-01' });
const storage = n => ({ usedMB: n, limitMB: 100, percentUsed: n, warning: n >= 80 });

function host() {
  const dom = new JSDOM('<body><button id="rp-btn-tasks"></button><button id="rp-btn-captures"></button><span id="rp-tasks-badge"></span><span id="rp-tasks-pip"></span></body>', { url: 'http://orbit.test' });
  const document = dom.window.document;
  const panels = {};
  panels.tasks = document.createElement('section');
  panels.tasks.innerHTML = '<div id="tasks-group-switch"></div><span id="tasks-count"></span><button id="tasks-clear-completed-btn"></button><div id="tasks-list"></div><select id="tasks-add-project"></select>';
  panels.captures = document.createElement('section');
  panels.captures.innerHTML = '<div id="rp-captures-grid"></div><span id="rp-captures-count"></span><div id="rp-captures-pagination"></div><span id="rp-captures-storage-badge"></span><div id="rp-captures-storage-warning"><span id="rp-captures-storage-pct"></span></div><button id="rp-captures-sort-btn"></button>';
  const queues = new Map(), calls = [], frames = [], errors = [], sse = new Map();
  function request(key) {
    calls.push(key);
    const entry = queues.get(key)?.shift();
    assert.ok(entry, `unexpected request: ${key}`);
    return entry.promise;
  }
  function defer(key) {
    const entry = deferred();
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(entry);
    return entry;
  }
  const context = vm.createContext({
    document, localStorage: dom.window.localStorage,
    console: { error: (...args) => errors.push(args), warn: (...args) => errors.push(args) },
    _rightPanels: [], _rpPanelCache: panels,
    _pipelineOpenAllowedNow: () => true,
    _notePipelineOpened() {}, startRpPipelinePolling() {},
    renderRightPanels() {
      for (const [name, panel] of Object.entries(panels)) {
        if (context._rightPanels.includes(name)) document.body.append(panel);
        else panel.remove(); // Retain the actual DOM, as the dashboard cache does.
      }
    },
    requestAnimationFrame: fn => frames.push(fn),
    setTimeout: () => 1, clearTimeout() {},
    _nodePickerFetchNodes: async () => {}, _ensureNodePickerPolling() {},
    _nodePickerState: { nodes: [] },
    state: { statuses: [{ slug: 'orbit', project: 'Orbit' }] },
    fetch: url => request(String(url)),
    orbit: { isElectron: true, screenshots: {
      list: () => request('native'),
      getThumbDataUrl: path => request(`thumb:${path}`),
      delete: name => request(`delete:${name}`),
    } },
    confirm: () => true, showToast: (...args) => errors.push(args),
    userSafeErrorMessage: err => err.message,
    esc: value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    escJsAttr: value => String(value ?? ''),
    _sseRouter: { on: (name, fn) => sse.set(name, fn) },
  });
  context.window = context;
  vm.runInContext(region('function _invalidateTaskCaptureLoads(', 'function renderRightPanels()'), context);
  vm.runInContext(region('var capturesPanel = (() => {', 'async function _ucCopyCaptureNumber('), context);
  vm.runInContext(region('var _tasksData = [];', '// ── Sidebar tab management'), context);
  vm.runInContext(region('function _redirectHiddenUiModeSurfaces()', 'function _titlebarDevToolsButtonHtml()'), context);
  vm.runInContext(region("_sseRouter.on('task-created',", '// deploy — handleDeployEvent'), context);
  const runFrames = () => { for (const fn of frames.splice(0)) fn(); };
  const open = name => { context.toggleRightPanel(name); runFrames(); };
  const get = id => document.getElementById(id);
  return { context, dom, panels, defer, calls, errors, sse, runFrames, open, get };
}
const CAPTURES = '/api/captures?limit=200&sort=desc';

async function completeCaptures(h, ids = ['new'], n = 20, shots = []) {
  const data = h.defer(CAPTURES), native = h.defer('native'), stats = h.defer('/api/captures/storage');
  const pending = h.context.capturesPanel.load();
  data.resolve(response({ captures: ids.map(mobile) }));
  native.resolve(shots);
  stats.resolve(response(storage(n)));
  await pending;
}

test('Tasks: actual list, grouping, counts, project select and unseen marker keep the newest load', async () => {
  const h = host();
  const old = h.defer('/tasks');
  h.open('tasks');
  const latest = h.defer('/tasks');
  const pending = h.context.tasksLoad();
  latest.resolve(response([task('latest'), task('done', { done: true })]));
  await pending;
  h.context.tasksSetGroupingMode('flat');
  const html = h.panels.tasks.innerHTML;
  const marker = h.context.localStorage.getItem('orbit-tasks-last-seen-v1');
  old.resolve(response([task('obsolete')]));
  await settle();
  assert.equal(h.panels.tasks.innerHTML, html);
  assert.deepEqual(Array.from(h.context._tasksData, t => t.id), ['latest', 'done']);
  assert.match(h.get('tasks-list').textContent, /latest/);
  assert.equal(h.get('tasks-count').textContent, '1');
  assert.equal(h.get('rp-tasks-badge').textContent, '1');
  assert.match(h.get('tasks-add-project').textContent, /Orbit/);
  assert.equal(h.context.localStorage.getItem('orbit-tasks-last-seen-v1'), marker);
});

for (const close of ['closeRightPanel', 'toggleRightPanel']) {
  test(`Tasks: ${close} invalidates a pending JSON body across cached reopen`, async () => {
    const h = host(), body = deferred();
    h.defer('/tasks').resolve({ ok: true, json: () => body.promise });
    h.open('tasks');
    await settle();
    h.context[close]('tasks');
    const closed = h.panels.tasks.innerHTML;
    body.resolve([task('closed')]);
    await settle();
    assert.equal(h.context._tasksData.length, 0);
    assert.equal(h.panels.tasks.innerHTML, closed);
    const next = h.defer('/tasks');
    h.open('tasks');
    next.resolve(response([task('reopened')]));
    await settle();
    assert.match(h.get('tasks-list').textContent, /reopened/);
  });
}

for (const surface of ['tasks', 'captures']) {
  test(`${surface}: queued opening frames cannot start an obsolete load after close/reopen`, async () => {
    const h = host();
    h.context.toggleRightPanel(surface);
    h.context.closeRightPanel(surface);
    h.context.toggleRightPanel(surface);
    h.defer(surface === 'tasks' ? '/tasks' : CAPTURES);
    h.runFrames();
    assert.equal(h.calls.length, 1);
  });
}

test('Tasks: an old JSON body cannot overwrite the latest reopened list or its optimistic edit', async () => {
  const h = host(), body = deferred();
  h.defer('/tasks').resolve({ ok: true, json: () => body.promise });
  h.open('tasks');
  await settle();
  h.context.closeRightPanel('tasks');
  h.defer('/tasks').resolve(response([task('latest')]));
  h.open('tasks');
  await settle();
  const update = h.defer('/tasks/latest');
  const edit = h.context.tasksToggle('latest');
  const html = h.panels.tasks.innerHTML;
  body.resolve([task('obsolete')]);
  await settle();
  assert.equal(h.panels.tasks.innerHTML, html);
  assert.equal(h.context._tasksData[0].id, 'latest');
  assert.equal(h.context._tasksData[0].done, true);
  update.resolve(response(task('latest', { done: true })));
  await edit;
});

for (const surface of ['tasks', 'captures']) {
  test(`${surface}: switching to Basic mode invalidates work even without a subsequent load`, async () => {
    const h = host();
    const pending = h.defer(surface === 'tasks' ? '/tasks' : CAPTURES);
    h.open(surface);
    h.context._redirectHiddenUiModeSurfaces();
    const html = h.panels[surface].innerHTML, count = h.calls.length;
    pending.resolve(response(surface === 'tasks' ? [task('old')] : { captures: [mobile('old')] }));
    await settle();
    assert.equal(h.panels[surface].innerHTML, html);
    assert.equal(h.calls.length, count);
    assert.equal(h.context._tasksData.length, 0);
    assert.equal(h.errors.length, 0);
    assert.ok(!h.context._rightPanels.includes(surface));
  });
}

for (const error of [new Error('old failure'), abortError()]) {
  test(`Tasks: stale ${error.name} cannot clear current data or emit errors`, async () => {
    const h = host(), old = h.defer('/tasks');
    h.open('tasks');
    h.defer('/tasks').resolve(response([task('current')]));
    await h.context.tasksLoad();
    const html = h.panels.tasks.innerHTML;
    old.reject(error);
    await settle();
    assert.equal(h.panels.tasks.innerHTML, html);
    assert.equal(h.errors.length, 0);
  });
}

test('Tasks: closed startup load seeds the badge; SSE still flashes closed and refreshes open', async () => {
  const h = host();
  h.defer('/tasks').resolve(response([task('startup', { createdAt: 500 })]));
  await h.context.tasksLoad();
  assert.equal(h.context.localStorage.getItem('orbit-tasks-last-seen-v1'), '500');
  assert.equal(h.get('rp-tasks-badge').textContent, '1');
  h.sse.get('task-created')({ source: 'mcp', createdAt: 600 });
  assert.ok(h.get('rp-btn-tasks').classList.contains('tsk-toggle-flash'));
  const old = h.defer('/tasks');
  h.open('tasks');
  h.defer('/tasks').resolve(response([task('from-sse')]));
  h.sse.get('task-created')({ source: 'mcp', createdAt: 700 });
  await settle();
  old.resolve(response([task('old-open')]));
  await settle();
  assert.match(h.get('tasks-list').textContent, /from-sse/);
  assert.ok(!h.get('rp-btn-tasks').classList.contains('tsk-toggle-flash'));
});

test('Tasks: optimistic completion and grouping still work after a superseded load', async () => {
  const h = host(), old = h.defer('/tasks');
  h.open('tasks');
  h.defer('/tasks').resolve(response([task('edit')]));
  await h.context.tasksLoad();
  const update = h.defer('/tasks/edit');
  const pending = h.context.tasksToggle('edit');
  assert.equal(h.get('tasks-count').textContent, '0');
  old.resolve(response([task('old')]));
  await settle();
  assert.equal(h.context._tasksData[0].done, true);
  update.resolve(response(task('edit', { done: true })));
  await pending;
  h.context.tasksSetGroupingMode('project');
  assert.equal(h.context._tasksGrouping, 'project');
  assert.equal(h.get('tasks-count').textContent, '0');
});

for (const boundary of ['mobile', 'mobile-json', 'native', 'storage', 'storage-json']) {
  for (const reopen of [false, true]) {
    test(`Captures: ${boundary} response is fenced across ${reopen ? 'close/reopen' : 'newer load'}`, async () => {
      const h = host();
      h.context._rightPanels.push('captures');
      h.context.renderRightPanels();
      const held = deferred();
      const oldMobile = h.defer(CAPTURES);
      if (boundary === 'mobile') oldMobile.promise = held.promise;
      else if (boundary === 'mobile-json') oldMobile.resolve({ ok: true, json: () => held.promise });
      else oldMobile.resolve(response({ captures: [mobile('old')] }));
      if (!boundary.startsWith('mobile')) {
        const native = h.defer('native');
        if (boundary === 'native') native.promise = held.promise;
        else native.resolve([]);
      }
      if (boundary.startsWith('storage')) {
        const stats = h.defer('/api/captures/storage');
        if (boundary === 'storage') stats.promise = held.promise;
        else stats.resolve({ ok: true, json: () => held.promise });
      }
      const oldLoad = h.context.capturesPanel.load();
      await settle();
      if (reopen) {
        h.context.closeRightPanel('captures');
        h.context.toggleRightPanel('captures');
        // Leave the reopening frame pending; the explicit refresh owns the next load.
      }
      await completeCaptures(h, ['latest', 'second'], 87);
      const html = h.panels.captures.innerHTML;
      const calls = h.calls.length;
      const result = boundary === 'native' ? [desktop('old-native')]
        : boundary.startsWith('storage') ? storage(5) : { captures: [mobile('obsolete')] };
      held.resolve(boundary === 'mobile' || boundary === 'storage' ? response(result) : result);
      await oldLoad;
      h.runFrames();
      assert.equal(h.calls.length, calls, 'stale work must not start the next transport');
      assert.equal(h.panels.captures.innerHTML, html);
      assert.equal(h.get('rp-captures-count').textContent, '2 captures');
      assert.equal(h.get('rp-captures-storage-badge').textContent, '87MB / 100MB');
      assert.equal(h.get('rp-captures-storage-warning').style.display, 'flex');
      assert.equal(h.get('rp-captures-storage-pct').textContent, '87');
      assert.match(h.get('rp-captures-grid').innerHTML, /latest/);
      assert.equal(h.errors.length, 0);
    });
  }
}

for (const boundary of ['mobile', 'native', 'storage']) {
  for (const error of [new Error('old failure'), abortError()]) {
    test(`Captures: stale ${boundary} ${error.name} is silent and stops continuations`, async () => {
      const h = host();
      h.context._rightPanels.push('captures');
      h.context.renderRightPanels();
      const first = h.defer(CAPTURES);
      let held = first;
      if (boundary !== 'mobile') {
        first.resolve(response({ captures: [] }));
        held = h.defer('native');
        if (boundary === 'storage') {
          held.resolve([]);
          held = h.defer('/api/captures/storage');
        }
      }
      const old = h.context.capturesPanel.load();
      await settle();
      await completeCaptures(h);
      const html = h.panels.captures.innerHTML, count = h.calls.length;
      held.reject(error);
      await old;
      assert.equal(h.panels.captures.innerHTML, html);
      assert.equal(h.calls.length, count);
      assert.equal(h.errors.length, 0);
    });
  }
}

test('Captures: native thumbnail continuation cannot mutate cached DOM after close/reopen', async () => {
  const h = host();
  h.context._rightPanels.push('captures');
  h.context.renderRightPanels();
  const thumb = h.defer('thumb:desktop-thumb');
  await completeCaptures(h, ['mobile'], 30, [desktop('desktop')]);
  const img = h.get('rp-captures-grid').querySelector('.uc-thumb-img');
  h.context.toggleRightPanel('captures');
  h.context.toggleRightPanel('captures');
  assert.ok(img.isConnected, 'same cached image remounted before the opening frame');
  thumb.resolve('data:image/png;base64,obsolete');
  await settle();
  assert.equal(img.getAttribute('src'), null);
  const latestThumb = h.defer('thumb:latest-thumb');
  await completeCaptures(h, ['mobile'], 30, [desktop('latest')]);
  latestThumb.resolve('data:image/png;base64,current');
  await settle();
  assert.equal(h.get('rp-captures-grid').querySelector('.uc-thumb-img').getAttribute('src'), 'data:image/png;base64,current');
  assert.equal(h.get('rp-captures-count').textContent, '2 captures');
});

test('Captures: filters, sort, paging and deletion retain merged native/mobile behavior', async () => {
  const h = host();
  h.context._rightPanels.push('captures');
  h.context.renderRightPanels();
  h.defer('thumb:desktop-thumb').resolve('data:image/png;base64,ok');
  await completeCaptures(h, Array.from({ length: 21 }, (_, i) => `mobile-${i}`), 30, [desktop('desktop')]);
  assert.equal(h.get('rp-captures-count').textContent, '22 captures');
  h.context.capturesPanel.page(1);
  h.defer('thumb:desktop-thumb').resolve('data:image/png;base64,ok');
  h.context.capturesPanel.setSourceFilter('desktop');
  assert.equal(h.get('rp-captures-count').textContent, '1 capture');
  h.context.capturesPanel.setTagFilter('tag');
  assert.equal(h.get('rp-captures-count').textContent, '0 captures');
  h.context.capturesPanel.setSourceFilter('mobile');
  assert.equal(h.get('rp-captures-count').textContent, '21 captures');
  h.context.capturesPanel.toggleSort();
  assert.match(h.get('rp-captures-sort-btn').textContent, /Oldest/);
  h.defer('/api/captures/mobile-0').resolve({ ok: true, status: 204 });
  h.defer(CAPTURES).resolve(response({ captures: [mobile('survivor')] }));
  h.defer('native').resolve([]);
  h.defer('/api/captures/storage').resolve(response(storage(10)));
  await h.context._ucDeleteMobile('mobile-0');
  await settle();
  assert.equal(h.get('rp-captures-count').textContent, '1 capture');
  assert.match(h.get('rp-captures-grid').innerHTML, /survivor/);
  assert.equal(h.get('rp-captures-storage-badge').textContent, '10MB / 100MB');
});

test('Captures: filtering invalidates previous thumbnail renders and native deletion reloads counts/storage', async () => {
  const h = host();
  h.context._rightPanels.push('captures');
  h.context.renderRightPanels();
  const oldThumb = h.defer('thumb:desktop-thumb');
  await completeCaptures(h, ['mobile'], 30, [desktop('desktop')]);
  const oldImg = h.get('rp-captures-grid').querySelector('.uc-thumb-img');
  h.context.capturesPanel.setSourceFilter('mobile');
  oldThumb.resolve('data:image/png;base64,old');
  await settle();
  assert.equal(oldImg.getAttribute('src'), null);
  h.defer('delete:desktop').resolve({ ok: true });
  h.defer(CAPTURES).resolve(response({ captures: [mobile('mobile')] }));
  h.defer('native').resolve([]);
  h.defer('/api/captures/storage').resolve(response(storage(12)));
  await h.context._ucDeleteDesktop('desktop', 'ss:desktop');
  await settle();
  assert.equal(h.get('rp-captures-count').textContent, '1 capture');
  assert.equal(h.get('rp-captures-storage-badge').textContent, '12MB / 100MB');
});

test('Dashboard inline scripts remain syntactically valid', () => {
  const dom = new JSDOM(source);
  for (const script of dom.window.document.querySelectorAll('script:not([src])')) {
    if (script.type && !['text/javascript', 'application/javascript'].includes(script.type)) continue;
    new vm.Script(script.textContent);
  }
  dom.window.close();
});
