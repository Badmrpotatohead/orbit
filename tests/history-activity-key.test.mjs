// Dismissed prompts kept reappearing at the top of "today".
//
// An AFTER UPDATE trigger on prompts stamps updated_at on every write to a row,
// whatever that write was. The /queue/all history filter and ordering used
// COALESCE(completed_at, updated_at, started_at, created_at), so a row with no
// completion fell through to updated_at — and any background write that brushed
// it, changing nothing an operator would recognise, moved it to "just now".
//
// Observed 2026-09-07: prompts 7192-7195, unqueued on 2026-09-05 with no
// completion, no verdict and no clear, all had updated_at rewritten inside the
// same millisecond by one batch write and reappeared as today's history. Nine
// rows in total were being resurrected into the one-day window that way.
//
// The replacement key omits updated_at entirely: every state carrying real
// activity has its own timestamp, and a row that has genuinely never done
// anything correctly falls through to created_at.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const ACTIVITY = 'COALESCE(completed_at, cleared_at, started_at, created_at)';
const TOUCHED = 'COALESCE(completed_at, updated_at, started_at, created_at)';

function seed() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, status TEXT,
    completed_at TEXT, cleared_at TEXT, started_at TEXT, created_at TEXT, updated_at TEXT
  )`);
  const add = db.prepare(`INSERT INTO prompts
    (id, status, completed_at, cleared_at, started_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  // The zombie: unqueued two days ago, never ran, touched a moment ago.
  add.run(1, 'unqueued', null, null, null, '2026-09-05 21:19:12', '2026-09-07 05:28:46');
  // A genuine completion inside the window.
  add.run(2, 'completed', '2026-09-07 02:03:20', null, '2026-09-07 01:30:00', '2026-09-06 22:00:00', '2026-09-07 05:28:46');
  // A run that started inside the window and has not finished.
  add.run(3, 'running', null, null, '2026-09-07 04:00:00', '2026-09-06 20:00:00', '2026-09-07 05:28:46');
  // A row the operator dismissed inside the window.
  add.run(4, 'cleared_error', null, '2026-09-07 03:00:00', null, '2026-09-01 10:00:00', '2026-09-07 05:28:46');
  return db;
}

const CUTOFF = '2026-09-06 06:00:00';
const idsWithin = (db, key) => db.prepare(
  `SELECT id FROM prompts WHERE ${key} >= ? ORDER BY id`,
).all(CUTOFF).map(r => r.id);

test('the touched-row key resurrects a dismissed prompt (the old behaviour)', () => {
  const db = seed();
  assert.deepEqual(idsWithin(db, TOUCHED), [1, 2, 3, 4]);
  db.close();
});

test('the activity key keeps the zombie out and every real event in', () => {
  const db = seed();
  const within = idsWithin(db, ACTIVITY);
  assert.equal(within.includes(1), false, 'the untouched-since-creation row is still shown as today');
  assert.deepEqual(within, [2, 3, 4], 'a completion, a running row or a dismissal was dropped');
  db.close();
});

test('the activity key orders by when things happened, not when rows were written', () => {
  const db = seed();
  const order = db.prepare(`SELECT id FROM prompts ORDER BY ${ACTIVITY} DESC, id DESC`).all().map(r => r.id);
  assert.deepEqual(order, [3, 4, 2, 1]);
  db.close();
});
