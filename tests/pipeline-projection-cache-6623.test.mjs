import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');

function loadStore() {
  const module = { exports: {} };
  const sandbox = { module, exports: module.exports, console };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(
    readFileSync(path.join(root, 'src', 'modules', 'pipeline-store.js'), 'utf8'),
    sandbox,
    { filename: 'src/modules/pipeline-store.js' },
  );
  return module.exports;
}

function historyRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    renderKey: `history:${index}`,
    queueRowId: index + 1,
    project: 'orbit',
    promptNumber: index + 1,
    title: `History item ${index}`,
    content: `Content ${index}`,
    status: 'completed',
    completedAt: 10_000 + index,
  }));
}

function fakeSectionRoot() {
  const rootElement = {
    children: [],
    ownerDocument: { activeElement: null },
    get firstElementChild() { return this.children[0] || null; },
    insertBefore(node, before) {
      node.remove?.();
      const index = before ? this.children.indexOf(before) : -1;
      this.children.splice(index >= 0 ? index : this.children.length, 0, node);
      node.parentElement = this;
    },
  };
  const createNode = () => ({
    dataset: {},
    parentElement: null,
    contains: () => false,
    get nextElementSibling() {
      const siblings = this.parentElement?.children || [];
      const index = siblings.indexOf(this);
      return index >= 0 ? siblings[index + 1] || null : null;
    },
    remove() {
      if (!this.parentElement) return;
      const siblings = this.parentElement.children;
      const index = siblings.indexOf(this);
      if (index >= 0) siblings.splice(index, 1);
      this.parentElement = null;
    },
    replaceWith(replacement) {
      if (!this.parentElement) return;
      const parent = this.parentElement;
      const index = parent.children.indexOf(this);
      if (index >= 0) parent.children.splice(index, 1, replacement);
      replacement.parentElement = parent;
      this.parentElement = null;
    },
  });
  return { rootElement, createNode };
}

test('Prompt #6623 unchanged reconcile plans derive History once and generate or write zero new cards', () => {
  const store = loadStore();
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: historyRows(48),
  });
  const overlay = store.createOverlayState();
  const includeItem = () => true;
  const allowedKeys = new Set(state.order);
  const options = { includeItem, allowedKeys };
  const { rootElement: historyRoot, createNode } = fakeSectionRoot();
  const metrics = store.createReconcileMetrics();
  let cardHtmlGenerations = 0;
  const adapter = {
    createNode() {
      cardHtmlGenerations += 1;
      return createNode();
    },
  };

  store.resetSelectorCacheInstrumentation();
  const firstModels = store.selectSectionViewModels(state, overlay, 'history', options);
  store.reconcileKeyedSection(historyRoot, firstModels, adapter, metrics);
  const writesAfterFirstPlan = { ...metrics };
  const htmlAfterFirstPlan = cardHtmlGenerations;

  for (let pass = 0; pass < 4; pass += 1) {
    const models = store.selectSectionViewModels(state, overlay, 'history', options);
    assert.strictEqual(models, firstModels);
    store.reconcileKeyedSection(historyRoot, models, adapter, metrics);
  }

  assert.equal(store.selectorCacheInstrumentationSnapshot().historyDerivations, 1);
  assert.equal(store.selectorCacheInstrumentationSnapshot().hits, 4);
  assert.equal(cardHtmlGenerations, htmlAfterFirstPlan);
  for (const [name, value] of Object.entries(writesAfterFirstPlan)) assert.equal(metrics[name], value);
  assert.equal(historyRoot.children.length, 48);
});

