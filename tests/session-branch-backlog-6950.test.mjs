import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { buildNeedsYouInventory } from '../src/needs-you.js';
import { createNeedsYouSessionBranchCache } from '../src/needs-you-session-branch-cache.js';
import { inspectSessionBranchBacklog } from '../src/session-branch-backlog.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  const command = ['commit', 'merge'].includes(args[0]) && !args.includes('--no-verify') ? [...args, '--no-verify'] : args;
  return String(execFileSync('git', command, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1', MEMTRACE_PRECOMMIT: 'off' },
  }) || '').trim();
}

function commit(worktree, file, content, message) {
  writeFileSync(join(worktree, file), content);
  git(worktree, ['add', '--', file]);
  git(worktree, ['commit', '-qm', message]);
  return git(worktree, ['rev-parse', 'HEAD']);
}

function addWorktree(root, branch, leaf) {
  const path = join(root, '.worktrees', leaf);
  mkdirSync(join(root, '.worktrees'), { recursive: true });
  git(root, ['worktree', 'add', '-b', branch, path, 'main']);
  return path;
}

test('session backlog reports unmerged and merged session refs in one read-only project row, excluding live worktrees', t => {
  const root = mkdtempSync(join(scratchRoot, 'session-branch-backlog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  const disabledHooks = join(root, '.git', 'hooks-disabled');
  mkdirSync(disabledHooks);
  git(root, ['config', 'core.hooksPath', disabledHooks]);
  commit(root, 'base.txt', 'base\n', 'base');

  const stranded = addWorktree(root, 'session/desktop/stranded', 'stranded');
  commit(stranded, 'stranded.txt', 'stranded\n', 'stranded session');
  git(root, ['worktree', 'remove', stranded, '--force']);

  git(root, ['branch', 'session/external/merged', 'main']);

  const salvage = addWorktree(root, 'fixture/salvage-source', 'salvage-source');
  const salvageTip = commit(salvage, 'salvage.txt', 'salvage\n', 'salvage session');
  git(root, ['worktree', 'remove', salvage, '--force']);
  git(root, ['update-ref', 'refs/salvage/session-external-salvaged', salvageTip]);

  const live = addWorktree(root, 'session/desktop/live', 'live');
  commit(live, 'live.txt', 'live\n', 'live session');

  const before = git(root, ['for-each-ref', '--format=%(refname)%09%(objectname)']);
  const inspection = inspectSessionBranchBacklog({ projectSlug: 'fixture', project: { path: root, canonicalBranch: 'main' } });
  const after = git(root, ['for-each-ref', '--format=%(refname)%09%(objectname)']);
  assert.equal(after, before, 'a full inspection must not mutate refs or branches');
  const detectorSource = readFileSync(resolve('src/session-branch-backlog.js'), 'utf8');
  assert.equal((detectorSource.match(/git\(projectRoot,/g) || []).length, 3, 'inspection uses three bounded Git batches, never one Git spawn per branch');
  assert.doesNotMatch(detectorSource, /['"](?:update-ref|push|merge)['"]|['"]branch['"],\s*['"]-[dD]/, 'the detector must not contain a Git write path');

  assert.equal(inspection.branches.some(item => item.name === 'session/desktop/live'), false, 'a branch checked out by a live worktree is excluded');
  const strandedRow = inspection.branches.find(item => item.name === 'session/desktop/stranded');
  assert.equal(strandedRow?.commitsAhead, 1);
  assert.equal(strandedRow?.touchedFileCount, 1);
  assert.equal(strandedRow?.safeToDelete, false);
  const mergedRow = inspection.branches.find(item => item.name === 'session/external/merged');
  assert.equal(mergedRow?.commitsAhead, 0);
  assert.equal(mergedRow?.safeToDelete, true);
  assert.ok(inspection.branches.some(item => item.ref === 'refs/salvage/session-external-salvaged'));

  const inventory = buildNeedsYouInventory({ sessionBranchesByProject: { fixture: inspection } });
  // #7472: a read-only backlog has no decision to make, so it is one System
  // activity row and never counts toward the Needs You badge.
  assert.equal(inventory.needsYou.length, 0, 'a read-only session backlog must not count as a Needs You decision');
  const backlogRows = inventory.reference.filter(item => item.kind === 'session_branch_backlog');
  assert.equal(backlogRows.length, 1, 'one project backlog must remain one System activity row');
  assert.equal(backlogRows[0].metadata.branches.length, inspection.branches.length);
});

test('session branch cache refreshes lazily and never more often than its hourly TTL', async () => {
  let clock = 0;
  let calls = 0;
  const cache = createNeedsYouSessionBranchCache({
    ttlMs: 60 * 60 * 1000,
    now: () => clock,
    inspectProject: async slug => {
      calls += 1;
      return { project: slug, branches: [] };
    },
  });
  const projects = { fixture: { path: resolve('.orbit/tmp/session-branch-cache-fixture'), canonicalBranch: 'main' } };
  cache.inspectProjects(projects);
  await cache.waitForIdle();
  cache.inspectProjects(projects);
  await cache.waitForIdle();
  assert.equal(calls, 1);
  clock += 60 * 60 * 1000;
  cache.inspectProjects(projects);
  await cache.waitForIdle();
  assert.equal(calls, 2);
  cache.dispose();
});
