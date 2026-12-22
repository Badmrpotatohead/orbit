// A row projected while it was still in flight caches as null — correctly, it had no
// completion yet — and nothing re-derives it once it finishes. The snapshot assembler
// drops nulls, so the row is filtered out of every later snapshot, invisibly.
//
// Observed on BLC 2026-07-26. A pass at 02:24:20 cached rows 34-38 while #1022 and
// #1023 were 'waiting' and #1025 was mid-run. #1022 did not finish until 04:27 — two
// hours later — and shipped 10 files, +24,528/-29. None of them appeared in Completions.
// #1030 rendered fine purely because it happened to be derived after it completed.
// Restarting did not help; the stale count grew from 7 to 11 within the hour.
//
// Runs against a real database via the DatabaseSync shim, so the SQL itself is under test rather
// than a paraphrase of it. (better-sqlite3 cannot load under plain node here — it is
// built against Electron's NODE_MODULE_VERSION.)

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { findStaleProjectionRows, STALE_PROJECTION_ROWS_SQL } from '../src/projection-stale-rows.js';

const ALGO = 11;
const PROJECT = 'blc';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT,
      status TEXT, updated_at TEXT
    );
    CREATE TABLE completion_projection_row_cache (
      project TEXT, row_id INTEGER, algorithm_version INTEGER,
      output_json TEXT, derived_at TEXT
    );
  `);
  return db;
}

const addRow = (db, { id, number, status, updatedAt }) =>
  db.prepare('INSERT INTO prompts (id,project,prompt_number,status,updated_at) VALUES (?,?,?,?,?)')
    .run(id, PROJECT, String(number), status, updatedAt);

const addCache = (db, { rowId, derivedAt, output = null, algo = ALGO }) =>
  db.prepare('INSERT INTO completion_projection_row_cache (project,row_id,algorithm_version,output_json,derived_at) VALUES (?,?,?,?,?)')
    .run(PROJECT, rowId, algo, output === null ? 'null' : JSON.stringify(output), derivedAt);

describe('the live BLC shape', () => {
  test('#1022: cache derived 02:24:20, row updated 04:31 — detected', () => {
    const db = makeDb();
    addRow(db, { id: 34, number: 1022, status: 'completed', updatedAt: '2026-07-26 04:31:04.886' });
    addCache(db, { rowId: 34, derivedAt: '2026-07-26T02:24:20.511Z' });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [34]);
  });

  test('#1027-#1029: terminal rows never derived at all — detected', () => {
    const db = makeDb();
    addRow(db, { id: 39, number: 1027, status: 'completed', updatedAt: '2026-07-26 12:10:00.000' });
    addRow(db, { id: 40, number: 1028, status: 'completed', updatedAt: '2026-07-26 12:41:00.000' });
    addRow(db, { id: 41, number: 1029, status: 'completed', updatedAt: '2026-07-26 17:07:51.974' });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [41, 40, 39]);
  });

  test('#1030: derived after it completed — NOT detected', () => {
    const db = makeDb();
    addRow(db, { id: 42, number: 1030, status: 'completed', updatedAt: '2026-07-26 17:13:59.287' });
    addCache(db, { rowId: 42, derivedAt: '2026-07-26T17:14:10.000Z', output: { number: '1030' } });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), []);
  });

  test('the whole observed batch resolves exactly', () => {
    const db = makeDb();
    // stale: cached mid-flight, finished later
    for (const [id, num, upd] of [[34, 1022, '2026-07-26 04:31:04'], [35, 1023, '2026-07-26 05:02:00'], [37, 1025, '2026-07-26 02:28:17']]) {
      addRow(db, { id, number: num, status: 'completed', updatedAt: upd });
      addCache(db, { rowId: id, derivedAt: '2026-07-26T02:24:20.511Z' });
    }
    // never derived
    addRow(db, { id: 41, number: 1029, status: 'completed', updatedAt: '2026-07-26 17:07:51' });
    // healthy
    addRow(db, { id: 33, number: 1021, status: 'completed', updatedAt: '2026-07-26 02:14:28' });
    addCache(db, { rowId: 33, derivedAt: '2026-07-26T02:24:20.511Z', output: { number: '1021' } });

    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [41, 37, 35, 34]);
  });
});

describe('timestamp format handling', () => {
  test('the SQLite space separator is normalized against the ISO T', () => {
    // '2026-07-26 04:31:04.886' vs '2026-07-26T02:24:20.511Z' — a naive string compare
    // gets this wrong because ' ' (0x20) sorts below 'T'.
    const db = makeDb();
    addRow(db, { id: 1, number: 1, status: 'completed', updatedAt: '2026-07-26 04:31:04.886' });
    addCache(db, { rowId: 1, derivedAt: '2026-07-26T02:24:20.511Z' });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [1], 'the space must not defeat the comparison');
  });

  test('millisecond and Z suffixes do not cause false positives', () => {
    const db = makeDb();
    addRow(db, { id: 1, number: 1, status: 'completed', updatedAt: '2026-07-26 10:00:00.999' });
    addCache(db, { rowId: 1, derivedAt: '2026-07-26T10:00:00.001Z' });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [], 'same second is not stale');
  });

  test('a derivation one second later is not stale', () => {
    const db = makeDb();
    addRow(db, { id: 1, number: 1, status: 'completed', updatedAt: '2026-07-26 10:00:00.000' });
    addCache(db, { rowId: 1, derivedAt: '2026-07-26T10:00:01.000Z' });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), []);
  });
});

describe('scope', () => {
  test('non-terminal rows are ignored — mid-flight null caches are correct', () => {
    const db = makeDb();
    for (const [i, status] of ['pending', 'running', 'waiting', 'pending_approval', 'launching'].entries()) {
      const id = 100 + i;
      addRow(db, { id, number: id, status, updatedAt: '2026-07-26 12:00:00' });
      addCache(db, { rowId: id, derivedAt: '2026-07-26T02:00:00.000Z' });
    }
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [], 'a running row has no completion to project yet');
  });

  test('every terminal status is covered', () => {
    const db = makeDb();
    const ids = [];
    for (const [i, status] of ['completed', 'partial', 'failed', 'cancelled'].entries()) {
      addRow(db, { id: 10 + i, number: 10 + i, status, updatedAt: '2026-07-26 12:00:00' });
      ids.push(10 + i);
    }
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO).sort(), ids.sort());
  });

  test('another project is not touched', () => {
    const db = makeDb();
    db.prepare('INSERT INTO prompts (id,project,prompt_number,status,updated_at) VALUES (?,?,?,?,?)')
      .run(99, 'orbit', '5000', 'completed', '2026-07-26 12:00:00');
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), []);
  });

  test('a cache row at a different algorithm version counts as not derived', () => {
    const db = makeDb();
    addRow(db, { id: 5, number: 5, status: 'completed', updatedAt: '2026-07-26 12:00:00' });
    addCache(db, { rowId: 5, derivedAt: '2026-07-26T23:00:00.000Z', output: { number: '5' }, algo: 10 });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [5], 'an old-version derivation cannot satisfy the current one');
  });
});

describe('robustness', () => {
  test('a broken database yields [] rather than throwing — snapshots must still write', () => {
    const db = new DatabaseSync(':memory:'); // no tables at all
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), []);
  });

  test('a null updated_at is not treated as stale', () => {
    const db = makeDb();
    addRow(db, { id: 1, number: 1, status: 'completed', updatedAt: null });
    addCache(db, { rowId: 1, derivedAt: '2026-07-26T02:00:00.000Z', output: { number: '1' } });
    assert.deepEqual(findStaleProjectionRows(db, PROJECT, ALGO), [], 'unknown row age is not evidence the cache is behind');
  });

  test('the query is bounded so a broken project cannot flood a batch', () => {
    assert.match(STALE_PROJECTION_ROWS_SQL, /LIMIT\s+500/);
  });
});
