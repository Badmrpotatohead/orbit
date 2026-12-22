// #5913 — Pipeline choke point: hold MOTION, never INFORMATION.
//
// reconcileKeyedSection is the single DOM-writing choke point. Before #5913 an
// interaction-locked card skipped the WHOLE update branch (no content patch AND
// no replace) yet could still be relocated by the move block below it — exactly
// backwards. These tests pin the corrected contract:
//   - a locked card STILL receives its in-place content patch (content is never
//     withheld);
//   - a locked card is NEVER replaced or moved, and a deferred structural change
//     leaves the node pending (not marked up to date);
//   - once the lock clears, the deferred replace/move is applied on the next pass;
//   - an unlocked card behaves exactly as before (patch, replace, move).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;

// Raw view models, so a test controls visible/structural fingerprints exactly and
// can decouple a content change (visible only) from a structural change (both).
function model(key, visible, structural) {
  return {
    renderKey: key,
    visibleFingerprint: visible,
    structuralFingerprint: structural ?? visible,
  };
}

function makeAdapter(doc, { locked = () => false, patch = () => true } = {}) {
  const mutations = [];
  const adapter = {
    createNode(m) {
      const node = doc.createElement('article');
      node.dataset.renderKey = m.renderKey;
      node.textContent = m.visibleFingerprint;
      return node;
    },
    patchNode(node, m) {
      node.textContent = m.visibleFingerprint;
      return patch(node, m) === true;
    },
    isInteractionLocked: (node, m) => locked(node, m) === true,
    markMutation: (type, node) => mutations.push({ type, key: node?.dataset?.renderKey ?? null }),
  };
  return { adapter, mutations };
}

function keysOf(rootElement) {
  return Array.from(rootElement.children, (node) => node.dataset.renderKey);
}

test('locked card whose content changed receives the field patch and does not move (#5913)', () => {
  const dom = new JSDOM('<div id="root"></div>');
  const doc = dom.window.document;
  const rootElement = doc.getElementById('root');
  let lock = false;
  const { adapter, mutations } = makeAdapter(doc, { locked: () => lock, patch: () => true });
  const metrics = store.createReconcileMetrics();

  store.reconcileKeyedSection(rootElement, [model('a', 'v1', 's1'), model('b', 'vb', 'sb')], adapter, metrics);
  const nodeA = rootElement.querySelector('[data-render-key="a"]');
  assert.equal(metrics.inserts, 2);

  // Lock the card, then change ONLY its content (structural fingerprint stable).
  lock = true;
  mutations.length = 0;
  store.reconcileKeyedSection(rootElement, [model('a', 'v2', 's1'), model('b', 'vb', 'sb')], adapter, metrics);

  assert.equal(rootElement.querySelector('[data-render-key="a"]'), nodeA, 'same node — content applied in place, not replaced');
  assert.equal(nodeA.dataset.historyFingerprint, 'v2', 'content fingerprint advanced');
  assert.equal(nodeA.textContent, 'v2', 'content actually rendered');
  assert.equal(metrics.fieldPatches, 1, 'the locked card content patch is counted');
  assert.equal(metrics.replacements, 0, 'no replacement');
  assert.equal(metrics.moves, 0, 'no move');
  assert.deepEqual(mutations, [{ type: 'field-patch', key: 'a' }], 'only a content patch was emitted');
  assert.deepEqual(keysOf(rootElement), ['a', 'b'], 'position unchanged');
});

test('locked card whose structural fingerprint changed is not replaced or moved and stays pending (#5913)', () => {
  const dom = new JSDOM('<div id="root"></div>');
  const doc = dom.window.document;
  const rootElement = doc.getElementById('root');
  let lock = false;
  // patch() returns true, to prove the structural gate — not a failing patch — is
  // what blocks the in-place update: a structural change can never slip through.
  const { adapter, mutations } = makeAdapter(doc, { locked: () => lock, patch: () => true });
  const metrics = store.createReconcileMetrics();

  store.reconcileKeyedSection(rootElement, [model('a', 'v1', 's1')], adapter, metrics);
  const nodeA = rootElement.querySelector('[data-render-key="a"]');

  lock = true;
  mutations.length = 0;
  store.reconcileKeyedSection(rootElement, [model('a', 'v2', 's2')], adapter, metrics);

  assert.equal(rootElement.querySelector('[data-render-key="a"]'), nodeA, 'not replaced under lock');
  assert.equal(nodeA.dataset.historyFingerprint, 'v1', 'still pending — content fingerprint NOT advanced');
  assert.equal(nodeA.dataset.structuralFingerprint, 's1', 'structural fingerprint NOT advanced');
  assert.equal(metrics.fieldPatches, 0, 'a structural change is not a field patch');
  assert.equal(metrics.replacements, 0, 'no replacement under lock');
  assert.equal(metrics.moves, 0, 'no move under lock');
  assert.deepEqual(mutations, [], 'a deferred structural change emits no mutation');

  // Once unlocked, the deferred replace is retried and applied.
  lock = false;
  store.reconcileKeyedSection(rootElement, [model('a', 'v2', 's2')], adapter, metrics);
  const replaced = rootElement.querySelector('[data-render-key="a"]');
  assert.notEqual(replaced, nodeA, 'replaced after unlock');
  assert.equal(metrics.replacements, 1, 'the deferred replace is applied on the next reconcile');
  assert.equal(replaced.dataset.historyFingerprint, 'v2');
  assert.equal(replaced.dataset.structuralFingerprint, 's2');
});

