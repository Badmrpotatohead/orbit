// #7803 — Reproduce and fence GitHub Issues reopen ordering.
//
// Three loaders write shared GitHub Issues state without request identity:
//   1. the project window Git panel's Issues sub-tab (loadPdIssuesContent /
//      _issuesFetch, state map _issuesState),
//   2. the embedded Issues card inside the Git subtab (_loadIssuesSection,
//      state map _issuesStateMap),
//   3. the right-rail GitHub Issues panel module (ghState, _ghFetchAll).
//
// Each test drives the real loader through its real entry path (sub-tab
// reopen / filter switch / panel open-close-open) with deterministic deferred
// responses, then resolves the superseded response last. Before the fence the
// stale response wins; after it only the newest mounted context may write
// issues, counts, filters, loading, and error state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const MODULE_SOURCE = readFileSync(new URL('../src/modules/github-issues.js', import.meta.url), 'utf8');

function extractRegion(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `region start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `region end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

// Tolerant variant used for the fence slice: before the fix the slice does not
// exist yet, and the card region does not reference it.
function extractOptionalRegion(source, startMarker, endMarker) {
  if (source.indexOf(startMarker) === -1) return '';
  return extractRegion(source, startMarker, endMarker);
}

const ISSUES_TAB_SOURCE = extractRegion(
  DASHBOARD_SOURCE,
  'var _gitState = new Map();',
  'async function loadPdPullsContent(',
);
const ISSUES_CARD_SOURCE = extractRegion(
  DASHBOARD_SOURCE,
  'var _issuesStateMap = new Map();',
  'function _issuesFix(slug, idx) {',
);
// The shared request-identity helper lives in the Issues-sub-tab region; the
// card-only host loads just this slice plus the card region.
const ISSUES_FENCE_SOURCE = extractOptionalRegion(
  DASHBOARD_SOURCE,
  'var _issuesLoadScopes = new Map();',
  'function _issuesResolveSlug(slug, el) {',
);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function jsonResponse(body, { ok = true, status = ok ? 200 : 500 } = {}) {
  return { ok, status, json: async () => body };
}

function abortError() {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise(setImmediate);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function issue(number, state, title) {
  return {
    number,
    state,
    title,
    labels: [],
    user: { login: 'orbit' },
    created_at: '2026-09-20T00:00:00Z',
    updated_at: '2026-09-20T00:00:00Z',
  };
}

// URL-keyed fetch router. Deferreds are registered before a load starts, so
// the test decides exactly when each response settles. A registered response
// rejects with AbortError when the caller's signal aborts, matching real
// fetch; a response that already settled ignores the abort.
function createFetchRouter() {
  const queues = new Map();
  const calls = [];
  function defer(url) {
    if (!queues.has(url)) queues.set(url, []);
    const entry = deferred();
    entry.settled = false;
    const originalResolve = entry.resolve;
    const originalReject = entry.reject;
    entry.resolve = value => { entry.settled = true; originalResolve(value); };
    entry.reject = error => { entry.settled = true; originalReject(error); };
    queues.get(url).push(entry);
    return entry;
  }
  function queueFor(url) {
    return queues.get(url) || [];
  }
  function attachAbort(entry, signal) {
    if (!signal) return;
    const abort = () => { if (!entry.settled) entry.reject(abortError()); };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  const fetchStub = (url, options = {}) => {
    const key = String(url);
    calls.push({ url: key, options });
    const queue = queues.get(key);
    const entry = queue && queue.shift();
    if (!entry) throw new Error(`unexpected fetch: ${key}`);
    attachAbort(entry, options.signal);
    return entry.promise;
  };
  return { defer, queueFor, fetchStub, calls };
}

// ── Surface 1+2: project window Git panel Issues sub-tab ────────────────────

function buildIssuesTabHost() {
  const dom = new JSDOM('<body><div id="pd-git-content-orbit_test"></div></body>');
  const router = createFetchRouter();
  const issuesRequests = [];
  const context = vm.createContext({
    console,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    state: { activeProject: { slug: 'orbit' }, statuses: [] },
    esc: escapeHtml,
    userSafeErrorMessage: error => error?.message || String(error || ''),
    AbortController,
    URL,
    setTimeout,
    clearTimeout,
    safeFetch: (url, timeoutMs, options = {}) => {
      const entry = deferred();
      entry.settled = false;
      entry.url = String(url);
      entry.options = options;
      entry.settle = value => { if (entry.settled) return; entry.settled = true; entry.resolve(value); };
      issuesRequests.push(entry);
      if (options.signal) {
        const abort = () => entry.settle(null);
        if (options.signal.aborted) abort();
        else options.signal.addEventListener('abort', abort, { once: true });
      }
      return entry.promise;
    },
    fetch: router.fetchStub,
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(ISSUES_TAB_SOURCE, context, { filename: 'dashboard-issues-tab.js' });
  vm.runInContext(ISSUES_CARD_SOURCE, context, { filename: 'dashboard-issues-card.js' });
  return { dom, context, router, issuesRequests };
}

function buildIssuesCardHost() {
  const dom = new JSDOM('<body><div id="pd-issues-dom_a"></div></body>');
  const router = createFetchRouter();
  const context = vm.createContext({
    console,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    state: { activeProject: { slug: 'orbit' }, statuses: [] },
    esc: escapeHtml,
    AbortController,
    URL,
    setTimeout,
    clearTimeout,
    fetch: router.fetchStub,
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(ISSUES_FENCE_SOURCE, context, { filename: 'dashboard-issues-fence.js' });
  vm.runInContext(ISSUES_CARD_SOURCE, context, { filename: 'dashboard-issues-card.js' });
  return { dom, context, router };
}

// Starts the sub-tab mount and settles the auth/config half so its issues
// request is in flight. Returns the still-pending open promise; the caller
// controls when that settles.
function openIssuesSubTab(host, container, { repo = 'acme/orbit', connected = true } = {}) {
  const project = host.router.defer('/api/projects/orbit/github');
  const connection = host.router.defer('/api/github/connection');
  const opening = host.context.loadPdIssuesContent('orbit', container);
  project.resolve(jsonResponse({ repoFullName: repo }));
  connection.resolve(jsonResponse({ connected }));
  return opening;
}

test('#7803 project Issues sub-tab — a superseded close/reopen load cannot overwrite the reopened view', async () => {
  const host = buildIssuesTabHost();
  const container = host.dom.window.document.getElementById('pd-git-content-orbit_test');

  // First open: the sub-tab mounts and its issues request is still pending.
  const firstOpen = openIssuesSubTab(host, container);
  await settle();
  assert.equal(host.issuesRequests.length, 1, 'first open issues request must be in flight');

  // Close and reopen the sub-tab while the first issues request is still out.
  const secondOpen = openIssuesSubTab(host, container);
  await settle();
  assert.equal(host.issuesRequests.length, 2, 'reopened sub-tab must issue its own load');

  // The newest load returns the current truth (issue closed).
  host.issuesRequests[1].settle({ repo: 'acme/orbit', issues: [issue(2, 'closed', 'Fresh closed issue')] });
  await secondOpen;
  await settle();
  assert.match(container.textContent, /Fresh closed issue/, 'reopened view renders the newest load');

  // The superseded pre-close load resolves last with an older snapshot.
  host.issuesRequests[0].settle({ repo: 'acme/orbit', issues: [issue(1, 'open', 'Stale open issue')] });
  await firstOpen;
  await settle();

  assert.match(container.textContent, /Fresh closed issue/, 'newest load must still be rendered');
  assert.doesNotMatch(container.textContent, /Stale open issue/, 'superseded load must not repaint');
  const is = host.context._issuesGetState('orbit');
  assert.equal(is.issues[0].number, 2, 'superseded load must not write is.issues');
  assert.equal(is.loading, false, 'stale load must not leave loading set');
  assert.equal(is.error, null, 'stale load must not write an error');
});

test('#7803 project Issues sub-tab — rapid filter switch keeps only the newest filter result', async () => {
  const host = buildIssuesTabHost();
  const container = host.dom.window.document.getElementById('pd-git-content-orbit_test');

  const opening = openIssuesSubTab(host, container);
  await settle();
  host.issuesRequests[0].settle({ repo: 'acme/orbit', issues: [issue(1, 'open', 'Open issue')] });
  await opening;
  await settle();
  assert.match(container.textContent, /Open issue/);

  // User switches filter twice before either request settles. Both switches
  // are cache misses, so both loads are in flight at once.
  host.context.issuesSetFilter('orbit', 'closed');
  host.context.issuesSetFilter('orbit', 'all');
  await settle();
  assert.equal(host.issuesRequests.length, 3, 'each filter switch must issue its own load');
  assert.match(host.issuesRequests[2].url, /state=all/, 'newest filter request must be the all filter');

  // The newest filter response lands first...
  host.issuesRequests[2].settle({ repo: 'acme/orbit', issues: [issue(3, 'all', 'Newest all issue')] });
  await settle();
  // ...then the superseded closed-filter response lands.
  host.issuesRequests[1].settle({ repo: 'acme/orbit', issues: [issue(4, 'closed', 'Stale closed issue')] });
  await settle();

  const is = host.context._issuesGetState('orbit');
  assert.equal(is.filter, 'all');
  assert.match(container.textContent, /Newest all issue/);
  assert.doesNotMatch(container.textContent, /Stale closed issue/, 'stale filter response must not win');
  assert.equal(is.issues[0].number, 3);
});

test('#7803 project Issues sub-tab — a cached filter render supersedes an in-flight load', async () => {
  const host = buildIssuesTabHost();
  const container = host.dom.window.document.getElementById('pd-git-content-orbit_test');

  const opening = openIssuesSubTab(host, container);
  await settle();
  host.issuesRequests[0].settle({ repo: 'acme/orbit', issues: [issue(1, 'open', 'Cached open issue')] });
  await opening;
  await settle();

  // Start a closed-filter load, then switch back to the cached open filter.
  host.context.issuesSetFilter('orbit', 'closed');
  await settle();
  assert.equal(host.issuesRequests.length, 2, 'closed filter must start its own load');
  host.context.issuesSetFilter('orbit', 'open');
  assert.equal(host.issuesRequests.length, 2, 'cached filter must not re-fetch');
  assert.match(container.textContent, /Cached open issue/);

  // The in-flight closed response lands late and must not replace the cache hit.
  host.issuesRequests[1].settle({ repo: 'acme/orbit', issues: [issue(5, 'closed', 'Late closed issue')] });
  await settle();

  const is = host.context._issuesGetState('orbit');
  assert.equal(is.issues[0].number, 1, 'late response must not overwrite the cached list');
  assert.match(container.textContent, /Cached open issue/);
  assert.doesNotMatch(container.textContent, /Late closed issue/);
});

test('#7803 project Issues sub-tab — an invalidated failure cannot surface after a newer success', async () => {
  const host = buildIssuesTabHost();
  const container = host.dom.window.document.getElementById('pd-git-content-orbit_test');

  const opening = openIssuesSubTab(host, container);
  await settle();
  host.issuesRequests[0].settle({ repo: 'acme/orbit', issues: [issue(1, 'open', 'Open issue')] });
  await opening;
  await settle();

  // Two new loads overlap: the newest succeeds, the superseded one fails.
  host.context.issuesSetFilter('orbit', 'closed');
  host.context.issuesSetFilter('orbit', 'all');
  await settle();

  host.issuesRequests[2].settle({ repo: 'acme/orbit', issues: [issue(6, 'all', 'Fresh all issue')] });
  await settle();
  host.issuesRequests[1].settle({ error: true, message: 'Stale failure from an invalidated request' });
  await settle();

  const is = host.context._issuesGetState('orbit');
  assert.equal(is.error, null, 'invalidated failure must not write is.error');
  assert.match(container.textContent, /Fresh all issue/);
  assert.doesNotMatch(container.textContent, /Stale failure from an invalidated request/);
});

test('#7803 project Issues sub-tab — an aborted superseded load cannot clear the newest list', async () => {
  const host = buildIssuesTabHost();
  const container = host.dom.window.document.getElementById('pd-git-content-orbit_test');

  const opening = openIssuesSubTab(host, container);
  await settle();
  host.issuesRequests[0].settle({ repo: 'acme/orbit', issues: [issue(1, 'open', 'Open issue')] });
  await opening;
  await settle();

  // Two cache-miss loads overlap; the older one settles via safeFetch's real
  // abort contract, which resolves null rather than throwing.
  host.context.issuesSetFilter('orbit', 'closed');
  host.context.issuesSetFilter('orbit', 'all');
  await settle();
  assert.equal(host.issuesRequests.length, 3);

  host.issuesRequests[2].settle({ repo: 'acme/orbit', issues: [issue(7, 'all', 'Newest all issue')] });
  await settle();
  host.issuesRequests[1].settle(null);
  await settle();

  const is = host.context._issuesGetState('orbit');
  assert.equal(is.error, null, 'aborted request must not surface an error');
  assert.equal(is.issues[0].number, 7, 'aborted request must not clear the newest list');
  assert.match(container.textContent, /Newest all issue/);
});

// ── Surface 3: embedded Issues card inside the Git subtab ───────────────────

const CARD_URL = '/api/github/issues/orbit?state=open';

test('#7803 embedded Issues card — reordered reopen loads keep the newest list', async () => {
  const host = buildIssuesCardHost();
  const superseded = host.router.defer(CARD_URL);
  const newest = host.router.defer(CARD_URL);

  const first = host.context._loadIssuesSection('orbit', 'dom_a');
  const second = host.context._loadIssuesSection('orbit', 'dom_a');
  assert.equal(host.router.calls.length, 2, 'both reopen loads must be in flight');

  // Newest settles first; the superseded load settles last.
  newest.resolve(jsonResponse({ repo: 'acme/orbit', issues: [issue(8, 'open', 'Newest card issue')] }));
  await settle();
  superseded.resolve(jsonResponse({ repo: 'acme/orbit', issues: [issue(9, 'open', 'Stale card issue')] }));
  await first;
  await second;
  await settle();

  const is = host.context._getIssuesState('orbit');
  assert.equal(is.issues[0].number, 8, 'newest card load must own the shared state');
  assert.equal(is.error, null);
  const el = host.dom.window.document.getElementById('pd-issues-dom_a');
  assert.match(el.textContent, /Newest card issue/);
  assert.doesNotMatch(el.textContent, /Stale card issue/, 'superseded card load must not repaint');
});

test('#7803 embedded Issues card — an aborted reopen load cannot surface api_error', async () => {
  const host = buildIssuesCardHost();
  const superseded = host.router.defer(CARD_URL);
  const newest = host.router.defer(CARD_URL);

  const first = host.context._loadIssuesSection('orbit', 'dom_a');
  const second = host.context._loadIssuesSection('orbit', 'dom_a');

  newest.resolve(jsonResponse({ repo: 'acme/orbit', issues: [issue(12, 'open', 'Fresh card issue')] }));
  await settle();
  superseded.reject(abortError());
  await first;
  await second;
  await settle();

  const is = host.context._getIssuesState('orbit');
  assert.equal(is.error, null, 'AbortError from an invalidated load must not become api_error');
  assert.equal(is.issues[0].number, 12);
  const el = host.dom.window.document.getElementById('pd-issues-dom_a');
  assert.match(el.textContent, /Fresh card issue/);
  assert.doesNotMatch(el.textContent, /could not be loaded/i);
});

// ── Right-rail GitHub Issues panel module ───────────────────────────────────

function buildPanelHost() {
  const dom = new JSDOM('<body><div id="gh-panel-body"></div></body>');
  const router = createFetchRouter();
  const context = vm.createContext({
    console,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    AbortController,
    URL,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: callback => { callback(); return 1; },
    fetch: router.fetchStub,
    esc: escapeHtml,
    state: { statuses: [] },
    emptyStateHtml: () => '',
    projColor: () => '#7B4F1E',
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(MODULE_SOURCE, context, { filename: 'github-issues.js' });
  return { dom, context, router };
}

function beginPanelLoad(host) {
  const all = host.router.defer('/api/github-issues/all');
  const config = host.router.defer('/config');
  const connection = host.router.defer('/api/github/connection');
  return { all, config, connection };
}

test('#7803 right-rail panel — a pre-close load cannot win after the panel is reopened', async () => {
  const host = buildPanelHost();
  const { context } = host;

  // Panel open #1: ghInit issues the shared-state load (dashboard.html calls
  // ghInit() from toggleRightPanel on every open).
  const first = beginPanelLoad(host);
  const firstOpen = context.ghInit();
  await settle();

  // Close and reopen: ghInit runs again against the same shared ghState.
  const second = beginPanelLoad(host);
  const secondOpen = context.ghInit();
  await settle();

  // Newest load settles first with the current snapshot.
  second.all.resolve(jsonResponse({
    ok: true,
    issues: [{ ...issue(11, 'closed', 'Fresh panel issue'), projectSlug: 'acme' }],
    correlations: [],
  }));
  second.config.resolve(jsonResponse({ projects: {} }));
  second.connection.resolve(jsonResponse({ needsReconnect: false }));
  await secondOpen;
  await settle();

  // Project/filter switch while the superseded load is still out.
  context.ghSwitchScope('acme');
  context.ghSwitchStateTab('all');

  // Superseded pre-close load settles last with an older snapshot.
  first.all.resolve(jsonResponse({
    ok: true,
    issues: [{ ...issue(10, 'open', 'Stale panel issue'), projectSlug: 'acme' }],
    correlations: [],
  }));
  first.config.resolve(jsonResponse({ projects: {} }));
  first.connection.resolve(jsonResponse({ needsReconnect: false }));
  await firstOpen;
  await settle();

  assert.equal(context.ghState.issues[0].number, 11, 'newest panel load must own ghState.issues');
  const body = host.dom.window.document.getElementById('gh-panel-body');
  assert.match(body.textContent, /Fresh panel issue/);
  assert.doesNotMatch(body.textContent, /Stale panel issue/, 'superseded panel load must not repaint');
});

test('#7803 right-rail panel — a superseded failure cannot surface as unreachable', async () => {
  const host = buildPanelHost();
  const { context } = host;

  const first = beginPanelLoad(host);
  const firstOpen = context.ghInit();
  await settle();

  const second = beginPanelLoad(host);
  const secondOpen = context.ghInit();
  await settle();

  second.all.resolve(jsonResponse({ ok: true, issues: [issue(20, 'open', 'Current panel issue')], correlations: [] }));
  second.config.resolve(jsonResponse({ projects: {} }));
  second.connection.resolve(jsonResponse({ needsReconnect: false }));
  await secondOpen;
  await settle();
  assert.equal(context.ghState.panelStatus, 'ready');

  // The superseded request fails after the newer one succeeded.
  first.all.reject(new Error('superseded load failed'));
  first.config.resolve(jsonResponse({ projects: {} }));
  first.connection.resolve(jsonResponse({ needsReconnect: false }));
  await firstOpen;
  await settle();

  assert.equal(context.ghState.panelStatus, 'ready', 'invalidated failure must not set unreachable');
  assert.equal(context.ghState.panelStatusMessage, '');
  const body = host.dom.window.document.getElementById('gh-panel-body');
  assert.doesNotMatch(body.textContent, /GitHub unreachable/i);
});

for (const outcome of ['success', 'empty', 'error', 'abort', 'null']) {
  test(`#7960 Issues sub-tab removal fences ${outcome}, including safeFetch null-on-abort`, async t => {
    const host = buildIssuesTabHost(); t.after(() => host.dom.window.close());
    const root = host.dom.window.document.getElementById('pd-git-content-orbit_test');
    const opening = openIssuesSubTab(host, root); await settle();
    const request = host.issuesRequests[0];
    const before = JSON.stringify(host.context._issuesGetState('orbit'));
    const paint = root.innerHTML;
    root.remove(); await settle();
    assert.equal(request.options.signal.aborted, true);
    if (outcome === 'error' || outcome === 'abort') request.reject(outcome === 'abort' ? abortError() : new Error('stale'));
    else request.settle(outcome === 'null' ? null : { issues: outcome === 'empty' ? [] : [issue(99, 'open', 'stale')] });
    await opening; assert.equal(JSON.stringify(host.context._issuesGetState('orbit')), before);
    assert.equal(root.innerHTML, paint);
    host.dom.window.document.body.append(root);
    const fresh = openIssuesSubTab(host, root); await settle();
    host.issuesRequests.at(-1).settle({ issues: [issue(100, 'open', 'current')] }); await fresh;
    assert.match(root.textContent, /current/);
  });
  test(`#7960 embedded Issues card removal fences ${outcome} after deferred JSON`, async t => {
    const host = buildIssuesCardHost(); t.after(() => host.dom.window.close());
    const entry = host.router.defer('/api/github/issues/orbit?state=open');
    const loading = host.context._loadIssuesSection('orbit', 'dom_a');
    let resolveJson, rejectJson;
    entry.resolve({ ok: true, json: () => new Promise((resolve, reject) => { resolveJson = resolve; rejectJson = reject; }) }); await settle();
    const root = host.dom.window.document.getElementById('pd-issues-dom_a');
    const before = JSON.stringify(host.context._getIssuesState('orbit')), paint = root.innerHTML;
    root.remove(); await settle();
    assert.equal(host.router.calls[0].options.signal.aborted, true);
    if (outcome === 'error' || outcome === 'abort') rejectJson(outcome === 'abort' ? abortError() : new Error('stale card'));
    else resolveJson(outcome === 'null' ? null : { issues: outcome === 'empty' ? [] : [issue(99, 'open', 'stale')] });
    await loading;
    assert.equal(JSON.stringify(host.context._getIssuesState('orbit')), before); assert.equal(root.innerHTML, paint);
  });
  test(`#7960 rail Issues mount removal fences ${outcome} and releases load ownership`, async t => {
    const host = buildPanelHost(); t.after(() => host.dom.window.close());
    const pending = beginPanelLoad(host), loading = host.context.ghInit(); await settle();
    const root = host.dom.window.document.getElementById('gh-panel-body');
    const before = JSON.stringify(host.context.ghState), paint = root.innerHTML;
    root.remove(); await settle();
    assert.equal(host.router.calls[0].options.signal.aborted, true);
    if (outcome === 'error' || outcome === 'abort') pending.all.reject(outcome === 'abort' ? abortError() : new Error('stale rail'));
    else pending.all.resolve(jsonResponse(outcome === 'null' ? null : { ok: true, issues: outcome === 'empty' ? [] : [issue(99, 'open', 'stale')] }));
    pending.config.resolve(jsonResponse({ projects: { stale: {} } })); pending.connection.resolve(jsonResponse({ needsReconnect: true }));
    await loading; assert.equal(JSON.stringify(host.context.ghState), before); assert.equal(root.innerHTML, paint);
  });
}

for (const path of ['toggle', 'generic', 'hidden']) {
  test(`#7960 rail Issues ${path} close fences state before cached DOM detaches and reopens`, async t => {
    const host = buildPanelHost(); t.after(() => host.dom.window.close());
    const c = host.context;
    vm.runInContext(`var _rightPanels = ['github-issues']; var _rpPanelCache = {'github-issues': {}};
      function renderRightPanels() {} function _pipelineOpenAllowedNow() { return true; }
      function _notePipelineOpened() {} function startRpPipelinePolling() {}`, c);
    vm.runInContext(extractRegion(DASHBOARD_SOURCE, 'function _invalidateTaskCaptureLoads(name)', 'function renderRightPanels()'), c);
    vm.runInContext(extractRegion(DASHBOARD_SOURCE, 'function _redirectHiddenUiModeSurfaces()', 'function _titlebarDevToolsButtonHtml()'), c);
    const old = beginPanelLoad(host), loading = c.ghInit(); await settle();
    if (path === 'toggle') c.toggleRightPanel('github-issues'); else if (path === 'hidden') c._redirectHiddenUiModeSurfaces(); else c.closeRightPanel('github-issues');
    const before = JSON.stringify(c.ghState);
    assert.equal(host.router.calls[0].options.signal.aborted, true);
    old.all.resolve(jsonResponse({ issues: [issue(99, 'open', 'stale')] })); old.config.resolve(jsonResponse({ projects: {} })); old.connection.resolve(jsonResponse({ needsReconnect: true }));
    await loading; assert.equal(JSON.stringify(c.ghState), before);
    const fresh = beginPanelLoad(host); c.toggleRightPanel('github-issues'); await settle();
    fresh.all.resolve(jsonResponse({ issues: [issue(100, 'open', 'fresh')] })); fresh.config.resolve(jsonResponse({ projects: {} })); fresh.connection.resolve(jsonResponse({ needsReconnect: false })); await settle();
    assert.equal(c.ghState.issues[0].number, 100);
  });
}

test('#7960 Issues sub-tab switch invalidates safeFetch before replacing content in the same element', async t => {
  const host = buildIssuesTabHost(); t.after(() => host.dom.window.close());
  const root = host.dom.window.document.getElementById('pd-git-content-orbit_test');
  const loading = openIssuesSubTab(host, root); await settle();
  host.context._issuesInvalidateMount(root); root.innerHTML = 'Pull requests';
  const before = JSON.stringify(host.context._issuesGetState('orbit'));
  await loading; assert.equal(root.textContent, 'Pull requests'); assert.equal(JSON.stringify(host.context._issuesGetState('orbit')), before);
  const switchSource = extractRegion(DASHBOARD_SOURCE, 'async function _pdGitLoadTab(', 'async function loadPdIssuesContent(');
  assert.match(switchSource, /_issuesInvalidateMount\(contentEl\)/);
  const tabs = readFileSync(new URL('../src/modules/project-tabs.js', import.meta.url), 'utf8');
  assert.match(tabs, /invalidateIssues\(document\.getElementById\('win-' \+ projectTabId\)\)/);
});

test('#7960 rail sync cannot notify or begin a fresh load after close/reopen', async t => {
  const host = buildPanelHost(); t.after(() => host.dom.window.close());
  const c = host.context;
  c.ghState.projectsConfig = { orbit: { github_repo: 'fake/orbit' } };
  const entry = host.router.defer('/api/github-issues/sync/orbit');
  let resolveJson;
  const syncing = c.ghRefresh('orbit');
  entry.resolve({ ok: true, json: () => new Promise(resolve => { resolveJson = resolve; }) }); await settle();
  c.ghDispose(); const fresh = beginPanelLoad(host); const loading = c.ghInit();
  fresh.all.resolve(jsonResponse({ issues: [issue(100, 'open', 'current')] })); fresh.config.resolve(jsonResponse({ projects: {} })); fresh.connection.resolve(jsonResponse({ needsReconnect: false })); await loading;
  const before = JSON.stringify(c.ghState), paint = host.dom.window.document.body.innerHTML, count = host.router.calls.length;
  resolveJson({ error: 'github_reconnect_required', needsReconnect: true }); await syncing;
  assert.equal(JSON.stringify(c.ghState), before); assert.equal(host.dom.window.document.body.innerHTML, paint); assert.equal(host.router.calls.length, count);
});
