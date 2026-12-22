import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = readFileSync(path.resolve('src/dashboard.html'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboardSource.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  const end = dashboardSource.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `${endMarker} must follow ${startMarker}`);
  return dashboardSource.slice(start, end);
}

function makeElement() {
  return {
    classList: { add() {}, remove() {} },
    style: {},
    textContent: '',
  };
}

function createRoutineHarness({
  hidden = false,
  fetchedStatuses = [{ slug: 'orbit', path: 'C:/Orbit', current_prompt: null }],
  version = '2.7871',
  versionResponses = [],
  useDom = false,
} = {}) {
  const requests = [];
  const intervals = [];
  const timeouts = [];
  const renders = { sidebar: 0, footer: 0, all: 0 };
  const statusSnapshot = [{ slug: 'orbit', path: 'C:/Orbit', current_prompt: null }];
  const dom = useDom ? new JSDOM('<span id="sidebar-version"></span>', { pretendToBeVisual: true }) : null;
  let fullFetches = 0;
  const context = vm.createContext({
    window: {},
    document: dom ? dom.window.document : {
      hidden,
      getElementById() { return makeElement(); },
    },
    state: { statuses: structuredClone(statusSnapshot), version, windows: [], settings: {}, codeProcesses: [] },
    fetchAll: async () => { fullFetches += 1; },
    safeFetch: async (url) => {
      requests.push(String(url));
      if (url === '/status') return structuredClone(fetchedStatuses);
      if (url === '/version') return versionResponses.length ? versionResponses.shift() : { running: version };
      if (url === '/agent/processes') return [];
      return {};
    },
    injectProjectColors() {},
    refreshCodeProcesses: async () => {},
    updateCodeBadge() {},
    renderSidebar() {
      renders.sidebar += 1;
      if (useDom) {
        context.document.getElementById('sidebar-version').textContent = context.state.version
          ? `v${String(context.state.version).replace(/^v/, '')}`
          : '';
      }
    },
    renderFooter() { renders.footer += 1; },
    renderQuotaViews() {},
    getQuotaSnapshot() { return {}; },
    pollUiActions() {},
    refreshAllDeploymentHealth: async () => {},
    _isWebTunnelSession() { return false; },
    renderAllWindows() { renders.all += 1; },
    _isWorktreeCapacityWait() { return false; },
    _setDataSourceStale() {},
    reconcilePendingProjectValidationWindows() {},
    _setStatuses(statuses) { context.state.statuses = statuses; },
    setInterval(callback, delay) {
      const handle = { callback, delay, kind: 'interval' };
      intervals.push(handle);
      return handle;
    },
    clearInterval() {},
    setTimeout(callback, delay) {
      const handle = { callback, delay, kind: 'timeout' };
      timeouts.push(handle);
      return handle;
    },
    clearTimeout() {},
    console: { warn() {}, error() {}, log() {} },
  });
  context.window = context;
  context._registerVisibilityPausable = handle => handle;
  context._stopVisibilityPausableTimer = () => null;
  vm.runInContext(sourceBetween('// Auto-Refresh', 'function updateCodeBadge'), context);
  return {
    context,
    dom,
    intervals,
    requests,
    renders,
    timeouts,
    fullFetches: () => fullFetches,
  };
}

test('Prompt #7875 routine version retry paints the sidebar without a full refresh', async () => {
  const routine = createRoutineHarness({
    version: '',
    versionResponses: [null, { running: '2.7871' }],
    useDom: true,
  });

  await routine.context.refresh({ routine: true });
  assert.equal(routine.dom.window.document.querySelector('#sidebar-version').textContent, '');

  await routine.context.refresh({ routine: true });
  assert.equal(routine.context.state.version, '2.7871');
  assert.equal(routine.dom.window.document.querySelector('#sidebar-version').textContent, 'v2.7871');
  assert.equal(routine.fullFetches(), 0);
  assert.equal(routine.renders.sidebar, 1);
  assert.deepEqual(routine.requests.filter(url => url === '/version'), ['/version', '/version']);
});

test('Prompt #7875 routine version refresh stops requesting once the version is known', async () => {
  const routine = createRoutineHarness({
    version: '',
    versionResponses: [{ running: '2.7871' }],
  });

  await routine.context.refresh({ routine: true });
  await routine.context.refresh({ routine: true });

  assert.equal(routine.context.state.version, '2.7871');
  assert.deepEqual(routine.requests.filter(url => url === '/version'), ['/version']);
});

