import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  cleanupRunWorktree,
  DEAD_OWNER_CLEANUP_PENDING_ESCALATION_MS,
  defaultRunGitAsync,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  sweepRunWorktrees,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';
import { verifyProcessIdentity } from '../src/process-identity-authority.js';
import { listSlotOwnershipEscalations } from '../src/slot-ownership-reconciler.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function makeRepo(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  git(root, 'init', '-q', '.');
  git(root, 'config', 'user.email', 'orbit-test@example.invalid');
  git(root, 'config', 'user.name', 'Orbit Test');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, 'add', '--', 'base.txt');
  git(root, 'commit', '-qm', 'base');
  return root;
}

function addWorktree(root, name) {
  const worktreePath = join(root, '.worktrees', name);
  mkdirSync(join(root, '.worktrees'), { recursive: true });
  git(root, 'worktree', 'add', '-q', '-b', `run/${name}`, worktreePath);
  return worktreePath;
}

function absentOwnerVerifier(request) {
  return verifyProcessIdentity({
    ...request,
    killImpl() {
      const error = new Error('no such process');
      error.code = 'ESRCH';
      throw error;
    },
  });
}

function permissionDeniedOwnerVerifier(request) {
  return verifyProcessIdentity({
    ...request,
    killImpl() {
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    },
  });
}

function signalSucceedsOwnerVerifier(request) {
  return verifyProcessIdentity({
    ...request,
    killImpl() {},
  });
}

function lifecycleFixture(queueRowId, prefix) {
  const repo = makeRepo(prefix);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
    launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
    launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
    lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
    owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
    state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT
  )`);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'failed', '{}')").run(queueRowId);
  const baselineCommit = git(repo, 'rev-parse', 'HEAD').toLowerCase();
  const ownership = makeIsolationClaimHook({
    slug: 'orbit',
    projectRoot: repo,
    canonicalRef: 'refs/heads/master',
    baselineCommit,
    dependencyMode: 'none',
  })(db, queueRowId);
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { force: true });
  return {
    db,
    repo,
    ownership,
    close() {
      try { db.close(); } catch { /* teardown only */ }
      rmSync(repo, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    },
  };
}

test('a live or EPERM owner without a start stamp is retained before any removal', async () => {
  const repo = makeRepo('unstamped-live-owner-');
  const worktreePath = addWorktree(repo, 'q701301');
  let removalCalls = 0;
  try {
    for (const [label, verifyOwner] of [
      ['signal succeeds', signalSucceedsOwnerVerifier],
      ['signal returns EPERM', permissionDeniedOwnerVerifier],
    ]) {
      const result = await removeOwnedWorktree({
        projectRoot: repo,
        worktreePath,
        ownership: {
          rowActive: false,
          rowState: RUN_LIFECYCLE_STATES.CLEANUP_PENDING,
          ownerPid: 58520,
          ownerProcessStartedAt: null,
          worktreePath,
        },
        verifyOwner,
        runGit: (cwd, args) => {
          if (args[0] === 'worktree' && args[1] === 'remove') removalCalls += 1;
          return { ok: true, status: 0, stdout: `worktree ${worktreePath}\n`, stderr: '', error: null };
        },
        log: () => {},
      });

      assert.equal(result.ok, false, label);
      assert.equal(result.reason, 'owner-identity-unverifiable', label);
      assert.equal(result.processIdentity, 'unknown', label);
    }
    assert.equal(removalCalls, 0);
    assert.equal(existsSync(worktreePath), true);
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

test('q11399 regression: a non-zero dead owner pid with a null start stamp releases with cleanup-success', async () => {
  const fixture = lifecycleFixture(701302, 'unstamped-dead-owner-');
  try {
    fixture.db.prepare(`UPDATE worktree_run_lifecycle
      SET owner_pid = 58520, owner_process_started_at = NULL
      WHERE queue_row_id = 701302`).run();

    const result = await sweepRunWorktrees({
      db: fixture.db,
      projectRootsBySlug: { orbit: fixture.repo },
      minAgeMs: 0,
      verifyOwner: absentOwnerVerifier,
      log: () => {},
    });

    assert.deepEqual(result.reaped, [701302], JSON.stringify(result));
    assert.deepEqual(result.deferred, []);
    assert.equal(getRunLifecycle(fixture.db, 701302).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(existsSync(fixture.ownership.worktreePath), false);
    const success = fixture.db.prepare(`SELECT * FROM worktree_isolation_telemetry
      WHERE queue_row_id = 701302 AND event_type = 'cleanup-success'`).get();
    assert.ok(success, 'the releasing pass must persist cleanup-success telemetry');
  } finally {
    fixture.close();
  }
});

test('a dead-owner cleanup-pending removal failure escalates at the inclusive 15-minute bound', async () => {
  const fixture = lifecycleFixture(701303, 'dead-owner-cleanup-stall-');
  const now = Date.parse('2026-09-02T12:15:00.000Z');
  const pendingSince = new Date(now - DEAD_OWNER_CLEANUP_PENDING_ESCALATION_MS).toISOString();
  try {
    fixture.db.prepare(`UPDATE worktree_run_lifecycle
      SET owner_pid = 58521, owner_process_started_at = NULL, updated_at = ?
      WHERE queue_row_id = 701303`).run(pendingSince);
    const lockedGit = async (cwd, args, options) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        return { ok: false, status: 1, stdout: '', stderr: 'Permission denied (simulated lock)', error: null };
      }
      return defaultRunGitAsync(cwd, args, options);
    };

    const early = await cleanupRunWorktree({
      db: fixture.db,
      projectRoot: fixture.repo,
      queueRowId: 701303,
      attempts: 1,
      now: now - 1,
      verifyOwner: absentOwnerVerifier,
      runGit: lockedGit,
      log: () => {},
    });
    assert.equal(early.ok, false);
    assert.equal(early.escalation, null, 'the backstop must not open before the inclusive bound');
    assert.deepEqual(listSlotOwnershipEscalations(fixture.db), []);

    const result = await cleanupRunWorktree({
      db: fixture.db,
      projectRoot: fixture.repo,
      queueRowId: 701303,
      attempts: 1,
      now,
      verifyOwner: absentOwnerVerifier,
      runGit: lockedGit,
      log: () => {},
    });

    assert.equal(result.ok, false);
    assert.equal(result.cleanupPending, true);
    assert.equal(result.escalation?.divergence_class, 'dead-owner-cleanup-pending-stall');
    assert.equal(getRunLifecycle(fixture.db, 701303).updated_at, pendingSince,
      'a failed retry must not reset the cleanup-pending age basis');
    const [visible] = listSlotOwnershipEscalations(fixture.db);
    assert.equal(visible.queueRowId, 701303);
    assert.equal(visible.divergenceClass, 'dead-owner-cleanup-pending-stall');
    assert.match(visible.detail, /at least 15 minutes from lifecycle updated_at/);
    assert.match(visible.action, /owner process is confirmed absent/);
    assert.equal(existsSync(fixture.ownership.worktreePath), true);
  } finally {
    fixture.close();
  }
});
