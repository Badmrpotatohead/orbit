import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESSURE_RESPONSIVENESS_BUDGETS,
  createPressureMonitor,
  scorePressure,
  summarizeEventLoopBlocks,
} from '../src/pressure-monitor.js';

test('heap near its ceiling is critical even when the event loop is healthy', () => {
  const pressure = scorePressure({ memory: { heapUsedBytes: 1042, heapLimitBytes: 1060 }, eventLoop: { averageMs: 0, maxMs: 0 } });
  assert.equal(pressure.level, 'critical');
  assert.equal(pressure.dominantFactor, 'memory/heap');
  assert.ok(pressure.score >= 85);
});

test('calm active-agent signals remain working', () => {
  const pressure = scorePressure({ memory: { heapUsedBytes: 400, heapLimitBytes: 4096, rssBytes: 800 }, eventLoop: { averageMs: 0 }, activeAgents: 1 });
  assert.equal(pressure.level, 'working');
});

test('recorded smooth-backlog profile stays in the working band', () => {
  const MB = 1024 * 1024;
  const pressure = scorePressure({
    memory: { heapUsedBytes: 240 * MB, heapLimitBytes: 4096 * MB },
    eventLoop: { averageMs: 302, maxMs: 302, blocksOver250Ms: 1 },
    operatorImpact: { p95DashboardPollMs: 340, blocksOver250MsPerMinute: 1, worstBlockMs: 302 },
    ioGovernor: { queuedCount: 0, oldestDeferredMs: 0 },
    activeAgents: 4,
    uptimeMs: 300_000,
  });
  assert.equal(pressure.level, 'working');
  assert.ok(pressure.score >= 35 && pressure.score <= 50, `working score ${pressure.score}`);
  assert.equal(pressure.components.eventLoop.maxMs, 302, 'raw maximum stays visible');
});

test('recorded seizure profile is critical and scores above 90', () => {
  const pressure = scorePressure({
    eventLoop: { averageMs: 29_000, maxMs: 106_000, blocksOver250Ms: 4 },
    operatorImpact: { p95DashboardPollMs: 8_000, blocksOver250MsPerMinute: 4, worstBlockMs: 106_000 },
    activeAgents: 5,
    uptimeMs: 300_000,
  });
  assert.equal(pressure.level, 'critical');
  assert.ok(pressure.score >= 90, `seizure score ${pressure.score}`);
});

test('idle profile remains in the ok band', () => {
  const pressure = scorePressure({
    eventLoop: { averageMs: 12, maxMs: 48 },
    operatorImpact: { p95DashboardPollMs: 80, worstBlockMs: 48 },
    uptimeMs: 300_000,
  });
  assert.equal(pressure.level, 'ok');
  assert.ok(pressure.score >= 0 && pressure.score <= 25, `idle score ${pressure.score}`);
});

test('event-loop blocks aggregate named and unattributed offenders by total duration', () => {
  const summary = summarizeEventLoopBlocks([
    { primaryCandidate: { type: 'blocked-section', culpritLabel: 'A' }, durationMs: 300 },
    { primaryCandidate: { type: 'blocked-section', culpritLabel: 'A' }, durationMs: 300 },
    { primaryCandidate: { type: 'blocked-section', culpritLabel: 'A' }, durationMs: 300 },
    { primaryCandidate: { type: 'heavy-op', operationId: 'B' }, durationMs: 1000 },
    { culprit: null, durationMs: 50 }, { durationMs: 50 },
    { correlatedRequest: { route: 'GET /ignored' }, culprit: 'GET /ignored', durationMs: 1 },
  ]);
  assert.deepEqual(summary.topOffenders.map(({ culprit, totalMs, count, maxMs }) => ({ culprit, totalMs, count, maxMs })), [
    { culprit: 'heavy-op:B', totalMs: 1000, count: 1, maxMs: 1000 },
    { culprit: 'A', totalMs: 900, count: 3, maxMs: 300 },
    { culprit: 'unattributed-main-loop', totalMs: 101, count: 3, maxMs: 50 },
  ]);
  const unattributed = summary.topOffenders.find(entry => entry.culprit === 'unattributed-main-loop');
  assert.deepEqual(unattributed.correlatedRoutes, ['GET /ignored']);
  assert.equal(unattributed.synchronousCpuMs, 0, 'request timing alone is never synchronous CPU evidence');
});

