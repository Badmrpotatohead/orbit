// #6707 — the conservation self-heal is the one reconcile allowed to ignore the
// selector window, the freeze placement, the deferred movement and the
// interaction lock. `_rpPipelineModelsForReconcile`, `_rpPipelineReconcileSectionDom`
// and `_rpPipelineScheduleReconcile` all read `options.conservationForce` to grant
// that, but no caller ever set it, so the repair ran with the same restrictions
// as an ordinary pass and could not restore the very states it exists for.
//
// Both cases below are user-visible: the card is in the canonical store, the
// operator sees a lane that is missing it, and the generation fence blocks any
// retry until the store revision moves again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

require(path.join(root, 'src/modules/pipeline-item-contract.js'));
require(path.join(root, 'src/modules/pipeline-store.js'));
const store = globalThis.OrbitPipelineStore;

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `production function ${name} must exist`);
  const open = pipelineSource.indexOf('{', pipelineSource.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  let quote = null;
  let escaped = false;
  while (cursor < pipelineSource.length && depth > 0) {
    const character = pipelineSource[cursor++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') { quote = character; continue; }
    if (character === '{') depth += 1;
    if (character === '}') depth -= 1;
  }
  assert.equal(depth, 0, `${name} must have a complete body`);
  return pipelineSource.slice(match.index, cursor);
}

const productionFunctions = [
  '_rpPipelineReducerSectionForItem',
  '_rpPipelineAtomicReconcileOrder',
  '_rpPipelineSelectedModels',
  '_rpPipelineCaptureFrozenPositions',
  '_rpPipelineModelsForReconcile',
  '_rpPipelineModelsForPlanning',
  '_rpPipelineConservationActiveGates',
  '_rpPipelineCollectConservationState',
  '_rpPipelineConservationSummary',
  '_rpPipelineRecordConservationHeal',
  '_rpPipelineCheckConservation',
  '_rpPipelineReconcileSectionDom',
  '_rpPipelineReconcileMigratedSections',
].map(extractFunction).join('\n');

function item(queueRowId, status, extra = {}) {
  return {
    id: `orbit-${queueRowId}`,
    queueRowId,
    project: 'orbit',
    projectName: 'Orbit',
    promptNumber: queueRowId,
    description: `Prompt ${queueRowId}`,
    status,
    revision: Number(extra.revision || 1),
    ...extra,
  };
}

function createHarness() {
  const dom = new JSDOM(`<main id="rp-pipeline-content">${store.PIPELINE_SECTIONS
    .map((section) => `<section id="rp-${section}-reducer-root"></section>`)
    .join('')}</main>`);
  const errors = [];
  const harnessConsole = { ...console, error: (...args) => errors.push(args) };
  const build = new Function('OrbitPipelineStore', 'document', 'window', 'CustomEvent', 'CSS', 'console', 'errors', `
    let _rpPipelineStoreState = OrbitPipelineStore.createPipelineState();
    let _rpPipelineOverlayState = OrbitPipelineStore.createOverlayState();
    let _rpPipelineData = [];
    let _rpPipelineSelectorOptionsBySection = Object.fromEntries(
      OrbitPipelineStore.PIPELINE_SECTIONS.map((section) => [section, {}]),
    );
    let _rpFrozenPipelineSectionByRenderKey = new Map();
    let _rpFreezeSticky = false;
    let _rpPipelineReconcilePending = false;
    let _rpPipelineReconcileFrame = null;
    let _rpPipelineReconcileScheduledOptions = {};
    let _rpPipelineReconcileScheduledGeneration = null;
    let _rpPipelineLastCommittedGeneration = null;
    let _rpPipelineInteractionLocked = false;
    const _rpPipelinePendingLaneMovements = new Map();
    const _rpPipelineReconcileMetrics = Object.fromEntries(
      OrbitPipelineStore.PIPELINE_SECTIONS.map((section) => [section, OrbitPipelineStore.createReconcileMetrics()]),
    );
    const _rpApproveOptimisticPending = new Set();
    const _RP_PERSISTENT_SECTIONS = new Set(['approval']);
    const _RP_PIPELINE_CONSERVATION_EVENT_LIMIT = 50;
    let _rpPipelineConservationHealing = false;
    let _rpPipelineLastConservationRepairRevision = null;
    let _rpLastSseFreezeGateEvidence = null;
    const OrbitRendererPerformanceRecovery = {
      flag: () => true,
      metrics: { increment() {} },
      tasks: { begin: () => null, end() {} },
    };
    const _rpPipelineInteractionRenderHold = { snapshot: () => ({ active: false }) };
    function _rpPipelinePerfFlag() { return false; }
    function _rpPipelinePerfIncrement() {}
    const _rpHistoryVirtualizer = null;
    function _rpPipelineHistoryModelsAreCurrent() { return false; }
    function _rpPipelineRememberHistoryModels(models) { return models; }
    function _rpFreezeIsActive() { return _rpFreezeSticky; }
    function _rpShouldFreezeLayout() { return false; }
    function _rpGuardFieldsForItem() { return null; }
    function _rpPipelineAtomicDestinationSections() { return []; }
    function _rpPipelineSectionIsCollapsed() { return false; }
    function _rpPipelineSectionHeaderHtml(section, models, fingerprint) {
      return '<div data-rp-reducer-header="' + section + '" data-reducer-fingerprint="' + fingerprint + '"></div>';
    }
    function _rpPipelineReducerCardNode(section, model) {
      const node = document.createElement('article');
      node.dataset.renderKey = model.renderKey;
      node.dataset.rpReducerOwned = section;
      node.dataset.status = model.item.status;
      node.textContent = model.item.status;
      return node;
    }
    function _rpPipelinePatchReducerCard(node, model) {
      node.dataset.status = model.item.status;
      node.textContent = model.item.status;
      return true;
    }
    // The operator's pointer/focus lock. Production reads the live DOM; the
    // harness pins it so the repair path can be exercised deterministically.
    function _rpPipelineCardInteractionLocked() { return _rpPipelineInteractionLocked; }
    function _rpViewportTransactionMarkMutation() {}
    function _rpObservePipelineCards() {}
    function _rpRenderLiveCounts() {}
    function _rpUnobservePipelineTree() {}
    ${productionFunctions}
    return {
      replace(items) {
        _rpPipelineStoreState = OrbitPipelineStore.reducePipeline(
          _rpPipelineStoreState,
          { type: 'POLL_SNAPSHOT', items },
        );
        _rpPipelineData = _rpPipelineStoreState.order.map((key) => _rpPipelineStoreState.itemsByKey[key]);
        _rpPipelineReconcileMigratedSections({ reason: 'test-tick' });
        return _rpPipelineCheckConservation({ heal: false, reason: 'test-assert' });
      },
      collect: () => _rpPipelineCollectConservationState(),
      check: (options) => _rpPipelineCheckConservation(options),
      lock(value) { _rpPipelineInteractionLocked = value === true; },
      dropRoot(section) { document.getElementById('rp-' + section + '-reducer-root')?.remove(); },
      move(renderKey, section) {
        const card = document.querySelector('[data-render-key="' + renderKey + '"]');
        document.querySelector('#rp-' + section + '-reducer-root [data-rp-reducer-cards]')?.appendChild(card);
      },
      sectionOf(renderKey) {
        const card = document.querySelector('[data-render-key="' + renderKey + '"]');
        return card ? String(card.parentElement?.dataset?.rpReducerCards || '') : null;
      },
      events: () => window.__rpPipelineConservationEvents || [],
      errors,
    };
  `);
  return build(store, dom.window.document, dom.window, dom.window.CustomEvent, { escape: String }, harnessConsole, errors);
}

test('#6707 conservation repair recreates a section root that was torn off the tree', () => {
  const harness = createHarness();
  const seeded = harness.replace([item(6707, 'running', { liveSession: true })]);
  assert.equal(seeded.ok, true, 'baseline mount conserves the card');
  assert.equal(harness.sectionOf('queue:6707'), 'running');

  // An outer render (or any owner replacement) can leave the reducer root for a
  // single lane detached while the other lanes stay mounted. The store still
  // holds the row, so every card that lane owned is simply gone from the view.
  harness.dropRoot('running');
  const before = harness.collect();
  assert.equal(before.ok, false, 'the torn-off lane is detected as a conservation violation');
  assert.deepEqual(before.missing.map((entry) => entry.renderKey), ['queue:6707']);

  const healed = harness.check({ reason: 'section-root-loss' });
  assert.equal(healed.ok, true, 'the repair must rebuild the missing lane root and remount the card');
  assert.equal(harness.sectionOf('queue:6707'), 'running');
});

test('#6707 conservation repair relocates a misplaced card the operator is touching', () => {
  const harness = createHarness();
  harness.replace([item(6708, 'running', { liveSession: true })]);
  harness.move('queue:6708', 'approval');
  harness.lock(true);

  const before = harness.collect();
  assert.equal(before.ok, false);
  assert.deepEqual(before.misplaced.map(({ renderKey, section, actualSection }) => ({ renderKey, section, actualSection })), [
    { renderKey: 'queue:6708', section: 'running', actualSection: 'approval' },
  ]);

  // The interaction lock holds motion for an ordinary pass. A conservation
  // repair is not an ordinary pass: leaving the card in Launchpad while the
  // store says Running is exactly the stranded placement the invariant exists
  // to end, and the generation fence blocks a second attempt at this revision.
  const healed = harness.check({ reason: 'misplaced-under-interaction-lock' });
  assert.equal(healed.ok, true, 'the repair must relocate the card despite the interaction lock');
  assert.equal(harness.sectionOf('queue:6708'), 'running');
});

test('#6707 the self-heal console record is readable text, not [object Object]', () => {
  const harness = createHarness();
  harness.replace([item(6709, 'running', { liveSession: true })]);
  harness.move('queue:6709', 'approval');
  harness.check({ reason: 'diagnostic-readability' });

  assert.equal(harness.errors.length, 1, 'one repair emits exactly one console record');
  const [prefix, detail] = harness.errors[0];
  assert.equal(prefix, '[pipeline-conservation]');
  assert.equal(typeof detail, 'string', 'the diagnostic must survive a string-only console transport');
  assert.match(detail, /reason=diagnostic-readability/);
  assert.match(detail, /healed=true/);
  assert.match(detail, /misplaced=1/);
  assert.match(detail, /queue:6709/);
  assert.doesNotMatch(detail, /\[object Object\]/);
});

test('#6707 every conservationForce consumer has a producer', () => {
  const consumers = pipelineSource.match(/options\.conservationForce === true/g) || [];
  assert.ok(consumers.length >= 4, 'the forced-repair contract still has consumers');
  const producers = pipelineSource.match(/conservationForce:\s*true/g) || [];
  assert.ok(producers.length >= 1, 'a dead conservationForce contract cannot repair anything');
});
