import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
require(path.join(root, 'src/modules/pipeline-item-contract.js'));
require(path.join(root, 'src/modules/pipeline-store.js'));
const store = globalThis.OrbitPipelineStore;
const serverStatusSections = Object.fromEntries(Object.entries(globalThis.OrbitPipelineItemContract.PIPELINE_STATUS_CLASSIFICATIONS)
  .map(([status, classification]) => [status, classification.section]));

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `production function ${name} must exist`);
  const open = pipelineSource.indexOf('{', match.index);
  let depth = 1, cursor = open + 1, quote = null, escaped = false;
  while (cursor < pipelineSource.length && depth > 0) {
    const char = pipelineSource[cursor++];
    if (escaped) { escaped = false; continue; }
    if (quote) { if (char === '\\') escaped = true; else if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return pipelineSource.slice(match.index, cursor);
}

function createHarness() {
  const dom = new JSDOM(`<main>${store.PIPELINE_SECTIONS.map(
    (section) => `<section data-section="${section}"></section>`,
  ).join('')}</main>`);
  let state = store.createPipelineState();
  const overlay = store.createOverlayState();
  const interactionLocks = new Set();
  const frozenSections = new Map();
  const pending = new Map();
  let freezeActive = false;

  const allNodes = () => [...dom.window.document.querySelectorAll('[data-section] > [data-render-key]')];
  const nodeFor = (renderKey) => allNodes().find((node) => node.dataset.renderKey === renderKey) || null;
  const sectionFor = (renderKey) => nodeFor(renderKey)?.parentElement?.dataset?.section || 'none';
  const selectedModels = (section) => store.selectSectionViewModels(state, overlay, section);
  const modelsFor = (section) => {
    if (!freezeActive) return selectedModels(section);
    const models = [];
    for (const actualSection of store.PIPELINE_SECTIONS) {
      for (const model of selectedModels(actualSection)) {
        const key = String(model.renderKey);
        const placement = frozenSections.get(key) || actualSection;
        if (!frozenSections.has(key)) frozenSections.set(key, placement);
        if (placement !== actualSection) pending.set(key, { operation: 'relocate', from: placement, to: actualSection });
        if (placement === section) models.push(model);
      }
    }
    return models;
  };

  function reconcile() {
    const destinations = [];
    for (const key of state.order) {
      const next = state.itemsByKey[key];
      const actual = sectionFor(key);
      const expected = next ? store.derivePresentation(next).section : 'none';
      if (actual !== 'none' && actual !== expected && !destinations.includes(expected)) destinations.push(expected);
    }
    const sectionOrder = [...destinations, ...store.PIPELINE_SECTIONS.filter((section) => !destinations.includes(section))];
    for (const section of sectionOrder) {
      const sectionRoot = dom.window.document.querySelector(`[data-section="${section}"]`);
      store.reconcileKeyedSection(sectionRoot, modelsFor(section), {
        createNode(model) {
          const node = dom.window.document.createElement('article');
          node.textContent = model.item.status;
          node.dataset.rpReducerOwned = section;
          return node;
        },
        findNode: (renderKey) => nodeFor(String(renderKey)),
        relocateNode(node, model) {
          node.textContent = model.item.status;
          node.dataset.rpReducerOwned = section;
          pending.delete(String(model.renderKey));
          return true;
        },
        patchNode(node, model) {
          node.textContent = model.item.status;
          return true;
        },
        isInteractionLocked: (node) => interactionLocks.has(String(node.dataset.renderKey)),
        shouldDeferRemoval(node) {
          const key = String(node.dataset.renderKey);
          return interactionLocks.has(key) || (freezeActive && frozenSections.has(key));
        },
        markDeferred(operation, node, model) {
          const key = String(node?.dataset?.renderKey || model?.renderKey || '');
          if (operation === 'remove' && pending.get(key)?.operation === 'relocate') return;
          pending.set(key, { operation, from: sectionFor(key), to: model?.presentation?.section || 'none' });
        },
      });
    }
    for (const [key] of pending) {
      const next = state.itemsByKey[key];
      if ((!next && sectionFor(key) === 'none')
        || (next && sectionFor(key) === store.derivePresentation(next).section)) pending.delete(key);
    }
  }

  function dispatch(action, { reconcileNow = true } = {}) {
    state = store.reducePipeline(state, action);
    if (reconcileNow) reconcile();
  }

  function assertInvariant(removedKeys = []) {
    for (const key of state.order) {
      const item = state.itemsByKey[key];
      if (!item) continue;
      const expected = item.section;
      const actual = sectionFor(key);
      assert.equal(
        actual,
        expected,
        `${key}: rendered in section ${actual}; belongs in section ${expected}`,
      );
    }
    for (const key of removedKeys) {
      const actual = sectionFor(key);
      assert.equal(actual, 'none', `${key}: rendered in section ${actual}; belongs in section none`);
    }
  }

  return {
    dispatch,
    freeze() {
      freezeActive = true;
      frozenSections.clear();
      for (const node of allNodes()) frozenSections.set(String(node.dataset.renderKey), sectionFor(String(node.dataset.renderKey)));
    },
    lock: (key) => interactionLocks.add(key),
    nodeFor,
    pending,
    reconcile,
    releaseFreeze() { freezeActive = false; frozenSections.clear(); reconcile(); },
    releaseInteraction(key) { interactionLocks.delete(key); reconcile(); },
    sectionFor,
    assertInvariant,
  };
}

function item(queueRowId, status) {
  return {
    queueRowId,
    id: `prompt-${queueRowId}`,
    project: 'orbit',
    promptNumber: queueRowId,
    status,
    section: serverStatusSections[status] || 'needs-attention',
    ...(['waiting', 'suspended'].includes(status) ? { dependsOn: '999' } : {}),
  };
}

test('every mapped status renders in its derived section and the invariant names any stranded card', () => {
  const h = createHarness();
  const population = Object.keys(serverStatusSections).map((status, index) => item(index + 1, status));
  h.dispatch({ type: 'POLL_SNAPSHOT', items: population });
  h.assertInvariant();

  const key = 'queue:1';
  const node = h.nodeFor(key);
  const wrongSection = store.PIPELINE_SECTIONS.find((section) => section !== node.parentElement.dataset.section);
  h.nodeFor(key).ownerDocument.querySelector(`[data-section="${wrongSection}"]`).appendChild(node);
  const expected = population[0].section;
  let observedFailure = null;
  try { h.assertInvariant(); } catch (error) { observedFailure = error; }
  const expectedMessage = `${key}: rendered in section ${wrongSection}; belongs in section ${expected}`;
  assert.match(observedFailure?.message || '', new RegExp(expectedMessage));
  console.log(`[placement-invariant expected failure] ${expectedMessage}`);
});

test('#6409 running to completed relocates the same card node into History on the reducer transition', () => {
  const h = createHarness();
  h.dispatch({ type: 'POLL_SNAPSHOT', items: [item(690, 'running')] });
  const original = h.nodeFor('queue:690');
  assert.equal(h.sectionFor('queue:690'), 'running');

  h.dispatch({ type: 'SSE_TRANSITION', item: item(690, 'completed') });
  h.assertInvariant();
  assert.equal(h.sectionFor('queue:690'), 'history');
  assert.strictEqual(h.nodeFor('queue:690'), original, 'relocation preserves the existing card node');
});

test('reducer transitions preserve the section invariant across ordinary and terminal categories', () => {
  const h = createHarness();
  h.dispatch({ type: 'POLL_SNAPSHOT', items: [item(701, 'pending'), item(702, 'running'), item(703, 'verifying')] });
  h.assertInvariant();
  for (const next of [
    item(701, 'running'),
    item(702, 'needs_input'),
    item(703, 'failed'),
  ]) {
    h.dispatch({ type: 'SSE_TRANSITION', item: next });
    h.assertInvariant();
  }
});

test('freeze and interaction holds record deferred relocation and flush it on release', () => {
  const frozen = createHarness();
  frozen.dispatch({ type: 'POLL_SNAPSHOT', items: [item(710, 'running')] });
  frozen.freeze();
  frozen.dispatch({ type: 'SSE_TRANSITION', item: item(710, 'completed') });
  assert.equal(frozen.sectionFor('queue:710'), 'running');
  assert.deepEqual(frozen.pending.get('queue:710'), { operation: 'relocate', from: 'running', to: 'history' });
  frozen.releaseFreeze();
  frozen.assertInvariant();
  assert.equal(frozen.pending.has('queue:710'), false);

  const held = createHarness();
  held.dispatch({ type: 'POLL_SNAPSHOT', items: [item(711, 'pending')] });
  held.lock('queue:711');
  held.dispatch({ type: 'SSE_TRANSITION', item: item(711, 'running') });
  assert.equal(held.sectionFor('queue:711'), 'launchpad');
  assert.equal(held.pending.get('queue:711')?.operation, 'relocate');
  held.releaseInteraction('queue:711');
  held.assertInvariant();
  assert.equal(held.pending.has('queue:711'), false);
});

test('removal is deferred by freeze or interaction and flushed after release', () => {
  for (const mode of ['freeze', 'interaction']) {
    const h = createHarness();
    h.dispatch({ type: 'POLL_SNAPSHOT', items: [item(720, 'running')] });
    if (mode === 'freeze') h.freeze();
    else h.lock('queue:720');
    h.dispatch({ type: 'REMOVE_ITEM', renderKey: 'queue:720' });
    assert.equal(h.sectionFor('queue:720'), 'running');
    assert.equal(h.pending.get('queue:720')?.operation, 'remove');
    if (mode === 'freeze') h.releaseFreeze();
    else h.releaseInteraction('queue:720');
    h.assertInvariant(['queue:720']);
  }
});

test('a normal poll detects an already-stranded #6409 card, records it, and queues keyed recovery', () => {
  const dom = new JSDOM(`
    <div data-rp-reducer-cards="running"><article data-render-key="queue:690"></article></div>
    <div data-rp-reducer-cards="history"></div>
  `);
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [item(690, 'completed')],
  });
  const movements = new Map();
  const scheduled = [];
  const warnings = [];
  const sweep = new Function(
    'document',
    'OrbitPipelineStore',
    '_rpPipelineStoreState',
    '_rpPipelineReducerSectionForItem',
    '_rpPipelinePendingLaneMovements',
    '_rpPipelineScheduleReconcile',
    '_rpFreezeIsActive',
    'console',
    `${extractFunction('_rpPipelineSweepStrandedSectionNodes')}; return _rpPipelineSweepStrandedSectionNodes;`,
  )(
    dom.window.document,
    store,
    state,
    (value) => store.derivePresentation(value).section,
    movements,
    (options) => scheduled.push(options),
    () => false,
    { warn: (...args) => warnings.push(args) },
  );

  assert.equal(sweep('poll-snapshot'), 1);
  assert.deepEqual(movements.get('queue:690'), {
    from: 'running',
    to: 'history',
    sweep: true,
  });
  assert.deepEqual(scheduled, [{ force: true, reason: 'poll-placement-sweep' }]);
  assert.equal(warnings[0][0], '[pipeline-placement-sweep] queued');
  assert.deepEqual(warnings[0][1].stranded, [{ renderKey: 'queue:690', actual: 'running', expected: 'history' }]);
  assert.match(pipelineSource, /_rpPipelineDispatch\([\s\S]{0,500}_rpPipelineSweepStrandedSectionNodes\('poll-snapshot'\)/);
  assert.match(extractFunction('_rpPipelineRelocateReducerCard'), /\[pipeline-placement\] relocated/);
});
