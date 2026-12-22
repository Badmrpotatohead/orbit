// Prompt #7600 — Slot capacity is not recomputed on every request while agents write rows.
//
// Commit bdf8c1a8f (Prompt #7215a) made every database change tick move force
// the full revision read. When agents wrote terminal rows (prompt completions,
// failures, logs, audits, metadata updates), every polling request either ran
// aggregate scans or invalidated the slot capacity cache.
//
// Prompt #7600 scopes slot capacity revision tracking strictly to active pool
// slots, active lifecycle rows, and non-terminal prompt rows / active launch
// attempts. Terminal rows do not alter slot capacity, so background writes to
// completed/failed prompts must not invalidate the cache or force recomputations.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import {
  createProjectSlotCapacityAuthority,
  readProjectSlotCapacityRevision,
} from '../src/project-slot-capacity-authority.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const SLOTS_PER_PROJECT = 5;
const PROJECT_ENTRY = Object.freeze({
  settings: { worktree: { dependencyMode: 'link', poolSize: SLOTS_PER_PROJECT } },
});

const SCHEMA = `
  CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT, status TEXT, created_at TEXT, updated_at TEXT,
    content TEXT, metadata TEXT, terminal_reason TEXT
  );
  CREATE TABLE prompt_launch_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_row_id INTEGER NOT NULL, state TEXT, last_transition_at TEXT
  );
  CREATE TABLE worktree_run_lifecycle (
    queue_row_id INTEGER PRIMARY KEY, slug TEXT NOT NULL, state TEXT NOT NULL,
    ownership_json TEXT NOT NULL, owner_pid INTEGER, owner_process_started_at TEXT,
    cleanup_error TEXT, cleanup_observation_json TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE worktree_dependency_pool (
    slug TEXT NOT NULL, slot_id INTEGER NOT NULL, worktree_path TEXT NOT NULL, state TEXT NOT NULL,
    owner_queue_row_id INTEGER, owner_pid INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (slug, slot_id)
  );
  CREATE INDEX idx_prompt_launch_attempts_active ON prompt_launch_attempts(queue_row_id, state, last_transition_at);
  CREATE INDEX idx_prompts_status_created ON prompts(status, created_at);
  CREATE INDEX idx_prompts_project_status_created ON prompts(project, status, created_at);
  CREATE INDEX idx_prompts_project_updated ON prompts(project, updated_at);
  CREATE INDEX idx_prompts_id_project ON prompts(id, project);
  CREATE INDEX idx_worktree_run_lifecycle_slug_state ON worktree_run_lifecycle(slug, state);
  CREATE INDEX idx_worktree_run_lifecycle_slug_updated ON worktree_run_lifecycle(slug, updated_at);
  CREATE INDEX idx_worktree_dependency_pool_slug_state ON worktree_dependency_pool(slug, state);
`;

function buildFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'slotcap-7600-'));
  const path = join(dir, 'queue.db');
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);

  const insertPrompt = db.prepare('INSERT INTO prompts (project,status,created_at,updated_at,content,metadata,terminal_reason) VALUES (?,?,?,?,?,?,?)');
  const insertAttempt = db.prepare('INSERT INTO prompt_launch_attempts (queue_row_id,state,last_transition_at) VALUES (?,?,?)');
  const insertLifecycle = db.prepare('INSERT INTO worktree_run_lifecycle (queue_row_id,slug,state,ownership_json,owner_pid,owner_process_started_at,cleanup_error,cleanup_observation_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const insertPool = db.prepare('INSERT INTO worktree_dependency_pool (slug,slot_id,worktree_path,state,owner_queue_row_id,owner_pid,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)');

  db.transaction(() => {
    for (let i = 1; i <= 200; i += 1) {
      const stamp = `2026-02-01 00:${String(i % 60).padStart(2, '0')}:00`;
      insertPrompt.run('orbit', 'completed', stamp, stamp, 'prompt content', '{}', null);
      if (i % 3 === 0) insertAttempt.run(i, 'claimed', stamp);
      if (i <= 50) insertLifecycle.run(i, 'orbit', 'settled', '{}', null, null, null, '{}', stamp, stamp);
    }
    for (let slot = 1; slot <= SLOTS_PER_PROJECT; slot += 1) {
      insertPool.run('orbit', slot, `C:/wt/orbit/slot-${slot}`, 'available', null, null, '2026-01-01', '2026-02-01');
    }
  })();
  db.exec('ANALYZE');

  return {
    db,
    path,
    close() {
      try { db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function idleProjection(slug, revision) {
  return {
    ok: true,
    project: slug,
    revision,
    occupancy: { configured: SLOTS_PER_PROJECT, occupied: 0, reserved: 0, available: SLOTS_PER_PROJECT },
    slots: Array.from({ length: SLOTS_PER_PROJECT }, (_, i) => ({ slotId: i + 1, displayState: 'available' })),
  };
}

test('Prompt #7600 terminal prompt writes do not invalidate the slot capacity cache or force recomputations', async () => {
  const fixture = buildFixture();
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => {
      computations += 1;
      return idleProjection(slug, `v${computations}`);
    },
  });

  // Cold observation -> cache miss, 1 computation.
  const first = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(first.cacheStatus, 'miss');
  assert.equal(computations, 1);
  const baselineRevision = first.sourceRevision;

  // Simulate 100 continuous writes to terminal prompts (completed, failed, cancelled, etc.)
  const terminalStatuses = ['completed', 'complete', 'failed', 'partial', 'cancelled', 'canceled', 'superseded', 'launch_failed'];
  for (let i = 0; i < 100; i += 1) {
    const status = terminalStatuses[i % terminalStatuses.length];
    fixture.db.prepare(
      "UPDATE prompts SET updated_at = ?, metadata = ?, terminal_reason = ? WHERE project = 'orbit' AND id = ?",
    ).run(`2026-03-01 12:${String(i % 60).padStart(2, '0')}:00`, JSON.stringify({ iter: i, status }), 'normal_exit', (i % 200) + 1);

    const polled = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
    assert.equal(polled.cacheStatus, 'hit', `write #${i} to terminal prompt must not invalidate cache`);
    assert.equal(polled.sourceRevision, baselineRevision, `write #${i} must keep sourceRevision unchanged`);
    assert.equal(computations, 1, `write #${i} must not trigger loadProjection`);
  }

  // Inserting a new completed / terminal prompt row must also keep the revision unchanged
  fixture.db.prepare(
    "INSERT INTO prompts (project, status, created_at, updated_at, content, metadata) VALUES ('orbit', 'completed', '2026-03-02', '2026-03-02', 'done', '{}')",
  ).run();
  const polledAfterInsert = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(polledAfterInsert.cacheStatus, 'hit');
  assert.equal(computations, 1);

  fixture.close();
});

test('Prompt #7600 active prompt and slot capacity changes invalidate immediately', async () => {
  const fixture = buildFixture();
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => {
      computations += 1;
      return idleProjection(slug, `v${computations}`);
    },
  });

  const first = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(first.cacheStatus, 'miss');
  assert.equal(computations, 1);
  let prevRevision = first.sourceRevision;

  // 1. Insert an active (pending) prompt -> MUST invalidate
  fixture.db.prepare(
    "INSERT INTO prompts (project, status, created_at, updated_at, content, metadata) VALUES ('orbit', 'pending', '2026-03-03', '2026-03-03', 'active work', '{}')",
  ).run();
  const afterPending = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(afterPending.cacheStatus, 'miss', 'inserting pending prompt must invalidate');
  assert.notEqual(afterPending.sourceRevision, prevRevision);
  assert.equal(computations, 2);
  prevRevision = afterPending.sourceRevision;

  // 2. Active prompt status change to 'running' -> MUST invalidate
  fixture.db.prepare("UPDATE prompts SET status = 'running', updated_at = '2026-03-03 00:01:00' WHERE project = 'orbit' AND status = 'pending'").run();
  const afterRunning = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(afterRunning.cacheStatus, 'miss', 'updating prompt to running must invalidate');
  assert.notEqual(afterRunning.sourceRevision, prevRevision);
  assert.equal(computations, 3);
  prevRevision = afterRunning.sourceRevision;

  // 3. Pool slot leased to active prompt -> MUST invalidate
  fixture.db.prepare("UPDATE worktree_dependency_pool SET state = 'leased', owner_queue_row_id = 201, updated_at = '2026-03-03 00:02:00' WHERE slug = 'orbit' AND slot_id = 1").run();
  const afterPool = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(afterPool.cacheStatus, 'miss', 'leasing pool slot must invalidate');
  assert.notEqual(afterPool.sourceRevision, prevRevision);
  assert.equal(computations, 4);
  prevRevision = afterPool.sourceRevision;

  // 4. Prompt completes (active -> completed) -> MUST invalidate exactly once to release capacity
  fixture.db.prepare("UPDATE prompts SET status = 'completed', updated_at = '2026-03-03 00:03:00' WHERE project = 'orbit' AND status = 'running'").run();
  const afterCompleted = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(afterCompleted.cacheStatus, 'miss', 'transitioning prompt to completed must invalidate once');
  assert.notEqual(afterCompleted.sourceRevision, prevRevision);
  assert.equal(computations, 5);
  prevRevision = afterCompleted.sourceRevision;

  // 5. Subsequent updates to that completed prompt -> MUST NOT invalidate
  fixture.db.prepare("UPDATE prompts SET updated_at = '2026-03-03 00:04:00', metadata = '{\"finished\":true}' WHERE id = 201").run();
  const afterSubsequent = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
  assert.equal(afterSubsequent.cacheStatus, 'hit', 'subsequent writes to completed prompt must stay hit');
  assert.equal(afterSubsequent.sourceRevision, prevRevision);
  assert.equal(computations, 5);

  fixture.close();
});

test('Prompt #7600 performance measurement under continuous write stream', async () => {
  const fixture = buildFixture();
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => idleProjection(slug, 'v1'),
  });

  // Warm cache
  await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });

  const SAMPLES = 200;
  const latenciesMs = [];

  for (let i = 0; i < SAMPLES; i += 1) {
    // Write terminal row every poll
    fixture.db.prepare("UPDATE prompts SET updated_at = ?, metadata = '{\"churn\":true}' WHERE id = ?").run(
      `2026-04-01 00:00:${i % 60}`, (i % 200) + 1,
    );
    const start = performance.now();
    const result = await authority.get({ db: fixture.db, slug: 'orbit', projectEntry: PROJECT_ENTRY });
    const elapsed = performance.now() - start;
    latenciesMs.push(elapsed);
    assert.equal(result.cacheStatus, 'hit');
  }

  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];

  // Latency per request on cache hit with active-scoped revision should be well under 1ms
  assert.ok(p95 < 2.0, `p95 latency under write stream must be < 2ms, measured ${p95.toFixed(3)}ms`);
  console.log(`[#7600] Under simulated continuous terminal writes: p50=${p50.toFixed(3)}ms, p95=${p95.toFixed(3)}ms (all ${SAMPLES} hits)`);

  fixture.close();
});
