import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const removeProjectSource = dashboard.slice(
  dashboard.indexOf('async function removeProject('),
  dashboard.indexOf('\nfunction openProjectSettingsTab(', dashboard.indexOf('async function removeProject(')),
);

const importWizardSource = dashboard.slice(
  dashboard.indexOf('async function _ipwPickFolder()'),
  dashboard.indexOf('\nfunction _ipwStep2()', dashboard.indexOf('async function _ipwPickFolder()')),
);

async function attemptRemoval(response, workspace = null) {
  let confirm;
  const toasts = [];
  const state = { statuses: [{ slug: 'remote-project' }, { slug: 'other-project' }], view: 'all' };
  const context = {
    state,
    window: null,
    fetch: async () => response,
    confirmModal: (_title, _message, _action, callback) => { confirm = callback; },
    showToast: (message, type) => toasts.push({ message, type }),
    userSafeErrorMessage: error => error?.message || String(error),
    renderSidebar: () => { throw new Error('state must not render after a rejected remove'); },
    _apdRender: () => { throw new Error('state must not render after a rejected remove'); },
    renderAllProjects: () => { throw new Error('state must not render after a rejected remove'); },
  };
  context.window = { OrbitSelectedWorkspace: workspace ? { snapshot: () => workspace } : undefined };
  vm.runInNewContext(removeProjectSource, context);
  context.removeProject('remote-project', 'Remote Project');
  await confirm();
  return { state, toasts };
}

test('removeProject preserves local state and reports a 404 server error', async () => {
  const result = await attemptRemoval({ ok: false, status: 404, json: async () => ({ error: 'Project "remote-project" not found.' }) });
  assert.deepEqual(result.state.statuses.map(project => project.slug), ['remote-project', 'other-project']);
  assert.deepEqual(result.toasts, [{ message: 'Project "remote-project" not found.', type: 'error' }]);
});

test('removeProject preserves local state and explains an older remote node rejection', async () => {
  const result = await attemptRemoval(
    { ok: false, status: 501, json: async () => ({ error: 'workspace_operation_unsupported' }) },
    { isLocal: false, nodeLabel: 'VDI node' },
  );
  assert.deepEqual(result.state.statuses.map(project => project.slug), ['remote-project', 'other-project']);
  assert.deepEqual(result.toasts, [{
    message: 'Remove this project from Orbit on VDI node, or update that machine.', type: 'error',
  }]);
});

test('removeProject fetches fresh statuses and ignores a stale snapshot after deletion', async () => {
  let confirm;
  const requests = [];
  const state = { statuses: [{ slug: 'remote-project' }, { slug: 'other-project' }], view: 'all' };
  const context = {
    state,
    _projectOrder: ['remote-project', 'other-project'],
    _removedProjectSlugs: new Set(),
    _isWorktreeCapacityWait: () => false,
    _updateSidebarConflictState() {},
    _updateSidebarGlobalActivityDot() {},
    _syncPendingWindowAccents() {},
    window: {},
    fetch: async path => {
      requests.push(path);
      if (path.startsWith('/status')) return { ok: true, json: async () => [{ slug: 'other-project' }] };
      return { ok: true, status: 200 };
    },
    confirmModal: (_title, _message, _action, callback) => { confirm = callback; },
    showToast() {},
    userSafeErrorMessage: error => error?.message || String(error),
    renderSidebar() {},
    _apdRender() {},
    renderAllProjects() {},
  };
  vm.runInNewContext(`var _removedProjectSlugs = new Set(); var _projectOrder = ['remote-project', 'other-project'];\n${dashboard.slice(dashboard.indexOf('function _setStatuses('), dashboard.indexOf('\nfunction _deployHealthForSlug(', dashboard.indexOf('function _setStatuses(')))}\n${removeProjectSource}`, context);
  context.removeProject('remote-project', 'Remote Project');
  await confirm();

  assert.deepEqual(requests, ['/config/project/remote-project', '/status?fresh=1']);
  assert.deepEqual(Array.from(state.statuses, project => project.slug), ['other-project']);
  assert.deepEqual(Array.from(context._projectOrder), ['other-project']);

  context._setStatuses([{ slug: 'remote-project' }, { slug: 'other-project' }]);
  assert.deepEqual(Array.from(state.statuses, project => project.slug), ['other-project']);
});

