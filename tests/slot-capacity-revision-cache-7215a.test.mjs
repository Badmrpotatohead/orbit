// Prompt #7215a — a slot-capacity cache HIT must not perform history-scaled
// database work.
//
// #7220 made the four revision terms index-only, which removed the full table
// SCAN of prompts. It did not remove the aggregation: COUNT(*)/MAX(updated_at)
// over an index range still walks one index entry per retained row, and
// get() ran all four terms synchronously BEFORE it was allowed to look at the
// cache. Two startup CPU profiles attributed ~8-11s of sampled time to
// revisionRow/readProjectSlotCapacityRevision for that reason.
//
// The regression below reproduces it first (revisionGateEnabled:false is the
// pre-fix path, byte for byte) and then holds the fixed path to zero aggregate
// statements on a cache hit.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import {
  createProjectSlotCapacityAuthority,
  createSlotCapacityRevisionReader,
  readDatabaseChangeTick,
  readProjectSlotCapacityRevision,
} from '../src/project-slot-capacity-authority.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

// ---------------------------------------------------------------------------
// Representative fixture
//
// 30 projects, 400 retained prompts each (12,000 rows), 200 retained lifecycle
// rows each (6,000 rows), one launch attempt per third prompt, 5 pool slots per
// project. Columns are realistically wide, because the cost this prompt is
// about is dominated by how many bytes a non-covering index makes SQLite pull
// off disk, not by row count alone.
// ---------------------------------------------------------------------------

const PROJECT_COUNT = 30;
const PROMPTS_PER_PROJECT = 400;
const LIFECYCLE_PER_PROJECT = 200;
const SLOTS_PER_PROJECT = 5;
const PROJECTS = Object.freeze(Array.from({ length: PROJECT_COUNT }, (_, i) => `proj-${String(i + 1).padStart(2, '0')}`));

const PROJECT_ENTRY = Object.freeze({ settings: { worktree: { dependencyMode: 'link', poolSize: SLOTS_PER_PROJECT } } });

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
  CREATE INDEX idx_worktree_dependency_pool_slug_state ON worktree_dependency_pool(slug, state);
`;

// Byte for byte the additive migration src/worktree-run-isolation.js installs.
const LIFECYCLE_REVISION_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_worktree_run_lifecycle_slug_updated
    ON worktree_run_lifecycle(slug, updated_at);
`;

const openFixtures = new Set();

