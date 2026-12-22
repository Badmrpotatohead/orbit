import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  buildRunEvidenceFromWorktree,
  compareRepositorySnapshot,
  createRepositorySnapshot,
  OVERLAP_OUTCOME,
} from '../src/repository-snapshot.js';
import {
  cleanupRunWorktree,
  getRunLifecycle,
  makeIsolationClaimHook,
  preserveDirtyRunWorktree,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { resolveVerdict } from '../src/queue.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-5992-'));
const PREV_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREV_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREV_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function git(cwd, args, { allowFailure = false, env = {} } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off', ...env };
  delete childEnv.GIT_INDEX_FILE;
  Object.assign(childEnv, env);
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.error?.message || result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function baseRepo(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'owned.txt'), 'old baseline\n');
  git(repo, ['add', '--', 'owned.txt']);
  git(repo, ['commit', '-m', 'old baseline']);
  return { root, repo, oldBaseline: git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase() };
}

function fakePromptDb(promptNumber = '5992', launchAttemptId = 'attempt-q10200') {
  return {
    prepare() {
      return { get: () => ({ project: 'orbit', prompt_number: promptNumber, launch_attempt_id: launchAttemptId }) };
    },
  };
}

const PROMPTS_DDL = `CREATE TABLE prompts (
  id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
  prompt_number TEXT, launch_attempt_id TEXT, launch_state TEXT,
  commit_verified_hash TEXT, reported_commit_hash TEXT, run_commit_hash TEXT,
  integrated_commit_hash TEXT, integration_method TEXT, integration_base_hash TEXT,
  integrated_at TEXT, integration_push_state TEXT, push_confirmed_at TEXT, expected_outcome TEXT,
  terminal_reason TEXT, sandbox_session_id INTEGER, cwd_override TEXT,
  coordinator_id INTEGER
)`;

