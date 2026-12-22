import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
const electronSoakSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak-electron.mjs'), 'utf8');
const soakControllerSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak.mjs'), 'utf8');

function loadUmd(relativePath, additions = {}) {
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    console,
    Map,
    Set,
    WeakRef,
    Object,
    Array,
    Number,
    String,
    Math,
    Date,
    TypeError,
    RangeError,
    Error,
    JSON,
    ...additions,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(path.join(root, relativePath), 'utf8'), sandbox, { filename: relativePath });
  return module.exports;
}

function extractPipelineFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  if (!match) throw new Error(`Production function ${name} was not found`);
  const open = pipelineSource.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < pipelineSource.length && depth > 0) {
    if (pipelineSource[cursor] === '{') depth += 1;
    else if (pipelineSource[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return pipelineSource.slice(match.index, cursor);
}

test('Prompt #6596 coalesces same or older revisions and supersedes unfinished older plans', () => {
  let now = 10;
  const recovery = loadUmd('src/modules/renderer-performance-recovery.js', { performance: { now: () => now } });
  const authority = recovery.createPipelineReconcileAuthority({ now: () => now });
  const first = authority.admit({ storeRevision: 4, overlayRevision: 2, sections: ['running'], affectedKeys: ['a'], deadline: 100 });
  assert.equal(first.action, 'started');
  const same = authority.admit({ storeRevision: 4, overlayRevision: 2, sections: ['history'], affectedKeys: ['b'], deadline: 120 });
  assert.equal(same.action, 'coalesced');
  assert.strictEqual(same.plan, first.plan);
  assert.deepEqual(Array.from(first.plan.sections).sort(), ['history', 'running']);
  const older = authority.admit({ storeRevision: 3, overlayRevision: 99, sections: ['approval'], affectedKeys: ['c'] });
  assert.equal(older.action, 'coalesced');
  const newer = authority.admit({ storeRevision: 5, overlayRevision: 0, sections: ['waiting'], affectedKeys: ['d'] });
  assert.equal(newer.action, 'superseded');
  assert.equal(first.plan.signal.aborted, true);
  assert.equal(authority.validate(first.plan, { storeRevision: 4, overlayRevision: 2 }).ok, false);
  assert.equal(authority.validate(newer.plan, {
    storeRevision: 5,
    overlayRevision: 0,
    interactionFence: newer.plan.interactionFence,
  }).ok, true);
});

test('Prompt #6596 stale and timed-out physical slices are rejected before mutation authority begins', () => {
  let now = 1;
  const recovery = loadUmd('src/modules/renderer-performance-recovery.js', { performance: { now: () => now } });
  const authority = recovery.createPipelineReconcileAuthority({ now: () => now });
  const { plan } = authority.admit({ storeRevision: 8, overlayRevision: 3, deadline: 20, interactionFence: 'focus:a' });
  assert.equal(authority.validate(plan, { storeRevision: 9, overlayRevision: 3, interactionFence: 'focus:a' }).reason, 'stale-revision');
  assert.equal(authority.validate(plan, { storeRevision: 8, overlayRevision: 3, interactionFence: 'focus:b' }).reason, 'interaction-fence');
  now = 21;
  assert.equal(authority.validate(plan, { storeRevision: 8, overlayRevision: 3, interactionFence: 'focus:a' }).reason, 'timeout');
  assert.equal(plan.physicalSlices, 0);
});

test('Prompt #6596 applies a large keyed plan in bounded slices without repeating whole-section planning', () => {
  const store = loadUmd('src/modules/pipeline-store.js');
  const dom = new JSDOM('<div id="root"></div>');
  const section = dom.window.document.getElementById('root');
  const models = Array.from({ length: 47 }, (_, index) => ({
    renderKey: `row:${index}`,
    visibleFingerprint: `visible:${index}`,
    structuralFingerprint: `structure:${index}`,
  }));
  const metrics = store.createReconcileMetrics();
  const plan = store.createKeyedSectionReconcilePlan(section, models, {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.renderKey;
      return node;
    },
  }, metrics);
  let slices = 0;
  while (!plan.done) {
    const result = store.reconcileKeyedSectionPlanSlice(plan, { maxOperations: 6 });
    assert.ok(result.processed <= 6);
    slices += 1;
  }
  assert.ok(slices > 1);
  assert.equal(plan.wholeSectionTraversals, 1);
  assert.equal(section.children.length, 47);
  assert.equal(new Set(Array.from(section.children, (node) => node.dataset.renderKey)).size, 47);
  assert.equal(metrics.inserts, 47);
});

test('Prompt #6625 production deferred count reaches zero after an over-cap structural backlog settles', () => {
  const store = loadUmd('src/modules/pipeline-store.js');
  const dom = new JSDOM(`
    <div data-rp-reducer-cards="running"></div>
    <div data-rp-reducer-cards="waiting"></div>
  `);
  const runningRoot = dom.window.document.querySelector('[data-rp-reducer-cards="running"]');
  const waitingRoot = dom.window.document.querySelector('[data-rp-reducer-cards="waiting"]');
  const sliceCap = Number(/_RP_PIPELINE_RECONCILE_SLICE_MAX_OPERATIONS\s*=\s*(\d+)/.exec(pipelineSource)?.[1]);
  assert.equal(sliceCap, 12);
  const backlogSize = sliceCap * 2 + 1;
  const models = Array.from({ length: backlogSize }, (_, index) => ({
    renderKey: `deferred:${index}`,
    visibleFingerprint: `visible:${index}`,
    structuralFingerprint: `structure:${index}`,
  }));
  const virtualHistoryModels = Array.from({ length: 40 }, (_, index) => ({
    renderKey: `offscreen-history:${index}`,
    visibleFingerprint: `history:${index}`,
  }));
  for (const model of models) {
    const node = dom.window.document.createElement('article');
    node.dataset.renderKey = model.renderKey;
    node.dataset.historyFingerprint = `stale:${model.renderKey}`;
    node.dataset.structuralFingerprint = model.structuralFingerprint;
    runningRoot.appendChild(node);
  }

  const deferredRuntime = new Function('document', 'OrbitPipelineStore', 'selectedModels', `
    let _rpPipelineReconcilePending = true;
    const _rpPipelineSelectedModels = selectedModels;
    const _rpPipelinePerfFlag = (name) => name === 'pipelineHistoryVirtualization';
    const _rpHistoryVirtualizer = {};
    ${extractPipelineFunction('_rpPipelineReducerDeferredCount')}
    return {
      count: _rpPipelineReducerDeferredCount,
      setPending(value) { _rpPipelineReconcilePending = value; },
    };
  `)(dom.window.document, store, (section) => {
    if (section === 'waiting') return models;
    if (section === 'history') return virtualHistoryModels;
    return [];
  });
  assert.equal(deferredRuntime.count(), backlogSize);

  const plan = store.createKeyedSectionReconcilePlan(waitingRoot, models, {
    findNode: (key) => dom.window.document.querySelector(`[data-render-key="${key}"]`),
    createNode: () => null,
    patchNode: () => true,
    isInteractionLocked: () => false,
  });
  let slices = 0;
  while (!plan.done) {
    const result = store.reconcileKeyedSectionPlanSlice(plan, { maxOperations: sliceCap });
    assert.ok(result.processed <= sliceCap);
    slices += 1;
  }
  assert.ok(slices > 1, 'backlog must require continuation slices');
  assert.equal(deferredRuntime.count(), 0, 'settled DOM must genuinely match section and fingerprint projections');
  deferredRuntime.setPending(false);
  assert.equal(deferredRuntime.count(), 0);
});

test('Prompt #6596 preserves interaction locks and keyed identity across yielded replacement and removal work', () => {
  const store = loadUmd('src/modules/pipeline-store.js');
  const dom = new JSDOM('<div id="root"><article data-render-key="edit" data-history-fingerprint="old" data-structural-fingerprint="old"><input value="draft"></article><article data-render-key="retry" data-history-fingerprint="same" data-structural-fingerprint="same"></article></div>');
  const section = dom.window.document.getElementById('root');
  const edit = section.firstElementChild;
  const input = edit.querySelector('input');
  input.focus();
  const models = [
    { renderKey: 'edit', visibleFingerprint: 'new', structuralFingerprint: 'new' },
    { renderKey: 'retry', visibleFingerprint: 'same', structuralFingerprint: 'same' },
  ];
  const plan = store.createKeyedSectionReconcilePlan(section, models, {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.renderKey;
      return node;
    },
    isInteractionLocked: (node) => node === edit,
    shouldDeferRemoval: (node) => node === edit,
    markDeferred() {},
  });
  assert.equal(store.reconcileKeyedSectionPlanSlice(plan, { maxOperations: 1 }).done, false);
  assert.strictEqual(section.firstElementChild, edit);
  assert.strictEqual(dom.window.document.activeElement, input);
  while (!plan.done) store.reconcileKeyedSectionPlanSlice(plan, { maxOperations: 1 });
  assert.strictEqual(section.firstElementChild, edit);
  assert.equal(section.lastElementChild.dataset.renderKey, 'retry');
});