function buildFixture({ withLifecycleRevisionIndex = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slotcap-7215a-'));
  const path = join(dir, 'queue.db');
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  if (withLifecycleRevisionIndex) db.exec(LIFECYCLE_REVISION_INDEX);

  const wide = 'x'.repeat(2000);
  const fat = JSON.stringify({ note: 'y'.repeat(1500) });
  const insertPrompt = db.prepare('INSERT INTO prompts (project,status,created_at,updated_at,content,metadata,terminal_reason) VALUES (?,?,?,?,?,?,?)');
  const insertAttempt = db.prepare('INSERT INTO prompt_launch_attempts (queue_row_id,state,last_transition_at) VALUES (?,?,?)');
  const insertLifecycle = db.prepare('INSERT INTO worktree_run_lifecycle (queue_row_id,slug,state,ownership_json,owner_pid,owner_process_started_at,cleanup_error,cleanup_observation_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const insertPool = db.prepare('INSERT INTO worktree_dependency_pool (slug,slot_id,worktree_path,state,owner_queue_row_id,owner_pid,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)');

  db.transaction(() => {
    let id = 0;
    for (const slug of PROJECTS) {
      for (let i = 0; i < PROMPTS_PER_PROJECT; i += 1) {
        id += 1;
        const stamp = `2026-02-01 00:${String(i % 60).padStart(2, '0')}:00`;
        insertPrompt.run(slug, 'completed', `2026-01-01 00:00:${i % 60}`, stamp, wide, fat, null);
        if (i % 3 === 0) insertAttempt.run(id, 'claimed', stamp);
        if (i < LIFECYCLE_PER_PROJECT) insertLifecycle.run(id, slug, 'settled', fat, null, null, null, fat, '2026-01-01', stamp);
      }
      for (let slot = 1; slot <= SLOTS_PER_PROJECT; slot += 1) {
        insertPool.run(slug, slot, `C:/wt/${slug}/slot-${slot}`, 'available', null, null, '2026-01-01', '2026-02-01');
      }
    }
  })();
  db.exec('ANALYZE');

  const fixture = {
    db,
    path,
    close() {
      openFixtures.delete(fixture);
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  openFixtures.add(fixture);
  return fixture;
}

test.after(() => {
  for (const fixture of [...openFixtures]) fixture.close();
});

/**
 * A pass-through database handle that counts statement executions, split into
 * the O(1) change tick and the history-scaled aggregate terms. Statement
 * objects are memoised the same way the real handle's are, so the count
 * reflects executions, not compilations.
 */
function countingHandle(db) {
  const counts = { tick: 0, aggregate: 0, other: 0 };
  const wrapped = new Map();
  const classify = (sql) => (sql.includes('pragma_data_version') ? 'tick' : (/COUNT\(\*\)/.test(sql) ? 'aggregate' : 'other'));
  const handle = {
    counts,
    reset() { counts.tick = 0; counts.aggregate = 0; counts.other = 0; },
    prepare(sql) {
      if (wrapped.has(sql)) return wrapped.get(sql);
      const statement = db.prepare(sql);
      const kind = classify(sql);
      const proxy = {
        get: (...args) => { counts[kind] += 1; return statement.get(...args); },
        all: (...args) => { counts[kind] += 1; return statement.all(...args); },
        run: (...args) => { counts[kind] += 1; return statement.run(...args); },
      };
      wrapped.set(sql, proxy);
      return proxy;
    },
  };
  return handle;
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

function occupiedProjection(slug, revision) {
  return {
    ok: true,
    project: slug,
    revision,
    occupancy: { configured: SLOTS_PER_PROJECT, occupied: 1, reserved: 0, available: SLOTS_PER_PROJECT - 1 },
    slots: Array.from({ length: SLOTS_PER_PROJECT }, (_, i) => (i === 0
      ? { slotId: 1, displayState: 'running', occupiesSlot: true, currentOwner: { queueRowId: 7215 }, agentProcess: { pid: 4242, alive: true } }
      : { slotId: i + 1, displayState: 'available' })),
  };
}

function percentile(samples, fraction) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

// ---------------------------------------------------------------------------
// (1) The defect, then its absence.
// ---------------------------------------------------------------------------

test('Prompt #7215a repeated cache hits stop aggregating retained history', async () => {
  const fixture = buildFixture();
  const POLLS = 25;

  // Pre-fix path. revisionGateEnabled:false is exactly what get() did before
  // this prompt: four history-scaled aggregates ahead of the cache lookup.
  const beforeHandle = countingHandle(fixture.db);
  let beforeComputations = 0;
  const before = createProjectSlotCapacityAuthority({
    revisionGateEnabled: false,
    loadProjection: async (_db, { slug }) => { beforeComputations += 1; return idleProjection(slug, 'v1'); },
  });
  for (let poll = 0; poll < POLLS; poll += 1) {
    await before.get({ db: beforeHandle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  }
  const beforeMetrics = before.snapshot();
  assert.equal(beforeComputations, 1, 'baseline still reuses the projection');
  assert.equal(beforeMetrics.cacheHits, POLLS - 1);
  assert.equal(
    beforeHandle.counts.aggregate,
    POLLS * 4,
    'baseline reproduction: every cache hit runs all four history-scaled aggregates',
  );
  assert.equal(beforeHandle.counts.tick, 0, 'baseline never reads the O(1) change tick');
  assert.ok(beforeMetrics.revisionFullMicros > 0);

  // Fixed path.
  const afterHandle = countingHandle(fixture.db);
  let afterComputations = 0;
  const after = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => { afterComputations += 1; return idleProjection(slug, 'v1'); },
  });
  for (let poll = 0; poll < POLLS; poll += 1) {
    await after.get({ db: afterHandle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  }
  const afterMetrics = after.snapshot();
  assert.equal(afterComputations, 1);
  assert.equal(afterMetrics.cacheHits, POLLS - 1);
  assert.equal(afterHandle.counts.aggregate, 4, 'exactly one full revision read, on the cold observation');
  assert.equal(afterHandle.counts.tick, POLLS, 'each poll pays one O(1) tick statement and nothing else');
  assert.equal(afterMetrics.revisionCheapReads, POLLS - 1);
  assert.equal(afterMetrics.revisionFullReads, 1);
  assert.equal(afterMetrics.revisionReconciliations, 0);
  assert.equal(afterMetrics.revisionTickUnavailableReads, 0);

  // Cost, not just statement count. Measured over the same fixture, same
  // process, immediately after each other.
  const measure = (authority, handle) => {
    const samples = [];
    for (let i = 0; i < 200; i += 1) {
      const started = performance.now();
      // Only the revision read is timed; the projection is already cached.
      authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
      samples.push(performance.now() - started);
    }
    return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) };
  };
  const beforeCost = measure(before, beforeHandle);
  const afterCost = measure(after, afterHandle);
  assert.ok(
    afterCost.p95 * 4 < beforeCost.p95,
    `cache-hit p95 must collapse: before=${beforeCost.p95.toFixed(3)}ms after=${afterCost.p95.toFixed(3)}ms`,
  );
  fixture.close();
});

// ---------------------------------------------------------------------------
// (2) Query plan: the lifecycle term must be covering.
// ---------------------------------------------------------------------------

test('Prompt #7215a the lifecycle revision term is answered from a covering index', () => {
  const sql = "SELECT COUNT(*) AS row_count, COALESCE(MAX(updated_at), '') AS max_updated_at FROM worktree_run_lifecycle WHERE slug = ?";
  const plan = (db) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('proj-01').map(row => row.detail).join(' | ');

  const before = buildFixture({ withLifecycleRevisionIndex: false });
  const beforePlan = plan(before.db);
  assert.doesNotMatch(beforePlan, /COVERING INDEX/, `baseline: ${beforePlan}`);
  const beforeAnswer = before.db.prepare(sql).get('proj-01');
  before.close();

  const after = buildFixture();
  const afterPlan = plan(after.db);
  assert.match(afterPlan, /COVERING INDEX idx_worktree_run_lifecycle_slug_updated/, afterPlan);
  // The covering plan must answer the same question.
  assert.deepEqual(after.db.prepare(sql).get('proj-01'), beforeAnswer);
  assert.equal(beforeAnswer.row_count, LIFECYCLE_PER_PROJECT);
  after.close();
});

// ---------------------------------------------------------------------------
// (3) Every relevant mutation still invalidates.
// ---------------------------------------------------------------------------

const MUTATIONS = [
  ['pool state', db => db.prepare("UPDATE worktree_dependency_pool SET state='leased', updated_at='2026-03-01' WHERE slug='proj-01' AND slot_id=1").run()],
  ['pool ownership', db => db.prepare("UPDATE worktree_dependency_pool SET owner_queue_row_id=99, owner_pid=4242, updated_at='2026-03-02' WHERE slug='proj-01' AND slot_id=2").run()],
  ['pool insert', db => db.prepare("INSERT INTO worktree_dependency_pool (slug,slot_id,worktree_path,state,owner_queue_row_id,owner_pid,created_at,updated_at) VALUES ('proj-01',9,'C:/wt/proj-01/slot-9','available',NULL,NULL,'2026-03-01','2026-03-03')").run()],
  ['lifecycle state', db => db.prepare("UPDATE worktree_run_lifecycle SET state='cleanup-pending', updated_at='2026-03-04' WHERE slug='proj-01' AND queue_row_id=(SELECT MIN(queue_row_id) FROM worktree_run_lifecycle WHERE slug='proj-01')").run()],
  ['lifecycle delete', db => db.prepare("DELETE FROM worktree_run_lifecycle WHERE slug='proj-01' AND queue_row_id=(SELECT MAX(queue_row_id) FROM worktree_run_lifecycle WHERE slug='proj-01')").run()],
  ['prompt update', db => db.prepare("UPDATE prompts SET status='running', updated_at='2026-03-05' WHERE project='proj-01' AND id=(SELECT MIN(id) FROM prompts WHERE project='proj-01')").run()],
  // A delete of an active prompt invalidates the revision.
  ['prompt delete', db => db.prepare("DELETE FROM prompts WHERE project='proj-01' AND status='running'").run()],
  ['launch attempt insert', db => db.prepare("INSERT INTO prompt_launch_attempts (queue_row_id,state,last_transition_at) VALUES ((SELECT MIN(id) FROM prompts WHERE project='proj-01'),'claimed','2026-03-06')").run()],
  ['launch attempt transition', db => db.prepare("UPDATE prompt_launch_attempts SET state='launched', last_transition_at='2026-03-07' WHERE queue_row_id IN (SELECT id FROM prompts WHERE project='proj-01' LIMIT 1)").run()],
];

test('Prompt #7215a every relevant mutation invalidates the cached projection', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => { computations += 1; return idleProjection(slug, `obs-${computations}`); },
  });

  const first = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(first.cacheStatus, 'miss');
  let previousRevision = first.sourceRevision;
  let expectedComputations = 1;

  for (const [label, mutate] of MUTATIONS) {
    // Prove the cache is warm first: no mutation, no rebuild.
    const warm = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
    assert.equal(warm.cacheStatus, 'hit', `${label}: precondition — a quiet database must be a cache hit`);
    assert.equal(computations, expectedComputations, `${label}: precondition`);

    mutate(fixture.db);
    expectedComputations += 1;
    const after = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
    assert.equal(after.cacheStatus, 'miss', `${label} must invalidate`);
    assert.notEqual(after.sourceRevision, previousRevision, `${label} must move the source revision`);
    assert.equal(computations, expectedComputations, `${label} must rebuild exactly once`);
    previousRevision = after.sourceRevision;
  }

  // A write to a terminal prompt (e.g. status='completed') must NOT invalidate
  // this project's projection (#7600).
  fixture.db.prepare("UPDATE prompts SET updated_at='2026-04-01', metadata='{\"updated\":true}' WHERE project='proj-01' AND status='completed' AND id=(SELECT MIN(id) FROM prompts WHERE project='proj-01' AND status='completed')").run();
  const terminalWrite = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(terminalWrite.cacheStatus, 'hit', 'terminal prompt write must not invalidate projection');
  assert.equal(computations, expectedComputations);

  // An unrelated project's mutation must not force this project to rebuild its
  // projection: the tick moves, the aggregates re-run, the revision is equal.
  fixture.db.prepare("UPDATE prompts SET updated_at='2026-04-01' WHERE project='proj-07' AND id=(SELECT MIN(id) FROM prompts WHERE project='proj-07')").run();
  const unrelated = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(unrelated.cacheStatus, 'hit', 'another project\'s write must not rebuild this projection');
  assert.equal(computations, expectedComputations);
  fixture.close();
});

test('Prompt #7215a an external connection\'s write is visible on the next read', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => { computations += 1; return idleProjection(slug, `obs-${computations}`); },
  });
  await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal((await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY })).cacheStatus, 'hit');

  // A completely separate connection — the shape of the queue worker thread,
  // another Orbit process, or an operator at a sqlite3 prompt.
  const external = new Database(fixture.path);
  external.prepare("UPDATE worktree_dependency_pool SET state='leased', owner_pid=777, updated_at='2026-05-01' WHERE slug='proj-01' AND slot_id=1").run();
  external.close();

  const seen = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(seen.cacheStatus, 'miss', 'an external writer must be visible on the very next read');
  assert.equal(computations, 2);

  // Same for an external schema change. A migration does not move any of the
  // COUNT/MAX terms, so the projection legitimately stays cached — what must
  // happen is that the memo is not trusted and the aggregates run again.
  assert.equal((await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY })).cacheStatus, 'hit');
  const tickBeforeDdl = readDatabaseChangeTick(fixture.db);
  const aggregatesBeforeDdl = handle.counts.aggregate;
  const migrator = new Database(fixture.path);
  migrator.exec('CREATE INDEX IF NOT EXISTS idx_probe_7215a ON prompts(terminal_reason)');
  migrator.close();
  const tickAfterDdl = readDatabaseChangeTick(fixture.db);
  assert.ok(tickAfterDdl, 'the tick must remain readable after an external migration');
  assert.notEqual(tickAfterDdl, tickBeforeDdl, 'an external migration must move the change tick');
  await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(handle.counts.aggregate, aggregatesBeforeDdl + 4, 'an external DDL must force the aggregates to re-run');
  fixture.close();
});

