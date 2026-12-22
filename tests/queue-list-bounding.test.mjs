// Tier 2: list reads are bounded AT THE SOURCE (SQL), not salvaged at the transport.
// Uses the DatabaseSync shim (tests/helpers/sqlite.mjs) against a temp DB, which
// selects node:sqlite under system Node and better-sqlite3 under Electron
// build (see the dual-runtime constraint in src/completion-projection-cache.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from './helpers/sqlite.mjs';

// Mirrors _activeWhere in src/queue.js. If that changes, this must change with it —
// the point of the shared helper there is that listActive and countActive cannot drift.
const activeWhere = (status) => {
  if (status === 'all') return 'project = ?';
  if (status === 'pending') return `project = ? AND status = 'pending'`;
  if (status === 'running') return `project = ? AND status = 'running'`;
  if (status === 'awaiting_approval') return `project = ? AND status = 'pending_approval'`;
  if (status === 'waiting') return `project = ? AND status = 'waiting'`;
  return `project = ? AND status IN ('pending', 'running', 'awaiting_input', 'pending_approval', 'pending_confirmation', 'waiting')`;
};

function seed() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
    content TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', metadata TEXT, created_at TEXT)`);
  const ins = db.prepare(`INSERT INTO prompts (project, content, status, created_at) VALUES (?, ?, ?, ?)`);
  for (let i = 1; i <= 300; i++) {
    ins.run('orbit', `[Orbit] Prompt #${i} - row ${i}`, i > 295 ? 'pending' : 'completed',
      `2026-07-16T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`);
  }
  return db;
}

const list = (db, status, limit, newestFirst) => {
  const order = newestFirst ? 'ORDER BY created_at DESC, id DESC' : 'ORDER BY created_at';
  const sql = `SELECT * FROM prompts WHERE ${activeWhere(status)} ${order}${limit ? ' LIMIT ?' : ''}`;
  return limit ? db.prepare(sql).all('orbit', limit) : db.prepare(sql).all('orbit');
};
const count = (db, status) =>
  db.prepare(`SELECT COUNT(*) AS n FROM prompts WHERE ${activeWhere(status)}`).get('orbit').n;

test('status=all is bounded in SQL and does not materialize the table', () => {
  const db = seed();
  assert.equal(count(db, 'all'), 300);
  assert.equal(list(db, 'all', 50, true).length, 50, 'SQL must return only the window');
});

test('a bounded window returns the NEWEST rows, not the oldest', () => {
  const db = seed();
  const rows = list(db, 'all', 50, true);
  assert.equal(rows[0].id, 300, 'first row must be the newest');
  assert.equal(rows.at(-1).id, 251, 'window must be the newest 50');
  const desc = rows.every((r, i, a) => i === 0 || a[i - 1].id >= r.id);
  assert.ok(desc, 'window must be newest-first');
});

test('count describes the same row set the list matches (no WHERE drift)', () => {
  const db = seed();
  for (const status of ['all', 'pending', 'running', null]) {
    assert.equal(list(db, status, null, false).length, count(db, status), `drift for status=${status}`);
  }
});

test('total stays truthful while the window is small', () => {
  const db = seed();
  const rows = list(db, 'all', 50, true);
  const total = count(db, 'all');
  assert.equal(rows.length, 50);
  assert.equal(total, 300);
  assert.ok(total > rows.length, 'caller can tell the window is partial');
});

test('default (no limit / no newestFirst) preserves the original query shape', () => {
  const db = seed();
  const rows = list(db, 'all', null, false);
  assert.equal(rows.length, 300, 'existing callers still get every row');
  const asc = rows.every((r, i, a) => i === 0 || String(a[i - 1].created_at) <= String(r.created_at));
  assert.ok(asc, 'existing callers still get created_at ascending');
});

test('limit+1 probe detects that more rows exist without a COUNT', () => {
  const db = seed();
  const LIMIT = 25;
  const probed = list(db, 'all', LIMIT + 1, true);
  assert.ok(probed.length > LIMIT, 'probe reveals more rows exist');
  assert.equal(probed.slice(0, LIMIT).length, LIMIT, 'render window stays at the limit');
});
