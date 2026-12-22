import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from './helpers/sqlite.mjs';
import test from 'node:test';

import {
  createQueueAllRowBuildToken,
  createQueueAllPreparedRowToken,
  prepareLegacyQueueAllRows,
  resolveQueueAllStaticFinalization,
} from '../src/queue-all-builder.js';
import { queueAllActiveRowsSql } from '../src/queue-all-row-schema.js';
import {
  _getQueueAllCachedRowItem,
  _resetQueueAllRowItemCacheForTests,
  _setQueueAllCachedRowItem,
  createQueueAllRowItemCacheToken,
} from '../src/routes/queue.js';

test('incremental row cache invalidates on row, finalization, and live-session inputs', () => {
  const row = {
    id: 5159,
    project: 'orbit',
    status: 'running',
    updated_at: '2026-07-14T10:00:00.000Z',
    terminal_reason: null,
    metadata: '{"source":"queue"}',
  };
  const base = createQueueAllRowItemCacheToken(row, { projectName: 'Orbit', now: 1_000 });
  assert.notEqual(
    base,
    createQueueAllRowItemCacheToken({ ...row, updated_at: '2026-07-14T10:00:05.000Z' }, { projectName: 'Orbit', now: 1_000 }),
  );
  assert.notEqual(
    base,
    createQueueAllRowItemCacheToken({ ...row, status: 'completed' }, { projectName: 'Orbit', now: 1_000 }),
  );
  assert.notEqual(
    base,
    createQueueAllRowItemCacheToken({ ...row, terminal_reason: '{"state":"SHIPPED"}' }, { projectName: 'Orbit', now: 1_000 }),
  );
  assert.notEqual(
    base,
    createQueueAllRowItemCacheToken(row, {
      projectName: 'Orbit',
      now: 1_000,
      session: { sessionId: 's1', pid: 123, exitCode: null, startTime: 500 },
    }),
  );
});

test('cached templates short-circuit only when the invalidation token matches', () => {
  _resetQueueAllRowItemCacheForTests();
  const row = { id: 1, status: 'pending', updated_at: 'v1', metadata: null };
  const token = createQueueAllRowItemCacheToken(row, { projectName: 'Orbit' });
  _setQueueAllCachedRowItem(row.id, token, { id: 'queued-orbit-1', status: 'pending' });

  const hit = _getQueueAllCachedRowItem(row.id, token);
  assert.deepEqual(hit, { id: 'queued-orbit-1', status: 'pending' });
  hit.status = 'mutated-after-read';
  assert.equal(_getQueueAllCachedRowItem(row.id, token).status, 'pending');

  const changed = createQueueAllRowItemCacheToken({ ...row, updated_at: 'v2' }, { projectName: 'Orbit' });
  assert.equal(_getQueueAllCachedRowItem(row.id, changed), null);
});

test('worker preparation parses metadata and precomputes stable row tokens off-thread', () => {
  const row = { id: 7, status: 'needs_input', updated_at: 'v1', metadata: '{"title":"Question"}' };
  const prepared = prepareLegacyQueueAllRows({ queueRows: [row] });
  assert.deepEqual(prepared.queueRows[0].metadata, { title: 'Question' });
  assert.equal(prepared.queueRows[0].__queueAllBuildToken, createQueueAllRowBuildToken(row));
  assert.deepEqual(prepared.queueRows[0].__queueAllFinalization, resolveQueueAllStaticFinalization(row));
  assert.notEqual(
    prepared.queueRows[0].__queueAllBuildToken,
    createQueueAllRowBuildToken({ ...row, status: 'completed' }),
  );
  const sibling = { ...row, id: 8, root_queue_row_id: 7, updated_at: 'v2' };
  assert.notEqual(
    createQueueAllPreparedRowToken(row, [row, sibling]),
    createQueueAllPreparedRowToken(row, [row]),
    'a lineage change must invalidate the prepared row token',
  );
});

test('active row SQL excludes terminal partial history while retaining actionable rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      status TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      completed_at TEXT
    )
  `);
  const insert = db.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let id = 1; id <= 600; id += 1) {
    insert.run(id, 'orbit', 'completed', `2026-01-01T00:00:${String(id % 60).padStart(2, '0')}Z`, null, null, '2026-01-01T01:00:00Z');
  }
  for (let id = 601; id <= 900; id += 1) {
    const time = `2026-07-${String(1 + ((id - 601) % 14)).padStart(2, '0')}T12:00:00Z`;
    insert.run(id, 'orbit', 'partial', time, time, time, time);
  }
  for (let id = 901; id <= 912; id += 1) {
    insert.run(id, 'orbit', id === 912 ? 'needs_input' : 'running', '2026-07-14T12:00:00Z', '2026-07-14T12:00:00Z', null, null);
  }

  const sql = queueAllActiveRowsSql('id, project, status, created_at, updated_at, started_at, completed_at');
  assert.doesNotMatch(sql, /status\s+NOT\s+IN/i);
  const durations = [];
  let rows = [];
  for (let pass = 0; pass < 25; pass += 1) {
    const started = performance.now();
    rows = db.prepare(sql).all();
    durations.push(performance.now() - started);
  }
  db.close();

  durations.sort((a, b) => a - b);
  const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
  assert.equal(rows.length, 12);
  assert.equal(rows.filter(row => row.status === 'partial').length, 0);
  assert.equal(rows.filter(row => row.status === 'running').length, 11);
  assert.equal(rows.filter(row => row.status === 'needs_input').length, 1);
  assert.ok(p95 < 500, `active query p95 ${p95.toFixed(2)}ms exceeded 500ms`);
  console.log(`[queue/all] phase-breakdown fixtureRows=912 activeQueueRows=${p95.toFixed(2)}ms maxMainBlock=${p95.toFixed(2)}ms rows=${rows.length}`);
});

test('600 unchanged cached templates stay below the 500ms p95 target', () => {
  _resetQueueAllRowItemCacheForTests();
  const rows = Array.from({ length: 600 }, (_, index) => ({
    id: index + 1,
    project: 'orbit',
    status: 'partial',
    updated_at: '2026-07-14T12:00:00.000Z',
    metadata: null,
  }));
  for (const row of rows) {
    const token = createQueueAllRowItemCacheToken(row, { projectName: 'Orbit' });
    _setQueueAllCachedRowItem(row.id, token, { id: `queued-orbit-${row.id}`, status: row.status });
  }

  const durations = [];
  for (let pass = 0; pass < 25; pass += 1) {
    const started = performance.now();
    for (const row of rows) {
      const token = createQueueAllRowItemCacheToken(row, { projectName: 'Orbit' });
      assert.ok(_getQueueAllCachedRowItem(row.id, token));
    }
    durations.push(performance.now() - started);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
  assert.ok(p95 < 500, `600-row cache-hit p95 ${p95.toFixed(2)}ms exceeded 500ms`);
});
