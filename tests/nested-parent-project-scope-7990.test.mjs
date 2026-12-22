// Companion to nested-parent-project-7990.test.mjs (#7990): parent-scope
// refusal, the run commit scope guard and the nested dependency pool. Split
// out unchanged because one file overran the 240s per-file budget (#7961).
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

test('unapproved parent changes are refused before integration; named parent reconciliation extends only that run', async () => {
  const f = fixture();
  try {
    const { ownership } = await launch(f, 1450);
    writeFileSync(join(ownership.worktreePath, 'unrelated.txt'), 'forbidden\n');
    git(ownership.worktreePath, ['add', 'unrelated.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[TellSafe] Prompt #7990 — forbidden parent']);
    f.db.prepare('UPDATE prompts SET commit_verified_hash=? WHERE id=1450').run(git(ownership.worktreePath, ['rev-parse', 'HEAD']));
    const result = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.project, queueRowId: 1450, runGit: defaultRunGit });
    assert.equal(result.reason, 'outside-project-scope');
    assert.equal(git(f.repo, ['show', 'master:unrelated.txt']), 'parent base');
    const authority = projectRepositoryBoundary(f.project);
    const scoped = resolveNestedProjectScope(authority, 'Inspect StudioAnchor background.\nUpdate `../unrelated.txt`');
    assert.deepEqual(scoped.allowedRepositoryPaths, ['TellSafe', 'unrelated.txt']);
    assert.equal(repositoryPathAllowed('other.txt', { ...authority, ...scoped }), false);
    assert.equal(repositoryPathAllowed('unrelated.txt', { ...authority, ...scoped }), true);
    assert.deepEqual(resolveNestedProjectScope(authority, 'Reconcile the implemented StudioAnchor engine and module branches').allowedRepositoryPaths, ['TellSafe', '']);
    assert.deepEqual(resolveNestedProjectScope(authority, 'Reconcile StudioAnchor-copy branches').allowedRepositoryPaths, ['TellSafe']);
    assert.deepEqual(resolveNestedProjectScope(authority, 'Reconcile studioanchor branches').allowedRepositoryPaths, ['TellSafe', '']);
    assert.deepEqual(resolveNestedProjectScope(authority, 'Do not edit StudioAnchor branches.\nThe bug might update StudioAnchor branches.').allowedRepositoryPaths, ['TellSafe']);
    const external = resolveNestedProjectScope(authority, `Inspect \"${f.target}\"`);
    const inspectParent = resolveNestedProjectScope(authority, 'Inspect the StudioAnchor repository');
    assert.deepEqual(inspectParent.allowedRepositoryPaths, ['TellSafe']);
    assert.deepEqual(inspectParent.externalReadPaths, [authority.repositoryRoot]);
    assert.deepEqual(external.externalReadPaths, [realpathSync.native(f.target)]);
    assert.deepEqual(external.externalWritePaths, []);
    const reconcileExternal = resolveNestedProjectScope(authority, `Reconcile \"${f.target}\"`);
    assert.deepEqual(reconcileExternal.externalWritePaths, [realpathSync.native(f.target)]);
    assert.deepEqual(reconcileExternal.allowedRepositoryPaths, ['TellSafe']);
    const refused = await removeOwnedWorktree({ projectRoot: f.project, worktreePath: f.repo, ownership: { rowActive: false, ownerPid: null }, log: () => {} });
    assert.equal(refused.reason, 'invalid-worktree-target');
    assert.ok(existsSync(join(f.repo, '.git', 'HEAD')));
  } finally { f.close(); }
});
test('run commit hook refuses staged parent paths and allows scoped project paths', async () => {
  const f = fixture();
  try {
    const { ownership, cwd } = await launch(f, 1451);
    const recorder = await provisionRunCommitRecorder({ queueRowId: 1451, project: 'tellsafe', worktreePath: cwd,
      baselineCommit: ownership.baselineCommit, runToken: ownership.runToken,
      queueDbPath: join(f.root, 'queue.sqlite'), recordsRoot: join(f.root, 'records'), repositoryScope: ownership });
    const message = join(f.root, 'commit-message');
    writeFileSync(message, 'scope guard fixture');
    const guard = () => spawnSync(process.execPath, [join(recorder.runDir, 'guard-commit-message.cjs'), join(recorder.runDir, 'request.json'), message], { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    writeFileSync(join(ownership.worktreePath, 'unrelated.txt'), 'parent mutation\n');
    git(ownership.worktreePath, ['add', 'unrelated.txt']);
    const refusal = guard();
    assert.equal(refusal.status, 1, refusal.stderr);
    assert.match(refusal.stderr, /outside this registered project/);
    git(ownership.worktreePath, ['reset', '--', 'unrelated.txt']);
    writeFileSync(join(cwd, 'app.txt'), 'scoped mutation\n');
    git(cwd, ['add', 'app.txt']);
    const accepted = guard();
    assert.equal(accepted.status, 0, accepted.stderr);
  } finally { f.close(); }
});
test('nested dependency pool provisions, reuses and cleans inside TellSafe and ignores parent manifests', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.project, 'package.json'), '{}\n');
    writeFileSync(join(f.repo, 'package.json'), '{"name":"parent"}\n');
    git(f.repo, ['add', 'TellSafe/package.json', 'package.json']);
    git(f.repo, ['commit', '-m', 'dependency fixture']);
    const baseline = git(f.repo, ['rev-parse', 'HEAD']);
    const fingerprint = dependencySourceFingerprintAtCommit(f.project, baseline);
    writeFileSync(join(f.repo, 'package.json'), '{"name":"changed parent"}\n');
    git(f.repo, ['add', 'package.json']); git(f.repo, ['commit', '-m', 'parent-only dependencies']);
    assert.equal(dependencySourceFingerprintAtCommit(f.project, git(f.repo, ['rev-parse', 'HEAD'])), fingerprint);
    const worktreeConfig = { dependencyMode: 'pool', canarySlots: 1, nativeRuntime: 'node', nativeModules: [], provision: { command: 'fixture-install', args: [] } };
    const pool = provisionDependencyPool({ db: f.db, slug: 'tellsafe', projectRoot: f.project, baselineCommit: baseline,
      worktreeConfig,
      spawnImpl: (command, args, options) => {
        assert.ok([command, ...args].join(' ').includes('fixture-install'));
        assert.ok(options.cwd.endsWith('TellSafe'));
        mkdirSync(join(options.cwd, 'node_modules'), { recursive: true });
        writeFileSync(join(options.cwd, 'node_modules', 'installed.txt'), 'installed\n');
        return { status: 0, stdout: '', stderr: '' };
      }, verifyNative: ({ worktreePath }) => { assert.ok(worktreePath.endsWith('TellSafe')); return { ok: true }; } });
    assert.equal(pool.provisioned, 1);
    assert.ok(existsSync(join(pool.slots[0].worktreePath, 'TellSafe', 'node_modules', 'installed.txt')));
    f.db.prepare("INSERT INTO prompts (id, project, status, content, metadata) VALUES (1452, 'tellsafe', 'running', 'Update TellSafe app.', '{}')").run();
    const context = await prepareRunClaimContextAsync({ projectRoot: f.project,
      projectEntry: { settings: { worktree: worktreeConfig } }, candidateRow: f.db.prepare('SELECT * FROM prompts WHERE id=1452').get() });
    makeIsolationClaimHook({ slug: 'tellsafe', projectRoot: f.project, ...context, dependencyMode: 'pool', poolSlotLimit: 1 })(f.db, 1452);
    const ownership = getRunLifecycle(f.db, 1452).ownership;
    assert.ok(ownership.slotId);
    const reused = await provisionRunWorktreeAsync({ db: f.db, projectRoot: f.project, ownership, worktreeConfig,
      verifyNative: async ({ worktreePath }) => { assert.ok(worktreePath.endsWith('TellSafe')); return { ok: true }; } });
    assert.equal(reused.pooled, true);
    const dependencies = join(reused.worktreePath, 'TellSafe', 'node_modules', 'installed.txt');
    assert.equal(readFileSync(dependencies, 'utf8'), 'installed\n');
    clearRunOwnerProcess(f.db, 1452);
    const returned = await cleanupRunWorktree({ db: f.db, projectRoot: f.repo, queueRowId: 1452, worktreeConfig,
      ownerIsLive: false, detectPersistentServices: async () => [], runGit: defaultRunGit });
    assert.equal(returned.returned, true, JSON.stringify(returned));
    assert.equal(returned.rebuilt, false, JSON.stringify(returned));
    assert.equal(readFileSync(dependencies, 'utf8'), 'installed\n');
  } finally { f.close(); }
});
