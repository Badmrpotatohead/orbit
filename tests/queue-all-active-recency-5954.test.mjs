import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';

test('an actionable row never ages out of the queue/all recency window', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-queue-all-active-recency-'));
  const dbPath = join(root, 'queue.db');
  const db = new Database(dbPath);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      status TEXT,
      verdict TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      root_queue_row_id INTEGER
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY,
      project TEXT,
      commit_hash TEXT,
      queue_row_id INTEGER,
      root_queue_row_id INTEGER,
      is_task_commit INTEGER
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (id, project, status, created_at, updated_at, started_at, completed_at)
    VALUES (?, 'orbit', ?, ?, ?, ?, ?)
  `);
  insert.run(1, 'pending_approval', '2026-06-01 12:00:00', null, null, null);
  insert.run(2, 'completed', '2026-06-01 12:00:00', null, null, '2026-06-01 12:30:00');
  insert.run(3, 'completed', '2026-07-30 12:00:00', null, null, '2026-07-30 12:30:00');
  // A settled partial must not bypass the date window and crowd out real
  // completions in the capped History response.
  insert.run(4, 'partial', '2026-06-01 12:00:00', '2026-07-31 11:00:00', null, '2026-06-01 12:30:00');

  let result;
  try {
    result = createQueueAllDbReader(db).readSnapshot({
      days: 7,
      nowMs: Date.parse('2026-07-31T12:00:00.000Z'),
    });
  } catch (error) {
    assert.fail(error?.message || String(error));
  }

  assert.deepEqual(result.rows.map(row => row.id), [3, 1]);
  assert.equal(result.total, 2);
});

test('#8493 every running row survives the bounded history source limit', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-queue-all-running-complete-'));
  const dbPath = join(root, 'queue.db');
  const db = new Database(dbPath);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, verdict TEXT, created_at TEXT,
      updated_at TEXT, started_at TEXT, completed_at TEXT, commit_verified_hash TEXT,
      run_commit_hash TEXT,
      root_queue_row_id INTEGER
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY, project TEXT, commit_hash TEXT, queue_row_id INTEGER,
      root_queue_row_id INTEGER, is_task_commit INTEGER
    );
  `);
  const insert = db.prepare(`INSERT INTO prompts
    (id, project, status, verdict, created_at, started_at, completed_at)
    VALUES (?, 'orbit', ?, ?, ?, ?, ?)`);
  insert.run(13116, 'running', null, '2026-01-01 00:00:00', '2026-01-01 00:00:00', null);
  insert.run(13177, 'running', null, '2026-01-02 00:00:00', '2026-01-02 00:00:00', null);
  for (let index = 1; index <= 600; index += 1) {
    const id = 20000 + index;
    const second = String(index % 60).padStart(2, '0');
    insert.run(id, 'completed', 'shipped', `2026-11-10 12:00:${second}`, null, `2026-11-10 12:00:${second}`);
  }
  let result;
  try {
    result = createQueueAllDbReader(db).readSnapshot({
      days: 30,
      limit: 100,
      nowMs: Date.parse('2026-11-11T12:00:00.000Z'),
    });
  } catch (error) {
    assert.fail(error?.message || String(error));
  }
  const ids = new Set(result.rows.map(row => Number(row.id)));
  assert.equal(ids.has(13116), true);
  assert.equal(ids.has(13177), true);
  assert.equal(result.rows.filter(row => row.status === 'running').length, 2);
  assert.equal(result.rows.filter(row => row.status === 'completed').length, 500,
    'the measured history budget remains bounded while active rows are uncapped');
});
