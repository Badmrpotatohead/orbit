import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { createProjectSlotCapacityAuthority } from '../src/project-slot-capacity-authority.js';

const moduleSource = readFileSync(new URL('../src/modules/slot-capacity.js', import.meta.url), 'utf8');

function projection({ revision = 'slot-r1', displayState = 'running' } = {}) {
  return {
    ok: true,
    project: 'orbit',
    revision,
    occupancy: { configured: 1, occupied: 1, available: 0 },
    slots: [{
      slotId: 1,
      displayState,
      occupiesSlot: true,
      currentForOwner: true,
      currentOwner: { queueRowId: 42, text: '#42' },
      agentProcess: { pid: 4242, alive: true },
    }],
  };
}

function clientHarness(responses) {
  const strip = {
    hidden: false,
    innerHTML: '',
    getAttribute(name) { return name === 'data-pw-slot-capacity' ? 'orbit' : null; },
    querySelectorAll() { return []; },
  };
  const document = {
    hidden: false,
    readyState: 'loading',
    addEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      return selector.startsWith('[data-pw-slot-capacity') ? [strip] : [];
    },
  };
  let index = 0;
  const context = {
    document,
    CSS: { escape: value => String(value) },
    CustomEvent: class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
    fetch: async () => {
      const response = responses[Math.min(index++, responses.length - 1)];
      if (response instanceof Error) throw response;
      return { ok: true, json: async () => response };
    },
    queueMicrotask,
    setTimeout,
    clearTimeout,
    setInterval() { return 1; },
    clearInterval() {},
    dispatchEvent() {},
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(moduleSource, context, { filename: 'slot-capacity.js' });
  return context;
}

// #7220 rewrote the three-attempt inline retry this test was written against.
// The intent is unchanged — a revision race must still return a real
// projection and must not fail the read — but the refresh now scans exactly
// once and publishes that scan tagged with the revision it was started from.
// The next get() sees the newer revision and refreshes then, so churn costs one
// scan per read instead of up to three.
test('Prompt #7094 survives a revision race and returns a real projection from one scan', async () => {
  let revision = 'r1';
  let scans = 0;
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => revision,
    loadProjection: async () => {
      scans += 1;
      if (scans === 1) revision = 'r2';
      return projection({ revision });
    },
  });

  const result = await authority.get({ db: {}, slug: 'orbit' });

  assert.equal(scans, 1, 'a revision race must not re-run the expensive projection inline');
  assert.equal(result.value.revision, 'r2');
  assert.equal(result.cacheStatus, 'miss');
  assert.equal(authority.snapshot().failures, 0);

  // The next read observes the newer revision and refreshes exactly once more.
  const next = await authority.get({ db: {}, slug: 'orbit' });
  assert.equal(scans, 2);
  assert.equal(next.value.revision, 'r2');
});

test('Prompt #7094 expires a failed slot projection before a running row is presented', async () => {
  const context = clientHarness([
    projection({ displayState: 'cleanup-pending' }),
    new Error('Slot capacity source changed during refresh.'),
  ]);
  const row = { queueRowId: 42, status: 'running' };

  await context.OrbitSlotCapacity.refreshSlug('orbit');
  assert.match(context.OrbitSlotCapacity.cardBadgeHtml(row), /rp-slot-badge/);
  assert.equal(context.OrbitSlotCapacity.truthfulStatusOverride, undefined);

  await context.OrbitSlotCapacity.refreshSlug('orbit');

  assert.equal(context.OrbitSlotCapacity.cache.has('orbit'), true, 'the last projection remains bounded diagnostic state');
  assert.equal(context.OrbitSlotCapacity.truthfulStatusOverride, undefined);
  assert.equal(context.OrbitSlotCapacity.cardBadgeHtml(row), '');
});
