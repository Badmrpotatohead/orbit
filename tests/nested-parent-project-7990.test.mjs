import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { projectRepositoryBoundary, projectPathInWorktree, resolveNestedProjectScope, repositoryPathAllowed } from '../src/project-repository-boundary.js';
import { prepareRunClaimContextAsync, makeIsolationClaimHook, getRunLifecycle, provisionRunWorktreeAsync, chooseExecutionRoot, isManagedRunTreePath, clearRunOwnerProcess, cleanupRunWorktree, RUN_OWNER_MARKER, defaultRunGit, dependencySourceFingerprintAtCommit, provisionDependencyPool } from '../src/worktree-run-isolation.js';
import { integrateRunCommitTransaction, projectCompletionEntry } from '../src/worktree-run-integration.js';
import { resolveLinkedWorktreeGitBoundary, prepareLinkedWorktreeGitPolicy, preflightLinkedWorktreeGitAsync } from '../src/linked-worktree-git-boundary.js';
import { discoverProjectGit, resolveProjectGitPublishMetadata } from '../src/git-inspection.js';
import { projectGitSetupPresentation } from '../src/project-registration.js';
import { isProjectGitRepo } from '../src/system-metrics.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';
import { provisionRunCommitRecorder } from '../src/run-commit-record.js';
import { summarizeGitStatus } from '../src/git-status-summary.js';
import { resolveGitExcludePath, ensureGitExcludeEntryAsync } from '../src/git-exclude.js';
import { scratch, git, fixture, launch } from './helpers/nested-parent-7990-fixture.mjs';

test('nested-parent launch, Git boundary, project health, scoped integration, completion and cleanup preserve dirty canonical parent', async () => {
  const f = fixture();
  try {
    const { ownership, cwd, boundary } = await launch(f, 1449);
    assert.equal((await discoverProjectGit(f.project)).classification, 'parent_repo');
    assert.equal(await isProjectGitRepo('nested-parent-fixture', f.project), true);
    const health = await summarizeGitStatus(async (args, cwd) => defaultRunGit(cwd, args), f.project);
    assert.equal(health.gitRelationship, 'nested_parent_repo');
    assert.equal(health.head, ownership.baselineCommit);
    assert.equal(projectGitSetupPresentation({ state: 'nested_parent_repo', head: ownership.baselineCommit }).setupReady, true);
    assert.equal((await resolveProjectGitPublishMetadata(f.project)).branch, 'master');
    const policy = prepareLinkedWorktreeGitPolicy({ boundary, queueRowId: 1449, runner: 'codex' });
    assert.ok(policy.args.includes('approval_policy="never"'));
    assert.ok(policy.args.some(arg => arg.includes('extends=":workspace"')));
    assert.ok(policy.args.some(arg => arg.includes(JSON.stringify(realpathSync.native(cwd).replaceAll('\\', '/')) + '="write"')));
    assert.ok(!policy.args.some(arg => arg.includes(JSON.stringify(boundary.worktree.replaceAll('\\', '/')) + '="write"')));
    const claude = prepareLinkedWorktreeGitPolicy({ boundary, queueRowId: 1449, runner: 'claude', platform: 'darwin' });
    const filesystem = JSON.parse(claude.args[1]).sandbox.filesystem;
    assert.ok(filesystem.allowWrite.includes(realpathSync.native(cwd)));
    assert.ok(!filesystem.allowWrite.includes(boundary.worktree));
    assert.ok(filesystem.denyRead.includes(boundary.repository));
    const probe = await preflightLinkedWorktreeGitAsync({ boundary, queueRowId: 1449, launch: { runner: 'codex', executablePath: 'codex', cwd, args: policy.args }, runCanaryAsync: async invocation => {
      assert.equal(invocation.cwd, cwd);
      const result = spawnSync(process.execPath, [invocation.gitMetadataProbe.scriptPath], { cwd, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return { ok: true, gitMetadataAvailable: true };
    } });
    assert.equal(probe.ok, true, probe.reason);
    writeFileSync(join(cwd, 'app.txt'), 'updated\n');
    git(cwd, ['add', '--', 'app.txt']);
    assert.equal(git(cwd, ['diff', '--cached', '--name-only']), 'TellSafe/app.txt');
    git(cwd, ['commit', '-m', '[TellSafe] Prompt #7990 — update']);
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    f.db.prepare('UPDATE prompts SET commit_verified_hash=?, commit_verified_at=CURRENT_TIMESTAMP WHERE id=1449').run(commit);
    clearRunOwnerProcess(f.db, 1449);
    const result = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.project, queueRowId: 1449, cleanupBranch: false, runGit: defaultRunGit });
    assert.equal(result.state, 'integrated', JSON.stringify(result));
    assert.equal(git(f.repo, ['show', 'master:TellSafe/app.txt']), 'updated');
    assert.equal(readFileSync(join(f.repo, 'unrelated.txt'), 'utf8'), 'dirty canonical parent\n');
    assert.equal(git(f.repo, ['diff', '--cached', '--name-only']), '');
    f.db.prepare("UPDATE prompts SET status='completed', report_status='Shipped', terminal_reason=? WHERE id=1449").run(JSON.stringify({ state: 'SHIPPED' }));
    const projection = await projectCompletionEntry({ db: f.db, projectRoot: f.project, queueRowId: 1449, promptNumber: '7990', description: 'nested fixture', runGit: defaultRunGit, syncCanonicalWorktree: async () => ({ ok: true }) });
    assert.ok(['projected', 'already-projected'].includes(projection.state), JSON.stringify(projection));
    assert.match(git(f.repo, ['show', 'master:TellSafe/COMPLETION_LOG.md']), /7990/);
    const cleaned = await cleanupRunWorktree({ db: f.db, projectRoot: f.project, queueRowId: 1449, ownerIsLive: false, detectPersistentServices: async () => [], detectWorktreeProcesses: async () => [], runGit: defaultRunGit });
    assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.ok(existsSync(join(f.repo, '.git', 'HEAD')));
    assert.equal(readFileSync(join(f.repo, 'unrelated.txt'), 'utf8'), 'dirty canonical parent\n');
    assert.equal(existsSync(join(f.project, '.git')), false);
    assert.equal(realpathSync.native(f.link), realpathSync.native(f.target));
    assert.equal(readFileSync(join(f.link, 'keep.txt'), 'utf8'), 'preserve linked target\n');
  } finally { f.close(); }
});
test('standalone repository authority and execution cwd remain unchanged', () => {
  const f = fixture();
  try {
    const authority = projectRepositoryBoundary(f.repo);
    assert.equal(authority.projectRelativePath, '');
    assert.equal(projectPathInWorktree(join(f.repo, '.worktrees', 'run-q1'), authority), join(f.repo, '.worktrees', 'run-q1'));
    assert.equal(chooseExecutionRoot({ projectRoot: f.repo, isolatedRunWorktree: 'assigned' }), 'assigned');
  } finally { f.close(); }
});