test('Prompt #7215a a configuration change invalidates with no database write at all', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => { computations += 1; return idleProjection(slug, `obs-${computations}`); },
  });
  await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal((await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY })).cacheStatus, 'hit');

  const resized = { settings: { worktree: { dependencyMode: 'link', poolSize: SLOTS_PER_PROJECT + 3 } } };
  const afterResize = await authority.get({ db: handle, slug: 'proj-01', projectEntry: resized });
  assert.equal(afterResize.cacheStatus, 'miss', 'a pool resize must invalidate even though nothing was written');
  assert.equal(computations, 2);

  const remoded = { settings: { worktree: { dependencyMode: 'copy', poolSize: SLOTS_PER_PROJECT + 3 } } };
  assert.equal((await authority.get({ db: handle, slug: 'proj-01', projectEntry: remoded })).cacheStatus, 'miss');
  assert.equal(computations, 3);
  fixture.close();
});

test('Prompt #7215a bounded reconciliation re-reads even when the tick cannot move', () => {
  // The tick is frozen — the failure mode the reconciliation window exists for
  // (a change the three counters cannot observe).
  let clock = 0;
  let aggregates = 0;
  let underlying = 'r1';
  const read = createSlotCapacityRevisionReader({
    readTick: () => 'frozen',
    readFullRevision: () => { aggregates += 1; return underlying; },
    reconcileIntervalMs: 1_000,
    now: () => clock,
  });
  const db = {};

  assert.equal(read(db, 'proj-01', PROJECT_ENTRY), 'r1');
  assert.equal(aggregates, 1);
  for (clock = 1; clock < 1_000; clock += 100) {
    assert.equal(read(db, 'proj-01', PROJECT_ENTRY), 'r1');
  }
  assert.equal(aggregates, 1, 'inside the window a frozen tick costs no aggregation');

  underlying = 'r2';
  clock = 1_500;
  assert.equal(read(db, 'proj-01', PROJECT_ENTRY), 'r2', 'the change must surface within the reconciliation bound');
  assert.equal(aggregates, 2);

  // And an unreadable tick is treated as "unknown", never as "unchanged".
  let unknownAggregates = 0;
  const unreadable = createSlotCapacityRevisionReader({
    readTick: () => null,
    readFullRevision: () => { unknownAggregates += 1; return 'r'; },
    now: () => clock,
  });
  for (let i = 0; i < 5; i += 1) unreadable(db, 'proj-01', PROJECT_ENTRY);
  assert.equal(unknownAggregates, 5, 'a null tick must never be memoised as unchanged');
});

