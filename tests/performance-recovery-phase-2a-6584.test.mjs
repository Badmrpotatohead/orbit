import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { performance } from 'node:perf_hooks';

import {
  beginRequestInterval,
  endRequestInterval,
  eventLoopExactAttributionEnabled,
  eventLoopRequestMiddleware,
  markEventLoopRequestPhase,
  resetEventLoopIntervalsForTest,
  resolveEventLoopAttribution,
} from '../src/event-loop-guardrail.js';
import { resetHeavyOpBreadcrumbsForTest, setHeavyOp, updateHeavyOpLabel, clearHeavyOp } from '../src/heavy-op-breadcrumb.js';
import { createProjectSlotCapacityAuthority } from '../src/project-slot-capacity-authority.js';
import { summarizeEventLoopBlocks } from '../src/pressure-monitor.js';

function fakeDb(state) {
  return {
    prepare(sql) {
      return {
        get() {
          const table = /FROM\s+([a-z_]+)/i.exec(sql)?.[1] || 'unknown';
          const row = state[table] || { count: 0, updatedAt: '' };
          return { row_count: row.count, max_updated_at: row.updatedAt };
        },
      };
    },
  };
}

function fixtureProjection(slug, revision) {
  return { ok: true, project: slug, revision, slots: [{ slotId: 1, displayState: 'available' }] };
}

test('Prompt #6584 rollout switches are independent, reversible, and default on', () => {
  assert.equal(eventLoopExactAttributionEnabled({}), true);
  assert.equal(eventLoopExactAttributionEnabled({ ORBIT_EVENT_LOOP_EXACT_ATTRIBUTION: '0' }), false);
  // #7215a added the revision gate as a third independent, reversible switch.
  const authority = createProjectSlotCapacityAuthority({ reuseEnabled: false, coalescingEnabled: true });
  assert.deepEqual(authority.snapshot().switches, { reuseEnabled: false, coalescingEnabled: true, revisionGateEnabled: true });
  const ungated = createProjectSlotCapacityAuthority({ revisionGateEnabled: false });
  assert.deepEqual(ungated.snapshot().switches, { reuseEnabled: true, coalescingEnabled: true, revisionGateEnabled: false });
});

test('Prompt #6584 coalesces identical slot-capacity reads and serializes once', async () => {
  const state = { worktree_dependency_pool: { count: 1, updatedAt: 'r1' } };
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    deadlineMs: 500,
    loadProjection: async (_db, { slug }) => {
      computations += 1;
      await new Promise(resolve => setTimeout(resolve, 20));
      return fixtureProjection(slug, 'projection-r1');
    },
  });
  const requests = await Promise.all(Array.from({ length: 12 }, () => authority.get({
    db: fakeDb(state),
    slug: 'fixture',
    projectEntry: { settings: { worktree: { dependencyMode: 'link', poolSize: 3 } } },
  })));
  assert.equal(computations, 1);
  assert.equal(new Set(requests.map(result => result.serialized)).size, 1);
  const metrics = authority.snapshot();
  assert.equal(metrics.computations, 1);
  assert.equal(metrics.serializations, 1);
  assert.equal(metrics.coalescedRequests, 11);
});

test('Prompt #6584 reuses unchanged source revisions and rebuilds after a revision change', async () => {
  const state = { worktree_dependency_pool: { count: 1, updatedAt: 'r1' } };
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    loadProjection: async (_db, { slug }) => fixtureProjection(slug, `projection-${++computations}`),
  });
  const db = fakeDb(state);
  const first = await authority.get({ db, slug: 'fixture' });
  const second = await authority.get({ db, slug: 'fixture' });
  assert.equal(first.serialized, second.serialized);
  assert.equal(computations, 1);
  state.worktree_dependency_pool.updatedAt = 'r2';
  const third = await authority.get({ db, slug: 'fixture' });
  assert.notEqual(third.serialized, first.serialized);
  assert.equal(computations, 2);
  assert.equal(authority.snapshot().cacheHits, 1);
});