test('Prompt #6623 selector cache invalidates for canonical, overlay, filter, and mutable window changes', () => {
  const store = loadStore();
  const rows = historyRows(12);
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: rows });
  const overlay = store.createOverlayState();
  const includeItem = () => true;
  const allowedKeys = new Set(state.order);
  const options = { includeItem, allowedKeys };

  store.resetSelectorCacheInstrumentation();
  const baseline = store.selectSectionViewModels(state, overlay, 'history', options);

  const nextOverlay = store.reduceOverlay(overlay, {
    type: 'SET_EXPANDED',
    renderKey: rows[0].renderKey,
    expanded: true,
    now: 1,
  });
  const overlayModels = store.selectSectionViewModels(state, nextOverlay, 'history', options);
  assert.notStrictEqual(overlayModels, baseline);
  assert.equal(overlayModels.find((model) => model.renderKey === rows[0].renderKey).overlay.expanded, true);

  const filtered = store.selectSectionViewModels(state, overlay, 'history', { ...options, search: 'item 1' });
  assert.notStrictEqual(filtered, baseline);
  assert.ok(filtered.length < baseline.length);

  allowedKeys.delete(rows[0].renderKey);
  const narrowed = store.selectSectionViewModels(state, overlay, 'history', options);
  assert.notStrictEqual(narrowed, baseline);
  assert.equal(narrowed.some((model) => model.renderKey === rows[0].renderKey), false);

  const nextState = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: { ...rows[1], title: 'Changed title', revision: 20_000 },
  });
  const changed = store.selectSectionViewModels(nextState, overlay, 'history', options);
  assert.notStrictEqual(changed, narrowed);
  assert.equal(changed.find((model) => model.renderKey === rows[1].renderKey).item.title, 'Changed title');
  assert.equal(store.selectorCacheInstrumentationSnapshot().historyDerivations, 5);
});

test('Prompt #6623 selector variants remain bounded for a stable store and overlay generation', () => {
  const store = loadStore();
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: historyRows(4) });
  const overlay = store.createOverlayState();
  store.resetSelectorCacheInstrumentation();

  for (let index = 0; index < store.SELECTOR_CACHE_MAX_ENTRIES + 9; index += 1) {
    store.selectSectionViewModels(state, overlay, 'history', { search: `variant-${index}` });
  }

  const snapshot = store.selectorCacheInstrumentationSnapshot();
  assert.equal(snapshot.evictions, 9);
  assert.equal(snapshot.historyDerivations, store.SELECTOR_CACHE_MAX_ENTRIES + 9);
});

test('Prompt #6623 bounded virtual-window planning reuses only the current fenced History model set', () => {
  const store = loadStore();
  const start = pipelineSource.indexOf('function _rpPipelineHistorySelectorFingerprint(');
  const end = pipelineSource.indexOf('function _rpPipelineReducerCardNode(', start);
  assert.ok(start >= 0 && end > start);
  const planningStep = pipelineSource.slice(
    pipelineSource.indexOf('function _rpPipelinePlanningStep('),
    pipelineSource.indexOf('function _rpPipelineCheckBoundedShadowParity('),
  );
  assert.match(
    planningStep,
    /reusedHistoryModels[\s\S]*if \(!reusedHistoryModels \|\| _rpHistoryVirtualizerModels !== models\)[\s\S]*_rpPipelineSetHistoryVirtualizerModels\(models\)/,
  );

  const selectorOptions = { history: { allowedKeys: new Set(['history:1']) } };
  const firstState = { revision: 1 };
  const firstOverlay = { revision: 1 };
  const increments = [];
  let derivations = 0;
  const context = vm.createContext({
    OrbitPipelineStore: store,
    _rpPipelineSelectorOptionsBySection: selectorOptions,
    _rpPipelineStoreState: firstState,
    _rpPipelineOverlayState: firstOverlay,
    _rpHistoryAllModels: [],
    _rpHistoryAllModelsStoreState: null,
    _rpHistoryAllModelsOverlayState: null,
    _rpHistoryAllModelsSelectorFingerprint: null,
    _rpHistoryVirtualizer: {},
    _rpFreezeIsActive: () => false,
    _rpPipelinePerfFlag: () => true,
    _rpPipelinePerfIncrement: (name) => increments.push(name),
    _rpPipelineModelsForReconcile: () => [{ renderKey: `derived:${++derivations}` }],
  });
  vm.runInContext(`${pipelineSource.slice(start, end)}\nthis.api = { remember: _rpPipelineRememberHistoryModels, plan: _rpPipelineModelsForPlanning };`, context);

  const baseline = context.api.plan('history', {});
  const reused = context.api.plan('history', { virtualWindowOnly: true });
  assert.strictEqual(reused, baseline);
  assert.equal(derivations, 1);
  assert.deepEqual(increments, ['historyProjectionCacheHits']);

  selectorOptions.history.allowedKeys.add('history:2');
  const filterChanged = context.api.plan('history', { virtualWindowOnly: true });
  assert.notStrictEqual(filterChanged, baseline);
  assert.equal(derivations, 2);

  context._rpPipelineStoreState = { revision: 2 };
  const storeChanged = context.api.plan('history', { virtualWindowOnly: true });
  assert.notStrictEqual(storeChanged, filterChanged);
  assert.equal(derivations, 3);
});
