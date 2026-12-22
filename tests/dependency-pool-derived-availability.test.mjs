import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { countAvailableDependencyPoolSlots } from '../src/worktree-run-isolation.js';

const NOW = '2026-08-18T06:00:00.000Z';

function makeDb(slots) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT);`);
  countAvailableDependencyPoolSlots(db, 'seed');            // ensures pool schema
  for (const s of slots) {
    if (s.ownerRow) db.prepare('INSERT OR IGNORE INTO prompts (id,status) VALUES (?,?)').run(s.ownerRow, s.ownerStatus);
    db.prepare(`INSERT INTO worktree_dependency_pool
      (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_pid, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
        'blc', s.id, `/tmp/pool/blc/slot-${s.id}`, s.state,
        s.ownerRow ?? null, s.pid ?? null, NOW, NOW);
  }
  return db;
}

test('the measured outage: cleanup-pending slots with no owner are AVAILABLE', () => {
  // 2026-08-18: all three blc slots read cleanup-pending, owner_pid NULL, no
  // owning row. Stored state said 0 available and the project dispatched
  // nothing while eleven approved prompts waited.
  const db = makeDb([
    { id: 1, state: 'cleanup-pending' },
    { id: 2, state: 'cleanup-pending' },
    { id: 3, state: 'cleanup-pending' },
  ]);
  assert.equal(countAvailableDependencyPoolSlots(db, 'blc'), 3);
  db.close();
});

test('a slot held by a LIVE owner process is not available — the cap stays real', () => {
  const db = makeDb([{ id: 1, state: 'owned', pid: 4242 }, { id: 2, state: 'available' }]);
  assert.equal(countAvailableDependencyPoolSlots(db, 'blc', { isAlive: (p) => p === 4242 }), 1);
  db.close();
});

test('a slot whose owning row is still active is not available, even with no pid', () => {
  // Provisioning binds the row before the pid, so the row alone must hold it.
  for (const status of ['launching', 'running', 'finalizing', 'awaiting_input', 'needs_input', 'cancel_requested']) {
    const db = makeDb([{ id: 1, state: 'owned', ownerRow: 900, ownerStatus: status }]);
    assert.equal(countAvailableDependencyPoolSlots(db, 'blc'), 0, `${status} must hold its slot`);
    db.close();
  }
});

test('a terminal owning row releases its slot with no cleanup step', () => {
  for (const status of ['completed', 'failed', 'partial', 'cancelled', 'pending']) {
    const db = makeDb([{ id: 1, state: 'cleanup-pending', ownerRow: 901, ownerStatus: status }]);
    assert.equal(countAvailableDependencyPoolSlots(db, 'blc'), 1, `${status} must not hold a slot`);
    db.close();
  }
});

test('a dead owner process frees the slot; a live one does not', () => {
  const db = makeDb([{ id: 1, state: 'owned', pid: 5150 }]);
  assert.equal(countAvailableDependencyPoolSlots(db, 'blc', { isAlive: () => false }), 1);
  assert.equal(countAvailableDependencyPoolSlots(db, 'blc', { isAlive: () => true }), 0);
  db.close();
});

test('an unprobeable owner is left held rather than handed out twice', () => {
  const db = makeDb([{ id: 1, state: 'owned', pid: 6000 }]);
  assert.equal(countAvailableDependencyPoolSlots(db, 'blc', { isAlive: () => { throw new Error('probe failed'); } }), 0);
  db.close();
});

test("'available' always counts regardless of owner columns", () => {
  const db = makeDb([{ id: 1, state: 'available', pid: 7777, ownerRow: 902, ownerStatus: 'running' }]);
  assert.equal(countAvailableDependencyPoolSlots(db, 'blc', { isAlive: () => true }), 1);
  db.close();
});

test('slots belonging to another project are never counted', () => {
  const db = makeDb([{ id: 1, state: 'available' }]);
  assert.equal(countAvailableDependencyPoolSlots(db, 'orbit'), 0);
  db.close();
});
