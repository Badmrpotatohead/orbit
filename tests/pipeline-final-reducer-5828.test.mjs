import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;

const queueItem = (id, status, extra = {}) => ({
  id: `orbit-${id}`,
  queueRowId: id,
  project: 'orbit',
  promptNumber: id,
  status,
  revision: extra.revision ?? 1,
  updatedAt: extra.updatedAt || `2026-07-24T12:${String(id % 60).padStart(2, '0')}:00Z`,
  ...extra,
});

test('coordinator and outbound render keys are deterministic across status and time changes', () => {
  const coordinator = { coordinatorId: 42, _isCoordinator: true, status: 'pending_gate1', updatedAt: 'old' };
  const outbound = { promptId: 'remote-42', _outbound: true, status: 'sending', updatedAt: 'old' };
  assert.equal(store.syntheticRenderKey(coordinator), 'coordinator:42');
  assert.equal(store.syntheticRenderKey({ ...coordinator, status: 'completed', updatedAt: 'new' }), 'coordinator:42');
  assert.equal(store.syntheticRenderKey(outbound), 'outbound:remote-42');
  assert.equal(store.syntheticRenderKey({ ...outbound, status: 'failed', updatedAt: 'new' }), 'outbound:remote-42');
});

test('one presentation state owns section, badge, timer, counts, terminal state, and policy inputs', () => {
  const cases = [
    [queueItem(1, 'pending_approval'), 'approval', false],
    [queueItem(2, 'pending'), 'launchpad', false],
    [queueItem(3, 'waiting'), 'waiting', false],
    [queueItem(4, 'running', { liveSession: true }), 'running', true],
    [queueItem(5, 'verifying', { liveSession: true }), 'verifying', false],
    [queueItem(6, 'needs_input'), 'needs-attention', false],
    [queueItem(7, 'completed', { liveSession: true }), 'history', false],
    [{ coordinatorId: 8, _isCoordinator: true, status: 'executing' }, 'running', true],
    [{ promptId: 'nine', _outbound: true, status: 'sending' }, 'launchpad', false],
  ];
  for (const [raw, section, live] of cases) {
    const item = store.normalizeItem(raw);
    const presentation = store.derivePresentation(item);
    assert.equal(presentation.section, section);
    assert.equal(presentation.liveRunningCountEligible, live);
    assert.equal(presentation.elapsedLiveEligible, live);
    assert.equal(presentation.conflictingStateCount, 0);
    assert.equal(presentation.actionPolicyInputs.section, section);
    assert.ok(presentation.badge);
  }
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: cases.map(([item]) => item) });
  const counts = store.selectHeaderCounts(state);
  assert.deepEqual({ ...counts }, {
    approval: 1,
    launchpad: 2,
    waiting: 1,
    running: 2,
    verifying: 1,
    'needs-attention': 1,
  });
});

test('pending row with stale depends_on deferral stays on launchpad, not waiting', () => {
  const item = store.normalizeItem(queueItem(168, 'pending', {
    dependsOn: null,
    depends_on: null,
    preApproved: true,
    metadata: {
      prelaunchDeferral: {
        state: 'waiting',
        reason: 'depends_on',
        waitingFor: ['Dependency #167 is stalled-recovered'],
      },
    },
  }));
  assert.equal(store.isDependencyWaiting(item), false);
  assert.equal(store.derivePresentation(item).section, 'launchpad');
});

test('coordinator and outbound transitions remain atomic and reject stale terminal replay', () => {
  let state = store.createPipelineState();
  const transitions = [
    { coordinatorId: 90, _isCoordinator: true, status: 'pending_gate1', revision: 1 },
    { coordinatorId: 90, _isCoordinator: true, status: 'executing', revision: 2 },
    { coordinatorId: 90, _isCoordinator: true, status: 'pending_gate2', revision: 3 },
    { coordinatorId: 90, _isCoordinator: true, status: 'completed', revision: 4 },
    { promptId: 'remote-90', _outbound: true, status: 'sending', revision: 1 },
    { promptId: 'remote-90', _outbound: true, status: 'running', revision: 2 },
    { promptId: 'remote-90', _outbound: true, status: 'failed', revision: 3 },
  ];
  for (const item of transitions) {
    state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item });
    assert.equal(new Set(state.order).size, state.order.length);
  }
  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: { coordinatorId: 90, _isCoordinator: true, status: 'executing', revision: 2 },
  });
  assert.equal(state.itemsByKey['coordinator:90'].status, 'completed');
  assert.equal(state.itemsByKey['outbound:remote-90'].status, 'failed');
  assert.equal(state.order.filter((key) => key === 'coordinator:90').length, 1);
  assert.equal(state.order.filter((key) => key === 'outbound:remote-90').length, 1);
});

