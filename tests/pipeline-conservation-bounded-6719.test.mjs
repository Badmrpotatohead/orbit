// #6719 — #6707 repaired the conservation self-heal but left the production
// default unable to reach it. With `pipelineBoundedDomReconciliation` on, a
// detected violation only set `_rpPipelineReconcilePending`, which is drained on
// pointer release by an ordinary pass running under the very selector window,
// frozen placement and interaction lock that stranded the card. The bounded path
// now queues a plan carrying `conservationForce`, exactly once per generation.
//
// Two adjacent defects are pinned here as well: unexpected and duplicate cards
// used to bypass the protected-gate filter that every other violation class
// passes through, and `shouldDeferRemoval` honoured the freeze/interaction lock
// even under force, so a locked unexpected card could never be removed.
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

// `bounded` selects the production-default path under test; `generationFence`
// models the A/B arms of the `conservationGenerationFence` flag.
function createHarness({ bounded = true, generationFence = true } = {}) {
  const dom = new JSDOM(`<main id="rp-pipeline-content">${store.PIPELINE_SECTIONS
    .map((section) => `<section id="rp-${section}-reducer-root"></section>`)
    .join('')}</main>`);
  const errors = [];
  const harnessConsole = { ...console, error: (...args) => errors.push(args) };
  const build = new Function(
    'OrbitPipelineStore', 'document', 'window', 'CustomEvent', 'CSS', 'console', 'errors',
    'boundedFlag', 'generationFenceFlag',
    `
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
    let _rpPipelineLastConservationForcedGeneration = null;
    let _rpLastSseFreezeGateEvidence = null;
    const OrbitRendererPerformanceRecovery = {
      flag: (name) => (name === 'conservationGenerationFence' ? generationFenceFlag : true),
      metrics: { increment() {} },
      tasks: { begin: () => null, end() {} },
    };
    const _rpPipelineInteractionRenderHold = { snapshot: () => ({ active: false }) };
    // The bounded reconciler itself is a scheduled, authority-owned pass with
    // its own suites. What is under test here is whether the conservation check
    // reaches it at all and with which options, so the queue is a recorder.
    const boundedCalls = [];
    function _rpPipelineQueueBoundedReconcile(options) { boundedCalls.push(options); return _rpPipelineReconcileMetrics; }
    function _rpPipelinePerfFlag(name) { return name === 'pipelineBoundedDomReconciliation' ? boundedFlag : false; }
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
    function _rpPipelineCardInteractionLocked() { return _rpPipelineInteractionLocked; }
    function _rpViewportTransactionMarkMutation() {}
    function _rpObservePipelineCards() {}
    function _rpRenderLiveCounts() {}
    function _rpUnobservePipelineTree() {}
    ${productionFunctions}
    return {
      // Seeding always uses the legacy in-place reconcile so the DOM is real and
      // synchronous, and never spends the generation's one forced repair.
      replace(items) {
        _rpPipelineStoreState = OrbitPipelineStore.reducePipeline(
          _rpPipelineStoreState,
          { type: 'POLL_SNAPSHOT', items },
        );
        _rpPipelineData = _rpPipelineStoreState.order.map((key) => _rpPipelineStoreState.itemsByKey[key]);
        _rpPipelineReconcileMigratedSections({
          reason: 'test-tick',
          boundedLegacyFallback: true,
          skipConservationCheck: true,
        });
        return _rpPipelineCheckConservation({ heal: false, reason: 'test-assert' });
      },
      collect: () => _rpPipelineCollectConservationState(),
      check: (options) => _rpPipelineCheckConservation(options),
      lock(value) { _rpPipelineInteractionLocked = value === true; },
      freeze(value) { _rpFreezeSticky = value === true; },
      bumpRevision() { _rpPipelineStoreState = { ..._rpPipelineStoreState, revision: (Number(_rpPipelineStoreState.revision) || 0) + 1 }; },
      dropRoot(section) { document.getElementById('rp-' + section + '-reducer-root')?.remove(); },
      // A card the store does not hold: the unexpected class.
      injectCard(section, renderKey) {
        const cards = document.querySelector('#rp-' + section + '-reducer-root [data-rp-reducer-cards]');
        const node = document.createElement('article');
        node.dataset.renderKey = renderKey;
        node.dataset.rpReducerOwned = section;
        cards.appendChild(node);
        return node;
      },
      cardCount(renderKey) { return document.querySelectorAll('[data-render-key="' + renderKey + '"]').length; },
      sectionOf(renderKey) {
        const card = document.querySelector('[data-render-key="' + renderKey + '"]');
        return card ? String(card.parentElement?.dataset?.rpReducerCards || '') : null;
      },
      boundedCalls: () => boundedCalls,
      pending: () => _rpPipelineReconcilePending,
      events: () => window.__rpPipelineConservationEvents || [],
      errors,
    };
  `,
  );
  return build(
    store, dom.window.document, dom.window, dom.window.CustomEvent, { escape: String },
    harnessConsole, errors, bounded, generationFence,
  );
}

// The queue is deferred by a microtask so it cannot coalesce into the bounded
// plan being finalized; draining the microtask queue is what a real frame does.
const drain = () => new Promise((resolve) => { setTimeout(resolve, 0); });

