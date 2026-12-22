// #6059 — a row parked in `finalizing_blocked` is waiting on a human, and the
// three things a human can do about it must all be safe:
//   • the background sweep may RESOLVE it when the work already landed, but must
//     never start a merge of its own;
//   • an operator retry may land it, and must fail visibly back to blocked when
//     the conflict is still real;
//   • abandoning it must change only the row state and slot ownership — never
//     the run branch or its worktree, which are the only copy of the work.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
  ensureRunLifecycleSchema,
  abandonBlockedRunIntegration,
} from '../src/worktree-run-isolation.js';
import {
  integrateIsolatedRun,
  retryRetryableIntegrations,
  isBlockedIntegrationRow,
  reconcileBlockedIntegrationRow,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { shouldRecheckTerminalRow } from '../src/completion-verdict-reconcile.js';

// realpath: on macOS tmpdir() is the /var symlink while git reports /private/var,
// which makes git's own "is this worktree registered" comparison miss. That is a
// test-environment artifact, not behaviour under test.
const TEST_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-blocked-integration-')));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function git(cwd, args, { allowFailure = false } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function fixture(prefix = 'blocked-') {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, terminal_reason TEXT, sandbox_session_id INTEGER,
    cwd_override TEXT, coordinator_id INTEGER,
    completed_at TEXT, verdict TEXT, report_status TEXT, verdict_source TEXT,
    verdict_written_at TEXT, integration_push_state TEXT, push_confirmed_at TEXT
  )`);
  return {
    repo,
    db,
    close() {
      try { db.close(); } catch { /* already closed */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    },
  };
}

function startRun({ db, repo, rowId, content, subject }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', 'running', '{}')").run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
  const hook = makeIsolationClaimHook({
    slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
  });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'fixture.txt'), content);
  git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
  git(ownership.worktreePath, ['commit', '-m', subject]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { ownership, baseline, runCommit };
}

// Drive a real run_branch_conflict: canonical rewrites the same line the run did.
async function blockRun({ db, repo, rowId, promptNumber }) {
  const run = startRun({
    db, repo, rowId, content: 'run version\n',
    subject: `[Orbit] Prompt #${promptNumber} — blocked fixture`,
  });
  writeFileSync(join(repo, 'fixture.txt'), 'canonical version\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'conflicting canonical work']);
  const outcome = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: rowId, promptNumber });
  assert.equal(outcome.state, 'conflict');
  const blockedRow = db.prepare('SELECT status, verdict, completed_at FROM prompts WHERE id = ?').get(rowId);
  assert.equal(blockedRow.status, 'finalizing_blocked');
  assert.equal(blockedRow.verdict, 'partial');
  assert.ok(blockedRow.completed_at, 'blocked integration must stamp completed_at so the row has an exit');
  assert.equal(getRunLifecycle(db, rowId).state, RUN_LIFECYCLE_STATES.CONFLICT);
  return { ...run, outcome };
}

test('a blocked row is recognised as blocked and is never classified as queued work', async () => {
  const f = fixture('classify-');
  try {
    await blockRun({ db: f.db, repo: f.repo, rowId: 301, promptNumber: 6059 });
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 301').get();
    assert.equal(isBlockedIntegrationRow(row), true);
    assert.equal(isBlockedIntegrationRow({ status: 'pending', terminal_reason: null }), false);
    assert.equal(isBlockedIntegrationRow({ status: 'queued', terminal_reason: null }), false);
    // The parked row must stay eligible for verdict recheck — that is how it
    // self-corrects once its work lands by any route.
    assert.equal(shouldRecheckTerminalRow({
      status: 'finalizing_blocked',
      terminal_reason: JSON.stringify({ state: 'FINALIZING_BLOCKED', reason: 'run_branch_conflict' }),
    }), true);
  } finally { f.close(); }
});

