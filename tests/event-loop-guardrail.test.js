import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

import {
  assertNoEventLoopBlock,
  beginRequestInterval,
  createBootBudgetCollector,
  createBlockEvent,
  endRequestInterval,
  formatBlockEvent,
  recordGcInterval,
  resetEventLoopIntervalsForTest,
  resolveEventLoopAttribution,
  resolveEventLoopGuardrailConfig,
  startEventLoopBlockGuardrail,
  updateRequestInterval,
} from '../src/event-loop-guardrail.js';
import {
  clearHeavyOp,
  resetHeavyOpBreadcrumbsForTest,
  setHeavyOp,
  updateHeavyOpLabel,
  withHeavyOp,
} from '../src/heavy-op-breadcrumb.js';
import { recordBlockedSection, resetBlockedSectionsForTest } from '../src/blocked-section-recorder.js';
import { buildProjectionOffThread } from '../src/completion-projection-worker-client.js';

function busyLoop(durationMs) {
  const until = performance.now() + durationMs;
  while (performance.now() < until) { /* deliberate synchronous test load */ }
}

function cleanIntervals() {
  resetEventLoopIntervalsForTest();
  resetBlockedSectionsForTest();
  resetHeavyOpBreadcrumbsForTest();
}

test('boot budget collector emits one bounded named-offender summary from BlockEvents', () => {
  const lines = [];
  let emit;
  const collector = createBootBudgetCollector({
    windowMs: 1,
    maxCulprits: 2,
    log: line => lines.push(line),
    setTimer: callback => { emit = callback; return { unref() {} }; },
  });
  collector.record({ culprit: 'startup:resetStuck', durationMs: 90 });
  collector.record({ culprit: 'startup:resetAllRunning', durationMs: 40 });
  collector.record({ culprit: 'completion-log-reconcile:orbit', durationMs: 300 });
  emit();
  collector.record({ culprit: 'ignored-after-window', durationMs: 999 });
  assert.equal(lines.length, 1);
  const summary = JSON.parse(lines[0].replace(/^\[event-loop\] /, ''));
  assert.equal(summary.type, 'event-loop-boot-budget-summary');
  assert.equal(summary.totalBreaches, 3);
  assert.equal(summary.uniqueCulprits, 3);
  assert.deepEqual(summary.topByTotalBlockedMs.map(entry => entry.culprit), ['other-culprits', 'startup:resetStuck', 'startup:resetAllRunning']);
  assert.equal(summary.topByMaxSingleBlockMs[0].culprit, 'other-culprits');
});

function runGuardrailChild({ isPackaged, runtimeMode, strict = true }) {
  const moduleUrl = pathToFileURL(resolve('src/event-loop-guardrail.js')).href;
  const breadcrumbUrl = pathToFileURL(resolve('src/heavy-op-breadcrumb.js')).href;
  const source = `
    import { startEventLoopBlockGuardrail } from ${JSON.stringify(moduleUrl)};
    import { withHeavyOp } from ${JSON.stringify(breadcrumbUrl)};
    startEventLoopBlockGuardrail({
      runtime: { isPackaged: ${JSON.stringify(isPackaged)}, runtimeMode: ${JSON.stringify(runtimeMode)} },
      config: { budgetMs: 15, hardMs: 30, probeMs: 5, resolutionMs: 5, startupGraceMs: 0, throttleMs: 1 }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    withHeavyOp('fatal-fixture', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100));
    await new Promise(resolve => setTimeout(resolve, 100));
    console.log('alive');
  `;
  return new Promise((resolveChild, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
      env: { ...process.env, NODE_ENV: 'test', ORBIT_EVENT_LOOP_STRICT: strict ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolveChild({ code, stdout, stderr }));
  });
}

test('config separates warning and hard thresholds and normalizes hard below warning', () => {
  const defaults = resolveEventLoopGuardrailConfig({}, { isPackaged: false, runtimeMode: 'development' });
  assert.equal(defaults.budgetMs, 50);
  assert.equal(defaults.hardMs, 250);
  assert.equal(defaults.strictFatal, false);
  const normalized = resolveEventLoopGuardrailConfig({
    ORBIT_EVENT_LOOP_BUDGET_MS: '100',
    ORBIT_EVENT_LOOP_HARD_MS: '25',
    ORBIT_EVENT_LOOP_STRICT: '1',
  }, { isPackaged: false, runtimeMode: 'development' });
  assert.equal(normalized.hardMs, 100);
  assert.equal(normalized.strictFatal, true);
});

