// Shared fixture for the #7990 nested-parent project suites (#7961).
//
// A real StudioAnchor-shaped parent repository with the TellSafe project
// nested inside it, a dirty canonical parent and a linked directory, plus the
// real launch path that provisions an isolated run worktree. Split out of
// nested-parent-project-7990.test.mjs so its tests can live in two files: one
// file overran the 240s per-file budget on a loaded Windows machine, where each
// git process measured 0.5-3s.
import assert from 'node:assert/strict';
import { spawnGit } from './git.mjs';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './sqlite.mjs';
import { prepareRunClaimContextAsync, makeIsolationClaimHook, getRunLifecycle, provisionRunWorktreeAsync, chooseExecutionRoot, isManagedRunTreePath, RUN_OWNER_MARKER } from '../../src/worktree-run-isolation.js';
import { resolveLinkedWorktreeGitBoundary } from '../../src/linked-worktree-git-boundary.js';
import { resolveGitExcludePath, ensureGitExcludeEntryAsync } from '../../src/git-exclude.js';

export const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
// Moved from the test file unchanged in effect, now through the shared
// sanitizing helper (#5936) so the move adds no raw git spawn site.
export function git(cwd, args) {
  const result = spawnGit(cwd, ['-c', 'core.hooksPath=/dev/null', ...args], { extraEnv: { GIT_TERMINAL_PROMPT: '0' }, spawnOpts: { timeout: 30000 } });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
}
export function fixture() {
  const root = mkdtempSync(join(scratch, 'nested-parent-'));
  const repo = join(root, 'StudioAnchor');
  const project = join(repo, 'TellSafe');
  mkdirSync(project, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(project, 'app.txt'), 'base\n');
  writeFileSync(join(project, 'COMPLETION_LOG.md'), '<!-- Orbit Compact Log — one line per entry, newest first -->\n<!-- Full notes: COMPLETION_LOG.archive.md -->\n');
  writeFileSync(join(repo, 'unrelated.txt'), 'parent base\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base']);
  writeFileSync(join(repo, 'unrelated.txt'), 'dirty canonical parent\n');
  const target = join(root, 'linked-target');
  mkdirSync(target);
  writeFileSync(join(target, 'keep.txt'), 'preserve linked target\n');
  const link = join(repo, 'existing-link');
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const db = new DatabaseSync(join(root, 'queue.sqlite'));
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, content TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER, launch_state TEXT,
    commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT, terminal_reason TEXT,
    report_status TEXT, report_summary TEXT, prompt_number TEXT, authoritative_prompt_number TEXT)`);
  return { root, repo, project, db, link, target, close() {
    // Always reach the root delete (#8045): a junction left under .orbit/tmp makes
    // a later `git worktree remove` of the enclosing worktree fail part way. On
    // Windows unlinkSync can refuse a directory junction; rmdir removes the link
    // only, and recursive rm unlinks a junction without following it.
    try { db.close(); } catch { /* already closed */ }
    try { unlinkSync(link); } catch { try { rmdirSync(link); } catch { /* rm below unlinks it */ } }
    assert.ok(root.startsWith(scratch));
    rmSync(root, { recursive: true, force: true });
  } };
}
export async function launch(f, id, content = 'Update TellSafe app.') {
  f.db.prepare("INSERT INTO prompts (id, project, status, content, metadata, prompt_number) VALUES (?, 'tellsafe', 'running', ?, '{}', '7990')").run(id, content);
  const context = await prepareRunClaimContextAsync({ projectRoot: f.project, projectEntry: { settings: { worktree: { dependencyMode: 'none', nativeModules: [] } } }, candidateRow: f.db.prepare('SELECT * FROM prompts WHERE id=?').get(id) });
  assert.equal(context.repositoryAuthority.repositoryRoot, realpathSync.native(f.repo));
  assert.equal(context.repositoryAuthority.projectRelativePath, 'TellSafe');
  makeIsolationClaimHook({ slug: 'tellsafe', projectRoot: f.project, ...context })(f.db, id);
  const ownership = getRunLifecycle(f.db, id).ownership;
  const provisioned = await provisionRunWorktreeAsync({ db: f.db, projectRoot: f.project, ownership });
  const cwd = chooseExecutionRoot({ projectRoot: f.project, isolatedRunWorktree: provisioned.worktreePath, repositoryAuthority: ownership });
  assert.equal(cwd, join(ownership.worktreePath, 'TellSafe'));
  assert.equal(isManagedRunTreePath(f.project, cwd, id), true);
  assert.equal(existsSync(join(cwd, '.git')), false);
  assert.equal(git(cwd, ['rev-parse', '--show-toplevel']).replaceAll('\\', '/'), realpathSync.native(ownership.worktreePath).replaceAll('\\', '/'));
  assert.equal(git(cwd, ['status', '--porcelain']), `?? ${RUN_OWNER_MARKER}`);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: ownership.worktreePath, projectPath: cwd, repositoryRoot: ownership.repositoryRoot, queueRowId: id, allowedRepositoryPaths: ownership.allowedRepositoryPaths });
  assert.equal(boundary.ok, true, boundary.reason);
  assert.equal(boundary.commonDir, realpathSync.native(join(f.repo, '.git')));
  assert.equal(realpathSync.native(resolveGitExcludePath(cwd)), realpathSync.native(join(f.repo, '.git', 'info', 'exclude')));
  assert.equal(await ensureGitExcludeEntryAsync(cwd, '.orbit/tmp/'), true);
  return { context, ownership, cwd, boundary };
}