test('the periodic sweep covers blocked rows but never merges on its own', async () => {
  const f = fixture('sweep-noop-');
  try {
    const run = await blockRun({ db: f.db, repo: f.repo, rowId: 302, promptNumber: 6059 });
    const canonicalBefore = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    let settled = 0;
    const sweep = await retryRetryableIntegrations({
      db: f.db, projectRoot: f.repo, project: 'canary', settle: () => { settled += 1; },
    });
    assert.deepEqual(sweep.reconciledBlocked, [], 'nothing landed, so nothing resolves');
    assert.equal(settled, 0);
    assert.deepEqual(sweep.attempted, [], 'a blocked row is never fed to the merging retry path');
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), canonicalBefore, 'canonical is untouched');
    const row = f.db.prepare('SELECT status FROM prompts WHERE id = 302').get();
    assert.equal(row.status, 'finalizing_blocked', 'the row stays blocked and visible');
    assert.equal(getRunLifecycle(f.db, 302).state, RUN_LIFECYCLE_STATES.CONFLICT, 'the lifecycle is parked back at conflict');
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${run.ownership.runBranch}`]).stdout.toLowerCase(), run.runCommit);
  } finally { f.close(); }
});

test('the periodic blocked-row sweep yields the event loop while Git probes run', async () => {
  const f = fixture('sweep-yields-');
  try {
    await blockRun({ db: f.db, repo: f.repo, rowId: 306, promptNumber: 6268 });
    let timerTicks = 0;
    let readGitCalls = 0;
    const timer = setInterval(() => { timerTicks += 1; }, 1);
    try {
      const sweep = await retryRetryableIntegrations({
        db: f.db,
        projectRoot: f.repo,
        project: 'canary',
        runGit: () => { throw new Error('blocked-row sweep called synchronous Git'); },
        readGit: async (cwd, args) => {
          readGitCalls += 1;
          await new Promise(resolve => setTimeout(resolve, 5));
          const result = git(cwd, args, { allowFailure: true });
          return { ...result, ok: result.status === 0 };
        },
      });
      assert.deepEqual(sweep.reconciledBlocked, []);
    } finally {
      clearInterval(timer);
    }
    assert.ok(readGitCalls >= 7, `expected all reconcile probes on readGit, saw ${readGitCalls}`);
    assert.ok(timerTicks >= 4, `event loop did not stay responsive during sweep (ticks=${timerTicks})`);
  } finally { f.close(); }
});

test('the sweep resolves a blocked row once the same change lands out-of-band under a rewritten hash', async () => {
  const f = fixture('sweep-resolve-');
  try {
    const run = await blockRun({ db: f.db, repo: f.repo, rowId: 303, promptNumber: 6059 });
    // Operator resolves outside Orbit: drops the conflicting canonical edit and
    // cherry-picks the run commit, so the change lands with a DIFFERENT hash.
    writeFileSync(join(f.repo, 'fixture.txt'), 'base\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', 'revert conflicting canonical work']);
    git(f.repo, ['cherry-pick', run.runCommit]);
    const landed = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    assert.notEqual(landed, run.runCommit, 'the equivalent commit has a rewritten hash');

    const settledRows = [];
    const sweep = await retryRetryableIntegrations({
      db: f.db, projectRoot: f.repo, project: 'canary',
      settle: ({ row, outcome }) => {
        settledRows.push({ id: row.id, state: outcome.state, mode: outcome.mode });
        f.db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(row.id);
      },
    });
    assert.deepEqual(sweep.reconciledBlocked, [303]);
    assert.equal(settledRows.length, 1);
    assert.equal(settledRows[0].state, 'already-done');
    assert.equal(settledRows[0].mode, 'patch-already-reachable');
    assert.equal(getRunLifecycle(f.db, 303).state, RUN_LIFECYCLE_STATES.INTEGRATED);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), landed, 'resolution moved no refs');

    // Idempotent: a resolved row is never reconciled twice.
    const rerun = await retryRetryableIntegrations({ db: f.db, projectRoot: f.repo, project: 'canary' });
    assert.deepEqual(rerun.reconciledBlocked, []);
  } finally { f.close(); }
});

test('operator retry lands the work once the conflict is genuinely resolved, and stays blocked while it is not', async () => {
  const f = fixture('operator-retry-');
  try {
    const run = await blockRun({ db: f.db, repo: f.repo, rowId: 304, promptNumber: 6059 });

    // Retry while the conflict still stands: visibly blocked, nothing merged.
    const canonicalBefore = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const stillBlocked = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 304, promptNumber: 6059 });
    assert.equal(stillBlocked.state, 'conflict');
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), canonicalBefore);
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 304').get().status, 'finalizing_blocked');
    assert.equal(getRunLifecycle(f.db, 304).state, RUN_LIFECYCLE_STATES.CONFLICT);

    // The operator resolves the collision on canonical, then retries again.
    writeFileSync(join(f.repo, 'fixture.txt'), 'base\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', 'operator resolved the collision']);
    const landedOutcome = await integrateIsolatedRun({
      db: f.db, projectRoot: f.repo, queueRowId: 304, promptNumber: 6059, cleanupBranch: false,
    });
    assert.equal(['integrated', 'already-done'].includes(landedOutcome.state), true, `unexpected state ${landedOutcome.state}`);
    assert.equal(getRunLifecycle(f.db, 304).state, RUN_LIFECYCLE_STATES.INTEGRATED);
    assert.equal(git(f.repo, ['show', 'refs/heads/master:fixture.txt']).stdout, 'run version');
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${run.ownership.runBranch}`]).stdout.toLowerCase(), run.runCommit);
  } finally { f.close(); }
});