test('Prompt #6634 routine five-second refresh is a bounded semantic path, while manual refresh stays authoritative', async () => {
  const routine = createRoutineHarness();
  await routine.context.refresh({ routine: true });

  assert.equal(routine.fullFetches(), 0, 'routine refresh must never enter the full fetchAll bundle');
  assert.ok(routine.requests.includes('/status'), 'routine refresh must still observe live project status');
  assert.deepEqual(routine.renders, { sidebar: 0, footer: 0, all: 0 }, 'unchanged routine status must not render');
  const forbiddenRoutineEndpoints = [
    '/config/settings',
    '/health',
    '/version',
    '/image-studio/status',
    '/projects/versions',
    '/config/model-tiers',
    '/vault',
    '/api/provider-key-aliases',
  ];
  assert.deepEqual(
    routine.requests.filter(url => forbiddenRoutineEndpoints.includes(url)),
    [],
    'routine refresh must not download settings, Vault, version, model, or provider snapshots',
  );

  const manual = createRoutineHarness();
  await manual.context.refresh();
  assert.equal(manual.fullFetches(), 1, 'explicit user refresh must retain the full authoritative fetch');
});

test('Prompt #6634 changed routine status updates only status-owned surfaces', async () => {
  const routine = createRoutineHarness({
    fetchedStatuses: [{ slug: 'orbit', path: 'C:/Orbit', current_prompt: 6634 }],
  });
  await routine.context.refresh({ routine: true });

  assert.equal(routine.context.state.statuses[0].current_prompt, 6634);
  assert.deepEqual(routine.renders, { sidebar: 1, footer: 1, all: 0 });
  assert.equal(routine.fullFetches(), 0);
});

test('Prompt #6634 routine and Git polling timers have no hidden-document owner', () => {
  const routine = createRoutineHarness({ hidden: true });
  routine.context._startRefreshInterval();
  assert.equal(routine.intervals.length, 0);
  assert.equal(routine.timeouts.length, 0);

  const git = createGitHarness({ hidden: true });
  git.context._startGitBadgesInterval();
  assert.equal(git.intervals.length, 0);
});

function createGitHarness({ hidden = false } = {}) {
  const requests = [];
  const intervals = [];
  const cache = new Map();
  const context = vm.createContext({
    document: { hidden },
    state: { statuses: [{ slug: 'Alpha' }, { slug: 'Beta' }, { slug: 'Gamma' }] },
    _gitSidebarCache: cache,
    safeFetch: async (url) => {
      requests.push(String(url));
      if (url === '/api/git/sidebar-statuses') {
        return {
          statuses: {
            alpha: { isRepo: true, branch: 'main', dirty: false, sidebarDirty: false, ahead: 0, behind: 0, pending: false },
            beta: { isRepo: true, branch: 'dev', dirty: true, sidebarDirty: true, ahead: 1, behind: 0, pending: false },
            gamma: { isRepo: null, branch: null, dirty: false, sidebarDirty: false, ahead: null, behind: null, pending: true },
          },
          refresh: { scheduled: ['gamma'], maxNewObservations: 2 },
        };
      }
      return { isRepo: true, branch: 'legacy', dirty: false, ahead: 0, behind: 0 };
    },
    renderSidebar() {},
    setInterval(callback, delay) {
      const handle = { callback, delay };
      intervals.push(handle);
      return handle;
    },
    clearInterval() {},
    _registerVisibilityPausable(handle) { return handle; },
    _stopVisibilityPausableTimer() { return null; },
  });
  vm.runInContext(
    sourceBetween('// ── Sidebar git badge refresh', '// ── Timeline tab'),
    context,
  );
  return { cache, context, intervals, requests };
}

test('Prompt #6634 one Git badge tick is one batch request, independent of project count', async () => {
  const git = createGitHarness();
  await git.context.refreshAllGitSidebarBadges();

  assert.deepEqual(git.requests, ['/api/git/sidebar-statuses']);
  assert.equal(git.cache.get('Alpha')?.branch ?? git.cache.get('alpha')?.branch, 'main');
  assert.equal(git.cache.get('Beta')?.dirty ?? git.cache.get('beta')?.dirty, true);
});

test('Prompt #6634 server recovery still performs one full authoritative refresh', async () => {
  let fullFetches = 0;
  const context = vm.createContext({
    state: { serverState: null, codeOutput: { project: null } },
    fetchAll: async () => { fullFetches += 1; },
    renderAllWindows() {},
    renderServerStateIndicators() {},
    renderServerStatusBar() {},
    _sseRouter: { connect() {}, close() {} },
    _codeOutputConnect() {},
    console: { warn() {} },
  });
  vm.runInContext(
    sourceBetween('var _serverAvailabilityClass = null;', '\nasync function fetchAll()'),
    context,
  );

  assert.equal(context._applyServerStateLifecycle('online'), true);
  await context._serverRecoveryInFlight;
  assert.equal(fullFetches, 1, 'unavailable-to-available recovery must retain the full authoritative fetch');
});
