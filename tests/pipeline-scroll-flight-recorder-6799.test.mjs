import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const recorderSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-scroll-flight-recorder.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const viewportTransactionSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-viewport-transaction.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
const sseRouterSource = fs.readFileSync(path.join(root, 'src/modules/sse-router.js'), 'utf8');
const flightRecorderUrl = pathToFileURL(path.join(root, 'src/flight-recorder.js')).href;

class FakeContainer {
  constructor() {
    this.scrollTop = 0;
    this.listeners = new Map();
    this.querySelectorAllCalls = 0;
  }

  addEventListener(name, handler) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(handler);
  }

  removeEventListener(name, handler) {
    this.listeners.get(name)?.delete(handler);
  }

  querySelectorAll() {
    this.querySelectorAllCalls += 1;
    return Array.from({ length: 25 });
  }
}

function createHarness(options = {}) {
  let mutationObserverCount = 0;
  const globalListeners = new Map();
  const saves = [];
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; mutationObserverCount += 1; }
    observe() {}
    disconnect() {}
  }
  class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  }
  const context = vm.createContext({
    console,
    performance,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakSet,
    Object,
    Array,
    Number,
    String,
    Promise,
    MutationObserver: FakeMutationObserver,
    CustomEvent: FakeCustomEvent,
    navigator: options.navigator,
    Blob: options.Blob,
    document: {
      getElementsByTagName: () => Array.from({ length: 180 }),
    },
    addEventListener(name, handler) {
      if (!globalListeners.has(name)) globalListeners.set(name, new Set());
      globalListeners.get(name).add(handler);
    },
    dispatchEvent() {},
    setInterval,
    clearInterval,
  });
  context.globalThis = context;
  vm.runInContext(recorderSource, context, { filename: 'pipeline-scroll-flight-recorder.js' });
  const recorder = context.OrbitPipelineScrollFlightRecorder.createRecorder({
    root: context,
    eventLimit: options.eventLimit || 512,
    rollingLimit: options.rollingLimit || 64,
    saveByteLimit: options.saveByteLimit || 128 * 1024,
    postEvidence: options.postEvidence || (async (evidence, reason) => {
      saves.push({ evidence, reason });
      return {
        location: path.join(root, '.orbit', 'tmp', `fixture-${saves.length}.json`),
        summary: `Saved ${evidence.events.length} fixture events.`,
        diagnosis: evidence.diagnosis.slice(0, 3),
      };
    }),
  });
  return { context, recorder, saves, globalListeners, mutationObserverCount: () => mutationObserverCount };
}

test('#6799 rapid alternating scroll trace identifies responsible work and retains freeze lead-up', async () => {
  const harness = createHarness();
  const container = new FakeContainer();
  harness.recorder.attachPipeline(container, () => ({
    mountedCardCount: 25,
    totalDomNodeCount: 180,
    visibleLimit: 25,
    baseItemCap: 25,
    capBypassed: false,
  }));
  harness.recorder.start();

  const measuredStart = performance.now();
  for (let cycle = 0; cycle < 400; cycle += 1) {
    const direction = cycle % 2 === 0 ? 1 : -1;
    container.scrollTop += direction * 120;
    harness.recorder.record('input:wheel', { deltaY: direction * 120 });
    harness.recorder.record('scroll-sample', {
      scrollTop: container.scrollTop,
      scrollDelta: direction * 120,
      direction: direction > 0 ? 'down' : 'up',
      velocityPxPerMs: direction * 3.75,
    });
    harness.recorder.onPipelineActivity('pipeline-refresh', {
      reason: cycle % 3 === 0 ? 'poll' : 'sse',
      durationMs: 4,
      affectedCardCount: 1,
      visibleContentChanged: true,
    });
    harness.recorder.record('sse-patch', { eventType: 'queue:changed', fallback: false });
    harness.recorder.onPipelineActivity('card-move', { from: 'running', to: 'history', affectedCardCount: 1 });
    harness.recorder.onPipelineActivity('pipeline-activity', { name: 'pipeline-dom-reconcile', reason: 'lane-movement', durationMs: 3 });
  }
  const recordCostMs = performance.now() - measuredStart;

  // Leave a recognizable sequence immediately before the simulated freeze.
  for (let index = 0; index < 12; index += 1) {
    harness.recorder.record('input:wheel', { deltaY: index % 2 ? -240 : 240, leadUp: index });
    harness.recorder.onPipelineActivity('pipeline-render', {
      reason: 'poll', durationMs: 16 + index, affectedCardCount: 25, visibleContentChanged: true,
    });
  }
  harness.recorder.record('frame-gap', { gapMs: 260, droppedFrames: 14 });
  await Promise.resolve();

  const snapshot = harness.recorder.snapshot();
  assert.ok(snapshot.events.length <= 512, 'in-memory event ring stays at its configured limit');
  assert.ok(JSON.stringify(snapshot).length <= 128 * 1024, 'serialized evidence stays at its configured byte limit');
  assert.ok(snapshot.events.some(event => event.detail?.leadUp === 11), 'events immediately before the freeze survive');
  assert.ok(snapshot.events.some(event => event.type === 'frame-gap' && event.detail.gapMs === 260), 'simulated freeze is captured');
  assert.ok(snapshot.events.some(event => event.type === 'incident' && event.detail.kind === 'frame-gap'), 'freeze receives an automatic incident marker');
  assert.equal(snapshot.events.every((event, index, events) => index === 0 || event.tMs >= events[index - 1].tMs), true, 'event order is monotonic');
  assert.equal(snapshot.diagnosis[0].cause, 'poll-driven full render', 'ranked diagnosis identifies poll-driven rendering as the strongest activity');
  assert.ok(snapshot.diagnosis[0].supportingEvents.every(event => /^e\d+$/.test(event.eventId)), 'diagnosis cites concrete event IDs');
  assert.ok(recordCostMs < 750, `recording overhead remains bounded (${recordCostMs.toFixed(1)}ms for 2400 activity calls)`);

  const stopped = await harness.recorder.stopAndSave();
  assert.equal(stopped.status, 'saved');
  assert.match(stopped.location, /fixture-\d+\.json$/);
});

