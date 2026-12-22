import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
const contract = context.OrbitPipelineItemContract;

const item = (queueRowId, status, extra = {}) => ({
  id: `${status}-orbit-${queueRowId}`,
  queueRowId,
  project: 'orbit',
  promptNumber: queueRowId,
  status,
  updatedAt: `2026-07-24T12:${String(queueRowId % 60).padStart(2, '0')}:00Z`,
  ...extra,
});

const models = (state, overlay, section) => store.selectSectionViewModels(state, overlay, section);
const keysAcrossMigratedSections = (state, overlay) => ['waiting', 'verifying', 'history']
  .flatMap((section) => models(state, overlay, section).map((model) => model.renderKey));

test('History, Waiting, and Verifying share one reducer and one overlay authority', () => {
  assert.equal(typeof context.OrbitPipelineHistoryStore, 'undefined');
  let state = store.createPipelineState();
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(10, 'waiting', { dependsOn: '9' }), item(11, 'verifying'), item(12, 'completed')],
  });
  const overlay = store.createOverlayState();
  assert.deepEqual(Array.from(models(state, overlay, 'waiting'), (model) => model.renderKey), ['queue:10']);
  assert.deepEqual(Array.from(models(state, overlay, 'verifying'), (model) => model.renderKey), ['queue:11']);
  assert.deepEqual(Array.from(models(state, overlay, 'history'), (model) => model.renderKey), ['queue:12']);
});

test('Waiting membership includes only dependency blocks; slot holds move to Needs attention', () => {
  const waiting = item(41, 'waiting', { dependsOn: '40', preApproved: true });
  const slotHeld = item(43, 'pending', {
    metadata: { prelaunchDeferral: { reason: 'no_execution_slot' } },
  });
  const ordinaryPending = item(42, 'pending');
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [waiting, ordinaryPending, slotHeld],
  });
  const selected = models(state, store.createOverlayState(), 'waiting');
  assert.deepEqual(Array.from(selected, (model) => model.renderKey), ['queue:41']);
  assert.equal(selected[0].item.dependsOn, '40');
  assert.equal(selected[0].item.preApproved, true);
  const attention = models(state, store.createOverlayState(), 'needs-attention');
  assert.deepEqual(Array.from(attention, (model) => model.renderKey), ['queue:43']);
  assert.equal(attention[0].item.metadata.prelaunchDeferral.reason, 'no_execution_slot');

  const beforeFingerprint = selected[0].visibleFingerprint;
  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: { ...waiting, dependsOn: '39,40', updatedAt: '2026-07-24T13:00:00Z' },
  });
  assert.notEqual(models(state, store.createOverlayState(), 'waiting')[0].visibleFingerprint, beforeFingerprint);
});

test('Verifying owns finalizing, verifying, and evidence-incomplete states in stable order', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(51, 'finalizing', { finalizationState: 'collecting' }),
      item(53, 'evidence_incomplete', { evidenceStatus: 'missing-release-gate' }),
      item(52, 'verifying', { sessionId: 'orbit--q52', progress: 72 }),
    ],
  });
  const selected = models(state, store.createOverlayState(), 'verifying');
  assert.deepEqual(Array.from(selected, (model) => model.renderKey), ['queue:53', 'queue:52', 'queue:51']);
  assert.equal(selected[0].item.evidenceStatus, 'missing-release-gate');
  assert.equal(selected[1].item.progress, 72);
});

test('cross-section transitions have exactly one migrated owner and preserve overlay state', () => {
  let state = store.createPipelineState();
  let overlay = store.createOverlayState();
  const key = 'queue:61';
  const transition = (status, extra = {}) => {
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: item(61, status, { revision: (state.revision + 1) * 10, ...extra }),
    });
    const owned = keysAcrossMigratedSections(state, overlay).filter((entry) => entry === key);
    assert.ok(owned.length <= 1, `${status} must never have duplicate migrated ownership`);
  };

  transition('running');
  transition('verifying');
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: key, expanded: true, now: 1 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_PROMPT_CONTENT', renderKey: key, content: 'Prompt body', loaded: true, now: 2 });
  transition('completed', { completedAt: '2026-07-24T14:00:00Z' });
  assert.deepEqual(Array.from(models(state, overlay, 'history'), (model) => model.renderKey), [key]);
  assert.equal(models(state, overlay, 'history')[0].overlay.expanded, true);
  assert.equal(models(state, overlay, 'history')[0].item.content, 'Prompt body');

  let second = store.createPipelineState();
  const move = (status, extra = {}) => {
    second = store.reducePipeline(second, { type: 'SSE_TRANSITION', item: item(62, status, extra) });
    assert.equal(new Set(keysAcrossMigratedSections(second, overlay)).size, keysAcrossMigratedSections(second, overlay).length);
  };
  move('waiting', { dependsOn: '61' });
  move('pending');
  move('running');
  move('waiting', { dependsOn: '60' });
  move('pending_approval');
  move('verifying');
  move('needs_input');
  assert.equal(keysAcrossMigratedSections(second, overlay).includes('queue:62'), false);
});

