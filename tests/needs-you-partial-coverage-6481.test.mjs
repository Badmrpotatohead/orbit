import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  inspectNeedsYouProjectSalvageRefs,
  partitionProjectsForInspection,
  PROJECT_INSPECTION_SKIP_NOT_GIT,
} from '../src/project-inspection-authority.js';
import { createNeedsYouRemoteCache } from '../src/needs-you-remote-cache.js';
import { createNeedsYouSalvageCache } from '../src/needs-you-salvage-cache.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import {
  needsYouEmptyHeadline,
  renderNeedsYouModalBody,
  respondToNeedsYouInventory,
  respondToNeedsYouRequestFailure,
} from '../src/needs-you-coverage.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function initRepo(root) {
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'file.txt'), 'base\n');
  git(root, ['add', '--', 'file.txt']);
  git(root, ['commit', '--no-verify', '-qm', 'base']);
}

function pendingApproval(id, project) {
  return {
    id,
    project,
    status: 'pending_approval',
    prompt_number: String(648100 + id),
    content: `[${project}] Prompt #${648100 + id} — fixture ${id}`,
    created_at: '2026-08-17T00:00:00.000Z',
  };
}

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function send(response) {
  const res = fakeRes();
  return res.status(response.status).json(response.body);
}

test('#6481 existing non-Git directories are skipped without Git inspection', () => {
  const root = mkdtempSync(join(scratchRoot, 'needs-you-6481-partition-'));
  const healthy = join(root, 'healthy');
  const notGit = join(root, 'orrery');
  mkdirSync(healthy);
  mkdirSync(notGit);
  initRepo(healthy);
  writeFileSync(join(notGit, 'readme.txt'), 'not a repo\n');
  const calls = [];
  const projects = {
    healthy: { path: healthy },
    orrery: { path: notGit },
  };
  try {
    const result = inspectNeedsYouProjectSalvageRefs(projects, {
      inspectProject: slug => {
        calls.push(slug);
        return [{ ref: `refs/salvage/${slug}` }];
      },
    });
    assert.deepEqual(calls, ['healthy']);
    assert.deepEqual(Object.keys(result.ownedProjects), ['healthy']);
    assert.equal(result.skippedProjects.length, 1);
    assert.equal(result.skippedProjects[0].project, 'orrery');
    assert.equal(result.skippedProjects[0].reason, PROJECT_INSPECTION_SKIP_NOT_GIT);
    assert.equal(result.inspectionErrors.length, 0);
    assert.equal(partitionProjectsForInspection(projects).ownedProjects.orrery, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6481 healthy finding plus registered non-Git directory returns HTTP 200 and stays complete', () => {
  const root = mkdtempSync(join(scratchRoot, 'needs-you-6481-skip-'));
  const healthy = join(root, 'healthy');
  const notGit = join(root, 'orrery');
  mkdirSync(healthy);
  mkdirSync(notGit);
  initRepo(healthy);
  const projects = {
    healthy: { path: healthy },
    orrery: { path: notGit },
  };
  try {
    const salvage = inspectNeedsYouProjectSalvageRefs(projects, {
      inspectProject: () => [],
    });
    const inventory = buildNeedsYouInventory({ rows: [pendingApproval(1, 'healthy')] });
    const res = send(respondToNeedsYouInventory({
      salvageInspection: salvage,
      remoteInspection: { skippedProjects: salvage.skippedProjects, inspectionErrors: [], inspectionPendingProjects: [] },
      inventory,
      generatedAt: '2026-08-17T12:00:00.000Z',
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.count, 1);
    assert.equal(res.body.countIsComplete, true);
    assert.equal(res.body.items[0].project, 'healthy');
    assert.equal(res.body.items[0].kind, 'pending_approval');
    assert.deepEqual(res.body.inspectionErrors, []);
    assert.equal(res.body.skippedProjects[0].project, 'orrery');
    assert.equal(res.body.skippedProjects[0].reason, 'not-git-repository');
    assert.deepEqual(res.body.inspectionPendingProjects, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6481 salvage and remote caches never inspect a registered non-Git directory', async () => {
  const root = mkdtempSync(join(scratchRoot, 'needs-you-6481-cache-'));
  const healthy = join(root, 'healthy');
  const notGit = join(root, 'orrery');
  mkdirSync(healthy);
  mkdirSync(notGit);
  initRepo(healthy);
  const salvageCalls = [];
  const remoteCalls = [];
  const salvage = createNeedsYouSalvageCache({
    inspectProject: async slug => {
      salvageCalls.push(slug);
      return [];
    },
  });
  const remote = createNeedsYouRemoteCache({
    inspectProject: async slug => {
      remoteCalls.push(slug);
      return { state: 'no-remote', hasCommit: true, reachable: false };
    },
  });
  try {
    const projects = { healthy: { path: healthy }, orrery: { path: notGit } };
    salvage.inspectProjects(projects);
    remote.inspectProjects(projects);
    await Promise.all([salvage.waitForIdle(), remote.waitForIdle()]);
    const salvageWarm = salvage.inspectProjects(projects);
    const remoteWarm = remote.inspectProjects(projects);
    assert.deepEqual(salvageCalls, ['healthy']);
    assert.deepEqual(remoteCalls, ['healthy']);
    assert.equal(salvageWarm.skippedProjects[0].reason, 'not-git-repository');
    assert.equal(remoteWarm.skippedProjects[0].reason, 'not-git-repository');
    assert.equal(salvageWarm.inspectionErrors.length, 0);
    assert.equal(remoteWarm.inspectionErrors.length, 0);
  } finally {
    salvage.dispose();
    remote.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6481 an eligible Git inspection failure returns HTTP 200 with partial coverage', async () => {
  const root = mkdtempSync(join(scratchRoot, 'needs-you-6481-fail-'));
  const healthy = join(root, 'healthy');
  const broken = join(root, 'broken');
  mkdirSync(healthy);
  mkdirSync(broken);
  initRepo(healthy);
  initRepo(broken);
  const salvage = createNeedsYouSalvageCache({
    inspectProject: async slug => {
      if (slug === 'broken') throw new Error('broken: git for-each-ref failed');
      return [];
    },
  });
  try {
    const projects = { healthy: { path: healthy }, broken: { path: broken } };
    salvage.inspectProjects(projects);
    await salvage.waitForIdle();
    const salvageInspection = salvage.inspectProjects(projects);
    const inventory = buildNeedsYouInventory({
      rows: [pendingApproval(2, 'healthy'), pendingApproval(3, 'broken')],
    });
    const res = send(respondToNeedsYouInventory({
      salvageInspection,
      remoteInspection: { skippedProjects: [], inspectionErrors: [], inspectionPendingProjects: [] },
      inventory,
      generatedAt: '2026-08-17T12:00:00.000Z',
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.count, 2);
    assert.equal(res.body.countIsComplete, false);
    assert.deepEqual(res.body.items.map(item => item.project).sort(), ['broken', 'healthy']);
    assert.equal(res.body.inspectionErrors.length, 1);
    assert.equal(res.body.inspectionErrors[0].project, 'broken');
    assert.match(res.body.inspectionErrors[0].error, /for-each-ref failed/);
    assert.deepEqual(res.body.skippedProjects, []);
  } finally {
    salvage.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6481 partial zero is No known items plus the inspection warning, not a proven global zero', () => {
  const coverage = {
    countIsComplete: false,
    inspectionErrors: [{ project: 'broken', error: 'permission denied' }],
    inspectionPendingProjects: [],
  };
  const markup = renderNeedsYouModalBody({ items: [], coverage });
  assert.match(markup, /No known items/);
  assert.doesNotMatch(markup, /Nothing needs you/);
  assert.match(markup, /Some projects could not be inspected/);
  assert.match(markup, /broken: permission denied/);
  assert.equal(needsYouEmptyHeadline({ countIsComplete: true }), 'Nothing needs you');
  assert.equal(needsYouEmptyHeadline(coverage), 'No known items');
});

test('#6481 the modal renders known findings while displaying the partial-coverage warning', () => {
  const coverage = {
    countIsComplete: false,
    inspectionErrors: [{ project: 'broken', error: 'index file corrupt' }],
    inspectionPendingProjects: [],
  };
  const markup = renderNeedsYouModalBody({
    items: [{ key: 'queue:healthy:2', title: 'Approve Prompt #648102', project: 'healthy' }],
    coverage,
  });
  assert.match(markup, /data-needs-you-coverage-warning/);
  assert.match(markup, /Some projects could not be inspected/);
  assert.match(markup, /Approve Prompt #648102/);
  assert.match(markup, /broken: index file corrupt/);
  assert.doesNotMatch(markup, /Nothing needs you/);
});

test('#6481 a fully successful inspection preserves the complete count and has no warning', () => {
  const inventory = buildNeedsYouInventory({ rows: [pendingApproval(4, 'healthy')] });
  const res = send(respondToNeedsYouInventory({
    salvageInspection: { skippedProjects: [], inspectionErrors: [], inspectionPendingProjects: [] },
    remoteInspection: { skippedProjects: [], inspectionErrors: [], inspectionPendingProjects: [] },
    inventory,
    generatedAt: '2026-08-17T12:00:00.000Z',
  }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.countIsComplete, true);
  assert.equal(res.body.count, 1);
  const markup = renderNeedsYouModalBody({
    items: res.body.items,
    coverage: {
      countIsComplete: true,
      inspectionErrors: [],
      inspectionPendingProjects: [],
    },
  });
  assert.doesNotMatch(markup, /data-needs-you-coverage-warning/);
  assert.doesNotMatch(markup, /Some projects could not be inspected/);
  const empty = renderNeedsYouModalBody({
    items: [],
    coverage: { countIsComplete: true, inspectionErrors: [], inspectionPendingProjects: [] },
  });
  assert.match(empty, /Nothing needs you/);
  assert.doesNotMatch(empty, /No known items/);
});

test('#6481 a central inventory failure still returns a request-level error', () => {
  const res = send(respondToNeedsYouRequestFailure(new Error('database is locked')));
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.count, null);
  assert.match(res.body.error, /database is locked/);
});

test('#6481 GET /api/needs-you and the modal consume partial coverage instead of a project-scoped 503', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const routeStart = server.indexOf("app.get('/api/needs-you'");
  const routeEnd = server.indexOf("app.post('/api/needs-you/dismiss'", routeStart);
  assert.notEqual(routeStart, -1);
  assert.notEqual(routeEnd, -1);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /respondToNeedsYouInventory/);
  assert.match(route, /respondToNeedsYouRequestFailure/);
  assert.doesNotMatch(route, /status\(503\)/);
  assert.doesNotMatch(route, /will not report a false zero/);
  assert.match(dashboard, /data-needs-you-coverage-warning/);
  assert.match(dashboard, /No known items/);
  assert.match(dashboard, /Some projects could not be inspected/);
  assert.match(dashboard, /countIsComplete/);
  assert.match(dashboard, /Nothing needs you/);
  assert.match(dashboard, /Orbit could not prove the Needs You count/);
});
