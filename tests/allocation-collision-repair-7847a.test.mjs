import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import test from 'node:test';
import vm from 'node:vm';
import { alignReachDuplicateAssignment, repairLegacyReachAllocationCollisions, ALLOCATION_COLLISION_DIAGNOSTIC } from '../src/allocation-collision-repair.js';
import { reconcilePromptCollisionEntry } from '../src/prompt-number-collision-ledger.js';

test('legacy Reach retries remain auditable but migrate only once', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT,
    metadata TEXT, started_at TEXT, run_commit_hash TEXT, error TEXT)`);
  const insert = db.prepare(`INSERT INTO prompts (id, project, status, metadata) VALUES (?, ?, ?, ?)`);
  for (let id = 1180; id <= 1187; id += 1) {
    insert.run(id, 'studioanchor-reach', 'superseded', JSON.stringify({
      collisionDisposition: 'skipped_after_post_allocation_check', collisionNumber: String(id - 593),
    }));
  }
  insert.run(1188, 'studioanchor-reach', 'completed', '{}');
  assert.equal(repairLegacyReachAllocationCollisions(db).repaired, 8);
  assert.equal(repairLegacyReachAllocationCollisions(db).repaired, 0);
  const rows = db.prepare('SELECT * FROM prompts ORDER BY id').all();
  assert.equal(rows.length, 9);
  assert.equal(rows.slice(0, 8).every(row => JSON.parse(row.metadata).allocationCollisionArtifact), true);
  assert.equal(rows.slice(0, 8).every(row => row.error === ALLOCATION_COLLISION_DIAGNOSTIC), true);
  assert.equal(rows[8].status, 'completed');
  db.close();
});

test('Pipeline hides allocator artifacts by default and diagnostic rendering makes no run claims', () => {
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const start = source.indexOf('function _rpIsAllocationCollisionArtifact(item)');
  const end = source.indexOf('function _rpPipelineHasAddedRenderKeys', start);
  assert.ok(start > 0 && end > start);
  const context = vm.createContext({
    window: {}, Object,
    _rpPipelineStoreState: {
      order: ['collision', 'accepted'],
      itemsByKey: {
        collision: { queueRowId: 1180, metadata: { collisionDisposition: 'skipped_after_post_allocation_check' } },
        accepted: { queueRowId: 1188, metadata: {} },
      },
    },
  });
  vm.runInContext(`${source.slice(start, end)}; globalThis.projected = _rpPipelineProjection();`, context);
  assert.deepEqual(Array.from(context.projected, item => item.queueRowId), [1188]);
  context.window.orbitShowAllocationCollisionDiagnostics = true;
  vm.runInContext('globalThis.projected = _rpPipelineProjection();', context);
  assert.deepEqual(Array.from(context.projected, item => item.queueRowId), [1180, 1188]);
  const cardStart = source.indexOf('if (_rpIsAllocationCollisionArtifact(item)) {', source.indexOf('function _rpCardHtml(item)'));
  const cardEnd = source.indexOf('const _actionMatrix', cardStart);
  const diagnostic = source.slice(cardStart, cardEnd);
  assert.match(diagnostic, /Prompt number collision skipped; no agent ran\./);
  assert.doesNotMatch(diagnostic, /cost|runtime|Proof|finished by something else|View evidence/i);
});

test('q1188 keeps original #595 audit identity while canonical assignment and registration become #597', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, metadata TEXT,
    commit_verified_hash TEXT, reported_commit_hash TEXT, integrated_commit_hash TEXT, run_commit_hash TEXT);
    CREATE TABLE prompt_number_assignments (assignment_id TEXT PRIMARY KEY, project TEXT, assigned_number INTEGER,
      canonical_number INTEGER, queue_row_id INTEGER, number_label TEXT, state TEXT);
    CREATE TABLE completion_registrations (id INTEGER PRIMARY KEY, project TEXT, prompt_label TEXT,
      requested_prompt_label TEXT, queue_row_id INTEGER);
    CREATE TABLE prompt_number_assignment_counters (project TEXT PRIMARY KEY, next_number INTEGER,
      updated_at TEXT, reseat_active INTEGER);`);
  db.prepare(`INSERT INTO prompts VALUES (1188, 'studioanchor-reach', '597', '{}', ?, NULL, NULL, NULL)`)
    .run('361d0b45f11bed5b11eddc3f9637c1f7ef8058aa');
  db.prepare(`INSERT INTO prompt_number_assignments VALUES ('a1188', 'studioanchor-reach', 595, 595, 1188, '595', 'assigned')`).run();
  db.prepare(`INSERT INTO completion_registrations VALUES (1, 'studioanchor-reach', '595', '595', 1188)`).run();
  db.prepare(`INSERT INTO prompt_number_assignment_counters VALUES ('studioanchor-reach', 542, '', 0)`).run();
  assert.equal(alignReachDuplicateAssignment(db).aligned, true);
  assert.equal(alignReachDuplicateAssignment(db).aligned, true);
  assert.deepEqual(db.prepare(`SELECT assigned_number, canonical_number, number_label FROM prompt_number_assignments WHERE assignment_id = 'a1188'`).get(),
    { assigned_number: 595, canonical_number: 597, number_label: '597' });
  assert.equal(db.prepare(`SELECT prompt_label FROM completion_registrations WHERE id = 1`).get().prompt_label, '597');
  assert.equal(db.prepare(`SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'studioanchor-reach'`).get().next_number, 598);
  assert.equal(reconcilePromptCollisionEntry({ promptNumber: '595', commit: '6f7a4f7' }).number, '595');
  assert.equal(reconcilePromptCollisionEntry({ promptNumber: '595', commit: '361d0b45' }).number, '597');
  db.close();
});
