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

const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;

const samplePrompt = (id = 'q11066', promptNumber = 231, status = 'pending_approval') => ({
  id: `cadenze-${id}`,
  queueRowId: id,
  project: 'cadenze',
  promptNumber,
  status,
  title: 'Launchpad Prompt Test',
  description: 'Test Launchpad prompt description',
  time: new Date().toISOString(),
});

test('OrbitPipelineStore visibleFingerprint and structuralFingerprint change when densityMode changes', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [samplePrompt()],
  });
  const overlay = store.createOverlayState();

  const basicModels = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'basic', sectionCollapsed: false });
  const advancedModels = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: false });

  assert.equal(basicModels.length, 1);
  assert.equal(advancedModels.length, 1);
  assert.notEqual(basicModels[0].visibleFingerprint, advancedModels[0].visibleFingerprint, 'visibleFingerprint must differ between basic and advanced density');
  assert.notEqual(basicModels[0].structuralFingerprint, advancedModels[0].structuralFingerprint, 'structuralFingerprint must differ between basic and advanced density');
});

test('OrbitPipelineStore visibleFingerprint and structuralFingerprint change when sectionCollapsed changes', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [samplePrompt()],
  });
  const overlay = store.createOverlayState();

  const expandedModels = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: false });
  const collapsedModels = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: true });

  assert.equal(expandedModels.length, 1);
  assert.equal(collapsedModels.length, 1);
  assert.notEqual(expandedModels[0].visibleFingerprint, collapsedModels[0].visibleFingerprint, 'visibleFingerprint must differ between expanded and collapsed section');
  assert.notEqual(expandedModels[0].structuralFingerprint, collapsedModels[0].structuralFingerprint, 'structuralFingerprint must differ between expanded and collapsed section');
});

test('OrbitPipelineStore selectorInputsFingerprint caches separate entries for basic vs advanced and collapsed vs expanded', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [samplePrompt()],
  });
  const overlay = store.createOverlayState();

  const optBasic = { densityMode: 'basic', sectionCollapsed: false };
  const optAdvExpanded = { densityMode: 'advanced', sectionCollapsed: false };
  const optAdvCollapsed = { densityMode: 'advanced', sectionCollapsed: true };

  const fpBasic = store.selectorInputsFingerprint(optBasic);
  const fpAdvExp = store.selectorInputsFingerprint(optAdvExpanded);
  const fpAdvCol = store.selectorInputsFingerprint(optAdvCollapsed);

  assert.notEqual(fpBasic, fpAdvExp);
  assert.notEqual(fpAdvExp, fpAdvCol);
  assert.notEqual(fpBasic, fpAdvCol);
});

test('reconcileKeyedSection replaces node when section is re-expanded after collapse', () => {
  const dom = new JSDOM('<div id="approval"></div>');
  const rootElement = dom.window.document.getElementById('approval');
  const metrics = store.createReconcileMetrics();

  const createdNodes = [];
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.dataset.density = String(model.structuralFingerprint);
      node.dataset.mode = model.structuralFingerprint.includes('"sectionCollapsed":true') ? 'compact-basic' : 'full-advanced';
      node.innerHTML = `<span>${node.dataset.mode}</span>`;
      createdNodes.push(node);
      return node;
    },
    patchNode() {
      return false; // Force replacement on structural changes
    },
  };

  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [samplePrompt()],
  });
  const overlay = store.createOverlayState();

  // 1. Initial render: Advanced expanded
  const modelsAdvExp = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: false });
  store.reconcileKeyedSection(rootElement, modelsAdvExp, adapter, metrics);
  assert.equal(rootElement.firstElementChild.dataset.mode, 'full-advanced');
  assert.equal(metrics.inserts, 1);
  assert.equal(metrics.replacements, 0);

  // 2. Collapse section
  const modelsAdvCol = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: true });
  store.reconcileKeyedSection(rootElement, modelsAdvCol, adapter, metrics);
  assert.equal(rootElement.firstElementChild.dataset.mode, 'compact-basic');
  assert.equal(metrics.replacements, 1);

  // 3. Re-expand section — must replace with full-advanced node
  const modelsAdvReExp = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: false });
  store.reconcileKeyedSection(rootElement, modelsAdvReExp, adapter, metrics);
  assert.equal(rootElement.firstElementChild.dataset.mode, 'full-advanced');
  assert.equal(metrics.replacements, 2);
});

test('reconcileKeyedSection flips nodes when global density mode toggles between basic and advanced', () => {
  const dom = new JSDOM('<div id="approval"></div>');
  const rootElement = dom.window.document.getElementById('approval');
  const metrics = store.createReconcileMetrics();

  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.dataset.mode = model.structuralFingerprint.includes('"densityMode":"basic"') ? 'basic' : 'advanced';
      node.innerHTML = `<span>${node.dataset.mode}</span>`;
      return node;
    },
    patchNode() {
      return false;
    },
  };

  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [samplePrompt()],
  });
  const overlay = store.createOverlayState();

  // Render in Advanced
  const modelsAdv = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: false });
  store.reconcileKeyedSection(rootElement, modelsAdv, adapter, metrics);
  assert.equal(rootElement.firstElementChild.dataset.mode, 'advanced');

  // Flip to Basic
  const modelsBasic = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'basic', sectionCollapsed: false });
  store.reconcileKeyedSection(rootElement, modelsBasic, adapter, metrics);
  assert.equal(rootElement.firstElementChild.dataset.mode, 'basic');

  // Flip back to Advanced
  const modelsAdvAgain = store.selectSectionViewModels(state, overlay, 'approval', { densityMode: 'advanced', sectionCollapsed: false });
  store.reconcileKeyedSection(rootElement, modelsAdvAgain, adapter, metrics);
  assert.equal(rootElement.firstElementChild.dataset.mode, 'advanced');
});
