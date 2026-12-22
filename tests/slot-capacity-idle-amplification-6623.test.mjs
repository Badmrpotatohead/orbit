import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { buildProjectSlotCapacity } from '../src/project-slot-capacity.js';
import { createProjectSlotCapacityAuthority } from '../src/project-slot-capacity-authority.js';

const moduleSource = readFileSync(new URL('../src/modules/slot-capacity.js', import.meta.url), 'utf8');

function availableProjection({ generatedAt = '2030-01-01T00:00:00.000Z', revision = 'semantic-available' } = {}) {
  return {
    ok: true,
    project: 'orbit',
    visible: true,
    generatedAt,
    revision,
    occupancy: { configured: 1, occupied: 0, available: 1 },
    slots: [{
      slotId: 1,
      displayState: 'available',
      occupiesSlot: false,
      stripSegment: 'S1 Available',
      currentOwner: { queueRowId: null, text: null },
      previousOwner: { queueRowId: null, text: null },
      agentProcess: { pid: null, alive: null },
    }],
  };
}

function clientHarness({ projections = [availableProjection()] } = {}) {
  let fetches = 0;
  let fullPipelineRenders = 0;
  let stripWrites = 0;
  let intervalCallback = null;
  const sseHandlers = new Map();
  const strip = {
    dataset: {},
    hidden: false,
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(value) { this._html = value; stripWrites += 1; },
    getAttribute(name) {
      if (name === 'data-pw-slot-capacity') return 'orbit';
      if (name === 'data-winid') return 'fixture';
      return null;
    },
    querySelectorAll() { return []; },
  };
  const document = {
    hidden: false,
    readyState: 'loading',
    addEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (selector === '[data-pw-slot-capacity]' || selector.startsWith('[data-pw-slot-capacity=')) return [strip];
      return [];
    },
  };
  class CustomEvent {
    constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
  }
  const context = {
    console,
    document,
    CSS: { escape: value => String(value) },
    CustomEvent,
    fetch: async () => {
      const projection = projections[Math.min(fetches, projections.length - 1)];
      fetches += 1;
      return { ok: true, json: async () => projection };
    },
    queueMicrotask,
    setTimeout,
    clearTimeout,
    setInterval(callback) { intervalCallback = callback; return 1; },
    clearInterval() {},
    dispatchEvent() {},
    rpPipelineRender() { fullPipelineRenders += 1; },
    _sseRouter: { on(name, handler) { sseHandlers.set(name, handler); } },
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(moduleSource, context, { filename: 'slot-capacity.js' });
  return {
    context,
    sseHandlers,
    runPoll: () => intervalCallback?.(),
    metrics: () => ({ fetches, fullPipelineRenders, stripWrites }),
  };
}

test('#6623 semantic capacity revision excludes observation time', () => {
  const input = {
    projectSlug: 'orbit',
    projectEntry: { settings: { worktree: { dependencyMode: 'pool', canarySlots: 1 } } },
    poolRows: [{
      slug: 'orbit', slot_id: 1, state: 'available', owner_queue_row_id: null,
      released_from_queue_row_id: null, owner_pid: null, updated_at: '2030-01-01T00:00:00.000Z',
    }],
  };
  const first = buildProjectSlotCapacity({ ...input, now: new Date('2030-01-01T00:00:00.000Z') });
  const later = buildProjectSlotCapacity({ ...input, now: new Date('2030-01-01T00:00:30.000Z') });
  assert.notEqual(first.generatedAt, later.generatedAt);
  assert.equal(first.revision, later.revision);
});

test('#6623 ownerless authority remains cached across multiple real liveness epochs', async () => {
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    maxAgeMs: 50,
    readRevision: () => 'database-r1',
    loadProjection: async () => availableProjection({
      generatedAt: `observation-${++computations}`,
      revision: 'semantic-available',
    }),
  });
  const first = await authority.get({ db: {}, slug: 'orbit' });
  await new Promise(resolve => setTimeout(resolve, 125));
  const second = await authority.get({ db: {}, slug: 'orbit' });
  await new Promise(resolve => setTimeout(resolve, 75));
  const third = await authority.get({ db: {}, slug: 'orbit' });

  assert.equal(computations, 1);
  assert.equal(first.serialized, second.serialized);
  assert.equal(second.serialized, third.serialized);
  assert.equal(authority.snapshot().cacheHits, 2);
});

test('#6623 occupied authority retains bounded process-liveness freshness', async () => {
  let computations = 0;
  const authority = createProjectSlotCapacityAuthority({
    maxAgeMs: 50,
    readRevision: () => 'database-r1',
    loadProjection: async () => ({
      ...availableProjection({ generatedAt: `observation-${++computations}`, revision: `live-${computations}` }),
      occupancy: { configured: 1, occupied: 1, available: 0 },
      slots: [{
        slotId: 1,
        displayState: 'running',
        occupiesSlot: true,
        currentOwner: { queueRowId: 42, text: '#42' },
        agentProcess: { pid: 4242, alive: true },
      }],
    }),
  });
  await authority.get({ db: {}, slug: 'orbit' });
  await authority.get({ db: {}, slug: 'orbit' });
  assert.equal(computations, 1, 'occupied reads reuse within the current liveness epoch');
  await new Promise(resolve => setTimeout(resolve, 75));
  await authority.get({ db: {}, slug: 'orbit' });
  assert.equal(computations, 2, 'occupied slots are observed again after the bounded liveness epoch');
});

test('#6623 repeated unchanged capacity paints never invoke full Pipeline render', async () => {
  const harness = clientHarness({ projections: [
    availableProjection({ generatedAt: 'epoch-1' }),
    availableProjection({ generatedAt: 'epoch-2' }),
    availableProjection({ generatedAt: 'epoch-3' }),
  ] });
  await harness.context.OrbitSlotCapacity.refreshSlug('orbit', { force: true });
  await harness.context.OrbitSlotCapacity.refreshSlug('orbit', { force: true });
  await harness.context.OrbitSlotCapacity.refreshSlug('orbit', { force: true });
  assert.deepEqual(harness.metrics(), { fetches: 3, fullPipelineRenders: 0, stripWrites: 1 });
  assert.doesNotMatch(moduleSource, /rpPipelineRender\s*\(/);
});

test('#6623 ownerless polling stops and duplicate SSE aliases coalesce per project', async () => {
  const harness = clientHarness();
  harness.context.OrbitSlotCapacity.mount();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.metrics().fetches, 1);

  harness.runPoll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.metrics().fetches, 1, 'ownerless capacity has no repeating poll');

  for (const name of ['queue-updated', 'queue:changed', 'slot-capacity', 'pipeline-refresh']) {
    harness.sseHandlers.get(name)?.({ project: 'orbit' });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.metrics().fetches, 2, 'alias burst becomes one immediate project refresh');
  assert.equal(harness.metrics().fullPipelineRenders, 0);
});
