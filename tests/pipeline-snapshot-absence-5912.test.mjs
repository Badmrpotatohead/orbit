// Prompt #5912 — a filtered POLL_SNAPSHOT must never delete a card by omission.
//
// Poll snapshots are filtered server-side by a `days` window and can be narrowed
// by activeOnly / limit. A row that falls outside that window is simply absent
// from `items`; it has NOT been deleted. The reducer used to prune every unseen
// row on a non-provisional POLL_SNAPSHOT, which made live cards vanish for tens of
// seconds and reappear on the next wider poll — the exact "loses cards" defect
// this prompt removes. Deletion must require an explicit REMOVE_ITEM or a terminal
// SSE_TRANSITION, never mere omission.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const contractSource = readFileSync(join(root, 'src', 'modules', 'pipeline-item-contract.js'), 'utf8');
const storeSource = readFileSync(join(root, 'src', 'modules', 'pipeline-store.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;

const item = (queueRowId, status) => ({
  id: `orbit-${queueRowId}`,
  queueRowId,
  project: 'orbit',
  promptNumber: queueRowId,
  status,
});

// state.order is created inside the vm realm, so compare via a realm-agnostic
// sorted string rather than deepEqual against a test-realm Array literal.
const keySig = (state) => state.order.slice().sort().join(',');
const has = (state, key) => state.order.includes(key);

test('a filtered POLL_SNAPSHOT that omits an active row leaves it in the store', () => {
  let state = store.createPipelineState();
  // Three prompts dispatched and running simultaneously.
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(1, 'running'), item(2, 'running'), item(3, 'running')],
  });
  assert.equal(keySig(state), 'queue:1,queue:2,queue:3');

  // A narrower poll (e.g. activeOnly/limit trimmed the window) returns only row 1.
  const narrowed = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(1, 'running')],
  });
  assert.ok(has(narrowed, 'queue:1'), 'the row present in the snapshot stays');
  assert.ok(has(narrowed, 'queue:2'), 'an omitted running row is retained, not deleted');
  assert.ok(has(narrowed, 'queue:3'), 'a second omitted running row is retained, not deleted');
  assert.equal(keySig(narrowed), 'queue:1,queue:2,queue:3');
});

test('an empty POLL_SNAPSHOT does not wipe the pipeline', () => {
  let state = store.createPipelineState();
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(1, 'running'), item(2, 'pending_approval')],
  });
  const afterEmpty = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [] });
  assert.equal(keySig(afterEmpty), 'queue:1,queue:2', 'no card removed by an empty window');
});

test('an unchanged full re-poll is still idempotent (same reference)', () => {
  let state = store.createPipelineState();
  const items = [item(1, 'running'), item(2, 'running')];
  state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items });
  const replay = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items });
  assert.equal(replay, state, 'unchanged full re-poll returns the same frozen state');
});

test('explicit REMOVE_ITEM still deletes a card', () => {
  let state = store.createPipelineState();
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(1, 'running'), item(2, 'running'), item(3, 'running')],
  });
  const removed = store.reducePipeline(state, { type: 'REMOVE_ITEM', renderKey: 'queue:2' });
  assert.ok(!has(removed, 'queue:2'), 'REMOVE_ITEM deletes the targeted row');
  assert.ok(has(removed, 'queue:1') && has(removed, 'queue:3'), 'siblings untouched');
});

test('a terminal SSE_TRANSITION keeps the card (it migrates to history, not deletion)', () => {
  let state = store.createPipelineState();
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(1, 'running'), item(2, 'running')],
  });
  const settled = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: item(2, 'completed'),
  });
  assert.ok(has(settled, 'queue:2'), 'a completed card is retained as history, not dropped');
  assert.equal(settled.itemsByKey['queue:2'].status, 'completed');
  // And a later narrowed poll that omits the now-terminal row still keeps it.
  const narrowed = store.reducePipeline(settled, {
    type: 'POLL_SNAPSHOT',
    items: [item(1, 'running')],
  });
  assert.ok(has(narrowed, 'queue:2'), 'terminal history survives a narrowed poll');
});