test('Prompt #6584 timeout and cancellation never start an overlapping replacement refresh', async () => {
  let release;
  let computations = 0;
  const blocked = new Promise(resolve => { release = resolve; });
  const authority = createProjectSlotCapacityAuthority({
    deadlineMs: 25,
    failureBackoffMs: 100,
    readRevision: () => 'r1',
    loadProjection: async () => {
      computations += 1;
      await blocked;
      return fixtureProjection('fixture', 'projection-r1');
    },
  });
  const first = authority.get({ db: fakeDb({}), slug: 'fixture' });
  const controller = new AbortController();
  const cancelled = authority.get({ db: fakeDb({}), slug: 'fixture', signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, /cancelled/);
  await assert.rejects(first, /deadline/);
  await assert.rejects(authority.get({ db: fakeDb({}), slug: 'fixture' }), /deadline/);
  assert.equal(computations, 1);
  assert.equal(authority.snapshot().inFlight, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  const recovered = await authority.get({ db: fakeDb({}), slug: 'fixture' });
  assert.equal(recovered.value.ok, true);
  assert.equal(computations, 1);
});

test('Prompt #6584 failed refresh preserves the last valid versioned result', async () => {
  let revision = 'r1';
  let fail = false;
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => revision,
    loadProjection: async () => {
      if (fail) throw new Error('fixture crash');
      return fixtureProjection('fixture', revision);
    },
  });
  const first = await authority.get({ db: fakeDb({}), slug: 'fixture' });
  revision = 'r2';
  fail = true;
  const stale = await authority.get({ db: fakeDb({}), slug: 'fixture' });
  assert.equal(stale.cacheStatus, 'stale');
  assert.equal(stale.serialized, first.serialized);
  assert.equal(authority.snapshot().staleServed, 1);
});

// #7220: the guarantee is unchanged — a projection computed at r1 must never be
// served to a read that arrives at r2 — but it is now enforced by the cache key
// instead of by rejecting the in-flight refresh. The r1 scan is published tagged
// at r1, so the r2 reader cannot match it and refreshes once more. The r1 reader
// gets the r1 snapshot it asked for rather than an error, which is what removes
// the retry amplification the three-attempt loop introduced.
test('Prompt #6584 never publishes a stale result over a newer source revision', async () => {
  let revision = 'r1';
  let release;
  let builds = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => revision,
    loadProjection: async () => {
      builds += 1;
      if (builds === 1) await gate;
      return fixtureProjection('fixture', revision);
    },
  });
  const staleBuild = authority.get({ db: fakeDb({}), slug: 'fixture' });
  revision = 'r2';
  const currentBuild = authority.get({ db: fakeDb({}), slug: 'fixture' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(builds, 1, 'a newer revision must wait for the registered refresh instead of overlapping it');
  release();
  const stale = await staleBuild;
  assert.match(stale.sourceRevision, /^r1/, 'the r1 read is published tagged at r1, so no r2 read can reuse it');
  const current = await currentBuild;
  assert.match(current.serialized, /r2/);
  assert.match(current.sourceRevision, /^r2/, 'the r2 read is served by its own refresh, never by the r1 entry');
  assert.equal(builds, 2);
});

test('Prompt #6584 resolves the final Express route, stable handler, revision, and causal phase', () => {
  resetEventLoopIntervalsForTest();
  resetHeavyOpBreadcrumbsForTest();
  const req = { method: 'GET', path: '/api/projects/private-slug/slot-capacity', originalUrl: '/api/projects/private-slug/slot-capacity' };
  const res = new EventEmitter();
  res.getHeader = () => null;
  res.setHeader = () => {};
  res.send = value => value;
  res.json = value => value;
  eventLoopRequestMiddleware(req, res, () => {
    req.route = { path: '/api/projects/:slug/slot-capacity', stack: [{ handle: function projectSlotCapacityHandler() {} }] };
  });
  markEventLoopRequestPhase(req, {
    handlerId: 'project-slot-capacity',
    handlerPhase: 'derived-state',
    phaseKind: 'synchronous-handler',
    sourceRevision: 'revision-7',
  });
  const start = performance.now();
  req.eventLoopInterval.startedMono = start;
  const attribution = resolveEventLoopAttribution({ estimatedStartMono: start, endMono: start + 60 });
  assert.equal(attribution.primaryCandidate.route, 'GET /api/projects/:slug/slot-capacity');
  assert.equal(attribution.primaryCandidate.routeFinal, true);
  assert.equal(attribution.primaryCandidate.handlerId, 'project-slot-capacity');
  assert.equal(attribution.primaryCandidate.phase, 'derived-state');
  assert.equal(attribution.primaryCandidate.sourceRevision, 'revision-7');
  assert.doesNotMatch(attribution.culprit, /:segment/);
  endRequestInterval(req.eventLoopInterval);
});

