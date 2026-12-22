// Prompt #7220 — slot-capacity revision reads must be index-only, and a
// revision race must never multiply the expensive projection scan.
//
// Before this prompt the endpoint paid, on every single request:
//   * a full table SCAN of prompts for the (project) COUNT/MAX(updated_at) term,
//   * a launch-attempt join that fetched a fat prompt row per attempt,
//   * up to three full projection rebuilds when the revision moved mid-refresh.
// Under sustained agent churn the third item guaranteed the first two ran three
// times and then threw SLOT_CAPACITY_STALE_RESULT anyway.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { createProjectSlotCapacityAuthority } from '../src/project-slot-capacity-authority.js';

const require = createRequire(import.meta.url);

// --------------------------------------------------------------------------
// (1a) Query plans — the revision reads must not SCAN prompts.
// --------------------------------------------------------------------------

// The exact statements src/project-slot-capacity-authority.js issues.
const PROMPTS_REVISION_SQL = `SELECT COUNT(*) AS row_count, COALESCE(MAX(updated_at), '') AS max_updated_at FROM prompts WHERE project = ?`;
const LAUNCH_ATTEMPT_REVISION_SQL = `
      SELECT COUNT(*) AS row_count, COALESCE(MAX(a.last_transition_at), '') AS max_updated_at
        FROM prompt_launch_attempts a
        JOIN prompts p ON p.id = a.queue_row_id
       WHERE p.project = ?
    `;

function scratchDb({ withRevisionIndexes }) {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT, status TEXT, created_at TEXT, updated_at TEXT,
      content TEXT, metadata TEXT, terminal_reason TEXT
    );
    CREATE TABLE prompt_launch_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL, state TEXT, last_transition_at TEXT
    );
    CREATE INDEX idx_prompt_launch_attempts_active
      ON prompt_launch_attempts(queue_row_id, state, last_transition_at);
    CREATE INDEX idx_prompts_status_created ON prompts(status, created_at);
    CREATE INDEX idx_prompts_project_status_created ON prompts(project, status, created_at);
  `);
  // Enough rows, with realistically wide TEXT columns, that the planner's
  // ANALYZE statistics reflect the shape of a real queue rather than an empty
  // table. Without this a plan check proves nothing: SQLite happily picks any
  // index on a zero-row table. 7000 rows is the scale of the live orbit queue,
  // which matters: the planner's cost model crosses over around 5k rows and
  // picks a different (still prompts-table-free) join shape below that.
  const insertPrompt = db.prepare(
    'INSERT INTO prompts (project,status,created_at,updated_at,content,metadata,terminal_reason) VALUES (?,?,?,?,?,?,?)',
  );
  const insertAttempt = db.prepare(
    'INSERT INTO prompt_launch_attempts (queue_row_id,state,last_transition_at) VALUES (?,?,?)',
  );
  const wide = 'x'.repeat(2000);
  db.transaction(() => {
    for (let i = 0; i < 7000; i += 1) {
      insertPrompt.run(i % 8 === 0 ? 'other' : 'orbit', 'completed', `2026-01-01 00:00:${i % 60}`, `2026-02-01 00:00:${i % 60}`, wide, '{"a":1}', null);
      if (i % 3 === 0) insertAttempt.run(i + 1, 'claimed', `2026-02-01 00:00:${i % 60}`);
    }
  })();
  if (withRevisionIndexes) {
    // Byte-for-byte the additive migration installed in src/queue.js (#7220).
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_prompts_project_updated ON prompts(project, updated_at);
      CREATE INDEX IF NOT EXISTS idx_prompts_id_project ON prompts(id, project);
    `);
  }
  db.exec('ANALYZE');
  return db;
}

function queryPlan(db, sql) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('orbit').map(row => row.detail).join(' | ');
}

