import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  assertExternalWorktreeCreation, managedWorktreeKind, managedWorktreeMigrationFile,
  managedWorktreeRoot, registerManagedWorktreeLocation,
} from '../src/managed-worktree-locations.js';
import {
  clearRunOwnerProcess, dependencyPoolSlotPath, dependencyTreeFingerprint, ensureRunLifecycleSchema,
  getRunLifecycle, isManagedRunTreePath, makeIsolationClaimHook, provisionDependencyPool,
  provisionRunWorktree, reconcileDependencyPoolSlotPath, runWorktreePathForRow, transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import {
  cleanupIntegratedRunBranch, integrateIsolatedRun, integrationWorktreePathFor,
  recordIntegrationPushAndSettle,
} from '../src/worktree-run-integration.js';
import { provisionSessionWorktree, sessionWorktreePath, SESSION_OWNER_MARKER } from '../src/session-worktree-isolation.js';
import { classifyWorktreeKind, inventoryWorktrees } from '../src/worktree-reaper.js';
import { isSanctionedProjectCwd } from '../src/coordinator-cwd.js';
import { isSanctionedIsolatedExecutionRoot } from '../src/worktree-guard-retirement.js';
import { listLinkedWorktreeCandidates } from '../src/worktree-linked-dependencies.js';
import { physicalPathKey, physicalRelativePath } from '../src/physical-path-identity.js';
import { projectRepositoryBoundary } from '../src/project-repository-boundary.js';

function gitResult(cwd, args, options = {}) {
  const env = { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1', GIT_TERMINAL_PROMPT: '0', ...options.env };
  delete env.GIT_INDEX_FILE;
  const child = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  return { ok: child.status === 0, status: child.status,
    stdout: options.trimOutput === false ? String(child.stdout || '') : String(child.stdout || '').trim(),
    stderr: String(child.stderr || child.error?.message || '') };
}
function git(cwd, args) {
  const result = gitResult(cwd, args);
  assert.equal(result.ok, true, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-external-8278-'));
  const repo = join(directory, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(repo, 'fixture.test.js'), 'export const fixture = true;\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.orbit/\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"external-fixture","type":"module"}\n');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(repo, 'provision.mjs'), "import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('node_modules', {recursive:true}); writeFileSync('node_modules/private.txt', 'private');\n");
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'fixture']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']);
  const registration = registerManagedWorktreeLocation(repo, { projectId: 'project-external-fixture' });
  const roots = new Set([registration.root]);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT,
    terminal_reason TEXT, sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    verdict TEXT, report_status TEXT, implementation_completeness TEXT, prompt_number TEXT)`);
  ensureRunLifecycleSchema(db);
  const worktreeConfig = { isolation: 'required', dependencyMode: 'pool', canarySlots: 2,
    nativeRuntime: 'node', nativeModules: [],
    provision: { command: process.execPath, args: ['provision.mjs'], timeoutMs: 30_000 }, prepare: null };
  t.after(() => {
    db.close();
    // Fixture-owned UUID roots only; never delete the shared .orbit-worktrees base.
    for (const root of roots) {
      assert.notEqual(resolve(root), dirname(dirname(root)));
      assert.equal(physicalRelativePath(repo, root), null);
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  return { directory, repo, db, roots, baselineCommit, worktreeConfig, slug: 'fixture', projectRoot: repo,
    runGit: gitResult, verifyNative: () => ({ ok: true }) };
}

function finalizationResolver(f) {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function resolveFinalizationProjectRoot(slug, candidatePath) {');
  const end = source.indexOf('  function _schedulePostPushRemoteReverification', start);
  return new Function('config', 'resolve', '_normalizeFinalizationPath', '_isoIsManagedRunTreePath',
    '_isoIsRecordedRunTreePath', 'getDb', 'projectRepositoryBoundary',
    `${source.slice(start, end)}; return resolveFinalizationProjectRoot;`)(
    { projects: { fixture: { path: f.repo } } }, resolve, physicalPathKey, isManagedRunTreePath,
    () => false, () => f.db, projectRepositoryBoundary);
}

for (const mode of ['none', 'pool']) test(`external ${mode} task attributes, integrates, publishes and settles`, async t => {
  const f = fixture(t);
  git(f.directory, ['init', '--bare', join(f.directory, 'origin.git')]);
  git(f.repo, ['remote', 'add', 'origin', join(f.directory, 'origin.git')]);
  git(f.repo, ['push', '-u', 'origin', 'master']);
  if (mode === 'pool') provisionDependencyPool(f);
  f.db.prepare("INSERT INTO prompts (id, project, status, metadata, prompt_number) VALUES (8278, 'fixture', 'running', '{}', '8278')").run();
  const ownership = makeIsolationClaimHook({ slug: f.slug, projectRoot: f.repo,
    canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: mode })(f.db, 8278);
  provisionRunWorktree({ ...f, ownership, worktreeConfig: mode === 'pool' ? f.worktreeConfig : null });
  assert.equal(physicalRelativePath(f.repo, ownership.worktreePath), null);
  assert.equal(isSanctionedProjectCwd(f.repo, ownership.worktreePath), true);
  assert.equal(isSanctionedIsolatedExecutionRoot(f.repo, ownership.worktreePath), true);
  transitionRunLifecycle(f.db, 8278, 'running');
  writeFileSync(join(ownership.worktreePath, 'task.txt'), 'external task\n');
  git(ownership.worktreePath, ['add', '--', 'task.txt']);
  git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #8278 — external fixture']);
  const rootInfo = finalizationResolver(f)('fixture', ownership.worktreePath);
  assert.equal(rootInfo.ok, true, JSON.stringify(rootInfo));
  const commit = git(rootInfo.gitRoot, ['rev-parse', 'HEAD']);
  assert.match(git(rootInfo.gitRoot, ['show', '-s', '--format=%s', commit]), /Prompt #8278/);
  f.db.prepare('UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 8278').run(commit, commit);
  clearRunOwnerProcess(f.db, 8278);
  const outcome = await integrateIsolatedRun({ ...f, queueRowId: 8278, promptNumber: 8278,
    worktreeConfig: mode === 'pool' ? f.worktreeConfig : null });
  assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
  assert.equal(outcome.result.implementationCommit, commit);
  assert.equal(physicalRelativePath(f.repo, integrationWorktreePathFor(f.repo)), null);
  git(f.repo, ['push', 'origin', 'master']);
  git(f.repo, ['fetch', 'origin']);
  assert.equal(gitResult(f.repo, ['merge-base', '--is-ancestor', commit, 'origin/master']).ok, true);
  const settled = recordIntegrationPushAndSettle({ ...f, queueRowId: 8278, pushed: true,
    settle: push => {
      assert.equal(push.state, 'complete');
      f.db.prepare("UPDATE prompts SET status = 'completed', verdict = 'shipped' WHERE id = 8278").run();
      return { applied: true };
    } });
  assert.equal(settled.push.ok, true, JSON.stringify(settled));
  assert.equal(f.db.prepare('SELECT verdict FROM prompts WHERE id = 8278').get().verdict, 'shipped');
  const cleanup = await cleanupIntegratedRunBranch({ ...f, queueRowId: 8278,
    worktreeConfig: mode === 'pool' ? f.worktreeConfig : null, ownerIsLive: async () => false });
  assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
  assert.equal(getRunLifecycle(f.db, 8278).state, 'cleaned');
  assert.equal(existsSync(join(f.repo, '.worktrees')), false);
  assert.doesNotMatch(readFileSync(join(f.repo, '.git', 'info', 'exclude'), 'utf8'), /^\.worktrees\/$/m);
});

function discoveredTests(root) {
  const found = [];
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.test\.js$/.test(entry.name)) found.push(relative(root, path));
    }
  };
  walk(root);
  return found.sort();
}

test('Next.js-style recursive test discovery is unchanged after run, pool and session provisioning', async t => {
  const f = fixture(t);
  const before = discoveredTests(f.repo);
  f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (8, 'fixture', 'running', '{}')").run();
  const ownership = makeIsolationClaimHook({ slug: f.slug, projectRoot: f.repo,
    canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit })(f.db, 8);
  provisionRunWorktree({ ...f, ownership });
  provisionDependencyPool(f);
  const session = await provisionSessionWorktree({ projectRoot: f.repo, sessionId: 'discovery', kind: 'desktop', runGit: gitResult });
  assert.equal(managedWorktreeKind(f.repo, session.worktreePath), 'session');
  assert.deepEqual(discoveredTests(f.repo), before);
  assert.equal(existsSync(join(f.repo, '.worktrees')), false);
});

function legacySlot(f, slotId = 1) {
  const path = join(f.repo, '.worktrees', 'dependency-pool', `slot-${slotId}`);
  mkdirSync(dirname(path), { recursive: true });
  git(f.repo, ['worktree', 'add', '--detach', path, f.baselineCommit]);
  mkdirSync(join(path, 'node_modules'));
  writeFileSync(join(path, 'node_modules', 'private.txt'), 'private');
  const fingerprint = dependencyTreeFingerprint(path);
  f.db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, dependency_fingerprint, created_at, updated_at)
    VALUES ('fixture', ?, ?, 'available', ?, 'fixture', 'fixture')`).run(slotId, path, fingerprint);
  return path;
}