test('import wizard rescans and clears prior folder data when the selected folder changes', async () => {
  const scans = [];
  const context = {
    _ipw: {
      rootPath: 'folder-a', scannedPath: null, step: 1, discoveredProjects: [], scanError: null,
      scanning: false, analyzing: false, analysisProgress: {}, projectCards: {}, noApolloForms: {},
      apolloInterview: {}, currentApolloProject: null, consentGiven: false, gitHistoryPreviews: {},
      imported: false, importResults: [],
    },
    _ipwRerender() {},
    userSafeErrorMessage: error => error?.message || String(error),
    window: { orbit: { importProject: {
      pickFolder: async () => 'folder-b',
      scanDirectory: async path => {
        scans.push(path);
        return { projects: [{ slug: path === 'folder-a' ? 'project-a' : 'project-b' }] };
      },
    } } },
    console,
  };
  vm.runInNewContext(importWizardSource, context);

  context._ipwGotoStep(2);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(Array.from(context._ipw.discoveredProjects, project => project.slug), ['project-a']);

  context._ipw.step = 1;
  await context._ipwPickFolder();
  context._ipw.projectCards = { 'project-a': { slug: 'project-a' } };
  context._ipw.noApolloForms = { 'project-a': { name: 'Project A' } };
  context._ipw.imported = true;
  context._ipw.importResults = [{ slug: 'project-a', ok: true }];
  context._ipwGotoStep(2);
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(scans, ['folder-a', 'folder-b']);
  assert.equal(context._ipw.scannedPath, 'folder-b');
  assert.deepEqual(Array.from(context._ipw.discoveredProjects, project => project.slug), ['project-b']);
  assert.deepEqual(Array.from(Object.keys(context._ipw.projectCards)), []);
  assert.deepEqual(Array.from(Object.keys(context._ipw.noApolloForms)), []);
  assert.equal(context._ipw.imported, false);
  assert.deepEqual(Array.from(context._ipw.importResults), []);
});

test('deleting a memory-only project invalidates the cached status projection', async () => {
  const { mountSettingsRoutes } = await import('../src/routes/settings.js');
  const config = { projects: { 'memory-only': { id: 'memory-only-id' } }, projectOrder: ['memory-only'] };
  const diskConfig = { projects: {}, projectOrder: [] };
  const app = { locals: {}, routes: [], get(path, ...handlers) { this.routes.push({ method: 'GET', path, handlers }); },
    post(path, ...handlers) { this.routes.push({ method: 'POST', path, handlers }); },
    patch(path, ...handlers) { this.routes.push({ method: 'PATCH', path, handlers }); },
    put(path, ...handlers) { this.routes.push({ method: 'PUT', path, handlers }); },
    delete(path, ...handlers) { this.routes.push({ method: 'DELETE', path, handlers }); } };
  const bumps = [];
  let projectedSlugs = Object.keys(config.projects);
  app.locals.statusProjection = { bump(reason) { bumps.push(reason); projectedSlugs = Object.keys(config.projects); } };
  mountSettingsRoutes({
    app, config, requireLocalhost: (_req, _res, next) => next(), conflictState: new Map(),
    broadcastDeployEvent() {}, syncProjectsFromDisk() {}, getRemoteMcpDevBypassStatus: () => false,
    resolveSivantsJwt: () => null, resolveCodexBinary: () => null, resolveGeminiBinary: () => null,
    antigravityHealthCheck: async () => true, getClaudePath: () => null, getClaudeCliFound: () => false,
    normalizePromptReviewSettings: value => value, normalizePromptReviewModel: value => value,
    PROMPT_REVIEW_KEY_SERVICE: 'test', __dirname: process.cwd(),
    _loadConfigOverride: () => structuredClone(diskConfig), _saveConfigOverride: async () => {},
  });
  const route = app.routes.find(item => item.method === 'DELETE' && item.path === '/config/project/:project');
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(payload) { this.payload = payload; } };
  await route.handlers.at(-1)({ params: { project: 'memory-only' } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(bumps, ['project-removed']);
  assert.deepEqual(projectedSlugs, []);
});

test('cross-node import carries and rejects retired project identities before registration', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const routeStart = server.indexOf("app.post('/api/nodes/import'");
  const routeEnd = server.indexOf('// ── Apollo Setup Arc', routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /const projectIdBySlug = new Map\(\)/);
  assert.match(route, /retiredProjectIds\.has\(projectId\)/);
  assert.match(route, /projectId: projectId \|\| undefined/);
});