test('locked cards are not moved; the deferred reorder applies after unlock (#5913)', () => {
  const dom = new JSDOM('<div id="root"></div>');
  const doc = dom.window.document;
  const rootElement = doc.getElementById('root');
  let lock = false;
  // Two locked anchors whose relative order must swap: the reconcile cannot reach
  // the desired order by moving other cards, so the reorder is genuinely deferred.
  const { adapter, mutations } = makeAdapter(doc, { locked: () => lock });
  const metrics = store.createReconcileMetrics();

  store.reconcileKeyedSection(rootElement, [model('a', 'va', 'sa'), model('b', 'vb', 'sb')], adapter, metrics);
  const nodeA = rootElement.querySelector('[data-render-key="a"]');
  const nodeB = rootElement.querySelector('[data-render-key="b"]');
  assert.deepEqual(keysOf(rootElement), ['a', 'b']);

  // Lock both, then ask for the reversed order. Neither may move.
  lock = true;
  mutations.length = 0;
  store.reconcileKeyedSection(rootElement, [model('b', 'vb', 'sb'), model('a', 'va', 'sa')], adapter, metrics);

  assert.deepEqual(keysOf(rootElement), ['a', 'b'], 'order held — locked cards not moved');
  assert.equal(rootElement.querySelector('[data-render-key="a"]'), nodeA, 'a is the same node');
  assert.equal(rootElement.querySelector('[data-render-key="b"]'), nodeB, 'b is the same node');
  assert.equal(metrics.moves, 0, 'no move under lock');
  assert.equal(metrics.replacements, 0);
  assert.deepEqual(mutations.filter((m) => m.type === 'move'), [], 'no move mutation emitted while locked');

  // Unlock and reconcile the same desired order — the deferred move now applies.
  lock = false;
  store.reconcileKeyedSection(rootElement, [model('b', 'vb', 'sb'), model('a', 'va', 'sa')], adapter, metrics);
  assert.deepEqual(keysOf(rootElement), ['b', 'a'], 'reorder applied after unlock');
  assert.equal(metrics.moves, 1, 'the deferred move is applied on the next reconcile');
});

test('unlocked card still patches, replaces, and moves exactly as before (#5913)', () => {
  const dom = new JSDOM('<div id="root"></div>');
  const doc = dom.window.document;
  const rootElement = doc.getElementById('root');
  const { adapter } = makeAdapter(doc, { locked: () => false, patch: () => true });
  const metrics = store.createReconcileMetrics();

  store.reconcileKeyedSection(rootElement, [model('a', 'v1', 's1'), model('b', 'vb', 'sb')], adapter, metrics);
  const nodeA = rootElement.querySelector('[data-render-key="a"]');

  // patch: content changes, structure stable → in-place field patch.
  store.reconcileKeyedSection(rootElement, [model('a', 'v2', 's1'), model('b', 'vb', 'sb')], adapter, metrics);
  assert.equal(metrics.fieldPatches, 1, 'unlocked content patch');
  assert.equal(rootElement.querySelector('[data-render-key="a"]'), nodeA, 'patched in place');

  // replace: structure changes → node recreated.
  store.reconcileKeyedSection(rootElement, [model('a', 'v3', 's3'), model('b', 'vb', 'sb')], adapter, metrics);
  const replacedA = rootElement.querySelector('[data-render-key="a"]');
  assert.equal(metrics.replacements, 1, 'unlocked replace');
  assert.notEqual(replacedA, nodeA, 'recreated node');

  // move: reorder → node relocated.
  store.reconcileKeyedSection(rootElement, [model('b', 'vb', 'sb'), model('a', 'v3', 's3')], adapter, metrics);
  assert.equal(metrics.moves, 1, 'unlocked move');
  assert.deepEqual(keysOf(rootElement), ['b', 'a'], 'reorder applied immediately when unlocked');
});
