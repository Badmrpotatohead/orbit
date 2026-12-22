import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { ensureRunLifecycleSchema, returnDependencyPoolSlot } from '../src/worktree-run-isolation.js';
import {
  ensureSlotOwnershipReconcilerSchema,
  listSlotOwnershipEscalations,
  reconcileSlotOwnershipInvariant,
} from '../src/slot-ownership-reconciler.js';

const RUN_TIP = 'b'.repeat(40);
const CANONICAL_TIP = 'c'.repeat(40);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT,
    status TEXT,
    metadata TEXT,
    launch_attempt_id TEXT
  );`);
  ensureRunLifecycleSchema(db);
  ensureSlotOwnershipReconcilerSchema(db);
  const worktreePath = mkdtempSync(join(tmpdir(), 'orbit-terminal-slot-7397-'));
  const ownership = {
    slug: 'orbit',
    queueRowId: 7397,
    runToken: 'token-7397',
    canonicalRef: 'refs/heads/master',
    baselineCommit: 'a'.repeat(40),
    runBranch: 'run/q7397',
    worktreePath,
    slotId: 1,
  };
  db.prepare(`INSERT INTO prompts (id, project, status, metadata, launch_attempt_id)
    VALUES (7397, 'orbit', 'completed', '{}', 'attempt-7397')`).run();
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', 1, ?, 'owned', 7397, 'token-7397', NULL, NULL,
      '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`).run(worktreePath);
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', 2, ?, 'available', NULL, NULL, NULL, NULL,
      '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`).run(`${worktreePath}-spare`);
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid,
     owner_process_started_at, created_at, updated_at)
    VALUES (7397, 'orbit', 'finalizing', ?, NULL, NULL,
      '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`).run(JSON.stringify(ownership));
  return { db, worktreePath };
}

function gitStub(status) {
  return async (_cwd, args) => {
    const joined = args.join(' ');
    if (args[0] === 'status') {
      return {
        ok: true,
        status: 0,
        stdout: args.includes('-z') ? status.replace(/\n/g, '\0') : status,
        stderr: '',
      };
    }
    if (joined.startsWith('show-ref --verify')) return { ok: true, status: 0, stdout: '', stderr: '' };
    if (joined.includes('refs/heads/run/q7397') && args[0] === 'rev-parse') {
      return { ok: true, status: 0, stdout: RUN_TIP, stderr: '' };
    }
    if (joined.includes('refs/heads/master') && args[0] === 'rev-parse') {
      return { ok: true, status: 0, stdout: CANONICAL_TIP, stderr: '' };
    }
    if (args[0] === 'rev-parse' && joined.includes('HEAD^{commit}')) {
      return { ok: true, status: 0, stdout: RUN_TIP, stderr: '' };
    }
    if (joined.startsWith('merge-base --is-ancestor')) return { ok: true, status: 0, stdout: '', stderr: '' };
    if (args[0] === 'checkout') return { ok: true, status: 0, stdout: '', stderr: '' };
    if (args[0] === 'clean') return { ok: true, status: 0, stdout: '', stderr: '' };
    return { ok: false, status: 1, stdout: '', stderr: `unexpected git command: ${joined}` };
  };
}

async function sweep(f, status) {
  return reconcileSlotOwnershipInvariant({
    db: f.db,
    projectRootsBySlug: { orbit: f.worktreePath },
    canonicalRefsBySlug: { orbit: 'refs/heads/master' },
    graceMs: 0,
    runGit: gitStub(status),
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
    detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
  });
}

test('terminal-owner sweep releases a slot dirtied only by current Orbit scaffolding', async () => {
  const f = fixture();
  try {
    const result = await sweep(f, ' M AGENTS.md\n M CLAUDE.md\n M ORBIT.md\n?? .orbit-pool-owner.json\n');
    assert.equal(result.repaired.length, 1);
    const slot = f.db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(f.db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 7397').get().state, 'cleaned');
  } finally {
    f.db.close();
    rmSync(f.worktreePath, { recursive: true, force: true });
  }
});

test('terminal-owner sweep keeps the dirty block when preservation fails, then releases once clean', async () => {
  const f = fixture();
  try {
    const blocked = await sweep(f, ' M AGENTS.md\n M CLAUDE.md\n M src/unfinished.js\n?? notes/new-file.txt\n?? .orbit-pool-owner.json\n');
    assert.equal(blocked.repaired.length, 0);
    assert.equal(blocked.retained[0].reason, 'dirty-working-tree');
    const held = f.db.prepare('SELECT state, owner_queue_row_id, last_error FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(held.state, 'blocked');
    assert.equal(held.owner_queue_row_id, 7397);
    assert.match(held.last_error, /^BLOCKED:/);
    assert.match(held.last_error, /notes\/new-file\.txt/);
    assert.match(held.last_error, /src\/unfinished\.js/);
    assert.doesNotMatch(held.last_error, /CLAUDE\.md/);
    const escalation = listSlotOwnershipEscalations(f.db, { slug: 'orbit' })
      .find(row => row.divergenceClass === 'dirty-working-tree');
    assert.ok(escalation);
    assert.match(escalation.detail, /src\/unfinished\.js/);
    assert.match(escalation.action, /notes\/new-file\.txt/);

    const released = await sweep(f, ' M AGENTS.md\n M CLAUDE.md\n M ORBIT.md\n?? .orbit-pool-owner.json\n');
    assert.equal(released.repaired.length, 1);
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'available');
    assert.equal(listSlotOwnershipEscalations(f.db, { slug: 'orbit' }).length, 0);
  } finally {
    f.db.close();
    rmSync(f.worktreePath, { recursive: true, force: true });
  }
});

test('the process-exit return path keeps the dirty block when preservation fails', async () => {
  const f = fixture();
  try {
    const result = await returnDependencyPoolSlot({
      db: f.db,
      projectRoot: f.worktreePath,
      queueRowId: 7397,
      baselineCommit: 'a'.repeat(40),
      ownerIsLive: () => false,
      runGit: gitStub(' M CLAUDE.md\n M src/not-committed.js\n?? .orbit-pool-owner.json\n'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.returned, false);
    assert.equal(result.reason, 'dirty-working-tree');
    assert.deepEqual(result.changedPaths, ['src/not-committed.js']);
    const slot = f.db.prepare('SELECT state, owner_queue_row_id, last_error FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(slot.state, 'blocked');
    assert.equal(slot.owner_queue_row_id, 7397);
    assert.match(slot.last_error, /src\/not-committed\.js/);
  } finally {
    f.db.close();
    rmSync(f.worktreePath, { recursive: true, force: true });
  }
});