test('Prompt #7215a a handle that is not a SQLite connection reports an unknown tick', () => {
  // The shape of the stubs adjacent suites hand the authority: prepare()
  // returns the same aggregate row for any SQL, including the tick statement.
  // A stable garbage tick is the one failure that would silently freeze the
  // memo, so it must read as unknown.
  const stub = { prepare: () => ({ get: () => ({ row_count: 1, max_updated_at: 'r1' }) }) };
  assert.equal(readDatabaseChangeTick(stub), null);
  assert.equal(readDatabaseChangeTick({ prepare: () => ({ get: () => null }) }), null);
  assert.equal(readDatabaseChangeTick({ prepare: () => { throw new Error('closed'); } }), null);
  assert.equal(readDatabaseChangeTick({}), null);
  assert.equal(readDatabaseChangeTick(null), null);

  // ...and a state change behind such a handle must still be observed.
  const state = { count: 1, updatedAt: 'r1' };
  const mutable = { prepare: () => ({ get: () => ({ row_count: state.count, max_updated_at: state.updatedAt }) }) };
  let aggregates = 0;
  const read = createSlotCapacityRevisionReader({
    readFullRevision: (_db, slug) => { aggregates += 1; return `${slug}:${state.updatedAt}`; },
  });
  assert.equal(read(mutable, 'fixture', PROJECT_ENTRY), 'fixture:r1');
  state.updatedAt = 'r2';
  assert.equal(read(mutable, 'fixture', PROJECT_ENTRY), 'fixture:r2');
  assert.equal(aggregates, 2);
});

