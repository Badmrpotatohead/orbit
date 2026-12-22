import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

import { validateWorkspaceBranchSettings } from '../src/config.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { pushProjectDefaultBranch } from '../src/needs-you-actions.js';
import { resolveCanonicalBranch } from '../src/run-branch-reconciler.js';
import { coordinateShipGroupGit } from '../src/ship-group-git.js';
import { isReservedWorkspaceBranch } from '../src/worktree-run-integration.js';
import { configuredCanonicalBranchForProject, recoverStaleRunBranch } from '../src/worktree-run-isolation.js';
import { detectSandboxDefaultBranch } from '../src/sandbox-runner.js';

process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
process.env.GIT_CONFIG_VALUE_0 = '/dev/null';

const scratchRoot = resolve('.orbit/tmp');

function repo(t) {
  const root = mkdtempSync(join(scratchRoot, 'workspace-reserved-6460-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'developer/reserved-v3']);
  git(['config', 'user.name', 'Orbit Fixture']);
  git(['config', 'user.email', 'fixture@orbit.local']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(['add', 'base.txt']);
  git(['commit', '-qm', 'base']);
  return { root, git };
}

test('#6460 config validation accepts distinct arbitrary refs and rejects missing, invalid, or equal identities', () => {
  const valid = { projects: { fixture: {
    gitPublish: { branch: 'published/config-v3' },
    settings: { worktree: { workspaceBranch: 'developer/config-v3' } },
  } } };
  assert.equal(validateWorkspaceBranchSettings(valid), true);
  for (const project of [
    { gitPublish: {}, settings: { worktree: { workspaceBranch: 'developer/config-v3' } } },
    { gitPublish: { branch: 'published/config-v3' }, settings: { worktree: { workspaceBranch: 'bad..ref' } } },
    { gitPublish: { branch: 'same/config-v3' }, settings: { worktree: { workspaceBranch: 'same/config-v3' } } },
  ]) assert.throws(() => validateWorkspaceBranchSettings({ projects: { fixture: project } }));
  assert.equal(validateWorkspaceBranchSettings({ projects: { legacy: {} } }), true);
});

test('#6460 configured workspaces derive canonical truth from gitPublish rather than checkout settings', () => {
  assert.equal(configuredCanonicalBranchForProject({
    gitPublish: { branch: 'published/authority-v3' },
    settings: { worktree: { canonicalBranch: 'stale/legacy-v3', workspaceBranch: 'developer/authority-v3' } },
  }), 'published/authority-v3');
  assert.equal(configuredCanonicalBranchForProject({ settings: { worktree: { canonicalBranch: 'legacy/attached-v3' } } }), 'legacy/attached-v3');
});

test('#6460 needs-you default fallback never selects or pushes the configured workspace branch', async t => {
  const f = repo(t);
  const calls = [];
  const runGit = async (cwd, args, options) => {
    calls.push(args);
    try { return { status: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8' }), stderr: '' }; }
    catch (error) { return { status: Number(error.status) || 1, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') }; }
  };
  await assert.rejects(pushProjectDefaultBranch({
    projectSlug: 'fixture',
    project: { path: f.root, settings: { worktree: { workspaceBranch: 'developer/reserved-v3' } } },
    runGit,
  }), /No local canonical\/default branch/);
  assert.equal(calls.some(args => args[0] === 'push'), false);
});

test('#6460 canonical fallback resolver excludes the configured workspace branch', t => {
  const f = repo(t);
  assert.throws(() => resolveCanonicalBranch(f.root, {
    path: f.root,
    settings: { worktree: { workspaceBranch: 'developer/reserved-v3' } },
  }), /No local canonical\/default branch/);
});

test('#6460 ship promotion refuses the exact configured workspace branch before any Git mutation', async () => {
  const calls = [];
  await assert.rejects(coordinateShipGroupGit({
    projectRoot: '/fixture',
    project: {
      gitPublish: { branch: 'published/ship-v3' },
      settings: { worktree: { workspaceBranch: 'developer/ship-v3' } },
    },
    shipBranch: 'developer/ship-v3',
    version: '3.0.0',
    allSucceeded: true,
    runGit: async args => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; },
  }), error => error.code === 'SHIP_WORKSPACE_BRANCH_RESERVED');
  assert.deepEqual(calls, []);
});

test('#6460 run cleanup reserves only the exact configured workspace branch', () => {
  const config = { workspaceBranch: 'developer/cleanup-v3' };
  assert.equal(isReservedWorkspaceBranch(config, 'developer/cleanup-v3'), true);
  assert.equal(isReservedWorkspaceBranch(config, 'orbit/run-6460'), false);
  assert.equal(isReservedWorkspaceBranch(config, 'orbit/chain-6460'), false);
  assert.equal(isReservedWorkspaceBranch({}, 'developer/cleanup-v3'), false);
});

test('#6460 stale run recovery cannot retire a configured workspace ref', async () => {
  const result = await recoverStaleRunBranch({
    projectRoot: '/fixture', queueRowId: 6460,
    ownership: { runBranch: 'developer/stale-v3', baselineCommit: 'a'.repeat(40) },
    worktreeConfig: { workspaceBranch: 'developer/stale-v3' },
    runGit: () => { throw new Error('Git must not run for a reserved workspace ref'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, 'preserved');
  assert.equal(result.reason, 'reserved-workspace-branch');
});

test('#6460 sandbox default selection uses published truth instead of the workspace checkout', t => {
  const f = repo(t);
  f.git(['branch', 'published/sandbox-v3']);
  assert.equal(detectSandboxDefaultBranch(f.root, {
    gitPublish: { branch: 'published/sandbox-v3' },
    settings: { worktree: { workspaceBranch: 'developer/reserved-v3' } },
  }), 'published/sandbox-v3');
});

test('#6460 workspace status copy distinguishes clean, dirty, and unpublished commits without escalation', () => {
  const base = {
    project: 'fixture', registeredPath: '/fixture', relationship: 'equal',
    dirtyPaths: [], uniqueWorkspaceCommits: [], lastReconciledAt: '2026-08-16T12:00:00.000Z',
  };
  const clean = buildNeedsYouInventory({ workspaceLifecycles: [base] });
  assert.equal(clean.needsYou.length, 0);
  assert.equal(clean.reference[0].title, 'Project workspace');
  assert.deepEqual(clean.reference[0].actions, []);
  const dirty = buildNeedsYouInventory({ workspaceLifecycles: [{ ...base, dirtyPaths: ['draft.txt'] }] });
  assert.equal(dirty.needsYou.length, 0);
  assert.equal(dirty.reference[0].title, 'Your local edits were left untouched');
  assert.equal(dirty.reference[0].actions[0].type, 'ask-apollo');
  const ahead = buildNeedsYouInventory({ workspaceLifecycles: [{
    ...base, relationship: 'ahead', uniqueWorkspaceCommits: [{ hash: 'a'.repeat(40), subject: 'local draft' }],
  }] });
  assert.equal(ahead.needsYou.length, 0);
  assert.equal(ahead.reference[0].title, "Local edits haven't been published");
  assert.equal(ahead.reference[0].metadata.uniqueWorkspaceCommits[0].subject, 'local draft');
});