test('probe retains a closed heavy operation as context only', async () => {
  cleanIntervals();
  let seen;
  const guardrail = startEventLoopBlockGuardrail({
    log: () => {},
    onBlockEvent: event => { if (event.overlappingOperations.some(op => op.label === 'closed-before-probe')) seen ||= event; },
    config: { budgetMs: 15, hardMs: 30, probeMs: 5, resolutionMs: 5, startupGraceMs: 0 },
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  withHeavyOp('closed-before-probe', () => busyLoop(80));
  await new Promise(resolve => setTimeout(resolve, 30));
  guardrail.stop();
  assert.ok(seen);
  assert.equal(seen.culprit, 'unattributed-main-loop');
  assert.equal(seen.attributionSource, 'unattributed');
  assert.ok(seen.overlappingOperations.some(op => op.endedMono != null));
});

test('unattributed block reports an honest instrumentation gap', () => {
  cleanIntervals();
  const now = performance.now();
  const event = createBlockEvent({
    expectedWakeMono: now,
    actualWakeMono: now + 75,
    config: { budgetMs: 50, hardMs: 250 },
  });
  assert.equal(event.attributionSource, 'unattributed');
  assert.equal(event.instrumentationGap, true);
  assert.equal(event.culprit, 'unattributed-main-loop');
  assert.doesNotMatch(formatBlockEvent(event), /culprit="none"/);
});

test('request overlap is correlated but never promoted to synchronous attribution', () => {
  cleanIntervals();
  const stream = beginRequestInterval({ method: 'GET', routeTemplate: '/events/:segment' });
  const request = beginRequestInterval({ method: 'GET', routeTemplate: '/api/queue' });
  const block = { estimatedStartMono: 1_000, endMono: 1_100 };
  stream.startedMono = 100;
  request.startedMono = 1_010;
  request.endedMono = 1_095;

  const attribution = resolveEventLoopAttribution(block);

  assert.deepEqual(attribution.overlappingRequests.map(candidate => candidate.route), ['GET /events/:segment', 'GET /api/queue']);
  assert.equal(attribution.overlappingRequests[0].overlapMs, 100);
  assert.equal(attribution.primaryCandidate, null);
  assert.equal(attribution.correlatedRequest?.label, 'GET /api/queue');
  assert.equal(attribution.attributionSource, 'unattributed');
  assert.equal(attribution.attributionConfidence, 'unattributed');
  assert.equal(attribution.instrumentationGap, true);
  assert.equal(attribution.culprit, 'unattributed-main-loop');
  assert.match(formatBlockEvent({ ...block, durationMs: 100, ...attribution, id: 'fixture' }), /Correlated request overlap/);
  assert.match(formatBlockEvent({ ...block, durationMs: 100, ...attribution, id: 'fixture' }), /no synchronous request work was proven/);
});

test('an open long-lived stream is retained for diagnostics but remains unattributed', () => {
  cleanIntervals();
  const stream = beginRequestInterval({ method: 'GET', routeTemplate: '/events/:segment' });
  stream.startedMono = 100;

  const attribution = resolveEventLoopAttribution({ estimatedStartMono: 1_000, endMono: 1_100 });

  assert.equal(attribution.overlappingRequests[0].route, 'GET /events/:segment');
  assert.equal(attribution.overlappingRequests[0].overlapMs, 100);
  assert.equal(attribution.primaryCandidate, null);
  assert.equal(attribution.attributionSource, 'unattributed');
  assert.equal(attribution.culprit, 'unattributed-main-loop');
});

test('a request with trivial block overlap remains unattributed', () => {
  cleanIntervals();
  const request = beginRequestInterval({ method: 'GET', routeTemplate: '/api/health' });
  request.startedMono = 1_095;
  request.endedMono = 1_105;

  const attribution = resolveEventLoopAttribution({ estimatedStartMono: 1_000, endMono: 1_100 });

  assert.equal(attribution.overlappingRequests[0].overlapMs, 5);
  assert.equal(attribution.primaryCandidate, null);
  assert.equal(attribution.attributionSource, 'unattributed');
});

test('a heavy operation and a qualifying request remain context', () => {
  cleanIntervals();
  const request = beginRequestInterval({ method: 'GET', routeTemplate: '/api/file-locks' });
  const operation = setHeavyOp('queue:serialize');
  const blockStart = operation.startedMono;
  request.startedMono = blockStart;
  busyLoop(5);
  const blockEnd = performance.now();
  request.endedMono = blockEnd;

  const attribution = resolveEventLoopAttribution({ estimatedStartMono: blockStart, endMono: blockEnd });
  clearHeavyOp(operation);

  assert.equal(attribution.primaryCandidate, null);
  assert.equal(attribution.correlatedOperations[0].label, 'queue:serialize');
  assert.equal(attribution.attributionSource, 'unattributed');
});

test('GC is overlap-only contributing context and never auto-primary', () => {
  cleanIntervals();
  const now = performance.now();
  recordGcInterval({ startTime: now - 100, duration: 10, kind: 'minor' });
  recordGcInterval({ startTime: now + 10, duration: 25, kind: 'major' });
  const event = createBlockEvent({
    expectedWakeMono: now,
    actualWakeMono: now + 50,
    config: { budgetMs: 20, hardMs: 40 },
  });
  assert.deepEqual(event.overlappingGc.map(gc => gc.kind), ['major']);
  assert.equal(event.primaryCandidate, null);
  assert.equal(event.culprit, 'unattributed-main-loop');
  assert.match(formatBlockEvent(event), /Major GC overlapped 25ms/);
});

test('phase timeline retains the overlapping serialization phase as context', () => {
  cleanIntervals();
  const op = setHeavyOp('/queue/all:build');
  updateHeavyOpLabel(op, '/queue/all:serialization');
  const start = performance.now();
  busyLoop(20);
  const end = performance.now();
  clearHeavyOp(op);
  const event = createBlockEvent({
    expectedWakeMono: start,
    actualWakeMono: end,
    config: { budgetMs: 5, hardMs: 10 },
  });
  assert.equal(event.primaryCandidate, null);
  assert.equal(event.correlatedOperations[0].label, '/queue/all:serialization');
  assert.equal(event.overlappingOperations[0].phases[0].label, '/queue/all:serialization');
});

test('request logging uses a route template and redacts token/query values', () => {
  cleanIntervals();
  const request = beginRequestInterval({ method: 'GET', routeTemplate: '/projects/super-secret-token-abcdefghijklmnopqrstuvwxyz123456/diary?token=raw-secret' });
  updateRequestInterval(request, { routeTemplate: '/projects/:slug/diary', handlerPhase: 'serialization' });
  endRequestInterval(request);
  // 936e52a6e requires substantial overlap to show request correlation. Use
  // a measured interval independent of scheduler overhead on the test host.
  request.startedMono = 1000;
  request.endedMono = 1100;
  const event = createBlockEvent({
    expectedWakeMono: 1000,
    actualWakeMono: 1100,
    config: { budgetMs: 1, hardMs: 2 },
  });
  const line = formatBlockEvent(event);
  assert.match(line, /GET \/projects\/:slug\/diary/);
  assert.doesNotMatch(line, /raw-secret|abcdefghijklmnopqrstuvwxyz123456|\?/);
});

test('controlled fixture rejects a promise instead of throwing globally', async () => {
  cleanIntervals();
  await assert.rejects(
    assertNoEventLoopBlock(() => busyLoop(70), 20, { label: 'controlled-cpu-offender', probeMs: 5 }),
    /budget exceeded .*culprit="unattributed-main-loop"/,
  );
});

test('strict-fatal exits only in an authoritative development runtime', async () => {
  const result = await runGuardrailChild({ isPackaged: false, runtimeMode: 'development' });
  assert.notEqual(result.code, 0);
  assert.doesNotMatch(result.stderr, /uncaught/i);
});

test('packaged production ignores requested strict-fatal policy', async () => {
  const result = await runGuardrailChild({ isPackaged: true, runtimeMode: 'production' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /alive/);
});

test('projection rebuild isolation acceptance gate stays within the main-loop budget', async () => {
  const args = {
    slug: 'orbit',
    commits: Array.from({ length: 50 }, (_, index) => ({
      hash: String(index + 1).padStart(40, '0'),
      shortHash: String(index + 1).padStart(7, '0'),
      committedAt: new Date(Date.UTC(2026, 6, 10, 12, 0, 0) - index * 1000).toISOString(),
      author: 'Orbit',
      message: `[Orbit] queued completion ${6000 - index}`,
    })),
    promptRows: Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      prompt_number: String(6000 - index),
      status: 'completed',
      content: `[Orbit] queued completion ${6000 - index}`,
      completed_at: new Date(Date.UTC(2026, 6, 10, 12, 0, 0) - index * 1000).toISOString(),
    })),
  };
  const entries = await assertNoEventLoopBlock(() => buildProjectionOffThread(args), 50, { label: 'buildProjection', probeMs: 5 });
  assert.ok(entries.length > 0);
});


