import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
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

function renderSections(state, overlay, dom, metrics) {
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.renderKey;
      return node;
    },
  };
  for (const section of store.PIPELINE_SECTIONS) {
    store.reconcileKeyedSection(
      dom.window.document.getElementById(section),
      store.selectSectionViewModels(state, overlay, section),
      adapter,
      metrics[section],
    );
  }
}

test('Launchpad placement is canonical across normal and unchanged full refreshes', () => {
  const dom = new JSDOM(store.PIPELINE_SECTIONS.map(section => `<div id="${section}"></div>`).join(''));
  const metrics = Object.fromEntries(store.PIPELINE_SECTIONS.map(section => [section, store.createReconcileMetrics()]));
  const items = [item(1, 'pending'), item(2, 'waiting'), item(3, 'running'), item(4, 'completed')];
  let state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items });
  const overlay = store.createOverlayState();

  renderSections(state, overlay, dom, metrics);
  assert.equal(dom.window.document.getElementById('launchpad').textContent, 'queue:1');
  assert.equal(dom.window.document.getElementById('waiting').textContent, 'queue:2');
  assert.equal(dom.window.document.getElementById('running').textContent, 'queue:3');
  assert.equal(dom.window.document.getElementById('history').textContent, 'queue:4');

  const baseline = JSON.stringify(metrics);
  state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items });
  renderSections(state, overlay, dom, metrics);
  assert.equal(JSON.stringify(metrics), baseline);
});

test('cross-section transitions move only the canonical card without a reanchor writer', () => {
  const dom = new JSDOM(store.PIPELINE_SECTIONS.map(section => `<div id="${section}"></div>`).join(''));
  const metrics = Object.fromEntries(store.PIPELINE_SECTIONS.map(section => [section, store.createReconcileMetrics()]));
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'SSE_TRANSITION',
    item: item(9, 'pending'),
  });
  const overlay = store.createOverlayState();
  renderSections(state, overlay, dom, metrics);

  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: { ...item(9, 'running'), revision: 2, liveSession: true },
  });
  renderSections(state, overlay, dom, metrics);

  assert.equal(dom.window.document.getElementById('launchpad').children.length, 0);
  assert.equal(dom.window.document.getElementById('running').textContent, 'queue:9');
  assert.doesNotMatch(source, /function _rpReanchorHistoryHeader|function _rpReanchorQueuedHeader|function _rpNormalizePipelineSections/);
  assert.match(source, /for \(const section of OrbitPipelineStore\.PIPELINE_SECTIONS\)/);
});
