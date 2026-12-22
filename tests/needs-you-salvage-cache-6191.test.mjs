// Prompt #6191 — Needs You must read salvage state without spawning Git.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { createNeedsYouSalvageCache } from '../src/needs-you-salvage-cache.js';
import { parkCanonicalOverlay } from '../src/needs-you-actions.js';
import { countRunBranchGitSpawns, listSalvageRefs } from '../src/run-branch-reconciler.js';
import { readWindowsWslReadiness, refreshWindowsWslReadiness } from '../src/windows-wsl-readiness.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1', MEMTRACE_PRECOMMIT: 'off' },
  });
  if (!allowFailure && result.status !== 0) throw new Error(String(result.stderr || result.stdout || 'git failed').trim());
  return result;
}

function runGit(cwd, args) {
  const result = git(cwd, args, { allowFailure: true });
  return Promise.resolve({ status: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal });
}

function initRepo(root) {
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-qm', 'base']);
}

test('warm GET /api/needs-you salvage projection spawns no Git and writer invalidation refreshes the next snapshot', async t => {
  const root = mkdtempSync(join(scratchRoot, 'needs-you-salvage-cache-'));
  const emptyRoot = mkdtempSync(join(scratchRoot, 'needs-you-salvage-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => rmSync(emptyRoot, { recursive: true, force: true }));
  initRepo(root);
  initRepo(emptyRoot);
  const projects = {
    fixture: { path: root, canonicalBranch: 'main' },
    empty: { path: emptyRoot, canonicalBranch: 'main' },
  };
  const cache = createNeedsYouSalvageCache({
    inspectProject: (slug, project) => listSalvageRefs({ projectSlug: slug, project }),
  });
  t.after(() => cache.dispose());

  const cold = cache.inspectProjects(projects);
  assert.deepEqual(cold.salvageRefsByProject, { fixture: [], empty: [] });
  assert.deepEqual(cold.inspectionPendingProjects.map(item => item.project), ['fixture', 'empty']);
  await cache.waitForIdle();

  const warm = countRunBranchGitSpawns(() => cache.inspectProjects(projects));
  assert.equal(warm.gitSpawns, 0, 'the warm Needs You projection does not call listSalvageRefs');
  assert.deepEqual(warm.value.salvageRefsByProject.empty, listSalvageRefs({ projectSlug: 'empty', project: projects.empty }));

  writeFileSync(join(root, 'base.txt'), 'changed\n');
  const parked = await parkCanonicalOverlay({
    projectSlug: 'fixture',
    project: projects.fixture,
    runGit,
    now: new Date('2026-08-10T12:00:00.000Z'),
  });
  await cache.waitForIdle();
  const refreshed = cache.inspectProjects(projects);
  assert.ok(refreshed.salvageRefsByProject.fixture.some(item => item.ref === parked.ref));
  assert.deepEqual(refreshed.salvageRefsByProject.fixture, listSalvageRefs({ projectSlug: 'fixture', project: projects.fixture }));

  cache.inspectProjects({ fixture: projects.fixture });
  assert.equal(cache.size(), 1, 'cache entries are pruned to the configured project list');

  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const routeStart = server.indexOf('const _serveNeedsYouInventory');
  const routeEnd = server.indexOf("app.post('/api/maintenance/scrub-log-credentials'", routeStart);
  assert.notEqual(routeStart, -1);
  assert.notEqual(routeEnd, -1);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /inspectCachedNeedsYouSalvageRefs\(projects\)/);
  assert.doesNotMatch(route, /listSalvageRefs|execFileSync|spawnSync|spawn\(/);
});

test('WSL readiness is process-cached and changes only through the explicit refresh hook', () => {
  let calls = 0;
  const run = () => {
    calls += 1;
    return { status: 0, stdout: Buffer.from('Ubuntu-24.04  Running  2\n', 'utf8') };
  };
  const first = refreshWindowsWslReadiness({ platform: 'win32', run });
  const cached = readWindowsWslReadiness();
  assert.strictEqual(cached, first);
  assert.equal(calls, 1);
  const refreshed = refreshWindowsWslReadiness({ platform: 'win32', run });
  assert.notStrictEqual(refreshed, first);
  assert.equal(calls, 2);
});

test('cold salvage inspection is capped at two concurrent projects', async t => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const cache = createNeedsYouSalvageCache({
    maxConcurrency: 2,
    inspectProject: async () => {
      calls += 1;
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return [];
    },
  });
  t.after(() => cache.dispose());
  cache.inspectProjects(Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [`project-${index}`, { path: join(process.cwd(), `fixture-${index}`) }]),
  ));
  await cache.waitForIdle();
  assert.equal(calls, 40);
  assert.ok(peak <= 2, `expected at most two concurrent inspections, saw ${peak}`);
});