test('Prompt #6596 rollout and recovery seams are independent, default-on, and never synchronously fall back', () => {
  const storage = new Map();
  const recovery = loadUmd('src/modules/renderer-performance-recovery.js', {
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
    performance: { now: () => 1 },
  });
  assert.equal(recovery.flag('pipelineBoundedDomReconciliation'), true);
  assert.equal(recovery.setFlag('pipelineBoundedDomReconciliation', false), true);
  assert.equal(recovery.flag('pipelineBoundedDomReconciliation'), false);
  assert.equal(recovery.flag('pipelineKeyedNodeIndex'), true);
  assert.match(pipelineSource, /_rpPipelinePerfFlag\('pipelineBoundedDomReconciliation'\)[\s\S]{0,180}return _rpPipelineQueueBoundedReconcile\(options\)/);
  assert.match(pipelineSource, /_rpPipelineRequestBoundedRecoverySnapshot[\s\S]*queueMicrotask[\s\S]*rpPipelineRefresh/);
  const failureBody = pipelineSource.slice(
    pipelineSource.indexOf('function _rpPipelineFailBoundedPlan('),
    pipelineSource.indexOf('function _rpPipelineValidateBoundedPlan('),
  );
  assert.doesNotMatch(failureBody, /_rpPipelineReconcileMigratedSections|_rpPipelineReconcileSectionDom/);
});

