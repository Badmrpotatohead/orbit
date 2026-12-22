import assert from 'node:assert/strict';
import test from 'node:test';

import { createBackgroundWorkPressureGovernor } from '../src/background-work-pressure-governor.js';
import { CompletionProjectionDeltaController } from '../src/completion-projection-incremental.js';
import { createPtyMainThreadBatcher } from '../src/pty-main-thread-batcher.js';

test('critical pressure releases aged completion work in bounded, yielding drain slices', async () => {
  let clock = 0;
  const governor = createBackgroundWorkPressureGovernor({
    now: () => clock,
    entrySamples: 1,
    maxDeferralMs: 30_000,
    getPressureSnapshot: () => ({
      responsiveness: { status: 'critical', averageMs: 500, maxMs: 2_000, averageBudgetMs: 50, maxBudgetMs: 200 },
    }),
  });
  assert.equal(governor.decide({ project: 'orbit', kind: 'completion-projection-delta', workId: 'projection-delta' }).run, false);
  clock += 30_000;
  const aged = governor.decide({ project: 'orbit', kind: 'completion-projection-delta', workId: 'projection-delta' });
  assert.equal(aged.run, true);
  assert.equal(aged.reason, 'max-deferral-expired');

  const batches = [];
  const controller = new CompletionProjectionDeltaController({
    coalesceDelayMs: 1,
    maxUnitsPerDrain: 20,
    admit: () => aged,
    derive: async batch => {
      batches.push(batch);
      await new Promise(resolve => setImmediate(resolve));
      return { rows: batch.rowIds.map(rowId => ({ rowId, inputHash: `row-${rowId}`, output: { rowId } })) };
    },
    currentInputHash: async rowId => `row-${rowId}`,
    apply: async () => {},
  });
  controller.invalidate({ project: 'orbit', rowIds: Array.from({ length: 105 }, (_, index) => index + 1), reason: 'pressure-test' });
  await controller.whenIdle();

  assert.deepEqual(batches.map(batch => batch.rowIds.length), [20, 20, 20, 20, 20, 5]);
  assert.ok(batches.every(batch => batch.rowIds.length <= 20), 'no deferred drain slice may exceed its configured unit bound');
});

test('simulated 100k-chunk PTY stream yields between bounded main-loop batches', async () => {
  const batches = [];
  const batcher = createPtyMainThreadBatcher({
    maxBatchBytes: 1024,
    maxBatchChunks: 128,
    batchDelayMs: 0,
    onBatch: (payload, info) => {
      const started = performance.now();
      batches.push({ bytes: payload.length, chunks: info.chunkCount, holdMs: performance.now() - started });
    },
  });
  let heartbeats = 0;
  let keepBeating = true;
  const heartbeat = () => {
    heartbeats += 1;
    if (keepBeating) setImmediate(heartbeat);
  };
  setImmediate(heartbeat);
  for (let index = 0; index < 100_000; index += 1) batcher.enqueue('pty-frame');
  await batcher.drain();
  keepBeating = false;

  assert.equal(batches.reduce((total, batch) => total + batch.chunks, 0), 100_000);
  assert.ok(batches.length > 1, 'the stream must not be handled as one burst');
  assert.ok(batches.every(batch => batch.bytes <= 1024), 'each main-loop hold is byte-bounded');
  assert.ok(batches.every(batch => batch.chunks <= 128), 'each main-loop hold is chunk-bounded');
  assert.ok(batches.every(batch => batch.holdMs < 250), 'no simulated main-loop batch held for 250ms');
  assert.ok(heartbeats > 1, 'the event loop ran between PTY batches');
});