test('an operation held across await cannot outrank a separate synchronous section', async () => {
  cleanIntervals();
  const operation = setHeavyOp('waiting-at-await');
  await Promise.resolve();
  const start = performance.now();
  busyLoop(10);
  const end = performance.now();
  recordBlockedSection('separate-sync-owner', start, end - start, 'sync-fixture');
  const event = createBlockEvent({ expectedWakeMono: start, actualWakeMono: end, config: { budgetMs: 1, hardMs: 2 } });
  clearHeavyOp(operation);
  assert.equal(event.primaryCandidate.label, 'separate-sync-owner');
  assert.equal(event.evidenceLevel, 'proven synchronous section');
  assert.equal(event.correlatedOperations[0].label, 'waiting-at-await');
  assert.equal(event.correlatedOperations[0].context, 'open during block');
  assert.match(formatBlockEvent(event), /Open during block/);
});

test('a label with its own measured synchronous section remains proven', () => {
  cleanIntervals();
  const operation = setHeavyOp('own-sync-section');
  const start = performance.now();
  busyLoop(10);
  const end = performance.now();
  recordBlockedSection(operation.label, start, end - start, 'sync-fixture');
  const event = resolveEventLoopAttribution({ estimatedStartMono: start, endMono: end });
  clearHeavyOp(operation);
  assert.equal(event.primaryCandidate.label, 'own-sync-section');
  assert.equal(event.attributionConfidence, 'proven');
});

