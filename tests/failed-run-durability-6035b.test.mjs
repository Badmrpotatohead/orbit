import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  clearRunOwnerProcess,
  commitDirtyRunWorktreeForDurability,
  defaultRunGit,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

function git(cwd, args) {
  const result = defaultRunGit(cwd, args, { timeout: 120_000 });
  assert.equal(result.ok, true, result.stderr || result.stdout);
  return result.stdout.trim();
}

test('a nonzero isolated-run exit commits dirty implementation work to its run branch before integration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-failed-run-6035b-'));
  const repo = join(root, 'repo');
  const db = new DatabaseSync(':memory:');
  try {
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'master']);
    git(repo, ['config', 'user.email', 'fixture@orbit.local']);
    git(repo, ['config', 'user.name', 'Orbit Fixture']);
    writeFileSync(join(repo, 'implementation.txt'), 'baseline\n', 'utf8');
    git(repo, ['add', '--', 'implementation.txt']);
    git(repo, ['commit', '-m', 'baseline']);
    const baseline = git(repo, ['rev-parse', 'HEAD']).toLowerCase();

    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
      prompt_number TEXT, launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
      reported_commit_hash TEXT, terminal_reason TEXT, sandbox_session_id INTEGER,
      cwd_override TEXT, coordinator_id INTEGER
    )`);
    db.prepare("INSERT INTO prompts (id, project, status, metadata, prompt_number) VALUES (6035, 'orbit', 'failed', '{}', '6035')").run();
    const ownership = makeIsolationClaimHook({
      slug: 'orbit', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
    })(db, 6035);
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 6035, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'implementation.txt'), 'finished despite exit one\n', 'utf8');
    writeFileSync(join(ownership.worktreePath, 'new-implementation.txt'), 'also durable\n', 'utf8');
    clearRunOwnerProcess(db, 6035);

    const durability = await commitDirtyRunWorktreeForDurability({
      projectRoot: repo,
      queueRowId: 6035,
      ownership,
      promptNumber: '6035',
    });
    assert.equal(durability.ok, true, JSON.stringify(durability));
    assert.equal(durability.committed, true);
    assert.deepEqual(durability.changedPaths, ['implementation.txt', 'new-implementation.txt']);
    assert.equal(git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase(), durability.commitHash);
    assert.equal(git(repo, ['show', `${durability.commitHash}:implementation.txt`]), 'finished despite exit one');
    assert.equal(git(repo, ['show', '-s', '--format=%ae', durability.commitHash]), 'orbit@sivants.local');
    assert.equal(git(repo, ['show', '-s', '--format=%an', durability.commitHash]), 'Orbit Recovery');

    const integration = await integrateIsolatedRun({
      db,
      projectRoot: repo,
      queueRowId: 6035,
      attributedCommit: durability.commitHash,
      processExit: { exitCode: 1, signal: null, killedByMonitor: false },
      cleanupBranch: false,
    });
    assert.equal(integration.state, 'integrated', JSON.stringify(integration));
    assert.equal(git(repo, ['show', 'refs/heads/master:implementation.txt']), 'finished despite exit one');
    assert.equal(readFileSync(join(ownership.worktreePath, 'implementation.txt'), 'utf8'), 'finished despite exit one\n');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 6035').get().status, 'failed');
    assert.equal(getRunLifecycle(db, 6035).state, RUN_LIFECYCLE_STATES.INTEGRATED);
  } finally {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});