test('#6719 a bounded-path violation queues exactly one conservation-forced reconcile', async () => {
  const harness = createHarness({ bounded: true });
  const seeded = harness.replace([item(6719, 'running', { liveSession: true })]);
  assert.equal(seeded.ok, true, 'baseline mount conserves the card');

  harness.dropRoot('running');
  assert.equal(harness.collect().ok, false, 'the torn-off lane is a conservation violation');

  const result = harness.check({ reason: 'bounded-section-root-loss' });
  await drain();

  assert.equal(result.conservationForced, true, 'the bounded path must force the repair, not only flag it pending');
  const calls = harness.boundedCalls();
  assert.equal(calls.length, 1, 'exactly one forced reconcile is queued');
  assert.equal(calls[0].conservationForce, true, 'the force flag must reach the five sites that honour it');
  assert.equal(calls[0].force, true);
  assert.equal(calls[0].skipConservationCheck, true, 'the repair pass must not re-enter the check it was queued from');
  assert.equal(calls[0].reason, 'conservation-self-heal');
  assert.ok(calls[0].sections.includes('running'), 'the violated lane is in the bounded plan');

  // A bounded record is `healed:false` by construction — the repair is queued,
  // not applied in this pass — so the receipt has to say it was forced.
  const [prefix, detail] = harness.errors.at(-1);
  assert.equal(prefix, '[pipeline-conservation]');
  assert.match(detail, /healed=false forced=true/);
});

test('#6719 a second violation in the same generation does not re-force', async () => {
  const harness = createHarness({ bounded: true });
  harness.replace([item(6715, 'running', { liveSession: true })]);
  harness.dropRoot('running');

  harness.check({ reason: 'first' });
  await drain();
  assert.equal(harness.boundedCalls().length, 1);

  const second = harness.check({ reason: 'second' });
  await drain();
  assert.equal(harness.boundedCalls().length, 1, 'one conservation-forced repair per generation, never a loop');
  assert.notEqual(second.conservationForced, true, 'the second attempt must fall back to the pending drain');
  assert.equal(harness.pending(), true, 'the unforced attempt still asks for an ordinary drain');
});

test('#6719 the control arm with the generation fence disabled still cannot loop', async () => {
  // The A/B control arm turns `conservationGenerationFence` off, so the repair
  // fence cannot be the thing that stops a forced repair from re-forcing.
  const harness = createHarness({ bounded: true, generationFence: false });
  harness.replace([item(6716, 'running', { liveSession: true })]);
  harness.dropRoot('running');

  for (let attempt = 0; attempt < 5; attempt += 1) {
    harness.check({ reason: `control-arm-${attempt}` });
    await drain();
  }
  assert.equal(harness.boundedCalls().length, 1, 'five detections in one generation still force exactly one repair');

  // A new store generation is a new repair budget: the violation is allowed one
  // more forced attempt once the store has actually moved.
  harness.bumpRevision();
  harness.check({ reason: 'control-arm-next-generation' });
  await drain();
  assert.equal(harness.boundedCalls().length, 2, 'the next generation gets its own single attempt');
});

test('#6719 an unexpected card under a protected gate does not force a repair', async () => {
  const harness = createHarness({ bounded: true });
  harness.replace([item(6717, 'running', { liveSession: true })]);
  harness.injectCard('running', 'queue:ghost-6717');

  const gated = harness.collect();
  assert.deepEqual(gated.unexpected.map((entry) => entry.renderKey), ['queue:ghost-6717']);

  // Sticky freeze is a protected gate. Missing and misplaced cards have always
  // respected it; unexpected and duplicate cards used to tear through it.
  harness.freeze(true);
  const held = harness.check({ reason: 'unexpected-under-freeze' });
  await drain();
  assert.deepEqual(
    held.unexpected.map((entry) => entry.activeGates),
    [['sticky-freeze']],
    'the unexpected entry carries the view-wide gates',
  );
  assert.equal(held.actionable, false, 'a gate-protected unexpected card is not actionable');
  assert.equal(held.deferred, true);
  assert.equal(harness.boundedCalls().length, 0, 'no forced repair runs against a protected gate');

  // Release the gate and the same violation becomes actionable again.
  harness.freeze(false);
  harness.check({ reason: 'unexpected-released' });
  await drain();
  assert.equal(harness.boundedCalls().length, 1, 'the ungated violation forces its one repair');
});

test('#6719 a locked unexpected card is removed under conservation force', () => {
  // The legacy path is used here because the removal itself has to be observed
  // in the DOM; the bounded path defers the same options to a scheduled plan.
  const harness = createHarness({ bounded: false });
  harness.replace([item(6718, 'running', { liveSession: true })]);
  harness.injectCard('running', 'queue:ghost-6718');

  const stranded = harness.collect();
  assert.equal(stranded.ok, false);
  assert.deepEqual(stranded.unexpected.map((entry) => entry.renderKey), ['queue:ghost-6718']);

  // The operator's pointer is on the stranded card. For an ordinary pass the
  // per-node lock rightly defers its removal; the conservation repair is the
  // one pass that exists to clear a card the store does not hold, and honouring
  // the lock there kept it mounted for as long as the operator held it.
  harness.lock(true);
  const healed = harness.check({ reason: 'unexpected-under-interaction-lock' });
  assert.equal(harness.cardCount('queue:ghost-6718'), 0, 'the forced repair must remove the stranded card');
  assert.equal(harness.cardCount('queue:6718'), 1, 'the conserved card is untouched');
  assert.equal(healed.ok, true, 'the repair reports an honest heal');
});