test('Prompt #7215a a reopened database handle never inherits another handle\'s tick', async () => {
  const fixture = buildFixture();
  const first = countingHandle(fixture.db);
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => { computations += 1; return idleProjection(slug, `obs-${computations}`); },
  });
  await authority.get({ db: first, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal((await authority.get({ db: first, slug: 'proj-01', projectEntry: PROJECT_ENTRY })).cacheStatus, 'hit');

  // A restart reopens the file. total_changes() is back at zero on the new
  // handle, so a tick memo carried across handles would read as "unchanged".
  const reopenedDb = new Database(fixture.path);
  const reopened = countingHandle(reopenedDb);
  reopened.reset();
  await authority.get({ db: reopened, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(reopened.counts.aggregate, 4, 'a fresh handle must take the full read');
  reopenedDb.close();
  fixture.close();
});

// ---------------------------------------------------------------------------
// (4) Concurrency, fencing and isolation.
// ---------------------------------------------------------------------------

test('Prompt #7215a 30 projects polled concurrently pay one full read each', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  const computations = new Map();
  const authority = createProjectSlotCapacityAuthority({
    maxEntries: 64,
    loadProjection: async (_db, { slug }) => {
      computations.set(slug, (computations.get(slug) || 0) + 1);
      await new Promise(resolve => setImmediate(resolve));
      return idleProjection(slug, 'v1');
    },
  });

  const ROUNDS = 10;
  const statuses = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const results = await Promise.all(PROJECTS.map(slug => authority.get({ db: handle, slug, projectEntry: PROJECT_ENTRY })));
    statuses.push(results.map(result => result.cacheStatus));
  }
  assert.deepEqual([...new Set(statuses[0])], ['miss']);
  for (let round = 1; round < ROUNDS; round += 1) {
    assert.deepEqual([...new Set(statuses[round])], ['hit'], `round ${round} must be all hits`);
  }
  assert.equal([...computations.values()].every(count => count === 1), true);
  assert.equal(handle.counts.aggregate, PROJECT_COUNT * 4, 'one full revision read per project, ever');
  assert.equal(handle.counts.tick, PROJECT_COUNT * ROUNDS);

  const metrics = authority.snapshot();
  assert.equal(metrics.revisionFullReads, PROJECT_COUNT);
  assert.equal(metrics.revisionCheapReads, PROJECT_COUNT * (ROUNDS - 1));
  assert.equal(metrics.failures, 0);
  assert.equal(metrics.staleServed, 0);
  fixture.close();
});

