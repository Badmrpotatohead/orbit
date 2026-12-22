// #7176a — an operator repair request must evaluate only the entity it names.
// Before this fix, runMechanicalStallOperatorAction ran the full cross-project
// mechanical-stall sweep and filtered the result, so an unrelated project's
// preserved state (e.g. a stranded integration transaction) could surface in,
// and be blamed for, a refusal of a repair request naming a different project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { runMechanicalStallHealSweep, runMechanicalStallOperatorAction } from '../src/mechanical-stall-healer.js';

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd, encoding: 'utf8', windowsHide: process.platform === 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL,
      verdict TEXT, error TEXT, stderr TEXT, terminal_reason TEXT,
      updated_at TEXT, started_at TEXT, created_at TEXT, owner_pid INTEGER,
      owner_process_started_at TEXT, launch_state TEXT
    );
    CREATE TABLE worktree_dependency_pool (
      slug TEXT, slot_id INTEGER, worktree_path TEXT, state TEXT,
      owner_queue_row_id INTEGER, owner_run_token TEXT, owner_pid INTEGER,
      owner_process_started_at TEXT, last_error TEXT, updated_at TEXT,
      repair_generation INTEGER NOT NULL DEFAULT 0, repair_token TEXT,
      repair_owner_pid INTEGER, repair_started_at TEXT, repair_expires_at TEXT,
      PRIMARY KEY (slug, slot_id)
    );
    CREATE TABLE worktree_run_lifecycle (
      queue_row_id INTEGER PRIMARY KEY, slug TEXT, state TEXT, ownership_json TEXT,
      owner_pid INTEGER, owner_process_started_at TEXT, cleanup_error TEXT, updated_at TEXT
    );
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER UNIQUE, project TEXT,
      canonical_ref TEXT, run_branch TEXT, run_commit_hash TEXT, observed_canonical_tip TEXT,
      integrated_commit_hash TEXT, state TEXT, conflict_files TEXT, stderr TEXT,
      created_at TEXT, updated_at TEXT, completed_at TEXT, recovery_settled_at TEXT,
      worker_pid INTEGER, worker_process_started_at TEXT, attempt_number INTEGER DEFAULT 1
    );
  `);
}

// A stuck orbit dependency-pool slot (mirroring the report's orbit/slot-1),
// plus an unrelated cadenze-api integration transaction that has sat
// mutex-held ("planned") since its owning queue row went terminal — exactly
// the shape of the reported cross-project blocker (q11069/tx 527).
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7176a-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const baseline = git(repo, ['rev-parse', 'HEAD']).toLowerCase();

  const slotPath = join(repo, '.worktrees', 'dependency-pool', 'slot-1');
  mkdirSync(join(repo, '.worktrees', 'dependency-pool'), { recursive: true });
  git(repo, ['worktree', 'add', '--detach', slotPath, baseline]);
  git(slotPath, ['switch', '-c', 'run/q1']);
  writeFileSync(join(slotPath, 'unfinished.txt'), 'park me\n');

  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const old = '2000-01-01T00:00:00.000Z';
  const current = '2026-08-08T05:00:00.000Z';

  // orbit: a terminal row that still owns dependency-pool slot 1 (the target
  // of the operator's release request).
  db.prepare(`INSERT INTO prompts (id, project, status, updated_at, started_at, created_at)
    VALUES (1, 'orbit', 'completed', ?, ?, ?)`).run(old, old, old);
  db.prepare(`INSERT INTO worktree_dependency_pool
      (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
       owner_pid, owner_process_started_at, last_error, updated_at)
    VALUES ('orbit', 1, ?, 'owned', 1, 'slot-token', 999, '999:dead', NULL, ?)`)
    .run(slotPath, current);
  const ownership = {
    queueRowId: 1, runToken: 'slot-token', canonicalRef: 'refs/heads/master',
    baselineCommit: baseline, runBranch: 'run/q1', worktreePath: slotPath, slotId: 1,
  };
  db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, updated_at)
    VALUES (1, 'orbit', 'finalizing', ?, 999, '999:dead', ?)`)
    .run(JSON.stringify(ownership), current);

  // orbit: a second terminal row owning slot 2, but with NO recorded lifecycle
  // ownership — a genuine, same-project reason the release cannot proceed.
  db.prepare(`INSERT INTO prompts (id, project, status, updated_at, started_at, created_at)
    VALUES (3, 'orbit', 'completed', ?, ?, ?)`).run(old, old, old);
  db.prepare(`INSERT INTO worktree_dependency_pool
      (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
       owner_pid, owner_process_started_at, last_error, updated_at)
    VALUES ('orbit', 2, 'C:/fake/slot-2', 'owned', 3, 'slot-2-token', 998, '998:dead', NULL, ?)`)
    .run(current);

  // cadenze-api: a queue row that shipped a week ago, but its integration
  // transaction is still mutex-held ("planned") — an unrelated project's
  // preserved state that must never surface in an orbit-scoped request.
  db.prepare(`INSERT INTO prompts (id, project, status, updated_at, started_at, created_at)
    VALUES (2, 'cadenze-api', 'completed', ?, ?, ?)`).run(old, old, old);
  db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       state, conflict_files, stderr, created_at, updated_at, worker_pid, worker_process_started_at)
    VALUES (2, 'cadenze-api', 'refs/heads/main', 'run/q2', ?, ?, 'planned', NULL, NULL, ?, ?, NULL, NULL)`)
    .run(baseline, baseline, old, old);

  return {
    root, repo, slotPath, baseline, db,
    // deliberately omit a project root for cadenze-api: the operator-scoped
    // orbit request must never need it, since it must never look at that row.
    options: {
      db,
      projectRootsBySlug: { orbit: repo },
      canonicalRefsBySlug: { orbit: 'refs/heads/master' },
      now: new Date('2026-08-08T06:00:00.000Z'),
      staleRowMs: 10 * 60_000,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      notify: async () => {},
      log: () => {},
    },
    close() { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true }); },
  };
}

test('#7176a operator repair scoped to orbit/slot-1 succeeds and never surfaces cadenze-api\'s preserved transaction', async () => {
  const f = fixture();
  try {
    const result = await runMechanicalStallOperatorAction({
      ...f.options,
      operatorAction: {
        type: 'terminal-pool-slot', project: 'orbit', queueRowId: 1, resourceId: 1,
        actor: 'fixture-operator', confirmedEntity: 'RELEASE orbit/slot-1 q1',
      },
    });
    assert.equal(result.repaired?.healType, 'terminal-pool-slot');
    assert.deepEqual(result.alarms, [], 'an unrelated project must never appear in this refusal/alarm set');
    assert.equal(f.db.prepare("SELECT state FROM worktree_dependency_pool WHERE slug='orbit' AND slot_id=1").get().state, 'available');
    // The cadenze-api transaction was never touched by the scoped request.
    assert.equal(f.db.prepare("SELECT state FROM run_integration_transactions WHERE project='cadenze-api'").get().state, 'planned');
  } finally { f.close(); }
});

test('#7176a a genuine same-project blocker still refuses the request, and the refusal names it', async () => {
  const f = fixture();
  try {
    const result = await runMechanicalStallOperatorAction({
      ...f.options,
      operatorAction: {
        type: 'terminal-pool-slot', project: 'orbit', queueRowId: 3, resourceId: 2,
        actor: 'fixture-operator', confirmedEntity: 'RELEASE orbit/slot-2 q3',
      },
    });
    assert.equal(result.repaired, null);
    assert.equal(result.alarms.length, 1);
    assert.equal(result.alarms[0].type, 'terminal-slot-ownership-incomplete');
    assert.equal(result.alarms[0].project, 'orbit');
    assert.equal(result.alarms[0].queueRowId, 3);
    assert.equal(result.alarms[0].slotId, 2);
    // Still untouched: the refusal is scoped, not a no-op sweep side effect.
    assert.equal(f.db.prepare("SELECT state FROM worktree_dependency_pool WHERE slug='orbit' AND slot_id=1").get().state, 'owned');
  } finally { f.close(); }
});

test('#7176a the periodic background sweep still evaluates every project', async () => {
  const f = fixture();
  try {
    const result = await runMechanicalStallHealSweep(f.options);
    assert.equal(result.healed.some(item => item.healType === 'terminal-pool-slot' && item.project === 'orbit'), true);
    assert.ok(
      result.alarms.some(alarm => alarm.project === 'cadenze-api'),
      'the global sweep must still surface cadenze-api\'s preserved transaction',
    );
  } finally { f.close(); }
});
