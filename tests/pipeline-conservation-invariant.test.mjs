// #6415 — a non-History pipeline card may leave one lane only by being
// accounted for in another lane in the same render pass.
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
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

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
  // #6707 — the production section writer derives its models through
  // _rpPipelineModelsForPlanning. Extracting the writer without it left every
  // case in this file throwing ReferenceError instead of asserting the
  // invariant, so the suite reported red for a linkage gap rather than for the
  // behaviour it pins.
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
    project: queueRowId % 3 === 0 ? 'other' : 'orbit',
    projectName: queueRowId % 3 === 0 ? 'Other' : 'Orbit',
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
    function _rpFreezeIsActive() { return _rpFreezeSticky; }
    function _rpShouldFreezeLayout() { return false; }
    function _rpGuardFieldsForItem() { return null; }
    // #6707 — History virtualization and the perf-flag surface are out of scope
    // for the conservation invariant (History is excluded from it), so the
    // harness pins them off and keeps the legacy non-bounded writer path.
    function _rpPipelinePerfFlag() { return false; }
    function _rpPipelinePerfIncrement() {}
    const _rpHistoryVirtualizer = null;
    function _rpPipelineHistoryModelsAreCurrent() { return false; }
    function _rpPipelineRememberHistoryModels(models) { return models; }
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
    function _rpPipelineCardInteractionLocked() { return false; }
    function _rpViewportTransactionMarkMutation() {}
    function _rpObservePipelineCards() {}
    function _rpRenderLiveCounts() {}
    function _rpUnobservePipelineTree() {}
    ${productionFunctions}
    return {
      replace(items, { freeze = false, filter = 'all' } = {}) {
        _rpPipelineStoreState = OrbitPipelineStore.reducePipeline(
          _rpPipelineStoreState,
          { type: 'POLL_SNAPSHOT', items },
        );
        _rpPipelineData = _rpPipelineStoreState.order.map((key) => _rpPipelineStoreState.itemsByKey[key]);
        const partition = OrbitPipelineStore.partitionPipelineView(_rpPipelineData, {
          feedFilter: filter,
          isActionableFailure: (candidate) => candidate.status === 'failed',
          projectMatches: (candidate) => candidate.project === 'orbit',
          searchMatches: (candidate) => String(candidate.description || '').includes('Prompt'),
        });
        _rpPipelineSelectorOptionsBySection = Object.fromEntries(
          OrbitPipelineStore.PIPELINE_SECTIONS.map((section) => [section, filter === 'all'
            ? {}
            : { allowedKeys: new Set(partition.items.map((candidate) => candidate.renderKey)) }]),
        );
        if (freeze && !_rpFreezeSticky) {
          _rpFreezeSticky = true;
          _rpPipelineCaptureFrozenPositions();
        } else if (!freeze) {
          _rpFreezeSticky = false;
          _rpFrozenPipelineSectionByRenderKey.clear();
        }
        _rpPipelineReconcileMigratedSections({ reason: 'test-tick' });
        return _rpPipelineCheckConservation({ heal: false, reason: 'test-assert' });
      },
      collect: () => _rpPipelineCollectConservationState(),
      check: (options) => _rpPipelineCheckConservation(options),
      drop(renderKey) {
        document.querySelector('[data-render-key="' + renderKey + '"]')?.remove();
      },
      move(renderKey, section) {
        const card = document.querySelector('[data-render-key="' + renderKey + '"]');
        document.querySelector('#rp-' + section + '-reducer-root [data-rp-reducer-cards]')?.appendChild(card);
      },
      allCardKeys: () => [...document.querySelectorAll('[data-rp-reducer-cards] > [data-render-key]')]
        .map((node) => node.dataset.renderKey),
      events: () => window.__rpPipelineConservationEvents || [],
      approveGuard(queueRowId) { _rpApproveOptimisticPending.add(String(queueRowId)); },
      errors,
    };
  `);
  return build(store, dom.window.document, dom.window, dom.window.CustomEvent, { escape: String }, harnessConsole, errors);
}

function assertConserved(harness, label) {
  const result = harness.collect();
  assert.equal(result.ok, true, `${label}: expected and actual render-key sets must match`);
  assert.deepEqual(result.missing, [], `${label}: no card may be missing`);
  assert.deepEqual(result.misplaced, [], `${label}: every card must occupy its derived section`);
  assert.deepEqual(result.duplicates, [], `${label}: no card may occupy two section roots`);
}

for (const count of [1, 4, 26]) {
  test(`#6415 real reconcile path conserves N=${count} through every status tick`, () => {
    const harness = createHarness();
    const statuses = [
      'pending_review',
      'pending_approval',
      'pending',
      'launching',
      'running',
      'finalizing',
      'completed',
    ];
    statuses.forEach((status, revision) => {
      const rows = Array.from({ length: count }, (_, index) => item(index + 1, status, {
        revision: revision + 1,
        liveSession: status === 'running',
        completedAt: status === 'completed' ? '2026-08-15T12:00:00.000Z' : null,
      }));
      const result = harness.replace(rows);
      assert.equal(result.ok, true, `N=${count} ${status}: runtime check must pass after the tick`);
      assertConserved(harness, `N=${count} ${status}`);
    });
  });
}