test('Prompt #7215a one slow project does not block unrelated projects', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  const authority = createProjectSlotCapacityAuthority({
    maxEntries: 64,
    deadlineMs: 5_000,
    loadProjection: async (_db, { slug }) => {
      if (slug === 'proj-01') await slowGate;
      return idleProjection(slug, 'v1');
    },
  });

  const slow = authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  const others = PROJECTS.slice(1).map(slug => authority.get({ db: handle, slug, projectEntry: PROJECT_ENTRY }));
  const settledOthers = await Promise.all(others);
  assert.equal(settledOthers.length, PROJECT_COUNT - 1);
  for (const result of settledOthers) assert.equal(result.value.ok, true);

  releaseSlow();
  const slowResult = await slow;
  assert.equal(slowResult.value.project, 'proj-01');
  fixture.close();
});

test('Prompt #7215a a slow refresh of older facts cannot overwrite newer facts', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  let releaseOld;
  const oldGate = new Promise(resolve => { releaseOld = resolve; });
  let call = 0;
  const authority = createProjectSlotCapacityAuthority({
    // Single-flight normally prevents this outright. Switching it off is the
    // only way to exercise the publication-ordering guard behind it.
    coalescingEnabled: false,
    loadProjection: async (_db, { slug }) => {
      call += 1;
      if (call === 1) { await oldGate; return occupiedProjection(slug, 'older'); }
      return idleProjection(slug, 'newer');
    },
  });

  const older = authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  await new Promise(resolve => setImmediate(resolve));
  // A second, later observation of the source that finishes first.
  fixture.db.prepare("UPDATE worktree_dependency_pool SET state='available', updated_at='2026-06-01' WHERE slug='proj-01' AND slot_id=1").run();
  const newer = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(newer.value.revision, 'newer');

  releaseOld();
  await older;
  assert.equal(authority.snapshot().staleWritesRejected, 1, 'the older observation must be refused publication');

  // What a subsequent reader is served must be the newer facts.
  const served = await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  assert.equal(served.cacheStatus, 'hit');
  assert.equal(served.value.revision, 'newer', 'the published projection is the later observation');
  assert.equal(served.value.occupancy.available, SLOTS_PER_PROJECT);
  fixture.close();
});

test('Prompt #7215a backoff and coalescing do not re-run the aggregates', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  const authority = createProjectSlotCapacityAuthority({
    failureBackoffMs: 5_000,
    staleAgeMs: 60_000,
    loadProjection: async () => { throw new Error('projection unavailable'); },
  });

  await assert.rejects(authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY }));
  const afterFirstFailure = handle.counts.aggregate;
  assert.equal(afterFirstFailure, 4);

  for (let i = 0; i < 10; i += 1) {
    await assert.rejects(
      authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY }),
      error => error.code === 'SLOT_CAPACITY_BACKOFF',
    );
  }
  assert.equal(handle.counts.aggregate, afterFirstFailure, 'bounded backoff must not re-aggregate history');
  assert.equal(handle.counts.tick, 11);
  fixture.close();
});