test('full-pipeline stress has zero unchanged churn, overlay loss, scroll writes, duplicates, or conflicts', () => {
  const dom = new JSDOM(store.PIPELINE_SECTIONS.map((section) => `<div id="${section}"></div>`).join(''));
  const metrics = Object.fromEntries(store.PIPELINE_SECTIONS.map((section) => [
    section,
    { ...store.createReconcileMetrics(), duplicates: 0, reducerLegacyDivergences: 0, conflictingPresentationStates: 0 },
  ]));
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.visibleFingerprint;
      return node;
    },
  };
  let state = store.createPipelineState();
  let overlay = store.createOverlayState();
  const items = [
    queueItem(201, 'pending_approval'), queueItem(202, 'pending'), queueItem(203, 'waiting'),
    queueItem(204, 'running', { liveSession: true }), queueItem(205, 'verifying'),
    queueItem(206, 'needs_input'), queueItem(207, 'completed'),
    { coordinatorId: 208, _isCoordinator: true, status: 'executing', revision: 1 },
    { promptId: '209', _outbound: true, status: 'sending', revision: 1 },
  ];
  state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items });
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: 'queue:204', expanded: true, now: 1 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_PROMPT_CONTENT', renderKey: 'queue:204', content: 'loaded', loaded: true, now: 2 });
  const render = () => {
    for (const section of store.PIPELINE_SECTIONS) {
      const models = store.selectSectionViewModels(state, overlay, section);
      store.reconcileKeyedSection(dom.window.document.getElementById(section), models, adapter, metrics[section]);
      metrics[section].duplicates = Math.max(metrics[section].duplicates,
        models.length - new Set(models.map((model) => model.renderKey)).size);
      metrics[section].conflictingPresentationStates += models.reduce(
        (sum, model) => sum + model.presentation.conflictingStateCount, 0);
    }
  };
  render();
  const baseline = JSON.stringify(metrics);
  for (let poll = 0; poll < 25; poll++) {
    state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items });
    render();
  }
  assert.equal(JSON.stringify(metrics), baseline);
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: queueItem(204, 'verifying', { revision: 2, liveSession: false }) });
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: queueItem(204, 'running', { revision: 1, liveSession: true }) });
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: queueItem(204, 'completed', { revision: 3, liveSession: false }) });
  render();
  const saved = overlay.entries['queue:204'];
  assert.equal(saved.expanded, true);
  assert.equal(saved.promptContent, 'loaded');
  for (const section of store.PIPELINE_SECTIONS) {
    assert.equal(metrics[section].scrollWrites, 0);
    assert.equal(metrics[section].overlayLosses, 0);
    assert.equal(metrics[section].duplicates, 0);
    assert.equal(metrics[section].reducerLegacyDivergences, 0);
    assert.equal(metrics[section].conflictingPresentationStates, 0);
  }
  console.log('[PROMPT #5828 full-pipeline stress metrics]', JSON.stringify(metrics));
});

test('final architectural tripwires leave one store, dispatch, presentation classifier, and reconciler', () => {
  assert.equal((pipelineSource.match(/OrbitPipelineStore\.createPipelineState\(\)/g) || []).length, 1);
  assert.equal((pipelineSource.match(/function _rpPipelineDispatch\(/g) || []).length, 1);
  assert.equal((pipelineSource.match(/function _rpPipelineReconcileSectionDom\(/g) || []).length, 1);
  assert.equal((storeSource.match(/function derivePresentation\(/g) || []).length, 1);
  assert.equal((dashboardSource.match(/modules\/pipeline-store\.js/g) || []).length, 1);
  assert.doesNotMatch(pipelineSource + dashboardSource, /pipeline-history-store|OrbitPipelineHistoryStore/);
  assert.doesNotMatch(pipelineSource, /__ORBIT_PIPELINE|ReducerSectionIsEnabled|function _rpReanchor|function _rpNormalizePipelineSections|function _rpInsertPipelineCard|function _rpReplaceObservedCard/);
  assert.doesNotMatch(storeSource, /WaitingStore|RunningStore|HistoryStore|CoordinatorStore|OutboundStore/);
  assert.doesNotMatch(pipelineSource, /sessionId[\s\S]{0,80}(?:elapsedLiveEligible|liveRunningCountEligible)/);
  assert.match(pipelineSource, /OrbitPipelineStore\.selectHeaderDisplayCounts\(_rpPipelineStoreState(?:,|\))/);
  assert.match(pipelineSource, /for \(const section of OrbitPipelineStore\.PIPELINE_SECTIONS\)/);
  assert.match(dashboardSource, /\[data-rp-reducer-owned="running"\] \.rp-elapsed-live/);
  assert.doesNotMatch(dashboardSource, /getElementById\(['"]rp-(?:approval|launchpad|waiting|running|verifying|needs-attention|history)-reducer-root/);
});