test('red host pressure remains visible beside an unattributed main-loop delay', () => {
  const pressure = scorePressure({
    eventLoop: {
      averageMs: 120,
      maxMs: 700,
      topOffenders: [{ culprit: 'unattributed-main-loop', totalMs: 700, count: 1, maxMs: 700 }],
    },
    hostPressure: { level: 'red', score: 91, dominantFactor: 'pagedPool' },
  });
  assert.deepEqual(pressure.components.eventLoop.topOffenders[0].hostPressure, {
    level: 'red', score: 91, dominantFactor: 'pagedPool',
  });
  assert.deepEqual(pressure.components.hostPressure, {
    level: 'red', score: 91, dominantFactor: 'pagedPool',
  });
});

test('responsiveness health uses the 50ms average and 200ms single-hold budgets', () => {
  const withinBudget = scorePressure({
    eventLoop: {
      averageMs: PRESSURE_RESPONSIVENESS_BUDGETS.averageMs,
      maxMs: PRESSURE_RESPONSIVENESS_BUDGETS.maxMs,
    },
    uptimeMs: 300_000,
  });
  assert.equal(withinBudget.responsiveness.status, 'within-budget');
  assert.equal(withinBudget.level, 'ok');

  const averageBreach = scorePressure({ eventLoop: { averageMs: 51, maxMs: 100 }, uptimeMs: 300_000 });
  assert.equal(averageBreach.responsiveness.status, 'breached');
  assert.equal(averageBreach.responsiveness.averageBreached, true);
  assert.equal(averageBreach.level, 'ok');

  const maxBreach = scorePressure({ eventLoop: { averageMs: 10, maxMs: 201 }, uptimeMs: 300_000 });
  assert.equal(maxBreach.responsiveness.status, 'breached');
  assert.equal(maxBreach.responsiveness.maxBreached, true);
  assert.equal(maxBreach.level, 'ok');

  const criticalBoundary = scorePressure({ eventLoop: { averageMs: 100, maxMs: 500 }, uptimeMs: 300_000 });
  assert.equal(criticalBoundary.responsiveness.status, 'critical');
  assert.equal(criticalBoundary.level, 'ok');

  const freeze = scorePressure({ eventLoop: { averageMs: 120, maxMs: 700 }, uptimeMs: 300_000 });
  assert.equal(freeze.responsiveness.status, 'critical');
  assert.equal(freeze.level, 'ok');
});

test('top event-loop offenders are presentation-only and advice names attributed work', () => {
  const eventLoop = {
    averageMs: 900,
    maxMs: 10_500,
    topOffenders: [
      { culprit: 'GET /queue/:project', totalMs: 1_200, count: 3, maxMs: 10_500 },
      { culprit: 'projection', totalMs: 900, count: 3, maxMs: 300 },
      { culprit: 'unattributed', totalMs: 100, count: 2, maxMs: 50 },
      { culprit: 'ignored', totalMs: 1, count: 1, maxMs: 1 },
    ],
  };
  const withOffenders = scorePressure({ eventLoop });
  const withoutOffenders = scorePressure({ eventLoop: { averageMs: eventLoop.averageMs, maxMs: eventLoop.maxMs } });
  assert.deepEqual(withOffenders.components.eventLoop.topOffenders, eventLoop.topOffenders.slice(0, 3));
  assert.equal(withOffenders.score, withoutOffenders.score);
  assert.equal(withOffenders.level, withoutOffenders.level);
  assert.equal(withOffenders.dominantFactor, withoutOffenders.dominantFactor);
  assert.equal(withOffenders.forcedRed, withoutOffenders.forcedRed);
  // The box is labelled "What to do", so it must name the culprit and say what that
  // MEANS — not restate the Top offenders row rendered directly above it.
  assert.match(withOffenders.advice, /GET \/queue\/:project/, 'advice names the attributed culprit');
  assert.match(withOffenders.advice, /main thread/, 'advice explains what the culprit is doing');
  assert.match(withOffenders.advice, /nothing to change on your end/i, 'advice is honest that this is not user-actionable');
  assert.doesNotMatch(withOffenders.advice, /3 blocks/, 'must not restate the block count — that is the Top offenders row job');

  const unattributedOnly = scorePressure({ eventLoop: { averageMs: 900, maxMs: 10_500, topOffenders: [{ culprit: 'unattributed', totalMs: 100, count: 2, maxMs: 50 }] } });
  assert.match(unattributedOnly.advice, /no culprit was attributed/i, 'falls back honestly when nothing is attributed');
  assert.doesNotMatch(unattributedOnly.advice, /likely culprit/i, 'must not guess at a culprit it does not have');
});

