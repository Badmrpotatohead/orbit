import test from 'node:test';
import assert from 'node:assert/strict';
import { createMachinePressureMonitor, scoreMachinePressure, HISTORY_LIMIT, SAMPLE_INTERVAL_MS } from '../src/machine-pressure-monitor.js';

const cpu = (idle, user = 100) => [{ times: { idle, user, nice: 0, sys: 0, irq: 0 } }];

test('host pressure grades RAM, sustained CPU, and uptime independently', () => {
  assert.equal(scoreMachinePressure({ ramUsedPct: 74.9, sustainedCpuPct: 69.9, uptimeDays: 4.9 }).level, 'green');
  assert.equal(scoreMachinePressure({ ramUsedPct: 81, sustainedCpuPct: 80, uptimeDays: 9.8 }).level, 'amber');
  const red = scoreMachinePressure({ ramUsedPct: 60, sustainedCpuPct: 40, uptimeDays: 10.1 });
  assert.equal(red.level, 'red');
  assert.equal(red.dominantFactor, 'uptime');
  assert.match(red.advice, /Reboot/i);
  assert.doesNotMatch(red.advice, /10\.1|days/i, 'advice must not restate the metric shown above it');
});

test('host pressure treats paging, commit charge, and spawn delay as first-class factors', () => {
  const degraded = scoreMachinePressure({
    ramUsedPct: 68.7,
    sustainedCpuPct: 65.3,
    uptimeDays: 3.09,
    pagedPoolBytes: 10.45 * 1024 ** 3,
    commitChargePct: 82,
    spawnLatencyMs: 1200,
  });
  assert.equal(degraded.level, 'red');
  assert.equal(degraded.dominantFactor, 'spawnLatency');
  assert.match(degraded.advice, /Reboot/i);
  assert.equal(degraded.levels.pagedPool, 'red');
  assert.equal(degraded.levels.commitCharge, 'amber');

  const baseline = scoreMachinePressure({
    ramUsedPct: 40,
    sustainedCpuPct: 10,
    uptimeDays: 0.1,
    pagedPoolBytes: 0.7 * 1024 ** 3,
    commitChargePct: 16,
    spawnLatencyMs: 16,
  });
  assert.equal(baseline.level, 'green');
  assert.ok(baseline.score < 40, 'all-green hosts stay in the low end of the display scale');
});

test('monitor derives CPU from consecutive os.cpus deltas and keeps bounded history', () => {
  const samples = [
    { totalmem: 1000, freemem: 190, cpus: cpu(100, 100), uptime: () => 5 * 86400 },
    { totalmem: 1000, freemem: 190, cpus: cpu(150, 150), uptime: () => 5 * 86400 },
  ];
  const fakeOs = {
    totalmem: () => samples[0].totalmem,
    freemem: () => samples[0].freemem,
    cpus: () => samples.shift().cpus,
    uptime: () => 5 * 86400,
  };
  const monitor = createMachinePressureMonitor({ osModule: fakeOs, now: () => 1, platform: 'test' });
  const first = monitor.sample();
  assert.equal(first.metrics.ramUsedPct, 81);
  assert.equal(first.metrics.sustainedCpuPct, 0);
  const second = monitor.sample();
  assert.equal(second.metrics.sustainedCpuPct, 25, 'sustained CPU averages the baseline and the first delta');
  assert.equal(second.history.length, 2);

  const manySamples = Array.from({ length: HISTORY_LIMIT + 5 }, () => ({
    totalmem: 1000, freemem: 100, cpus: cpu(110, 190), uptime: () => 5 * 86400,
  }));
  const boundedOs = {
    totalmem: () => 1000,
    freemem: () => 100,
    cpus: () => manySamples.shift()?.cpus || cpu(110, 190),
    uptime: () => 5 * 86400,
  };
  const bounded = createMachinePressureMonitor({ osModule: boundedOs, intervalMs: 1, platform: 'test' });
  for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) bounded.sample();
  assert.equal(bounded.getSnapshot().history.length, HISTORY_LIMIT);
  assert.ok(SAMPLE_INTERVAL_MS >= 5000);
});

test('sampling queues probes asynchronously and keeps main-loop work below five milliseconds', () => {
  const fakeOs = {
    totalmem: () => 1000,
    freemem: () => 500,
    cpus: () => cpu(100, 100),
    uptime: () => 1,
  };
  const monitor = createMachinePressureMonitor({ osModule: fakeOs, platform: 'test' });
  const startedAt = process.hrtime.bigint();
  monitor.sample();
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  assert.ok(elapsedMs < 5, `sample took ${elapsedMs.toFixed(3)}ms`);
  monitor.stop();
});