test('Prompt #7220 revision reads stop scanning the prompts table', () => {
  const before = scratchDb({ withRevisionIndexes: false });
  const beforePrompts = queryPlan(before, PROMPTS_REVISION_SQL);
  assert.match(beforePrompts, /SCAN prompts/, 'baseline: the prompts revision term was a full table scan');
  before.close();

  const after = scratchDb({ withRevisionIndexes: true });
  const afterPrompts = queryPlan(after, PROMPTS_REVISION_SQL);
  const afterAttempts = queryPlan(after, LAUNCH_ATTEMPT_REVISION_SQL);

  assert.doesNotMatch(afterPrompts, /SCAN prompts/, afterPrompts);
  assert.doesNotMatch(afterAttempts, /SCAN prompts/, afterAttempts);
  assert.doesNotMatch(afterAttempts, /SCAN p\b/, afterAttempts);
  // Not merely "not a scan": both terms are answered out of indexes, so neither
  // pulls a wide prompt row (content/metadata/terminal_reason) off disk.
  assert.match(afterPrompts, /COVERING INDEX idx_prompts_project_updated/, afterPrompts);
  assert.match(afterAttempts, /COVERING INDEX idx_prompts_id_project/, afterAttempts);

  // The rewritten plans must still answer the same question.
  const plainPrompts = after.prepare(PROMPTS_REVISION_SQL).get('orbit');
  assert.equal(plainPrompts.row_count, 6125);
  assert.equal(plainPrompts.max_updated_at, '2026-02-01 00:00:9');
  after.close();
});

// --------------------------------------------------------------------------
// (1b) An unchanged revision must not recompute anything.
// --------------------------------------------------------------------------

function idleProjection(revision) {
  return {
    ok: true,
    project: 'orbit',
    revision,
    occupancy: { configured: 3, occupied: 0, reserved: 0, available: 3 },
    slots: [
      { slotId: 1, displayState: 'available' },
      { slotId: 2, displayState: 'available' },
      { slotId: 3, displayState: 'available' },
    ],
  };
}

function occupiedProjection(revision) {
  return {
    ok: true,
    project: 'orbit',
    revision,
    occupancy: { configured: 3, occupied: 2, reserved: 1, available: 0 },
    slots: [
      { slotId: 1, displayState: 'running', occupiesSlot: true, currentForOwner: true, currentOwner: { queueRowId: 11, text: '#11' }, agentProcess: { pid: 111, alive: true } },
      { slotId: 2, displayState: 'running', occupiesSlot: true, currentForOwner: true, currentOwner: { queueRowId: 12, text: '#12' }, agentProcess: { pid: 112, alive: true } },
      { slotId: 3, displayState: 'cleanup-pending', occupiesSlot: true, agentProcess: { pid: null, alive: null } },
    ],
  };
}

test('Prompt #7220 an unchanged source revision computes nothing at all', async () => {
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => 'steady-r1',
    loadProjection: async () => {
      computations += 1;
      return idleProjection(`observation-${computations}`);
    },
  });

  const first = await authority.get({ db: {}, slug: 'orbit' });
  assert.equal(first.cacheStatus, 'miss');
  assert.equal(computations, 1);

  for (let i = 0; i < 25; i += 1) {
    const repeat = await authority.get({ db: {}, slug: 'orbit' });
    assert.equal(repeat.cacheStatus, 'hit');
    assert.equal(repeat.serialized, first.serialized);
  }
  assert.equal(computations, 1, 'an idle project must never rebuild its projection');
  const metrics = authority.snapshot();
  assert.equal(metrics.computations, 1);
  assert.equal(metrics.serializations, 1);
  assert.equal(metrics.cacheHits, 25);
});

// --------------------------------------------------------------------------
// (2) Concurrent readers share exactly one refresh.
// --------------------------------------------------------------------------

test('Prompt #7220 concurrent readers share one refresh', async () => {
  let computations = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => 'shared-r1',
    loadProjection: async () => {
      computations += 1;
      await gate;
      return idleProjection('shared');
    },
  });

  const readers = Array.from({ length: 12 }, () => authority.get({ db: {}, slug: 'orbit' }));
  await new Promise(resolve => setImmediate(resolve));
  release();
  const results = await Promise.all(readers);

  assert.equal(computations, 1, '12 parallel reads must produce one projection scan');
  assert.equal(authority.snapshot().serializations, 1);
  for (const result of results) assert.equal(result.serialized, results[0].serialized);
});

