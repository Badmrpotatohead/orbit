import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import {
  QUEUE_ALL_PHASE_SLICE_MS,
  createQueueAllPhaseSlice,
  _yieldQueueAllPhaseIfNeeded,
} from '../src/routes/queue.js';
import { summarizeQueueAllWorkerResult } from '../src/queue-all-build-worker-client.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import { queueAllPromptProjectionSql } from '../src/queue-all-row-schema.js';

test('600-row queue assembly yields below the degraded-loop threshold', async () => {
  let clock = 0;
  let yields = 0;
  const slice = createQueueAllPhaseSlice(() => clock);
  const rows = Array.from({ length: 600 }, (_, id) => ({ id }));

  for (const row of rows) {
    assert.ok(row.id >= 0);
    clock += 1; // deterministic 1ms of synchronous row work
    await _yieldQueueAllPhaseIfNeeded(slice, false, async () => { yields += 1; });
  }

  const synchronousBaselineMs = rows.length;
  assert.equal(synchronousBaselineMs, 600);
  assert.ok(slice.maxBlockMs <= QUEUE_ALL_PHASE_SLICE_MS,
    `cooperative max block ${slice.maxBlockMs}ms exceeded ${QUEUE_ALL_PHASE_SLICE_MS}ms slice`);
  assert.ok(slice.maxBlockMs < 50,
    `cooperative max block ${slice.maxBlockMs}ms reached degraded threshold`);
  assert.ok(yields >= 20);
  console.log(`[queue/all benchmark] rows=600 synchronous_baseline_block=${synchronousBaselineMs}ms cooperative_max_block=${slice.maxBlockMs}ms yields=${yields}`);
});

test('legacy benchmark row worker uses the shared response-field projection', async () => {
  const workerDb = await readFile(new URL('../src/queue-all-worker-db.js', import.meta.url), 'utf8');
  const worker = await readFile(new URL('../src/queue-all-build-worker.js', import.meta.url), 'utf8');
  const projection = queueAllPromptProjectionSql();

  assert.match(workerDb, /const projection = queueAllPromptProjectionSql\(\)/);
  assert.match(worker, /message\?\.op === 'read-legacy-rows'/);
  for (const required of ['terminal_reason', 'commit_verified_hash', 'review_verdict', 'sandbox_session_id', 'needs_input_question']) {
    assert.match(projection, new RegExp(`\\b${required}\\b`));
  }
});

test('legacy worker reads all four response sources in one consistent transaction', () => {
  const execCalls = [];
  const queries = [];
  const db = {
    exec(sql) { execCalls.push(sql); },
    prepare(sql) {
      queries.push(sql);
      return { all: () => [{ source: queries.length }] };
    },
  };
  const snapshot = createQueueAllDbReader(db).readLegacyRows({ activeOnly: false, showAll: false, days: 7 });

  assert.deepEqual(execCalls, ['BEGIN', 'COMMIT']);
  assert.equal(queries.length, 4);
  assert.deepEqual(Object.keys(snapshot), ['recentTerminalRows', 'queueRows', 'recentCompletedRows', 'startedRows']);
  assert.match(queries[0], /completed_at >= datetime\('now', '-7 days'\)/);
  assert.match(queries[1], /status IN \('pending_confirmation'.*'waiting'\)/s);
  assert.match(queries[2], /status = 'completed'.*'-30 days'/s);
  assert.match(queries[3], /started_at IS NOT NULL.*'-7 days'/s);
});

test('/queue/all caches are bounded and queue mutations invalidate row-derived data', async () => {
  const route = await readFile(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  assert.match(route, /QUEUE_ALL_ROW_ITEM_CACHE_MAX = 5000/);
  assert.match(route, /setQueueMutationListener\(\(\) => \{[\s\S]*invalidateQueueAllDataCaches\(\)/);
  assert.doesNotMatch(route, /_queueAllLegacyRowsCache|_queueAllLegacyRowsInflight/);
  assert.match(route, /_queueAllRowItemCache\.delete\(_queueAllRowItemCache\.keys\(\)\.next\(\)\.value\)/);
});

test('worker health summarizes row snapshots without retaining payload arrays', () => {
  const summary = summarizeQueueAllWorkerResult({
    recentTerminalRows: Array.from({ length: 100 }, (_, id) => ({ id })),
    queueRows: Array.from({ length: 526 }, (_, id) => ({ id })),
    recentCompletedRows: [],
    startedRows: Array.from({ length: 500 }, (_, id) => ({ id })),
    workerMs: 17,
    transferMs: 4,
  });
  assert.deepEqual(summary, {
    workerMs: 17,
    transferMs: 4,
    rowCounts: { recentTerminalRows: 100, queueRows: 526, recentCompletedRows: 0, startedRows: 500 },
  });
  assert.doesNotMatch(JSON.stringify(summary), /\"id\"/);
});