test('Prompt #6596 production plan carries fences, phase attribution, parity, and unchanged-revision no-op guards', () => {
  for (const seam of [
    '_RP_PIPELINE_RECONCILE_FRAME_BUDGET_MS = 8',
    'logicalPlanId',
    'physicalSlice',
    'pipeline-history-selection',
    'pipeline-stable-serialization',
    'pipeline-card-html-generation',
    'pipeline-html-comparison',
    'pipeline-patch-planning',
    'pipeline-keyed-mutation',
    'pipeline-node-index-maintenance',
    'pipeline-layout-measurement',
    'pipeline-conservation-verification',
    '_rpPipelineCaptureInteractionFence',
    '_rpPipelineCaptureVirtualizationFence',
    '_rpPipelineCheckBoundedShadowParity',
    'pipeline-bounded-slice:',
    'reconcileRecoverySnapshots',
  ]) assert.ok(pipelineSource.includes(seam), `missing production seam: ${seam}`);
  assert.match(pipelineSource, /generation === _rpPipelineLastCommittedGeneration[\s\S]{0,260}return _rpPipelineReconcileMetrics/);
  assert.match(pipelineSource, /affectedKeys: changedKeys\.size > 0/);
  assert.match(pipelineSource, /options\.boundedSectionPlan[\s\S]{0,500}reconcileKeyedSectionPlanSlice/);
  assert.match(pipelineSource, /selectionCollapsed[\s\S]*freeze,[\s\S]*pinned/);
  assert.match(electronSoakSource, /waitForReconcileStable[\s\S]*zero-prompt-quiescence/);
  assert.match(electronSoakSource, /url\.pathname === '\/status'\) return json\(res, 200, \[\]\)/);
  assert.match(soakControllerSource, /mountedAfterGrowth \|\| Infinity\) <= 100/);
});
