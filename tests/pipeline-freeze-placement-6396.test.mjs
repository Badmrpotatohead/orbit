// #6398 — the freeze may hold a card's lane, but it must never make a card
// disappear between the store and the rendered section roots.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import '../src/modules/pipeline-item-contract.js';
import '../src/modules/pipeline-store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const OrbitPipelineStore = globalThis.OrbitPipelineStore;

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `production function ${name} must exist`);
  const open = pipelineSource.indexOf('{', pipelineSource.indexOf(')', match.index));
  let depth = 1, cursor = open + 1, quote = null, escaped = false;
  while (cursor < pipelineSource.length && depth > 0) {
    const char = pipelineSource[cursor++];
    if (escaped) { escaped = false; continue; }
    if (quote) { if (char === '\\') escaped = true; else if (char === quote) quote = null; continue; }
    if (char === '\"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    if (char === '}') depth--;
  }
  return pipelineSource.slice(match.index, cursor);
}

function createFreezePlacementHarness() {
  return new Function('OrbitPipelineStore', `
    let _rpPipelineStoreState = OrbitPipelineStore.createPipelineState();
    let _rpPipelineOverlayState = OrbitPipelineStore.createOverlayState();
    let _rpPipelineData = [];
    let _rpFreezeSticky = false;
    let _rpFrozenPipelineSectionByRenderKey = new Map();
    const _rpPipelineSelectorOptionsBySection = Object.fromEntries(
      OrbitPipelineStore.PIPELINE_SECTIONS.map((section) => [section, {}]),
    );
    const RP_FREEZE_THRESHOLD = 4;
    const RP_FREEZE_APPROVAL_STATUSES = new Set(['pending_approval', 'pending_review', 'awaiting_approval']);
    const RP_FREEZE_WAITING_STATUSES = new Set(['pending', 'waiting', 'staged', 'staged-approved']);
    ${extractFunction('_rpFreezeNormalizeStatus')}
    ${extractFunction('_rpFreezeThresholdCount')}
    ${extractFunction('_rpFreezeIsActive')}
    ${extractFunction('_rpPipelineSelectedModels')}
    ${extractFunction('_rpPipelineCaptureFrozenPositions')}
    ${extractFunction('_rpPipelineModelsForReconcile')}
    function _rpFreezeExit() { _rpFreezeSticky = false; _rpFrozenPipelineSectionByRenderKey.clear(); }
    ${extractFunction('_rpFreezeEvaluate')}
    return {
      replace(items) {
        _rpPipelineStoreState = OrbitPipelineStore.reducePipeline(_rpPipelineStoreState, { type: 'POLL_SNAPSHOT', items });
        _rpPipelineData = _rpPipelineStoreState.order.map((key) => _rpPipelineStoreState.itemsByKey[key]);
        _rpFreezeEvaluate(_rpPipelineData);
      },
      active: () => _rpFreezeIsActive(),
      models: (section) => _rpPipelineModelsForReconcile(section),
    };
  `)(OrbitPipelineStore);
}

function makeItems(statuses) {
  return statuses.map((status, index) => ({
    queueRowId: index + 1,
    id: `prompt-${index + 1}`,
    project: 'orbit',
    status,
    description: `Prompt ${index + 1}`,
  }));
}

test('four approvals never let the freeze diverge rendered card placement from the store', () => {
  const dom = new JSDOM(`<main>${OrbitPipelineStore.PIPELINE_SECTIONS.map((section) => `<section data-section="${section}"></section>`).join('')}</main>`);
  const h = createFreezePlacementHarness();
  const statuses = ['pending_approval', 'pending_approval', 'pending_approval', 'pending_approval'];

  function reconcileAndAssert(label) {
    const expectedItems = makeItems(statuses).filter((item) => !OrbitPipelineStore.isTerminalStatus(item.status));
    for (const section of OrbitPipelineStore.PIPELINE_SECTIONS) {
      const sectionRoot = dom.window.document.querySelector(`[data-section="${section}"]`);
      OrbitPipelineStore.reconcileKeyedSection(sectionRoot, h.models(section), {
        createNode(model) {
          const node = dom.window.document.createElement('article');
          node.textContent = model.item.status;
          return node;
        },
        patchNode(node, model) { node.textContent = model.item.status; return true; },
        isInteractionLocked: () => false,
      });
    }
    const rendered = [...dom.window.document.querySelectorAll('[data-section] > [data-render-key]')];
    assert.equal(rendered.length, expectedItems.length, `${label}: rendered count matches non-history store count`);
    for (const item of expectedItems) {
      const key = OrbitPipelineStore.normalizeItem(item).renderKey;
      assert.equal(rendered.filter((node) => node.dataset.renderKey === key).length, 1, `${label}: ${key} appears in exactly one section root`);
    }
  }

  h.replace(makeItems(statuses));
  assert.equal(h.active(), true, 'four operator decisions engage the freeze');
  reconcileAndAssert('initial approval batch');

  // pending_confirmation is still a human-decision status but derives to a
  // different lane. The freeze must patch it in its original lane, not remove
  // it while waiting for a later refresh.
  statuses[0] = 'pending_confirmation';
  h.replace(makeItems(statuses));
  assert.equal(h.active(), true, 'a decision-status lane change keeps the freeze active');
  reconcileAndAssert('frozen decision-status lane change');

  for (let index = 0; index < statuses.length; index++) {
    statuses[index] = 'pending';
    h.replace(makeItems(statuses));
    reconcileAndAssert(`approval ${index + 1} pending`);
  }
  for (let index = 0; index < statuses.length; index++) {
    statuses[index] = 'launching';
    h.replace(makeItems(statuses));
    reconcileAndAssert(`launch ${index + 1}`);
  }
  for (let index = 0; index < statuses.length; index++) {
    statuses[index] = 'running';
    h.replace(makeItems(statuses));
    reconcileAndAssert(`run ${index + 1}`);
  }
});

test('freeze threshold and SSE gates count only statuses awaiting a human decision', () => {
  assert.match(pipelineSource, /function _rpFreezeThresholdCount[\s\S]{0,350}pending_confirmation/);
  assert.match(pipelineSource, /function _rpSseGetPendingCount[\s\S]{0,350}pending_confirmation/);
  assert.doesNotMatch(pipelineSource, /function _rpPipelineReconcileSectionDom[\s\S]{0,260}_rpFreezeIsActive/);
});