test('#6873 an armed rolling recorder auto-flushes a scroll stall without a manual trace start', async () => {
  const harness = createHarness();
  const container = new FakeContainer();
  harness.recorder.attachPipeline(container, () => ({
    mountedCardCount: 25,
    totalDomNodeCount: 235,
    visibleLimit: 25,
    baseItemCap: 25,
    capBypassed: false,
  }));

  container.scrollTop = 720;
  harness.recorder.record('input:wheel', { deltaY: 720 });
  harness.recorder.record('scroll-sample', { scrollTop: 720, scrollDelta: 720, direction: 'down' });
  harness.recorder.record('frame-gap', { gapMs: 980, droppedFrames: 57 });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(harness.saves.length, 1, 'a >200ms armed scroll stall persists evidence automatically');
  assert.equal(harness.saves[0].reason, 'automatic-incident');
  assert.equal(harness.saves[0].evidence.reason, 'automatic:frame-gap');
  assert.ok(
    harness.saves[0].evidence.events.some(event => event.type === 'frame-gap' && event.detail.gapMs === 980),
    'the persisted automatic trace includes the full frame gap',
  );
});

test('#6873 automatic persistence falls back to a bounded beacon when the trace POST fails', async () => {
  const beacons = [];
  class FakeBlob {
    constructor(parts, options = {}) {
      this.body = parts.join('');
      this.type = options.type;
    }
  }
  const harness = createHarness({
    Blob: FakeBlob,
    navigator: {
      sendBeacon(url, blob) {
        beacons.push({ url, body: blob.body, type: blob.type });
        return true;
      },
    },
    postEvidence: async () => { throw new Error('renderer connection reset'); },
  });
  const container = new FakeContainer();
  harness.recorder.attachPipeline(container, () => ({ mountedCardCount: 25, visibleLimit: 25 }));
  harness.recorder.record('input:wheel', { deltaY: 480 });
  harness.recorder.record('frame-gap', { gapMs: 980, droppedFrames: 57 });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(beacons.length, 1, 'failed automatic POST queues a local beacon');
  assert.equal(beacons[0].url, '/api/diagnostics/pipeline-trace');
  assert.equal(beacons[0].type, 'application/json');
  assert.ok(beacons[0].body.length <= 56 * 1024, 'beacon body stays below common browser keepalive limits');
  assert.match(beacons[0].body, /"gapMs":980/);
});

test('#6873 scroll-window reconciliation snapshots geometry and skips generic pinned-card remeasurement', () => {
  assert.match(pipelineSource, /function _rpReadPipelineHistoryViewportGeometry\(\)/);
  assert.match(pipelineSource, /const historyViewport = _rpReadPipelineHistoryViewportGeometry\(\)/);
  assert.match(pipelineSource, /preserveViewport: reason !== 'scroll' && !_rpIsScrolling/);
  assert.match(pipelineSource, /historyViewport,/);
  assert.match(pipelineSource, /historyViewport\?\.sectionTop/);
  assert.match(viewportTransactionSource, /const preserveViewport = request\.preserveViewport !== false/);
  assert.match(viewportTransactionSource, /preserveViewport && typeof global\._rpCapturePipelineViewport/);
});

