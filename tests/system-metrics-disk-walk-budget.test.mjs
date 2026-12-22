// The slow system-metrics sample used to walk every registered project tree in
// full on every tick. One measured run against this studio took 187.8 seconds
// (orbit.log: "[io-governor] run finish label=systemMetrics.slowSample
// duration=187810ms") on a 300s interval — the sampler was doing recursive stat
// work on the server's main thread roughly 60% of all wall-clock time, which is
// the background load behind the multi-second event-loop blocks that starve the
// dashboard's own module fetches at boot.
//
// The walk is now time-budgeted and yields to the event loop. These tests pin
// both properties.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { _dirSizeForTest as dirSize } from '../src/system-metrics.js';

async function buildTree(root, dirs, filesPerDir) {
  for (let d = 0; d < dirs; d++) {
    const dir = join(root, `d${d}`);
    await mkdir(dir, { recursive: true });
    for (let f = 0; f < filesPerDir; f++) {
      await writeFile(join(dir, `f${f}.txt`), 'x'.repeat(16));
    }
  }
}

test('a small tree is measured completely and is not reported truncated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-dirsize-'));
  await buildTree(root, 3, 10);

  const result = await dirSize(root);

  assert.equal(result.files, 30);
  assert.equal(result.bytes, 30 * 16);
  assert.equal(result.truncated, undefined, 'a tree that fits the budget must not be flagged truncated');
});

test('the walk stops at its time budget instead of holding the loop indefinitely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-dirsize-budget-'));
  await buildTree(root, 12, 500); // 6,000 files — well past a 0ms budget

  const startedAt = Date.now();
  const result = await dirSize(root, { budgetMs: 0 });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.truncated, true, 'an over-budget walk must report truncated:true, not a silently short count');
  assert.ok(result.files < 6000, `expected a partial count, walked ${result.files}`);
  assert.ok(elapsed < 10_000, `budgeted walk should bail quickly, took ${elapsed}ms`);
});

test('the walk yields to the event loop while running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-dirsize-yield-'));
  await buildTree(root, 8, 400); // 3,200 files — several yield points

  let timersFired = 0;
  const ticker = setInterval(() => { timersFired++; }, 1);
  try {
    await dirSize(root, { budgetMs: 60_000 });
  } finally {
    clearInterval(ticker);
  }

  assert.ok(timersFired > 0, 'timers must still fire during the walk — a fully blocking walk is the bug');
});