test('memory advice gates on the measured heap, never on the factor name alone', () => {
  const MB = 1024 * 1024;
  const climbing = { rssDeltaBytes: 400 * MB };

  // Regression: "RSS growth" was advising "restart to reset before an OOM" while the
  // heap sat at 27% of its ceiling — alarmist and wrong. Reported from a live gauge.
  const low = scorePressure({ memory: { heapUsedBytes: 1116 * MB, heapLimitBytes: 4096 * MB, ...climbing }, uptimeMs: 600_000 });
  assert.equal(low.dominantFactor, 'RSS growth');
  assert.match(low.advice, /27% of its ceiling/, 'names the real heap number');
  assert.match(low.advice, /no action needed/i, 'says plainly that nothing is required');
  assert.doesNotMatch(low.advice, /restart|out-of-memory|OOM/i, 'must NOT advise a restart at 27% of ceiling');

  // A genuine ceiling problem must still say so.
  const high = scorePressure({ memory: { heapUsedBytes: 3700 * MB, heapLimitBytes: 4096 * MB, ...climbing }, uptimeMs: 600_000 });
  assert.match(high.advice, /90% of its ceiling/, 'names the real heap number');
  assert.match(high.advice, /restart/i, 'still advises a restart when an OOM is genuinely close');
});

test('300 MB used against a 4 GB V8 ceiling is green and heapTotal is never a denominator', () => {
  const MB = 1024 * 1024;
  const pressure = scorePressure({
    memory: { heapUsedBytes: 300 * MB, heapTotalBytes: 320 * MB, heapLimitBytes: 4096 * MB },
  });
  assert.equal(pressure.level, 'ok');
  assert.equal(pressure.components.memory.heapUsagePct, 7.3);
  assert.equal(pressure.components.memory.heapLimitBytes, 4096 * MB);

  const fallback = scorePressure({ memory: { heapUsedBytes: 300 * MB, heapTotalBytes: 320 * MB } });
  assert.equal(fallback.level, 'ok');
  assert.equal(fallback.components.memory.heapLimitBytes, 4096 * MB);
});

test('startup grace damps boot backlog and one-off event-loop spikes without suppressing heap emergencies', () => {
  const bootTransient = {
    memory: { heapUsedBytes: 13, heapLimitBytes: 100 },
    eventLoop: { averageMs: 0, maxMs: 3000 },
    ioGovernor: { oldestDeferredMs: 300000 },
  };
  const duringGrace = scorePressure({ ...bootTransient, uptimeMs: 30_000 });
  assert.equal(duringGrace.forcedRed, false);
  assert.notEqual(duringGrace.level, 'critical');
  assert.ok(duringGrace.score < 40);

  assert.equal(duringGrace.responsiveness.status, 'critical', 'raw SLO status stays truthful during grace');
  assert.equal(duringGrace.responsiveness.headlineDampedByStartupGrace, true);

  // Once grace expires, a three-second event-loop freeze is correctly degraded.
  const afterGrace = scorePressure({ ...bootTransient, uptimeMs: 121_000 });
  assert.ok(afterGrace.score > duringGrace.score, 'grace expiry must stop damping the transient');
  assert.equal(afterGrace.level, 'degraded');
  assert.equal(afterGrace.forcedRed, false);

  // A sustained backlog (the real starvation case) still tops out red.
  const sustained = scorePressure({ ...bootTransient, ioGovernor: { oldestDeferredMs: 32_386_000 }, uptimeMs: 121_000 });
  assert.equal(sustained.level, 'critical');
  assert.equal(sustained.forcedRed, true);

  const heapEmergency = scorePressure({ ...bootTransient, memory: { heapUsedBytes: 90, heapLimitBytes: 100 }, uptimeMs: 30_000 });
  assert.equal(heapEmergency.forcedRed, true);
  assert.equal(heapEmergency.level, 'critical');
});

test('monitor returns cached snapshots and logs exactly once per level transition', () => {
  let reads = 0; let logs = 0; let signals = { memory: { heapUsedBytes: 200, heapLimitBytes: 4096, rssBytes: 300 } };
  const monitor = createPressureMonitor({ readSignals: () => { reads++; return signals; }, log: () => logs++, now: () => 1 });
  monitor.sample(); const before = reads; const cached = monitor.getSnapshot(); monitor.getSnapshot();
  assert.equal(reads, before, 'reads are performed only by the sampler, never getSnapshot');
  assert.equal(cached.components.memory.heapLimitBytes, 4096);
  signals = { memory: { heapUsedBytes: 3900, heapLimitBytes: 4096, rssBytes: 500 } }; monitor.sample(); monitor.sample();
  assert.equal(logs, 1, 'a transition emits exactly one line');
  assert.equal(monitor.getSnapshot().level, 'critical');
});
