// #6998 — the memory guard must escalate on a RISING FLOOR, not only on
// uninterrupted critical samples.
//
// Observed incident (live server, 2026-09-02): heap grew 156MB -> 2.8GB in ~2h
// while the guard sat at level=critical, consecutiveCriticalSamples=2,
// consecutiveRestartSamples=2, restartRequested=false. A leaking process
// sawtooths — allocate, GC, allocate higher — so every GC dip reset the
// consecutive counter and the restart threshold was unreachable. The previous
// server died externally at 1845MB with the guard armed and silent.
//
// These tests encode both halves of the requirement: the real sawtooth MUST
// escalate, and a lone spike between healthy samples MUST NOT.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createServerMemoryGuard } from '../src/server-memory-guard.js';

const MB = 1024 * 1024;

function makeGuard(overrides = {}) {
  const exits = [];
  const state = { heapUsedMb: 0, rssMb: 0 };
  const guard = createServerMemoryGuard({
    snapshotDir: 'fixture-snapshots',
    diagnosticsPath: null,
    memoryUsage: () => ({
      heapUsed: state.heapUsedMb * MB,
      rss: state.rssMb * MB,
      external: 0,
      arrayBuffers: 0,
    }),
    ensureDir: () => {},
    writeHeapSnapshot: target => target,
    exit: code => exits.push(code),
    snapshotHeapMb: 800,
    restartHeapMb: 1_200,
    warningRssMb: 9_000,
    criticalRssMb: 10_000,
    consecutiveRestartSamples: 4,
    pressureWindowSamples: 12,
    windowCriticalSamples: 4,
    ...overrides,
  });
  const feed = (heapUsedMb, rssMb = heapUsedMb + 1_000) => {
    state.heapUsedMb = heapUsedMb;
    state.rssMb = rssMb;
    return guard.sample();
  };
  return { guard, exits, feed };
}

test('rising-floor sawtooth escalates even though no two critical samples are consecutive', async () => {
  const { guard, exits, feed } = makeGuard();

  // The shape actually observed on the leaking process, in MB.
  const sawtooth = [947, 1369, 976, 2282];

  // One cycle: two criticals, never adjacent. The old consecutive-only rule
  // could not survive even this much, let alone hours of it.
  for (const heapUsedMb of sawtooth) feed(heapUsedMb);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(exits, [], 'a single cycle is not yet a full window of evidence');
  assert.equal(guard.snapshot().consecutiveRestartSamples < 4, true);

  // Sustained sawtooth: the floor keeps rising and the guard must act.
  for (let cycle = 0; cycle < 3; cycle += 1) {
    for (const heapUsedMb of sawtooth) feed(heapUsedMb);
  }
  await new Promise(resolve => setImmediate(resolve));

  const snapshot = guard.snapshot();
  assert.deepEqual(exits, [], 'sustained pressure must remain diagnostic without responsiveness evidence');
  assert.equal(snapshot.restartRequested, false);
  assert.equal(snapshot.level, 'critical');
  assert.equal(snapshot.sustainedCriticalReason, 'sustained-critical-window');
  // The escalation is genuinely NOT the consecutive rule — that counter never
  // reached its threshold, which is exactly the bug this test fences.
  assert.equal(snapshot.consecutiveRestartSamples < 4, true);
});

test('a one-off spike between healthy samples never escalates', async () => {
  const { guard, exits, feed } = makeGuard();

  for (let i = 0; i < 8; i += 1) feed(400);
  feed(2_000); // single spike well past the critical heap threshold
  for (let i = 0; i < 12; i += 1) feed(400);
  await new Promise(resolve => setImmediate(resolve));

  const snapshot = guard.snapshot();
  assert.deepEqual(exits, [], 'one spike is not sustained pressure');
  assert.equal(snapshot.restartRequested, false);
  assert.equal(snapshot.sustainedCriticalReason, null);
  assert.equal(snapshot.windowCriticalSamples <= 1, true);
});

test('a never-recovering floor escalates on the floor alone', async () => {
  // RSS pinned above the critical ceiling while heap sawtooths below it: even
  // the least-pressured moment in the window is critical.
  const { guard, exits, feed } = makeGuard({ criticalRssMb: 2_304, warningRssMb: 1_536 });

  for (let i = 0; i < 12; i += 1) feed(i % 2 === 0 ? 400 : 900, 3_424);
  await new Promise(resolve => setImmediate(resolve));

  const snapshot = guard.snapshot();
  assert.deepEqual(exits, []);
  assert.equal(snapshot.sustainedCriticalReason, 'critical-pressure-floor');
  assert.equal(snapshot.pressureFloor.rssMb, 3_424);
});

test('a supervised recovery clears sustained-pressure evidence', () => {
  const { guard, feed } = makeGuard({ consecutiveRecoverySamples: 2 });

  for (let i = 0; i < 12; i += 1) feed(1_369);
  assert.equal(guard.snapshot().level, 'critical');

  // Well below the 0.8x exit thresholds for long enough to recover.
  for (let i = 0; i < 6; i += 1) feed(100, 200);
  const snapshot = guard.snapshot();
  assert.equal(snapshot.level, 'ok');
  assert.equal(snapshot.sustainedCriticalReason, null);
  assert.equal(snapshot.windowCriticalSamples, 0);
});
