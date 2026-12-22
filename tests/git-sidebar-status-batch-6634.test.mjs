import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SIDEBAR_GIT_STATUS_MAX_NEW_OBSERVATIONS,
  createGitSidebarStatusBatchController,
} from '../src/git-sidebar-status-cache.js';
import { mountGitRoutes } from '../src/routes/git.js';

function projects(count) {
  return Array.from({ length: count }, (_, index) => ({
    slug: `project-${String(index).padStart(2, '0')}`,
    cwd: `C:\\repos\\project-${index}`,
    projectConfig: { status: 'active' },
  }));
}

test('33 cold projects admit no more than two new observations per call', () => {
  const scheduled = [];
  const controller = createGitSidebarStatusBatchController({ ttlMs: 30_000, now: () => 100_000 });
  const result = controller.read({
    projects: projects(33),
    scheduleObservation(project) {
      scheduled.push(project.slug);
      return true;
    },
  });

  assert.equal(Object.keys(result.statuses).length, 33);
  assert.deepEqual(scheduled, ['project-00', 'project-01']);
  assert.deepEqual(result.refresh.scheduled, scheduled);
  assert.equal(result.refresh.maxNewObservations, SIDEBAR_GIT_STATUS_MAX_NEW_OBSERVATIONS);
  assert.equal(result.statuses['project-00'].pending, true);
  assert.equal(result.statuses['project-32'].pending, false);
});

test('pending observations are single-flight and fresh cache is reused', () => {
  const pending = new Set();
  const cache = new Map();
  const updatedAt = new Map();
  let schedules = 0;
  const controller = createGitSidebarStatusBatchController({ ttlMs: 30_000, now: () => 100_000 });
  const options = {
    projects: projects(1),
    getCached: slug => cache.get(slug),
    getUpdatedAt: slug => updatedAt.get(slug),
    isObservationPending: slug => pending.has(slug),
    scheduleObservation(project) {
      schedules += 1;
      pending.add(project.slug);
      return true;
    },
  };

  controller.read(options);
  controller.read(options);
  assert.equal(schedules, 1, 'a pending project must not be scheduled twice');

  pending.clear();
  cache.set('project-00', { isRepo: true, branch: 'main', dirty: true, sidebarDirty: true, ahead: 1, behind: 0 });
  updatedAt.set('project-00', 99_999);
  const cached = controller.read(options);
  assert.equal(schedules, 1, 'a fresh cached project must not run Git again');
  assert.deepEqual(cached.statuses['project-00'], {
    isRepo: true,
    branch: 'main',
    dirty: true,
    sidebarDirty: true,
    ahead: 1,
    behind: 0,
    pending: false,
  });
});

test('round-robin cursor advances fairly across repeated bounded calls', () => {
  const cache = new Map();
  const updatedAt = new Map();
  const controller = createGitSidebarStatusBatchController({ ttlMs: 30_000, now: () => 100_000 });
  const observed = [];

  for (let call = 0; call < 3; call += 1) {
    const result = controller.read({
      projects: projects(6),
      getCached: slug => cache.get(slug),
      getUpdatedAt: slug => updatedAt.get(slug),
      scheduleObservation(project) {
        observed.push(project.slug);
        cache.set(project.slug, { isRepo: true, branch: 'main' });
        updatedAt.set(project.slug, 100_000);
        return true;
      },
    });
    assert.equal(result.refresh.scheduled.length, 2);
  }

  assert.deepEqual(observed, [
    'project-00', 'project-01',
    'project-02', 'project-03',
    'project-04', 'project-05',
  ]);
});

test('batch projection stays compact even when full Git panel cache is large', () => {
  const huge = Array.from({ length: 10_000 }, (_, index) => ({ file: `src/file-${index}.js` }));
  const controller = createGitSidebarStatusBatchController({ ttlMs: 30_000, now: () => 100_000 });
  const result = controller.read({
    projects: projects(1),
    getCached: () => ({
      isRepo: true,
      branch: 'main',
      dirty: true,
      sidebarDirty: true,
      ahead: 2,
      behind: 3,
      changedFiles: huge,
      stagedFiles: huge,
      remoteHealth: { huge },
    }),
    getUpdatedAt: () => 100_000,
  });

  const serialized = JSON.stringify(result);
  assert.ok(serialized.length < 500, `compact response unexpectedly grew to ${serialized.length} bytes`);
  assert.equal(serialized.includes('changedFiles'), false);
  assert.equal(serialized.includes('remoteHealth'), false);
});

test('status keys preserve configured slug casing', () => {
  const controller = createGitSidebarStatusBatchController({ ttlMs: 30_000 });
  const result = controller.read({
    projects: [{ slug: 'CaseSensitiveProject', cwd: 'C:\\repo' }],
    scheduleObservation: () => false,
  });
  assert.ok(result.statuses.CaseSensitiveProject);
  assert.equal(result.statuses.casesensitiveproject, undefined);
});

test('route is cache-only and an empty project set performs no Git work', () => {
  const routes = [];
  let runGitCalls = 0;
  const app = {
    get(path, ...handlers) { routes.push({ path, handlers }); },
    post() {},
    patch() {},
    delete() {},
  };
  mountGitRoutes({
    app,
    runGit: async () => { runGitCalls += 1; return { code: 1, stdout: '', stderr: '' }; },
    _gitProjectPath: () => null,
    requireLocalhost: (_req, _res, next) => next(),
    validateGitBranchName: async () => ({ ok: true }),
    validateGitFilePath: async () => ({ ok: true }),
    safeFinalizeGitPush: async () => ({ ok: true }),
    conflictState: new Map(),
    refreshConflictState: async () => {},
    config: { projects: {} },
    _queuePausedReasons: new Map(),
    setQueuePauseState: () => {},
    broadcastDeployEvent: () => {},
    reconcileStaleStashPauseWithLiveGit: async () => {},
  });

  const route = routes.find(entry => entry.path === '/api/git/sidebar-statuses');
  assert.ok(route);
  const response = {
    headers: {},
    set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    json(value) { this.body = value; return this; },
  };
  route.handlers.at(-1)({}, response);
  assert.deepEqual(response.body, {
    statuses: {},
    refresh: { scheduled: [], maxNewObservations: 2 },
  });
  assert.equal(runGitCalls, 0);

  const source = readFileSync(new URL('../src/routes/git.js', import.meta.url), 'utf8');
  const block = source.slice(
    source.indexOf("app.get('/api/git/sidebar-statuses'"),
    source.indexOf('// GET /api/git/startup-salvage-notices'),
  );
  assert.doesNotMatch(block, /Promise\.all|\bspawn(?:Sync)?\s*\(|\bexec(?:File)?Sync\s*\(/);
});
