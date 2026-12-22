import test from 'node:test';
import assert from 'node:assert/strict';

import { createServerMemoryGuard } from '../src/server-memory-guard.js';

const MB = 1024 * 1024;

test('memory guard captures one opt-in snapshot and preserves the responsive server under sustained pressure', async () => {
  let heapUsedMb = 90;
  const snapshots = [];
  const exits = [];
  const guard = createServerMemoryGuard({
    snapshotDir: 'fixture-snapshots',
    diagnosticsPath: null,
    memoryUsage: () => ({ heapUsed: heapUsedMb * MB, rss: (heapUsedMb + 50) * MB }),
    ensureDir: () => {},
    writeHeapSnapshot: target => { snapshots.push(target); return target; },
    heapSnapshotEnabled: true,
    exit: code => exits.push(code),
    snapshotHeapMb: 100,
    restartHeapMb: 150,
    consecutiveRestartSamples: 2,
  });

  guard.sample();
  heapUsedMb = 120;
  guard.sample();
  guard.sample();
  assert.equal(snapshots.length, 1);
  assert.equal(exits.length, 0);

  heapUsedMb = 170;
  guard.sample();
  guard.sample();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(exits, []);
  assert.equal(guard.snapshot().restartRequested, false);
  assert.equal(snapshots.length, 1);
});

test('memory guard clears a transient hard-threshold breach', async () => {
  let heapUsedMb = 170;
  const exits = [];
  const guard = createServerMemoryGuard({
    snapshotDir: 'fixture-snapshots',
    diagnosticsPath: null,
    memoryUsage: () => ({ heapUsed: heapUsedMb * MB, rss: heapUsedMb * MB }),
    ensureDir: () => {},
    writeHeapSnapshot: target => target,
    exit: code => exits.push(code),
    snapshotHeapMb: 100,
    restartHeapMb: 150,
    consecutiveRestartSamples: 2,
  });

  guard.sample();
  heapUsedMb = 90;
  guard.sample();
  heapUsedMb = 170;
  guard.sample();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(exits, []);
  assert.equal(guard.snapshot().consecutiveRestartSamples, 1);
});