test('a synchronous section covering only an edge cannot prove the whole block', () => {
  cleanIntervals();
  recordBlockedSection('edge-only', 1000, 10);
  const event = resolveEventLoopAttribution({ estimatedStartMono: 1000, endMono: 1100 });
  assert.equal(event.primaryCandidate, null);
  assert.equal(event.evidenceLevel, 'unattributed');
});


test('an awaited label without a synchronous section stays unattributed', async () => {
  cleanIntervals();
  const op = setHeavyOp('suspended-label');
  await Promise.resolve();
  const start = performance.now();
  busyLoop(10);
  const end = performance.now();
  const event = resolveEventLoopAttribution({ estimatedStartMono: start, endMono: end });
  clearHeavyOp(op);
  assert.equal(event.primaryCandidate, null);
  assert.equal(event.attributionConfidence, 'unattributed');
  assert.equal(event.correlatedOperations[0].evidenceLevel, 'correlated open operation');
});

test('the first block line is emitted while correlated capture work is still pending', async () => {
  cleanIntervals();
  let finishCapture;
  const capturePending = new Promise(resolve => { finishCapture = resolve; });
  const lines = [];
  let event;
  const guardrail = startEventLoopBlockGuardrail({
    onBlockEvent: block => { event ||= block; return capturePending; },
    log: line => lines.push(line),
    config: { budgetMs: 15, hardMs: 30, probeMs: 5, resolutionMs: 5, startupGraceMs: 0, throttleMs: 1 },
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 15));
    busyLoop(80);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(event);
    assert.ok(lines.some(line => line.includes(`block=${event.id}`)));
    const evidence = JSON.parse(lines[0].split(' blockEvidence=')[1]);
    assert.equal(evidence.id, event.id);
    assert.equal(evidence.processGeneration, event.processGeneration);
    assert.equal(evidence.startAtMs, event.startAtMs);
    assert.equal(evidence.endAtMs, event.endAtMs);
  } finally {
    guardrail.stop();
    finishCapture();
  }
});