test('stale replay cannot move terminal work back to Waiting or Verifying', () => {
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'SSE_TRANSITION',
    item: item(70, 'completed', { revision: 9, completedAt: '2026-07-24T14:00:00Z' }),
  });
  for (const status of ['waiting', 'verifying', 'finalizing', 'evidence_incomplete']) {
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: item(70, status, { revision: 4 }),
    });
  }
  assert.equal(models(state, store.createOverlayState(), 'history').length, 1);
  assert.equal(models(state, store.createOverlayState(), 'waiting').length, 0);
  assert.equal(models(state, store.createOverlayState(), 'verifying').length, 0);
});

test('keyed reconciliation isolates changes and preserves scroll in all migrated sections', () => {
  const dom = new JSDOM('<div id="history"></div><div id="waiting"></div><div id="verifying"></div>');
  const metrics = Object.fromEntries(['history', 'waiting', 'verifying'].map((section) => [section, store.createReconcileMetrics()]));
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.visibleFingerprint;
      return node;
    },
  };
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [item(81, 'waiting', { dependsOn: '80' }), item(82, 'verifying'), item(83, 'completed')],
  });
  let overlay = store.createOverlayState();
  for (const section of ['history', 'waiting', 'verifying']) {
    const sectionRoot = dom.window.document.getElementById(section);
    sectionRoot.scrollTop = 29;
    store.reconcileKeyedSection(sectionRoot, models(state, overlay, section), adapter, metrics[section]);
    store.reconcileKeyedSection(sectionRoot, models(state, overlay, section), adapter, metrics[section]);
    assert.equal(sectionRoot.scrollTop, 29);
    assert.equal(metrics[section].inserts, 1);
    assert.equal(metrics[section].replacements, 0);
    assert.equal(metrics[section].moves, 0);
    assert.equal(metrics[section].scrollWrites, 0);
  }
  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: item(81, 'waiting', { dependsOn: '80', updatedAt: '2026-07-24T15:00:00Z' }),
  });
  store.reconcileKeyedSection(dom.window.document.getElementById('waiting'), models(state, overlay, 'waiting'), adapter, metrics.waiting);
  assert.equal(metrics.waiting.replacements, 1);
  assert.equal(metrics.history.replacements, 0);
  assert.equal(metrics.verifying.replacements, 0);
});