test('#6415 filtered views account for each rendered row without reviving excluded rows', () => {
  const harness = createHarness();
  const statuses = ['pending_review', 'pending', 'launching', 'running', 'finalizing', 'needs_input', 'completed'];
  const rows = Array.from({ length: 30 }, (_, index) => item(index + 1, statuses[index % statuses.length], {
    liveSession: statuses[index % statuses.length] === 'running',
    completedAt: statuses[index % statuses.length] === 'completed' ? '2026-08-15T12:00:00.000Z' : null,
  }));
  const result = harness.replace(rows, { filter: 'errors' });
  assert.equal(result.ok, true);
  assert.equal(harness.allCardKeys().length, 0, 'errors filter excludes this non-failed fixture set');
  assert.equal(new Set(harness.allCardKeys()).size, 0, 'excluded rows do not render at reduced opacity');
  assertConserved(harness, 'N=30 filtered mix');
});

test('#6415 injected suppression self-heals within the same frame without refresh', () => {
  const harness = createHarness();
  harness.replace([item(6415, 'running', { liveSession: true })]);
  harness.drop('queue:6415');
  assert.equal(harness.collect().ok, false, 'the injected dropped card is detected');

  const healed = harness.check({ reason: 'artificial-suppression' });
  assert.equal(healed.ok, true, 'the unconditional reconcile restores the card synchronously');
  assert.equal(harness.allCardKeys().filter((key) => key === 'queue:6415').length, 1);
  assert.equal(harness.events().length, 1);
  assert.equal(harness.events()[0].healed, true);
  assert.deepEqual(harness.events()[0].missing.map((entry) => ({
    renderKey: entry.renderKey,
    project: entry.project,
    promptNumber: entry.promptNumber,
    section: entry.section,
  })), [{ renderKey: 'queue:6415', project: 'orbit', promptNumber: 6415, section: 'running' }]);
  assert.equal(harness.errors.length, 1, 'self-heal emits one structured console error');
  harness.drop('queue:6415');
  const repeated = harness.check({ reason: 'same-generation-repeat' });
  assert.equal(repeated.ok, false, 'the generation fence reports the still-broken state without a recursive repair');
  assert.equal(harness.events().length, 1, 'one store generation emits at most one repair event');
});

test('#NNN gate-held placement is deferred without a self-heal event', () => {
  const harness = createHarness();
  harness.replace([item(6420, 'running', { liveSession: true })]);
  harness.approveGuard(6420);
  harness.move('queue:6420', 'approval');
  const deferred = harness.check({ reason: 'optimistic-placement-hold' });
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.actionable, false);
  assert.equal(harness.events().length, 0);
});

test('#6415 wrong-section placement is a mismatch and self-heals in the same pass', () => {
  const harness = createHarness();
  harness.replace([item(6415, 'running', { liveSession: true })]);
  harness.move('queue:6415', 'approval');
  const before = harness.collect();
  assert.equal(before.ok, false);
  assert.deepEqual(before.misplaced.map(({ renderKey, section, actualSection }) => ({ renderKey, section, actualSection })), [
    { renderKey: 'queue:6415', section: 'running', actualSection: 'approval' },
  ]);

  const healed = harness.check({ reason: 'artificial-misplacement' });
  assert.equal(healed.ok, true);
  assert.equal(harness.collect().actualByKey.get('queue:6415')[0].section, 'running');
  assert.equal(harness.events()[0].items[0].failure, 'misplaced');
});

test('#6415 suppression and window source tripwires stay information-preserving', () => {
  const sseGate = extractFunction('_rpSseShouldFreezeMutations');
  assert.match(sseGate, /_rpLastSseFreezeGateEvidence/);
  assert.match(sseGate, /return false;/, 'the 28 legacy callers cannot suppress drawing');
  assert.match(pipelineSource, /function _rpApproveOptimisticPendingAdd[\s\S]*?setTimeout/);
  assert.match(pipelineSource, /approve-optimistic-expiry/);
  assert.doesNotMatch(pipelineSource, /visibleItems\.slice\(0,/);
  assert.match(pipelineSource, /const renderedItems = _rpMainFeedItems;/);
  assert.match(dashboardSource, /requiresAdmission/);
});