test('free legacy slot moves through Git and retains its private dependency tree', t => {
  const f = fixture(t);
  const old = legacySlot(f);
  const inode = statSync(join(old, 'node_modules', 'private.txt')).ino;
  const result = reconcileDependencyPoolSlotPath(f.db, { ...f, slotId: 1 });
  assert.equal(result.worktree_path, dependencyPoolSlotPath(f.repo, 1));
  assert.equal(result.state, 'available');
  assert.equal(existsSync(old), false);
  assert.equal(statSync(join(result.worktree_path, 'node_modules', 'private.txt')).ino, inode);
  assert.equal(existsSync(managedWorktreeMigrationFile(f.repo, 1)), false);
});

test('interruption before or after Git move retains the old record and recoverable migration evidence', t => {
  const f = fixture(t);
  const old = legacySlot(f);
  const read = () => f.db.prepare('SELECT worktree_path FROM worktree_dependency_pool WHERE slot_id = 1').get().worktree_path;
  assert.throws(() => reconcileDependencyPoolSlotPath(f.db, { ...f, slotId: 1,
    runGit(cwd, args, options) {
      if (args[0] === 'worktree' && args[1] === 'move') throw new Error('interrupted before move');
      return gitResult(cwd, args, options);
    } }), /interrupted before move/);
  assert.equal(existsSync(old), true);
  assert.equal(read(), old);
  assert.throws(() => reconcileDependencyPoolSlotPath(f.db, { ...f, slotId: 1,
    runGit(cwd, args, options) {
      const result = gitResult(cwd, args, options);
      if (args[0] === 'worktree' && args[1] === 'move' && result.ok) throw new Error('interrupted after move');
      return result;
    } }), /interrupted after move/);
  assert.equal(read(), old, 'database never loses the original location before successful publication');
  const journal = JSON.parse(readFileSync(managedWorktreeMigrationFile(f.repo, 1), 'utf8'));
  assert.equal(journal.from, old);
  assert.equal(existsSync(journal.to), true);
  const recovered = reconcileDependencyPoolSlotPath(f.db, { ...f, slotId: 1 });
  assert.equal(recovered.worktree_path, journal.to);
  assert.equal(recovered.state, 'available');
});