// ---------------------------------------------------------------------------
// (5) Instrumentation and event-loop cost.
// ---------------------------------------------------------------------------

test('Prompt #7215a revision cost is instrumented separately from projection cost', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => {
      const until = performance.now() + 12;
      while (performance.now() < until) { /* representative projection work */ }
      return idleProjection(slug, 'v1');
    },
  });
  await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });
  for (let i = 0; i < 40; i += 1) await authority.get({ db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY });

  const metrics = authority.snapshot();
  assert.ok(metrics.projectionMicros >= 12_000, `projection cost must be attributed: ${metrics.projectionMicros}`);
  assert.ok(metrics.revisionFullMicros > 0, 'a full revision read must be attributed');
  assert.ok(
    metrics.revisionCheapMicros < metrics.projectionMicros,
    'the cheap revision path must not be confusable with projection work',
  );
  assert.equal(metrics.revisionCheapReads, 40);
  assert.equal(metrics.revisionFullReads, 1);
  assert.equal(metrics.revisionStatements, 40 * 1 + 5);
  assert.equal(metrics.switches.revisionGateEnabled, true);
  assert.equal(metrics.bounds.reconcileIntervalMs, 30_000);
  fixture.close();
});

test('Prompt #7215a the revision read reports its own phase, apart from the projection scan', async () => {
  const fixture = buildFixture();
  const handle = countingHandle(fixture.db);
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => idleProjection(slug, 'v1'),
  });

  const collect = async () => {
    const phases = [];
    const result = await authority.get({
      db: handle, slug: 'proj-01', projectEntry: PROJECT_ENTRY, onPhase: phase => phases.push(phase),
    });
    return { phases, result };
  };

  const cold = await collect();
  assert.deepEqual(cold.phases, ['source-revision', 'source-revision-full', 'source-scan', 'response-serialization']);
  assert.equal(cold.result.cacheStatus, 'miss');

  const warm = await collect();
  assert.deepEqual(warm.phases, ['source-revision', 'source-revision-cheap']);
  assert.equal(warm.result.cacheStatus, 'hit');
  assert.equal(warm.result.revisionRead, 'cheap');

  fixture.db.prepare("UPDATE worktree_dependency_pool SET updated_at='2026-07-01' WHERE slug='proj-01' AND slot_id=1").run();
  const moved = await collect();
  assert.deepEqual(moved.phases, ['source-revision', 'source-revision-full', 'source-scan', 'response-serialization']);

  // The route's synchronous-handler phase set must name both of them, or the
  // cheap read is attributed as an unknown phase.
  const routeSource = await import('node:fs').then(fs => fs.readFileSync('src/server.js', 'utf8'));
  const phaseSet = /SYNCHRONOUS_CAPACITY_PHASES = new Set\(\[([\s\S]*?)\]\)/.exec(routeSource)?.[1] || '';
  for (const phase of ['source-scan', 'source-revision', 'source-revision-cheap', 'source-revision-full']) {
    assert.ok(phaseSet.includes(`'${phase}'`), `route must classify ${phase} as synchronous handler work`);
  }
  assert.match(routeSource, /x-orbit-revision-read/, 'the route must publish which revision path a response took');
  fixture.close();
});