test('q10200/#5934: an older approval snapshot cannot misclassify files owned by a newer isolated launch', async () => {
  const { root, repo, oldBaseline } = baseRepo('baseline-mismatch-');
  const worktree = join(root, 'run-worktree');
  const snapshotsDir = join(root, 'snapshots');
  try {
    git(repo, ['worktree', 'add', '-b', 'run/q10200', worktree, oldBaseline]);
    const snapshot = await createRepositorySnapshot({
      repositoryRoot: worktree,
      snapshotsDir,
      rootQueueRowId: 10200,
      authoritativePromptNumber: 5934,
    });

    writeFileSync(join(repo, 'dependency.txt'), 'dependency shipped\n');
    git(repo, ['add', '--', 'dependency.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #5932 — dependency']);
    const actualLaunchBaseline = git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
    git(worktree, ['merge', '--ff-only', 'master']);
    writeFileSync(join(worktree, 'owned.txt'), 'active isolated run work\n');
    writeFileSync(join(worktree, 'new-owned.txt'), 'uncommitted task output\n');

    const runEvidence = await buildRunEvidenceFromWorktree({
      repositoryRoot: worktree,
      baselineCommit: actualLaunchBaseline,
      snapshotBaseline: snapshot.head,
    });
    const comparison = await compareRepositorySnapshot({ snapshot, repositoryRoot: worktree, runEvidence });

    assert.notEqual(comparison.outcome, OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED);
    assert.equal(
      comparison.classifications.find(row => row.path === 'owned.txt')?.owned,
      true,
      JSON.stringify({ runEvidence, comparison }, null, 2),
    );
    assert.equal(
      comparison.classifications.find(row => row.path === 'new-owned.txt')?.owned,
      true,
      JSON.stringify({ runEvidence, comparison }, null, 2),
    );
    assert.equal(runEvidence['dependency.txt']?.source, 'isolated-launch-baseline-advance');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const scenario of [
  'agent exits without a report',
  'agent reports failure',
  'finalizer observes concurrent/unattributed evidence',
]) {
  test(`${scenario}: dirty isolated work is preserved as a restorable Git artifact`, async () => {
    const { root, repo, oldBaseline } = baseRepo(`preserve-${scenario.replace(/[^a-z]+/gi, '-')}-`);
    const worktree = join(root, 'worktree');
    try {
      git(repo, ['worktree', 'add', '-b', `run/q${Math.floor(Math.random() * 1_000_000) + 20000}`, worktree, oldBaseline]);
      const runBranch = git(worktree, ['branch', '--show-current']).stdout;
      writeFileSync(join(worktree, 'owned.txt'), `${scenario}\n`);
      writeFileSync(join(worktree, 'untracked.txt'), 'recover me\n');
      const ownership = {
        runToken: `token-${scenario}`,
        runBranch,
        worktreePath: worktree,
        baselineCommit: oldBaseline,
        canonicalRef: 'refs/heads/master',
        launchAttemptId: 'attempt-q10200',
        promptNumber: '5934',
      };
      const recovery = await preserveDirtyRunWorktree({
        db: fakePromptDb('5934'), projectRoot: repo, queueRowId: 10200, ownership,
      });
      assert.equal(recovery.ok, true, JSON.stringify(recovery));
      assert.equal(recovery.preserved, true);
      assert.deepEqual(recovery.changedPaths, ['owned.txt', 'untracked.txt']);
      assert.equal(git(repo, ['rev-parse', '--verify', `${recovery.recoveryRef}^{commit}`]).stdout, recovery.recoveryCommit);

      const restored = join(root, 'restored');
      git(repo, ['worktree', 'add', '--detach', restored, oldBaseline]);
      git(restored, ['apply', '--index', recovery.patchPath]);
      assert.equal(readFileSync(join(restored, 'owned.txt'), 'utf8').replace(/\r\n/g, '\n'), `${scenario}\n`);
      assert.equal(readFileSync(join(restored, 'untracked.txt'), 'utf8').replace(/\r\n/g, '\n'), 'recover me\n');
      const manifest = JSON.parse(readFileSync(recovery.manifestPath, 'utf8'));
      assert.equal(manifest.queueRowId, 10200);
      assert.equal(manifest.promptNumber, '5934');
      assert.equal(manifest.launchAttemptId, 'attempt-q10200');
      assert.equal(manifest.baselineCommit, oldBaseline);
      assert.equal(manifest.runBranch, runBranch);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('restart cleanup preserves dirty work before removal and the artifact survives the removed worktree', async () => {
  const { root, repo, oldBaseline } = baseRepo('restart-cleanup-');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(PROMPTS_DDL);
    db.prepare(`INSERT INTO prompts
      (id, project, status, metadata, prompt_number, launch_attempt_id, expected_outcome)
      VALUES (10200, 'orbit', 'failed', '{}', '5934', 'attempt-q10200', 'commit')`).run();
    const hook = makeIsolationClaimHook({
      slug: 'orbit', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: oldBaseline,
    });
    const ownership = hook(db, 10200);
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 10200, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'owned.txt'), 'survives restart cleanup\n');
    writeFileSync(join(ownership.worktreePath, 'untracked.txt'), 'also survives\n');

    // A restarted Orbit process has no live owner registry for this lifecycle.
    const cleanup = await cleanupRunWorktree({
      db, projectRoot: repo, queueRowId: 10200, ownerIsLive: () => false,
    });
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
    assert.equal(cleanup.removed, true);
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.equal(cleanup.recovery?.preserved, true);
    assert.equal(existsSync(cleanup.recovery.manifestPath), true);
    assert.equal(git(repo, ['cat-file', '-t', cleanup.recovery.recoveryCommit]).stdout, 'commit');

    const restored = join(root, 'restored-after-cleanup');
    git(repo, ['worktree', 'add', '--detach', restored, oldBaseline]);
    git(restored, ['apply', '--index', cleanup.recovery.patchPath]);
    assert.equal(readFileSync(join(restored, 'owned.txt'), 'utf8').replace(/\r\n/g, '\n'), 'survives restart cleanup\n');
    assert.equal(getRunLifecycle(db, 10200).state, RUN_LIFECYCLE_STATES.CLEANED);
  } finally {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test('preservation failure retains the worktree in one actionable RECOVERY_REQUIRED state', async () => {
  const { root, repo, oldBaseline } = baseRepo('preservation-failure-');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(PROMPTS_DDL);
    db.prepare(`INSERT INTO prompts
      (id, project, status, metadata, prompt_number, launch_attempt_id, expected_outcome)
      VALUES (10201, 'orbit', 'failed', '{}', '5934', 'attempt-q10201', 'commit')`).run();
    const ownership = makeIsolationClaimHook({
      slug: 'orbit', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: oldBaseline,
    })(db, 10201);
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 10201, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'owned.txt'), 'must remain on disk\n');
    const failingGit = (cwd, args, options) => {
      if (args[0] === 'status') return { ok: false, status: 1, stdout: '', stderr: 'simulated inventory failure' };
      const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd, encoding: 'utf8', windowsHide: true, timeout: options?.timeout || 30_000,
      });
      return { ok: result.status === 0, status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
    };
    const cleanup = await cleanupRunWorktree({
      db, projectRoot: repo, queueRowId: 10201, ownerIsLive: () => false, runGit: failingGit,
    });
    assert.equal(cleanup.ok, false);
    assert.equal(cleanup.recoveryRequired, true);
    assert.match(cleanup.error, /RECOVERY_REQUIRED/);
    assert.equal(existsSync(ownership.worktreePath), true);
    assert.equal(getRunLifecycle(db, 10201).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
  } finally {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test('field ownership and source contracts keep verdict as terminal truth and Markdown downstream', () => {
  assert.equal(resolveVerdict({ status: 'completed', report_status: 'Shipped', verdict: null }), null);
  assert.equal(resolveVerdict({ status: 'failed', report_status: 'Failed', verdict: 'shipped' }), 'shipped');

  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const settleStart = serverSource.indexOf('async function _settleCompletionFinalizationDeadline');
  const settleEnd = serverSource.indexOf('async function _recoverFinalizingRows', settleStart);
  const settleBody = serverSource.slice(settleStart, settleEnd);
  assert.equal((settleBody.match(/queueSetVerdict\(/g) || []).length, 1);
  assert.doesNotMatch(settleBody, /_finalizeFromCompletionLogEvidence|resolveCompletionVerdictAuthority/);
  assert.match(serverSource, /completion-log-is-projection-only/);
  assert.doesNotMatch(serverSource, /await _finalizeFromCompletionLogEvidence\(/);
  assert.match(serverSource, /Projection may display current Git truth, but it cannot repair the/);
});