test('Prompt #6584 does not blame a long-lived event stream for an unrelated background block', () => {
  resetEventLoopIntervalsForTest();
  resetHeavyOpBreadcrumbsForTest();
  const stream = beginRequestInterval({
    method: 'GET',
    routeTemplate: '/events/stream',
    handlerId: 'events-stream',
    handlerPhase: 'long-lived-stream-lifetime',
    phaseKind: 'long-lived-stream-lifetime',
  });
  stream.startedMono = 100;
  const operation = setHeavyOp('slot-capacity-process-inspection', {
    operationId: 'slot-capacity-process-inspection',
    ownerType: 'background',
    phaseKind: 'subprocess-wait',
  });
  operation.startedMono = 1_010;
  updateHeavyOpLabel(operation, 'slot-capacity-process-inspection:wait', { phaseKind: 'subprocess-wait' });
  operation.phases[operation.phases.length - 1].startedMono = 1_010;
  operation.endedMono = 1_090;
  operation.phases[operation.phases.length - 1].endedMono = 1_090;
  const attribution = resolveEventLoopAttribution({ estimatedStartMono: 1_000, endMono: 1_100 });
  assert.equal(attribution.primaryCandidate.type, 'heavy-op');
  assert.equal(attribution.primaryCandidate.operationId, 'slot-capacity-process-inspection');
  assert.equal(attribution.primaryCandidate.phaseKind, 'subprocess-wait');
  assert.doesNotMatch(attribution.culprit, /events\/stream/);
  clearHeavyOp(operation);
  endRequestInterval(stream);
});

test('Prompt #6584 ranks causal offenders with CPU, serialization, payload, revision, and fan-out evidence', () => {
  const summary = summarizeEventLoopBlocks([
    {
      culprit: 'GET /api/projects/:slug/slot-capacity :: project-slot-capacity :: source-scan',
      durationMs: 90,
      primaryCandidate: { type: 'request', route: 'GET /api/projects/:slug/slot-capacity', handlerId: 'project-slot-capacity', phase: 'source-scan', phaseKind: 'synchronous-handler', responseBytes: 900, sourceRevision: 'r1' },
    },
    {
      culprit: 'GET /api/projects/:slug/slot-capacity :: project-slot-capacity :: response-serialization',
      durationMs: 60,
      primaryCandidate: { type: 'request', route: 'GET /api/projects/:slug/slot-capacity', handlerId: 'project-slot-capacity', phase: 'response-serialization', phaseKind: 'response-serialization', responseBytes: 900, sourceRevision: 'r1' },
    },
    {
      culprit: 'slot-capacity-process-inspection:wait',
      durationMs: 40,
      primaryCandidate: { type: 'heavy-op', operationId: 'slot-capacity-process-inspection', label: 'process-wait', phaseKind: 'subprocess-wait' },
    },
  ]);
  assert.equal(summary.topOffenders.length, 2);
  const sourceScan = summary.topOffenders[0];
  assert.equal(sourceScan.totalMs, 150);
  assert.equal(sourceScan.synchronousCpuMs, 90);
  assert.equal(sourceScan.serializationMs, 60);
  assert.equal(sourceScan.totalResponseBytes, 1800);
  assert.deepEqual(sourceScan.sourceRevisions, ['r1']);
  assert.equal(sourceScan.requestFanout, 2);
  assert.deepEqual(sourceScan.phases.map(entry => entry.phase), ['source-scan', 'response-serialization']);
  assert.equal(summary.topOffenders[1].culprit, 'heavy-op:slot-capacity-process-inspection');
  assert.equal(summary.topOffenders[1].heavyOperationMs, 40);
});
