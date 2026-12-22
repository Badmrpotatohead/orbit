import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';

import { getProjectDirPrefix } from '../src/external-sync.js';
import { readGitHistory } from '../src/git-bootstrap.js';
import { discoverProjectGit } from '../src/git-inspection.js';
import { inspectImportGitDirectory } from '../src/import-existing-clone.js';
import { projectSlugForMcpWrite } from '../src/mcp-session-worktree-provisioning.js';
import { isPathInsideWorkspace, workspacePathFor } from '../src/mcp-working-session.js';
import { physicalPathKey, physicalRelativePath, samePhysicalPath } from '../src/physical-path-identity.js';
import { inspectRemoteBackupEligibility } from '../src/project-remote-backup.js';
import {
  isRunWorktreePath,
  worktreeIsRegistered,
  worktreeIsRegisteredAsync,
} from '../src/worktree-run-isolation.js';

const scratchParent = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, 'project-path-alias-'));
const physical = join(scratch, 'physical');
const alias = join(scratch, 'alias');
const noHooks = join(scratch, 'no-hooks');
mkdirSync(physical);
mkdirSync(noHooks);
symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
const repository = join(realpathSync.native(physical), 'repo');
const configuredPath = join(alias, 'repo');
mkdirSync(repository);

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', windowsHide: process.platform === 'win32',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

git(repository, ['init']);
git(repository, ['config', 'user.email', 'orbit-test@example.invalid']);
git(repository, ['config', 'user.name', 'Orbit Test']);
writeFileSync(join(repository, 'README.md'), 'path alias fixture\n');
git(repository, ['add', 'README.md']);
git(repository, ['-c', `core.hooksPath=${noHooks}`, 'commit', '-m', 'Initialize alias fixture']);

test.after(() => {
  const parent = realpathSync.native(scratchParent);
  const target = realpathSync.native(scratch);
  assert.ok(target.startsWith(parent + sep), 'fixture cleanup stays inside Orbit scratch');
  rmSync(scratch, { recursive: true, force: true });
});

test('physical identity resolves a junction and its missing descendants', () => {
  assert.equal(samePhysicalPath(configuredPath, repository), true);
  assert.equal(physicalPathKey(join(configuredPath, 'new', 'file.txt')),
    physicalPathKey(join(repository, 'new', 'file.txt')));
  assert.equal(physicalRelativePath(repository, join(configuredPath, 'src')), 'src');
  assert.equal(physicalRelativePath(repository, scratch), null);
});

test('Git discovery and clone import accept the configured junction path', async () => {
  assert.equal(git(configuredPath, ['rev-parse', '--show-toplevel']).replaceAll('\\', '/'),
    repository.replaceAll('\\', '/'));
  assert.equal((await discoverProjectGit(configuredPath)).classification, 'repo_at_root');
  const runGit = async (cwd, args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', windowsHide: process.platform === 'win32',
    });
    return { stdout: result.status === 0 ? result.stdout : '' };
  };
  assert.equal((await inspectImportGitDirectory(configuredPath, { runGit })).kind, 'git_repo');
});

test('backup and external sync recognize Git root through the alias', async () => {
  const eligibility = await inspectRemoteBackupEligibility({
    path: configuredPath, git: { state: 'adopted' },
  }, { includePreview: false });
  assert.notEqual(eligibility.reason, 'repository_unavailable');
  assert.equal(getProjectDirPrefix(repository, configuredPath), '');
  assert.equal(getProjectDirPrefix(repository, join(configuredPath, 'src')), 'src/');
});

test('Git bootstrap scopes history at the repository root through the alias', async () => {
  const history = await readGitHistory({ repoPath: configuredPath });
  assert.equal(history.outcome, 'ok');
  assert.equal(history.pathPrefix, '.');
  assert.equal(history.commitCount, 1);
});

test('MCP routing and run-tree recognition accept the physical spelling', () => {
  const workspace = join(configuredPath, '.worktrees', 'sessions', 'sample');
  const physicalWorkspace = join(repository, '.worktrees', 'sessions', 'sample');
  assert.equal(isPathInsideWorkspace(physicalWorkspace, workspace), true);
  assert.equal(workspacePathFor(join(repository, 'src'), workspace, configuredPath),
    join(workspace, 'src'));
  assert.equal(projectSlugForMcpWrite({
    args: { path: join(repository, 'src') },
    projects: { orbit: { path: configuredPath } },
  }), 'orbit');
  assert.equal(isRunWorktreePath(configuredPath, join(repository, '.worktrees', 'run-q123'), 123), true);
  assert.equal(isRunWorktreePath(configuredPath, join(repository, '.worktrees', 'run-q124'), 123), false);
});

test('pool registration accepts a junction alias reported by Git under its physical path', async (t) => {
  const slotAlias = join(configuredPath, '.worktrees', 'dependency-pool', 'slot-7881');
  mkdirSync(join(configuredPath, '.worktrees', 'dependency-pool'), { recursive: true });
  git(configuredPath, ['worktree', 'add', '--detach', slotAlias, 'HEAD']);
  t.after(() => git(repository, ['worktree', 'remove', '--force', slotAlias]));

  const slotPhysical = realpathSync.native(slotAlias);
  const rawListing = git(repository, ['worktree', 'list', '--porcelain']);
  const logicalSlotLine = rawListing.split(/\r?\n/).find(line =>
    line.startsWith('worktree ') && line.endsWith('slot-7881'));
  assert.ok(logicalSlotLine, 'fixture registers the dependency-pool slot');
  // Git can preserve an added logical spelling, but the production registration
  // reports this slot through the junction target. Model that C:-to-D: output.
  const listing = rawListing.replace(logicalSlotLine, `worktree ${slotPhysical}`);
  const runGit = () => ({ ok: true, stdout: listing });
  const runGitAsync = async () => ({ ok: true, stdout: listing });

  // Repeated checks model retries after a slot is provisioned. The configured
  // path can use C: while Git reports the same junction target under D:.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.deepEqual(worktreeIsRegistered(configuredPath, slotAlias, runGit), { known: true, registered: true });
    assert.deepEqual(await worktreeIsRegisteredAsync(configuredPath, slotAlias, runGitAsync), { known: true, registered: true });
  }

  const unrelated = join(repository, 'unrelated-slot');
  mkdirSync(unrelated);
  assert.deepEqual(worktreeIsRegistered(configuredPath, unrelated, runGit), { known: true, registered: false });
  assert.deepEqual(await worktreeIsRegisteredAsync(configuredPath, unrelated, runGitAsync), { known: true, registered: false });

  const unresolved = String.fromCharCode(0);
  assert.deepEqual(worktreeIsRegistered(configuredPath, unresolved, runGit), { known: false, registered: false });
  assert.deepEqual(await worktreeIsRegisteredAsync(configuredPath, unresolved, runGitAsync), { known: false, registered: false });

  const unresolvedListing = `worktree ${unresolved}\n`;
  assert.deepEqual(worktreeIsRegistered(configuredPath, slotAlias, () => ({ ok: true, stdout: unresolvedListing })),
    { known: false, registered: false });
  assert.deepEqual(await worktreeIsRegisteredAsync(configuredPath, slotAlias,
    async () => ({ ok: true, stdout: unresolvedListing })), { known: false, registered: false });
});

test('workspace containment rejects a link that leaves the worktree', () => {
  const workspace = join(configuredPath, 'workspace');
  const outside = join(scratch, 'outside');
  mkdirSync(workspace);
  mkdirSync(outside);
  symlinkSync(outside, join(workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(isPathInsideWorkspace(join(workspace, 'escape', 'file.txt'), workspace), false);
});