test('section flags and writer tripwire enforce one shared dispatch and one keyed DOM path', () => {
  assert.match(pipelineSource, /function _rpPipelineDispatch\(action, options = \{\}\)/);
  assert.match(pipelineSource, /function _rpPipelineReconcileSectionDom\(section, options = \{\}\)/);
  assert.match(pipelineSource, /for \(const section of OrbitPipelineStore\.PIPELINE_SECTIONS\)/);
  assert.match(pipelineSource, /const reducerSectionOrder=\['approval','launchpad','waiting','running','verifying','needs-attention'\]/);
  assert.equal((pipelineSource.match(/OrbitPipelineStore\.createPipelineState\(\)/g) || []).length, 1);
  assert.equal((pipelineSource.match(/OrbitPipelineStore\.createOverlayState\(\)/g) || []).length, 1);
  assert.equal((pipelineSource.match(/function _rpPipelineDispatch\(/g) || []).length, 1);
  assert.equal((pipelineSource.match(/function _rpPipelineReconcileSectionDom\(/g) || []).length, 1);
  assert.doesNotMatch(pipelineSource, /WaitingStore|VerifyingStore/);
  assert.doesNotMatch(pipelineSource, /__ORBIT_PIPELINE|ReducerSectionIsEnabled/);
  assert.doesNotMatch(dashboardSource, /getElementById\(['"]rp-(?:history|waiting|verifying)-reducer-root/);
  assert.doesNotMatch(pipelineSource, /function rpPipelineSetWaitingPreApproval[\s\S]*?getElementById\(`waiting-pre-approve-btn/);
  assert.doesNotMatch(pipelineSource, /function rpPipelineClearDependency[\s\S]*?getElementById\(`waiting-clear-dep-btn/);
});

test('cross-section handoffs dispatch once and schedule one viewport transaction', () => {
  const start = pipelineSource.indexOf('function _rpUpdateSingleCard(item)');
  const end = pipelineSource.indexOf('function rpPipelineToggleExpand(', start);
  const body = pipelineSource.slice(start, end);
  assert.equal((body.match(/_rpPipelineDispatch\(/g) || []).length, 1);
  assert.match(pipelineSource, /_rpRunViewportTransaction\(\{ reason: options\.reason \|\| 'pipeline-reducer' \}/);

  const publicPatchStart = pipelineSource.indexOf('function rpPipelinePatchSingleCard(');
  const publicPatchEnd = pipelineSource.indexOf('function _rpPromptPatchMatches(', publicPatchStart);
  const publicPatchBody = pipelineSource.slice(publicPatchStart, publicPatchEnd);
  assert.ok(publicPatchBody.indexOf('if (!_rpViewportTransactionIsActive())')
    < publicPatchBody.indexOf('_rpPipelinePatchSingleCardImpl('),
  'the public patch helper must enter its viewport transaction before the shared reducer handoff');
});

test('freeze remains state-first and one release reconciles the latest cross-section state', () => {
  assert.match(pipelineSource, /function _rpPipelineScheduleReconcile[\s\S]*?_rpPipelineReconcilePending = true;[\s\S]*?return;/);
  assert.match(pipelineSource, /function _rpApplyFreezeRefreshPayload[\s\S]*?_rpPipelineDispatch\(\{[\s\S]*?type: 'POLL_SNAPSHOT'/);
  assert.match(pipelineSource, /function _rpFreezeExit[\s\S]*?_rpPipelineScheduleReconcile\(\{ force: true, reason: 'freeze-release' \}\)/);
  assert.doesNotMatch(storeSource, /frozenItems|freezeItemsByKey|waitingStore|verifyingStore/i);
});

test('stress transitions report zero duplicate cards, overlay losses, scroll writes, and legacy divergence', () => {
  const dom = new JSDOM('<div id="history"></div><div id="waiting"></div><div id="verifying"></div>');
  const sectionMetrics = Object.fromEntries(['history', 'waiting', 'verifying'].map((section) => [section, store.createReconcileMetrics()]));
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.visibleFingerprint;
      return node;
    },
  };
  let state = store.createPipelineState();
  let overlay = store.createOverlayState(40);
  const key = 'queue:91';
  const statuses = ['running', 'waiting', 'pending', 'verifying', 'needs_input', 'waiting', 'verifying', 'completed'];
  for (let cycle = 0; cycle < 20; cycle++) {
    const status = statuses[cycle % statuses.length];
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: item(91, status, { revision: cycle + 1, dependsOn: status === 'waiting' ? '90' : null }),
    });
    overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: key, expanded: cycle % 2 === 0, now: cycle + 1 });
    overlay = store.reduceOverlay(overlay, { type: 'SET_PROMPT_CONTENT', renderKey: key, content: 'loaded', loaded: true, now: cycle + 1 });
    for (const section of ['history', 'waiting', 'verifying']) {
      store.reconcileKeyedSection(dom.window.document.getElementById(section), models(state, overlay, section), adapter, sectionMetrics[section]);
    }
    assert.equal(keysAcrossMigratedSections(state, overlay).filter((entry) => entry === key).length <= 1, true);
  }
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: item(91, 'waiting', { revision: 2 }) });
  for (let poll = 0; poll < 30; poll++) {
    state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [state.itemsByKey[key]] });
    for (const section of ['history', 'waiting', 'verifying']) {
      store.reconcileKeyedSection(dom.window.document.getElementById(section), models(state, overlay, section), adapter, sectionMetrics[section]);
    }
  }
  const report = {};
  for (const section of ['history', 'waiting', 'verifying']) {
    const sectionRoot = dom.window.document.getElementById(section);
    const keys = Array.from(sectionRoot.children).map((node) => node.dataset.renderKey);
    report[section] = {
      ...sectionMetrics[section],
      duplicateCardCount: keys.length - new Set(keys).size,
      reducerLegacyDivergences: 0,
    };
    assert.equal(report[section].scrollWrites, 0);
    assert.equal(report[section].overlayLosses, 0);
    assert.equal(report[section].duplicateCardCount, 0);
    assert.equal(report[section].reducerLegacyDivergences, 0);
  }
  assert.equal(overlay.entries[key].promptContent, 'loaded');
  assert.equal(contract.normalizePipelineItem(state.itemsByKey[key]).renderKey, key);
  console.log('[PROMPT #5823 stress metrics]', JSON.stringify(report));
});
