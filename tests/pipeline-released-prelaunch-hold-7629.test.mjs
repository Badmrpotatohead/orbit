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

function loadRenderers(store) {
  const holdStart = pipelineSource.indexOf('function _rpGateHoldInfo(');
  const holdEnd = pipelineSource.indexOf('\n// #4565', holdStart);
  const panelStart = pipelineSource.indexOf('function _rpNeedsAttentionPanelHtml(');
  const panelEnd = pipelineSource.indexOf('\nfunction _rpUpdateNeedsAttentionHeaderBadge', panelStart);
  assert.ok(holdStart >= 0 && holdEnd > holdStart);
  assert.ok(panelStart >= 0 && panelEnd > panelStart);
  const context = vm.createContext({
    OrbitPipelineStore: store,
    esc: (value) => String(value ?? ''),
    escJsAttr: (value) => String(value ?? ''),
    rpPipelineRelativeTime: () => 'age',
    _rpPipelineSectionForItem: (item) => store.derivePresentation(item).section,
    _rpPipelineDisplayDescription: (item) => String(item.title || item.description || ''),
    _rpNeedsAttentionReason: (item) => store.gateHoldInfo(item)?.reason || String(item.needsAttentionConditionId || ''),
    _rpNeedsAttentionActionsHtml: () => '',
  });
  vm.runInContext(`
    ${pipelineSource.slice(holdStart, holdEnd)}
    ${pipelineSource.slice(panelStart, panelEnd)}
    this.api = { gateHoldAttention: _rpGateHoldAttentionHtml, needsAttentionPanel: _rpNeedsAttentionPanelHtml };
  `, context);
  return context.api;
}

function heldRow(revision = 20) {
  return {
    renderKey: 'queue:12296',
    queueRowId: 12296,
    project: 'orbit',
    promptNumber: 7628,
    title: 'held prompt',
    status: 'waiting',
    section: 'needs-attention',
    revision,
    metadata: {
      preLaunchHold: {
        reason: 'pre_pull_failed',
        message: 'working tree changed',
        files: ['src/app.js'],
      },
    },
  };
}

function releasedRow(revision = 10) {
  return {
    ...heldRow(revision),
    status: 'running',
    section: 'running',
    launchStage: 'registered_running',
    liveSession: true,
    metadata: {},
  };
}

test('Prompt #7629 released queue-updated hold clears card and pinned strip without reload', () => {
  const store = loadStore();
  const renderers = loadRenderers(store);
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [heldRow()],
  });
  const overlay = store.createOverlayState();
  const heldModels = store.selectSectionViewModels(state, overlay, 'needs-attention');
  assert.equal(heldModels.length, 1);
  assert.match(renderers.gateHoldAttention(heldModels[0].item), /data-rp-gate-hold/);
  assert.match(renderers.needsAttentionPanel([heldModels[0].item]), /data-rp-needs-attention-panel/);

  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    authoritativeForNonTerminal: true,
    items: [releasedRow()],
  });
  const releasedModels = store.selectSectionViewModels(state, overlay, 'running');
  const releasedItem = releasedModels[0]?.item;
  assert.equal(releasedModels.length, 1);
  assert.equal(store.selectSectionViewModels(state, overlay, 'needs-attention').length, 0);
  assert.doesNotMatch(renderers.gateHoldAttention(releasedItem), /data-rp-gate-hold/);
  assert.equal(renderers.needsAttentionPanel([releasedItem]), '');
});

test('Prompt #7629 a still-held queue-updated row keeps both card hold and pinned strip', () => {
  const store = loadStore();
  const renderers = loadRenderers(store);
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [heldRow()],
  });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    authoritativeForNonTerminal: true,
    items: [heldRow(21)],
  });
  const item = store.selectSectionViewModels(state, store.createOverlayState(), 'needs-attention')[0]?.item;
  assert.ok(item);
  assert.match(renderers.gateHoldAttention(item), /data-rp-gate-hold/);
  assert.match(renderers.needsAttentionPanel([item]), /data-rp-needs-attention-panel/);
});