test('owned, dirty and unmerged legacy copies coexist with external copies and stay visible', async t => {
  const f = fixture(t);
  const old = legacySlot(f);
  f.db.prepare("UPDATE worktree_dependency_pool SET owner_queue_row_id = 99, state = 'owned' WHERE slot_id = 1").run();
  assert.equal(reconcileDependencyPoolSlotPath(f.db, { ...f, slotId: 1 }).worktree_path, old);
  f.db.prepare("UPDATE worktree_dependency_pool SET owner_queue_row_id = NULL, state = 'available' WHERE slot_id = 1").run();
  writeFileSync(join(old, 'author.txt'), 'keep');
  assert.equal(reconcileDependencyPoolSlotPath(f.db, { ...f, slotId: 1 }).worktree_path, old);
  git(old, ['add', 'author.txt']);
  git(old, ['commit', '-m', 'unpublished legacy work']);
  assert.equal(reconcileDependencyPoolSlotPath(f.db, { ...f, slotId: 1 }).worktree_path, old);
  f.db.prepare("UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = 99 WHERE slot_id = 1").run();
  provisionDependencyPool(f);
  const external = f.db.prepare('SELECT worktree_path FROM worktree_dependency_pool WHERE slot_id = 2').get().worktree_path;
  const inventory = await inventoryWorktrees({ ...f, canonicalRef: 'refs/heads/master', scanJunctions: false });
  assert.equal(inventory.ok, true);
  assert.ok(inventory.entries.some(entry => physicalPathKey(entry.path) === physicalPathKey(old) && entry.kind === 'pool' && !entry.reapable));
  assert.ok(inventory.entries.some(entry => physicalPathKey(entry.path) === physicalPathKey(external) && entry.kind === 'pool'));
  assert.equal(readFileSync(join(old, 'author.txt'), 'utf8'), 'keep');
});