test('Prompt #7215a 30-project polling keeps main-thread delay and health p95 bounded', async () => {
  const fixture = buildFixture();

  async function run({ revisionGateEnabled }) {
    const handle = countingHandle(fixture.db);
    const authority = createProjectSlotCapacityAuthority({
      maxEntries: 64,
      revisionGateEnabled,
      loadProjection: async (_db, { slug }) => idleProjection(slug, 'v1'),
    });

    // A deliberately trivial unrelated endpoint. Its latency is a direct
    // reading of how long the capacity path holds the event loop.
    const health = createServer((req, res) => {
      const row = fixture.db.prepare('SELECT 1 AS ok').get();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: row.ok === 1 }));
    });
    await new Promise(resolve => health.listen(0, '127.0.0.1', resolve));
    const port = health.address().port;

    // Warm the capacity cache and the loopback connection, so the measurement
    // is of steady-state polling and not of a first TCP handshake.
    await Promise.all(PROJECTS.map(slug => authority.get({ db: handle, slug, projectEntry: PROJECT_ENTRY })));
    for (let i = 0; i < 5; i += 1) await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    handle.reset();

    let lastTick = performance.now();
    const timerGaps = [];
    const heartbeat = setInterval(() => {
      const now = performance.now();
      timerGaps.push(Math.max(0, now - lastTick - 5));
      lastTick = now;
    }, 5);

    const healthSamples = [];
    let polling = true;
    const healthProbe = (async () => {
      while (polling) {
        const started = performance.now();
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        await response.json();
        healthSamples.push(performance.now() - started);
      }
    })();

    // Both arms perform the SAME polling workload — 120 rounds of 30 projects,
    // paced 5ms apart. Real polling is rate-driven, not saturating; letting
    // each arm run flat out for a fixed wall clock would have compared 12x more
    // work on the fixed side and measured its allocation rate, not its latency.
    const ROUNDS = 120;
    const pollStarted = performance.now();
    for (let round = 0; round < ROUNDS; round += 1) {
      await Promise.all(PROJECTS.map(slug => authority.get({ db: handle, slug, projectEntry: PROJECT_ENTRY })));
      // A cache hit resolves on the microtask queue, so a bare await loop never
      // reaches the poll phase and no socket is ever serviced.
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const pollElapsedMs = performance.now() - pollStarted;
    polling = false;
    await healthProbe;
    clearInterval(heartbeat);
    await new Promise(resolve => health.close(resolve));

    return {
      rounds: ROUNDS,
      pollElapsedMs: Number(pollElapsedMs.toFixed(1)),
      perReadMs: Number(((pollElapsedMs - ROUNDS * 5) / (ROUNDS * PROJECT_COUNT)).toFixed(4)),
      timerGapP95Ms: Number(percentile(timerGaps, 0.95).toFixed(2)),
      timerGapMaxMs: Number(Math.max(0, ...timerGaps).toFixed(2)),
      healthP95Ms: Number(percentile(healthSamples, 0.95).toFixed(2)),
      healthP50Ms: Number(percentile(healthSamples, 0.5).toFixed(2)),
      healthSamples: healthSamples.length,
      aggregatesPerRound: Number((handle.counts.aggregate / ROUNDS).toFixed(1)),
    };
  }

  const ungated = await run({ revisionGateEnabled: false });
  const gated = await run({ revisionGateEnabled: true });

  assert.equal(gated.aggregatesPerRound, 0, 'steady-state polling must run no aggregates at all');
  assert.equal(ungated.aggregatesPerRound, PROJECT_COUNT * 4);
  assert.ok(
    gated.perReadMs * 4 < ungated.perReadMs,
    `steady-state cache-hit cost must collapse: ungated=${ungated.perReadMs}ms gated=${gated.perReadMs}ms`,
  );
  assert.ok(
    gated.healthP95Ms < ungated.healthP95Ms,
    `health p95 must improve: ungated=${ungated.healthP95Ms}ms gated=${gated.healthP95Ms}ms`,
  );
  assert.ok(
    gated.timerGapP95Ms < ungated.timerGapP95Ms,
    `main-thread delay p95 must improve: ungated=${ungated.timerGapP95Ms}ms gated=${gated.timerGapP95Ms}ms`,
  );
  assert.ok(gated.healthSamples >= 20 && ungated.healthSamples >= 20, `both arms need a real sample population: ungated=${ungated.healthSamples} gated=${gated.healthSamples}`);
  // Recorded for context/performance/slot-capacity-cache-verification.md.
  console.log(`[#7215a] ungated=${JSON.stringify(ungated)}`);
  console.log(`[#7215a] gated=${JSON.stringify(gated)}`);
  fixture.close();
});

// ---------------------------------------------------------------------------
// (6) The full read itself is unchanged in meaning.
// ---------------------------------------------------------------------------

test('Prompt #7215a the gated reader returns exactly the ungated revision', () => {
  const fixture = buildFixture();
  const read = createSlotCapacityRevisionReader();
  for (const slug of PROJECTS.slice(0, 6)) {
    const direct = readProjectSlotCapacityRevision(fixture.db, slug, PROJECT_ENTRY);
    assert.equal(read(fixture.db, slug, PROJECT_ENTRY), direct);
    assert.equal(read(fixture.db, slug, PROJECT_ENTRY), direct, 'the memoised value must equal the aggregate value');
  }
  // Distinct projects must not share a revision memo.
  const revisions = new Set(PROJECTS.slice(0, 6).map(slug => read(fixture.db, slug, PROJECT_ENTRY)));
  assert.equal(revisions.size, 6);
  fixture.close();
});