// --------------------------------------------------------------------------
// (3) Sustained churn must not multiply the scan.
// --------------------------------------------------------------------------

test('Prompt #7220 sustained revision churn costs one scan per read, and never throws', async () => {
  let revisionTicks = 0;
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    // Every read of the source observes a brand-new revision: the worst case,
    // an agent writing lifecycle and prompt rows continuously.
    readRevision: () => `churn-${++revisionTicks}`,
    loadProjection: async () => {
      computations += 1;
      // The source keeps moving while the projection is being built.
      revisionTicks += 3;
      return idleProjection(`churn-observation-${computations}`);
    },
  });

  for (let read = 1; read <= 8; read += 1) {
    const result = await authority.get({ db: {}, slug: 'orbit' });
    assert.equal(result.cacheStatus, 'miss');
    assert.equal(computations, read, `read ${read} must cost exactly one projection scan`);
  }

  const metrics = authority.snapshot();
  assert.equal(metrics.failures, 0, 'churn must never be reported as a refresh failure');
  assert.equal(metrics.staleServed, 0);
});

test('Prompt #7220 churn during a refresh never raises SLOT_CAPACITY_STALE_RESULT', async () => {
  let revision = 'a';
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => revision,
    loadProjection: async () => {
      revision += 'z';
      return occupiedProjection(revision);
    },
  });

  for (let read = 0; read < 5; read += 1) {
    const result = await authority.get({ db: {}, slug: 'orbit' });
    assert.equal(result.value.ok, true);
  }
  assert.equal(authority.snapshot().failures, 0);
});

// --------------------------------------------------------------------------
// (4) Admission safety: free capacity is never over-reported.
// --------------------------------------------------------------------------

function occupancyIsSound(projection) {
  const slots = projection.slots || [];
  const configured = Number(projection.occupancy?.configured ?? slots.length);
  const available = Number(projection.occupancy?.available ?? 0);
  const occupied = Number(projection.occupancy?.occupied ?? 0);
  const reserved = Number(projection.occupancy?.reserved ?? 0);
  const claimedSlots = slots.filter(slot => (
    slot.occupiesSlot || slot.currentOwner?.queueRowId || slot.agentProcess?.pid
  )).length;
  return available >= 0
    && available <= Math.max(0, configured - occupied - reserved)
    && available <= Math.max(0, configured - claimedSlots)
    && slots.filter(slot => slot.displayState === 'available').length >= available;
}

test('Prompt #7220 a served projection never reports more free slots than exist', async () => {
  for (const fixture of [idleProjection('idle'), occupiedProjection('busy')]) {
    let revision = 0;
    const authority = createProjectSlotCapacityAuthority({
      // Churn on every read, so every served result — hit, miss and stale —
      // comes back through the rewritten single-scan refresh path.
      readRevision: () => `admission-${++revision}`,
      loadProjection: async () => fixture,
    });
    for (let read = 0; read < 6; read += 1) {
      const result = await authority.get({ db: {}, slug: 'orbit' });
      assert.equal(
        occupancyIsSound(result.value),
        true,
        `served projection over-reported free capacity: ${result.serialized}`,
      );
    }
  }
});

test('Prompt #7220 a stale-served projection is still admission-safe and labelled', async () => {
  let revision = 'r1';
  let fail = false;
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => revision,
    loadProjection: async () => {
      if (fail) throw new Error('projection unavailable');
      return occupiedProjection(revision);
    },
  });

  const first = await authority.get({ db: {}, slug: 'orbit' });
  assert.equal(first.cacheStatus, 'miss');

  revision = 'r2';
  fail = true;
  const stale = await authority.get({ db: {}, slug: 'orbit' });
  assert.equal(stale.cacheStatus, 'stale', 'a failed refresh must be served labelled, not silently');
  assert.equal(stale.staleReason, 'refresh-failed');
  assert.equal(occupancyIsSound(stale.value), true);
  assert.equal(stale.value.occupancy.available, 0, 'a stale read must not invent free capacity');
});
