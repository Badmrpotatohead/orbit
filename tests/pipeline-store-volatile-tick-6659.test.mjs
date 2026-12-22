// Perf recovery guard: per-tick volatile fields on running rows (elapsed,
// updatedAt — rewritten by the server on every poll with no semantic change)
// must NOT advance the pipeline store revision. Pre-fix, every poll/SSE tick
// for a running row produced a "changed" store, which admitted a fresh bounded
// reconcile plan — measured as near-continuous rAF/Layerize/Paint churn during
// three-agent streaming, even though the outer render hash already excluded
// these fields.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storeSource = readFileSync(path.join(root, 'src', 'modules', 'pipeline-store.js'), 'utf8');

function loadStore() {
  const context = { window: {}, console, JSON, Object, Array, Number, String, Date, Set, Map };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(storeSource, context);
  const store = context.window.OrbitPipelineStore || context.OrbitPipelineStore || context.globalThis.OrbitPipelineStore;
  assert.ok(store?.reducePipeline, 'OrbitPipelineStore.reducePipeline must load');
  return store;
}

const runningItem = (overrides = {}) => ({
  renderKey: 'queue:42',
  queueRowId: 42,
  status: 'running',
  description: 'streaming prompt',
  elapsed: 10,
  updatedAt: '2026-08-25T10:00:00.000Z',
  ...overrides,
});

test('a volatile-only tick (elapsed/updatedAt) leaves the store state identical', () => {
  const store = loadStore();
  const s1 = store.reducePipeline(null, { type: 'POLL_SNAPSHOT', items: [runningItem()] });
  const s2 = store.reducePipeline(s1, {
    type: 'POLL_SNAPSHOT',
    items: [runningItem({ elapsed: 15, updatedAt: '2026-08-25T10:00:05.000Z' })],
  });
  assert.equal(s2, s1, 'volatile-only ticks must return the SAME state object (no revision bump)');
});

test('a real change (status transition) still advances the store', () => {
  const store = loadStore();
  const s1 = store.reducePipeline(null, { type: 'POLL_SNAPSHOT', items: [runningItem()] });
  const s2 = store.reducePipeline(s1, {
    type: 'POLL_SNAPSHOT',
    items: [runningItem({ status: 'completed', verdict: 'shipped', elapsed: 20, updatedAt: '2026-08-25T10:01:00.000Z' })],
  });
  assert.notEqual(s2, s1, 'a genuine transition must produce a new state');
  assert.ok(s2.revision > s1.revision);
  const key = s2.order.find(k => k.includes('42'));
  assert.equal(s2.itemsByKey[key].status, 'completed');
});

test('a substantive field change accompanied by volatile churn is still detected', () => {
  const store = loadStore();
  const s1 = store.reducePipeline(null, { type: 'POLL_SNAPSHOT', items: [runningItem()] });
  const s2 = store.reducePipeline(s1, {
    type: 'POLL_SNAPSHOT',
    items: [runningItem({ elapsed: 15, updatedAt: '2026-08-25T10:00:05.000Z', silentStuck: true })],
  });
  assert.notEqual(s2, s1, 'non-volatile field changes must never be masked');
});

test('itemVersion still reads the real incoming updatedAt for stale-resend ordering', () => {
  // The mask affects only the changed-decision — version ordering must keep
  // rejecting genuinely OLDER resends.
  const store = loadStore();
  const s1 = store.reducePipeline(null, {
    type: 'POLL_SNAPSHOT',
    items: [runningItem({ status: 'completed', updatedAt: '2026-08-25T10:05:00.000Z' })],
  });
  const s2 = store.reducePipeline(s1, {
    type: 'POLL_SNAPSHOT',
    items: [runningItem({ status: 'running', updatedAt: '2026-08-25T10:00:00.000Z' })],
  });
  const key = s2.order.find(k => k.includes('42'));
  assert.equal(s2.itemsByKey[key].status, 'completed', 'an older resend must not regress a terminal row');
});