test('same slugs, renamed registrations, recreated registrations and monorepo subprojects have stable separate roots', t => {
  const f = fixture(t);
  const original = managedWorktreeRoot(f.repo);
  assert.equal(registerManagedWorktreeLocation(f.repo, { projectId: 'project-external-fixture' }).root, original);
  const recreated = registerManagedWorktreeLocation(f.repo, { projectId: 'project-recreated-fixture' }).root;
  f.roots.add(recreated);
  assert.notEqual(recreated, original);
  const app = join(f.repo, 'apps', 'callback');
  const other = join(f.repo, 'packages', 'callback');
  mkdirSync(app, { recursive: true });
  mkdirSync(other, { recursive: true });
  const bootstrap = managedWorktreeRoot(app);
  const left = registerManagedWorktreeLocation(app, { projectId: 'registration-left' }).root;
  assert.equal(left, bootstrap, 'first stable binding preserves pre-launch recovery locations');
  const right = registerManagedWorktreeLocation(other, { projectId: 'registration-right' }).root;
  f.roots.add(left); f.roots.add(right);
  assert.notEqual(left, right);
  for (const root of [left, right]) assert.equal(physicalRelativePath(f.repo, root), null);
  writeFileSync(join(app, 'app.test.js'), 'app');
  git(f.repo, ['add', 'apps/callback/app.test.js']);
  git(f.repo, ['commit', '-m', 'nested app fixture']);
  const tree = runWorktreePathForRow(app, 41);
  provisionRunWorktree({ projectRoot: app, runGit: gitResult, ownership: {
    ...projectRepositoryBoundary(app), queueRowId: 41, runBranch: 'run/q41', runToken: 'nested',
    worktreePath: tree, baselineCommit: git(f.repo, ['rev-parse', 'HEAD']),
  } });
  const cwd = join(tree, 'apps', 'callback');
  assert.equal(readFileSync(join(cwd, 'app.test.js'), 'utf8'), 'app');
  assert.equal(isManagedRunTreePath(app, cwd, 41), true);
  assert.equal(isSanctionedProjectCwd(app, cwd), true);
  assert.equal(isSanctionedProjectCwd(other, cwd), false);
  assert.equal(isManagedRunTreePath(f.repo, join(dirname(dirname(left)), 'unrelated', 'run-q41')), false);
});

test('legacy marker-backed sessions resume and dependency readers enumerate both locations without the pool', async t => {
  const f = fixture(t);
  const external = sessionWorktreePath(f.repo, 'desktop', 'legacy');
  const legacy = join(f.repo, '.worktrees', 'sessions', external.split(/[\\/]/).at(-1));
  mkdirSync(dirname(legacy), { recursive: true });
  git(f.repo, ['worktree', 'add', '--detach', legacy, f.baselineCommit]);
  // Derive the actual identity using one disposable new session's owner record.
  const fresh = await provisionSessionWorktree({ projectRoot: f.repo, sessionId: 'fresh', kind: 'desktop', runGit: gitResult });
  const identityHash = (await import('node:crypto')).createHash('sha256').update('desktop\0legacy').digest('hex').slice(0, 10);
  const branch = `session/desktop/legacy-${identityHash}`;
  git(legacy, ['checkout', '-b', branch]);
  writeFileSync(join(legacy, SESSION_OWNER_MARKER), JSON.stringify({ kind: 'desktop', sessionId: 'legacy', branch, ownerPid: process.pid }));
  const resumed = await provisionSessionWorktree({ projectRoot: f.repo, sessionId: 'legacy', kind: 'desktop', runGit: gitResult });
  assert.equal(resumed.worktreePath, legacy);
  assert.equal(resumed.reused, true);
  const candidates = listLinkedWorktreeCandidates(f.repo);
  assert.ok(candidates.some(item => item.worktreePath === legacy));
  assert.ok(candidates.some(item => item.worktreePath === fresh.worktreePath));
  assert.ok(candidates.every(item => !item.worktreePath.includes('dependency-pool')));
  assert.equal(classifyWorktreeKind(f.repo, fresh.worktreePath), 'session');
});

test('unsafe external setup blocks creation and preserves user worktrees and exclude entries', t => {
  const f = fixture(t);
  const exclude = join(f.repo, '.git', 'info', 'exclude');
  writeFileSync(exclude, '# user rule\n.worktrees/\n');
  mkdirSync(join(f.repo, '.worktrees', 'my-review'), { recursive: true });
  writeFileSync(join(f.repo, '.worktrees', 'my-review', 'user.txt'), 'user');
  assert.throws(() => registerManagedWorktreeLocation(f.repo, { externalRoot: join(f.repo, 'copies') }),
    error => error.code === 'EXTERNAL_WORKTREE_SETUP_BLOCKED' && /outside your Git repository/.test(error.message));
  const original = managedWorktreeRoot(f.repo);
  assert.throws(() => registerManagedWorktreeLocation(f.repo, { externalRoot: join(f.directory, 'elsewhere') }), /existing copies behind/);
  assert.equal(managedWorktreeRoot(f.repo), original, 'setup cannot repoint an established location');
  assert.throws(() => assertExternalWorktreeCreation(f.repo, join(f.repo, '.worktrees', 'run-q1')), /cannot create a working copy/);
  assert.equal(readFileSync(exclude, 'utf8'), '# user rule\n.worktrees/\n');
  assert.equal(readFileSync(join(f.repo, '.worktrees', 'my-review', 'user.txt'), 'utf8'), 'user');
});