test('abandon preserves the run branch and worktree, releases only slot ownership, and parks the lifecycle', async () => {
  const f = fixture('abandon-');
  try {
    const run = await blockRun({ db: f.db, repo: f.repo, rowId: 305, promptNumber: 6059 });
    const worktreePath = run.ownership.worktreePath;
    const runTipBefore = git(f.repo, ['rev-parse', `refs/heads/${run.ownership.runBranch}`]).stdout.toLowerCase();
    const canonicalBefore = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();

    // Give the row a pool slot so the ownership release is exercised for real.
    ensureRunLifecycleSchema(f.db);
    const lifecycle = getRunLifecycle(f.db, 305);
    const ownershipWithSlot = { ...lifecycle.ownership, slotId: 2 };
    f.db.prepare('UPDATE worktree_run_lifecycle SET ownership_json = ? WHERE queue_row_id = 305')
      .run(JSON.stringify(ownershipWithSlot));
    f.db.prepare(`INSERT INTO worktree_dependency_pool
      (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token, owner_pid, created_at, updated_at)
      VALUES ('canary', 2, ?, 'owned', 305, ?, 4242, '2026-08-06T00:00:00.000Z', '2026-08-06T00:00:00.000Z')`)
      .run(worktreePath, ownershipWithSlot.runToken);

    const released = abandonBlockedRunIntegration(f.db, 305, {
      actor: 'test-operator',
      promptNumber: 6059,
      conflictingPaths: ['fixture.txt'],
      note: 'landing by hand later',
    });
    assert.equal(released.ok, true);
    assert.equal(released.slotReleased, true);
    assert.equal(released.slotId, 2);

    // Evidence is untouched: branch tip, worktree, and canonical all unchanged.
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${run.ownership.runBranch}`]).stdout.toLowerCase(), runTipBefore);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), canonicalBefore);
    assert.equal(existsSync(worktreePath), true, 'the run worktree is preserved');
    assert.equal(readFileSync(join(worktreePath, 'fixture.txt'), 'utf8'), 'run version\n');

    // Only row state and slot ownership changed.
    assert.equal(getRunLifecycle(f.db, 305).state, RUN_LIFECYCLE_STATES.ORPHANED);
    const slot = f.db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'canary' AND slot_id = 2").get();
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(slot.owner_run_token, null);
    assert.equal(slot.owner_pid, null);
    assert.equal(slot.state, 'cleanup-pending', 'the slot still holds the abandoned tree, so it must be rebuilt before reuse');
    assert.match(slot.last_error, /run\/q305/);
    assert.match(slot.last_error, /fixture\.txt/);

    // An abandoned row is out of the sweep's reach — it must not be silently
    // resurrected by a later reconcile.
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 305').get();
    const reconciled = await reconcileBlockedIntegrationRow({ db: f.db, projectRoot: f.repo, row });
    assert.equal(reconciled.resolved, false);
    assert.equal(reconciled.skipped, `lifecycle-${RUN_LIFECYCLE_STATES.ORPHANED}`);
  } finally { f.close(); }
});