test('#6900 recorder samples DOM state at most once per 250ms during a scroll burst', () => {
  const harness = createHarness();
  const container = new FakeContainer();
  harness.recorder.attachPipeline(container);
  const scrollHandler = [...container.listeners.get('scroll')][0];
  for (let index = 0; index < 120; index += 1) {
    container.scrollTop += 24;
    scrollHandler({ type: 'scroll' });
  }
  assert.ok(container.querySelectorAllCalls <= 1,
    `scroll burst uses the cached recorder state instead of per-event DOM reads (${container.querySelectorAllCalls})`);
  assert.match(recorderSource, /let lastScrollSample = null/);
  assert.match(recorderSource, /const previous = lastScrollSample/);
  assert.match(recorderSource, /currentMono - lastPipelineStateMono < 250/);
});

test('#6900 scroll passengers defer notification rendering and snapshot persistence', () => {
  assert.match(dashboardSource, /function _scheduleNotificationPanelRender\(\)/);
  assert.match(dashboardSource, /if \(_notificationPanelScrollActive\(\)\)/);
  assert.match(dashboardSource, /requestIdleCallback\(render, \{ timeout: 500 \}\)/);
  assert.match(pipelineSource, /if \(_rpIsScrolling\) return false;[\s\S]{0,300}contract\.encode/);
  assert.match(pipelineSource, /if \(_rpIsScrolling\) \{\s*_rpSchedulePipelineStartupSnapshotPersist\(items\)/);
});

test('#6873 virtual scroll transactions do not measure or restore the pinned-card viewport', () => {
  const context = vm.createContext({ Object, Symbol, Set, String });
  context.globalThis = context;
  let captures = 0;
  let restores = 0;
  context._rpFindPipelineScrollContainer = () => ({ id: 'pipeline-list' });
  context._rpCapturePipelineViewport = () => { captures += 1; return { scrollTop: 120 }; };
  context._rpRestorePipelineViewport = () => { restores += 1; };
  vm.runInContext(viewportTransactionSource, context, { filename: 'pipeline-viewport-transaction.js' });

  context._rpRunViewportTransaction({ reason: 'render', preserveViewport: false }, () => {
    context._rpViewportTransactionMarkMutation('virtual-scroll-window');
  });
  assert.equal(captures, 0, 'scroll window skips the pre-write 25-card geometry scan');
  assert.equal(restores, 0, 'scroll window skips the post-write pinned-card restore');

  context._rpRunViewportTransaction({ reason: 'render' }, () => {
    context._rpViewportTransactionMarkMutation('pinned-reconciler');
  });
  assert.equal(captures, 1, 'ordinary reconciler placement still captures the live viewport');
  assert.equal(restores, 1, 'ordinary reconciler placement still restores the live viewport');
});

test('#6799 repeated start/stop cycles do not duplicate listeners, observers, timers, or buffers', async () => {
  const harness = createHarness({ eventLimit: 128, rollingLimit: 32 });
  const container = new FakeContainer();
  const provider = () => ({ mountedCardCount: 25, totalDomNodeCount: 180, visibleLimit: 25, baseItemCap: 25 });
  harness.recorder.attachPipeline(container, provider);
  const baseline = harness.recorder.diagnostics();
  assert.equal(harness.mutationObserverCount(), 1);

  for (let cycle = 0; cycle < 6; cycle += 1) {
    harness.recorder.attachPipeline(container, provider);
    harness.recorder.start();
    harness.recorder.record('pipeline-refresh', { reason: 'poll', durationMs: 2 });
    await harness.recorder.stopAndSave();
    const diagnostics = harness.recorder.diagnostics();
    assert.equal(diagnostics.listeners, baseline.listeners, `cycle ${cycle} listener count`);
    assert.equal(diagnostics.observers, baseline.observers, `cycle ${cycle} observer count`);
    assert.equal(diagnostics.timers, 0, `cycle ${cycle} stops its sampling timer`);
    assert.ok(diagnostics.eventCount <= 128, `cycle ${cycle} buffer remains bounded`);
  }
  assert.equal(harness.mutationObserverCount(), 1, 'one Pipeline MutationObserver is retained');
});

test('#6804 duplicate Pipeline ownership creates an automatic recorder incident with both owners', () => {
  const harness = createHarness();
  harness.recorder.recordIncident('pipeline-card-duplicate', {
    renderKey: 'queue:11216',
    queueRowId: '11216',
    owners: [{ section: 'approval' }, { section: 'launchpad' }],
    nodeCount: 2,
    canonicalSection: 'launchpad',
    pendingLaneMovement: { from: 'approval', to: 'launchpad' },
    interactionFence: '{"focusKey":"queue:11216"}',
    storeRevision: 42,
    reconcileGeneration: '42:8',
    repairOutcome: 'repaired',
  });
  const incident = harness.recorder.snapshot().events.find((event) => event.type === 'incident' && event.detail.kind === 'pipeline-card-duplicate');
  assert.ok(incident, 'duplicate ownership is marked without an operator-started trace');
  assert.equal(incident.detail.renderKey, 'queue:11216');
  assert.deepEqual(incident.detail.owners.map((owner) => owner.section), ['approval', 'launchpad']);
  assert.equal(incident.detail.canonicalSection, 'launchpad');
});

test('#6799 persisted traces rotate and remain within disk limits', async () => {
  const { savePipelineTrace } = await import(flightRecorderUrl);
  const scratchRoot = path.join(root, '.orbit', 'tmp');
  fs.mkdirSync(scratchRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(scratchRoot, 'pipeline-trace-'));
  try {
    const serverSnapshot = {
      recorderPath: path.join(directory, 'flight-recorder-server.json'),
      baselineRssMB: 300,
      lastSample: { ts: new Date().toISOString(), role: 'server', rssMB: 420, eventLoopLagMs: 321 },
      worstLagSample: { ts: new Date().toISOString(), role: 'server', rssMB: 420, eventLoopLagMs: 321 },
    };
    const events = Array.from({ length: 800 }, (_, index) => ({
      id: `e${index + 1}`,
      type: index % 20 === 0 ? 'pipeline-render' : 'scroll-sample',
      tMs: index,
      wallMs: index,
      detail: { reason: index % 20 === 0 ? 'poll' : 'scroll', payload: 'x'.repeat(400) },
    }));
    for (let index = 0; index < 6; index += 1) {
      await savePipelineTrace({
        startedWallMs: Date.now() - 1000,
        rendererRecovery: { oversizedFixture: 'x'.repeat(128 * 1024) },
        diagnosis: [{ cause: 'poll-driven full render', score: 10, supportingEvents: [{ eventId: 'e1', durationMs: 12 }] }],
        events,
      }, {
        directory,
        maxFiles: 3,
        maxFileBytes: 64 * 1024,
        maxTotalBytes: 3 * 64 * 1024,
        readServerSnapshot: () => serverSnapshot,
      });
    }
    const files = fs.readdirSync(directory).filter(name => name.startsWith('pipeline-scroll-trace-') && name.endsWith('.json'));
    const sizes = files.map(name => fs.statSync(path.join(directory, name)).size);
    assert.equal(files.length, 3, 'automatic rotation retains only the configured file count');
    assert.ok(sizes.every(size => size <= 64 * 1024), `every trace file is bounded (${sizes.join(', ')} bytes)`);
    assert.ok(sizes.reduce((total, size) => total + size, 0) <= 3 * 64 * 1024, 'trace directory stays within its total byte budget');
    const persisted = JSON.parse(fs.readFileSync(path.join(directory, files[0]), 'utf8'));
    const serverEvent = persisted.events.find(event => event.type === 'server-vitals');
    assert.ok(serverEvent, 'server flight-recorder evidence survives byte-bound truncation on the renderer timeline');
    assert.equal(persisted.diagnosis[0].cause, 'server starvation');
    assert.equal(persisted.diagnosis[0].supportingEvents[0].eventId, serverEvent.id);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('#6799 Diagnostics controls and trace hooks are wired on the desktop Pipeline surface', () => {
  assert.match(dashboardSource, />Start Pipeline Trace</);
  assert.match(dashboardSource, />Stop &amp; Save Trace</);
  assert.match(dashboardSource, /id="diag-pipeline-trace-location"/);
  assert.ok(
    dashboardSource.indexOf('<script src="modules/pipeline-scroll-flight-recorder.js"')
      < dashboardSource.indexOf('<script src="modules/pipeline.js"'),
    'recorder loads before Pipeline attaches its state provider',
  );
  assert.match(pipelineSource, /OrbitPipelineScrollTrace\?\.attachPipeline/);
  assert.match(pipelineSource, /selectorCacheInstrumentationSnapshot/);
  assert.match(sseRouterSource, /OrbitPipelineScrollTrace\?\.record\('sse-patch'/);
  assert.match(serverSource, /\/api\/diagnostics\/pipeline-trace/);
  assert.match(serverSource, /join\(orbitDir, 'traces'\)/);
});
