// #7643 — a feed-filter switch (All/Active/Errors) reuses already-mounted
// cards keyed by renderKey and only toggles visibility, instead of unmounting
// everything the new tab excludes and recreating everything it re-admits.
//
// This exercises the real _rpPipelineTryFastFeedFilterSwitch (and its real
// helpers _rpPipelineGroupRenderKeysBySection, _rpPipelineUpdateSectionHeader,
// _rpPipelineRenderCancelledPane, _rpPipelineReducerSectionForItem,
// _rpPipelineLiveItems) extracted from src/modules/pipeline.js, plus the real
// OrbitPipelineStore / OrbitPipelineItemContract / OrbitPipelineNodeIndex /
// viewport-transaction modules. Card creation, header markup, and a handful of
// operator-state globals are stubbed — those are exercised by their own tests
// elsewhere; this file is about the mount/hide/reuse contract itself.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const nodeIndexSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-node-index.js'), 'utf8');
const transactionSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-viewport-transaction.js'), 'utf8');

// A quote/comment-aware brace counter — the naive index-of-'{' extractor used
// by some older tests in this suite breaks on an apostrophe inside a `//`
// comment (see the _rpPlayPipelineFlip fix in this same prompt). This one
// tracks string/template-literal state so it cannot be fooled the same way.
function extractFunction(source, name) {
  const match = new RegExp(`(?:^|\\n)(\\s*)((?:async\\s+)?function\\s+${name}\\s*\\()`).exec(source);
  assert.ok(match, `${name} must exist`);
  const start = match.index + (match[0].startsWith('\n') ? 1 : 0) + match[1].length;
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  assert.equal(depth, 0, `${name} must have balanced braces`);
  return source.slice(match.index, index);
}

const REAL_FUNCTIONS = [
  '_rpPipelineReducerOwnsItem',
  '_rpPipelineReducerSectionForItem',
  '_rpPipelineItemEligibleForWindow',
  '_rpPipelineGroupRenderKeysBySection',
  '_rpPipelineLiveItems',
  '_rpPipelineUpdateSectionHeader',
  '_rpPipelineRenderCancelledPane',
  '_rpPipelineTryFastFeedFilterSwitch',
  '_rpCreatePipelineInteractionRenderHold',
  '_rpPipelinePointerHoldBlocksMotion',
  '_rpPipelineBeginUserRefreshMotion',
  '_rpPipelineEndUserRefreshMotionWhenIdle',
].map((name) => extractFunction(pipelineSource, name)).join('\n\n');

function createHarness({ density = 'basic', patterns = false, loadMore = false } = {}) {
  const dom = new JSDOM(`<!doctype html><body>
    <div id="rp-pipeline-content">
      ${patterns ? '<div id="rp-patterns-lane"><div>Patterns we noticed</div></div>' : ''}
      <div id="rp-needs-attention-reducer-root" data-rp-reducer-owned="needs-attention"><div data-rp-reducer-cards="needs-attention"></div></div>
      <div id="rp-approval-reducer-root" data-rp-reducer-owned="approval"><div data-rp-reducer-cards="approval"></div></div>
      <div id="rp-launchpad-reducer-root" data-rp-reducer-owned="launchpad"><div data-rp-reducer-cards="launchpad"></div></div>
      <div id="rp-waiting-reducer-root" data-rp-reducer-owned="waiting"><div data-rp-reducer-cards="waiting"></div></div>
      <div id="rp-running-reducer-root" data-rp-reducer-owned="running"><div data-rp-reducer-cards="running"></div></div>
      <div id="rp-verifying-reducer-root" data-rp-reducer-owned="verifying"><div data-rp-reducer-cards="verifying"></div></div>
      <div id="rp-history-reducer-root" data-rp-reducer-owned="history" data-rp-history-owned="1"><div data-rp-reducer-cards="history"></div></div>
    </div>
    ${loadMore ? '<button id="rp-pipeline-load-more">Show 25 more</button>' : ''}
    <div id="rp-pipeline-list"></div>
    <button id="rp-filter-all"></button>
    <button id="rp-filter-active"></button>
    <button id="rp-filter-attention"></button>
  </body>`, { runScripts: 'outside-only', url: 'https://orbit.test/' });
  const { window } = dom;

  window.eval(contractSource);
  window.eval(storeSource);
  window.eval(nodeIndexSource);
  window._rpFindPipelineScrollContainer = () => null;
  window._rpCapturePipelineViewport = () => null;
  window._rpRestorePipelineViewport = () => {};
  window.eval(transactionSource);

  window.eval(`
    var PIPELINE_DOM_WINDOW = 25;
    var _rpPipelineWindowSize = PIPELINE_DOM_WINDOW;
    var _rpDensityMode = '${density}';
    var _rpNodeFilter = 'all';
    var _rpPipelineProjectFilter = 'all';
    var _localNodeName = 'local-node';
    var _gate1EditMode = new Set();
    var _rpIsScrolling = false;
    var _rpFeedFilter = 'all';
    var _rpPipelineReconcilePending = false;
    var _rpPipelineReconcileFrame = null;
    var _rpPipelineReconcileAuthority = null;
    var _rpPipelineUserRefreshMotionActive = false;
    var _rpPipelineUserRefreshMotionToken = 0;
    function _rpPipelineMonotonicNow() { return performance.now(); }
    function _rpPatternsLaneHtml() { return '<div id="rp-patterns-lane">Patterns we noticed</div>'; }
    function _rpFreezeExit() {}
    function _rpSyncFooterActiveStates() {}
    function rpPipelineRender() { throw new Error('fast path unexpectedly fell back to a full render'); }
    var _RP_PERSISTENT_SECTIONS = new Set(['approval']);
    var _rpPipelineNodeIndex = OrbitPipelineNodeIndex.createPipelineNodeIndex();
    var _rpPipelineSelectorOptionsBySection = Object.fromEntries(
      OrbitPipelineStore.PIPELINE_SECTIONS.map((section) => [section, { allowedKeys: new Set() }]),
    );
    var _rpLastFullRenderDataRef = null;
    var _rpLastFullRenderFilterContext = null;
    var _rpPipelineData = [];
    var _rpPipelineStoreState = OrbitPipelineStore.createPipelineState();
    var _rpPipelineOverlayState = OrbitPipelineStore.createOverlayState();
    // selectSectionViewModels reads the canonical reducer state, not
    // _rpPipelineData directly (that projection is a separate concern in the
    // real app). Mirror it here so a test only has to set _rpPipelineData.
    function __setStoreItems(items) {
      const itemsByKey = {};
      const order = [];
      for (const raw of items) {
        const item = OrbitPipelineStore.normalizeItem(raw);
        itemsByKey[item.renderKey] = item;
        order.push(item.renderKey);
      }
      _rpPipelineStoreState = { itemsByKey, order, revision: (_rpPipelineStoreState.revision || 0) + 1 };
    }
    // jsdom's window.eval runs in the window's own realm, with its own Set
    // constructor — a Set built in the outer test-file realm and assigned in
    // would fail "instanceof Set" checks made from in here. Build allowedKeys
    // Sets on this side of that boundary.
    function __setAllowedKeys(section, keys) {
      _rpPipelineSelectorOptionsBySection[section] = {
        ..._rpPipelineSelectorOptionsBySection[section],
        allowedKeys: new Set(keys),
      };
    }

    function _rpPipelinePerfFlag() { return true; }
    function _rpIsCardInteractionLocked() { return false; }
    function _rpIsActionableFailure(item) { return item.status === 'failed'; }
    function _rpIsGhostPatternItem() { return false; }
    function _rpIsCancelledFeedItem() { return false; }
    function _rpIsRetriedItem() { return false; }
    function _rpPipelineProjectMatches() { return true; }
    function _rpPipelineSectionIsCollapsed() { return false; }
    function _rpPipelineTraceEvent() {}
    function _rpObservePipelineCards() {}
    function _rpPipelineReconcileSectionDom() { return null; }
    function _rpPipelineSectionHeaderHtml(section, models, fingerprint) {
      return '<div class="rp-section-divider" data-rp-reducer-header="' + section
        + '" data-reducer-fingerprint="' + fingerprint + '" data-count="' + models.length + '"></div>';
    }
    var __createdCardCount = 0;
    function _rpPipelineReducerCardNode(section, model) {
      __createdCardCount++;
      const node = document.createElement('article');
      node.className = 'rp-pipeline-card';
      node.dataset.renderKey = String(model.renderKey);
      node.dataset.rpReducerOwned = section;
      return node;
    }
    function _rpPipelineRegisterMountedNode(node, model, section) {
      _rpPipelineNodeIndex.register(String(model.renderKey), node, section);
    }

    ${REAL_FUNCTIONS}
    var _rpPipelineInteractionRenderHold = _rpCreatePipelineInteractionRenderHold({
      leaveReleaseMs: 3_000,
      motionOverride: () => _rpPipelineUserRefreshMotionActive,
      onRelease: () => {},
    });
  `);
  window._rpPipelineInteractionRenderHold.bind(window.document.getElementById('rp-pipeline-list'));
  window.eval(extractFunction(dashboardSource, 'rpSetFeedFilter'));

  return { window };
}

function visibleKeys(window) {
  return Array.from(window.document.querySelectorAll('#rp-pipeline-content .rp-pipeline-card:not([hidden])'),
    (node) => node.dataset.renderKey);
}

function mountCard(window, section, renderKey) {
  const cardsRoot = window.document.querySelector(`#rp-${section}-reducer-root [data-rp-reducer-cards]`);
  const node = window.document.createElement('article');
  node.className = 'rp-pipeline-card';
  node.dataset.renderKey = renderKey;
  node.dataset.rpReducerOwned = section;
  cardsRoot.appendChild(node);
  window._rpPipelineNodeIndex.register(renderKey, node, section);
  return node;
}

test('#7643 a feed-filter switch parks (hides, never unmounts) a card the new tab excludes', () => {
  const { window } = createHarness();
  const items = [
    { queueRowId: 1, renderKey: 'queue:1', section: 'waiting', status: 'pending' },
    { queueRowId: 2, renderKey: 'queue:2', section: 'waiting', status: 'failed' },
  ];
  window._rpPipelineData = items;
  window._rpLastFullRenderDataRef = items;
  window.__setStoreItems(items);
  window._rpLastFullRenderFilterContext = { feed: 'all', node: 'all', project: 'all', density: 'basic' };
  window.__setAllowedKeys('waiting', ['queue:1', 'queue:2']);
  const nodeK1 = mountCard(window, 'waiting', 'queue:1');
  const nodeK2 = mountCard(window, 'waiting', 'queue:2');

  window._rpFeedFilter = 'errors';
  const handled = window._rpPipelineTryFastFeedFilterSwitch();

  assert.equal(handled, true, 'the fast path must claim a plain feed-filter switch');
  assert.equal(window.__createdCardCount, 0, 'no card may be recreated for a switch that only hides/shows');
  assert.equal(nodeK1.hidden, true, 'the row Errors excludes must be hidden');
  assert.equal(nodeK1.dataset.rpFeedParked, '1');
  assert.equal(nodeK2.hidden, false, 'the row Errors admits must stay visible');
  assert.equal(window._rpPipelineNodeIndex.get('queue:1', 'waiting'), nodeK1, 'the parked node is the SAME node, not a replacement');
  assert.equal(window._rpPipelineNodeIndex.get('queue:2', 'waiting'), nodeK2);

  const header = window.document.querySelector('#rp-waiting-reducer-root [data-rp-reducer-header="waiting"]');
  assert.ok(header, 'the section header must be (re)rendered for the new count');
  assert.equal(header.dataset.count, '1', 'Errors leaves exactly one row in Waiting');
});

test('#7643 switching back unhides the SAME node instead of recreating it', () => {
  const { window } = createHarness();
  const items = [
    { queueRowId: 1, renderKey: 'queue:1', section: 'waiting', status: 'pending' },
    { queueRowId: 2, renderKey: 'queue:2', section: 'waiting', status: 'failed' },
  ];
  window._rpPipelineData = items;
  window._rpLastFullRenderDataRef = items;
  window.__setStoreItems(items);
  window._rpLastFullRenderFilterContext = { feed: 'all', node: 'all', project: 'all', density: 'basic' };
  window.__setAllowedKeys('waiting', ['queue:1', 'queue:2']);
  const nodeK1 = mountCard(window, 'waiting', 'queue:1');
  mountCard(window, 'waiting', 'queue:2');

  window._rpFeedFilter = 'errors';
  assert.equal(window._rpPipelineTryFastFeedFilterSwitch(), true);
  assert.equal(nodeK1.hidden, true);

  window._rpFeedFilter = 'all';
  assert.equal(window._rpPipelineTryFastFeedFilterSwitch(), true, 'switching back must also take the fast path');
  assert.equal(window.__createdCardCount, 0, 'switching back must not recreate the previously-parked card');
  assert.equal(nodeK1.hidden, false, 'switching back must unhide it');
  assert.equal(nodeK1.dataset.rpFeedParked, undefined);
  assert.equal(window._rpPipelineNodeIndex.get('queue:1', 'waiting'), nodeK1, 'still the exact same DOM node');
});

test('#7643 a row the filter never mounted before is created once, on the switch that first needs it', () => {
  const { window } = createHarness();
  const items = [
    { queueRowId: 1, renderKey: 'queue:1', section: 'waiting', status: 'pending' },
    { queueRowId: 2, renderKey: 'queue:2', section: 'waiting', status: 'failed' },
    { queueRowId: 3, renderKey: 'queue:3', section: 'waiting', status: 'pending' },
  ];
  window._rpPipelineData = items;
  window._rpLastFullRenderDataRef = items;
  window.__setStoreItems(items);
  // The prior full render was under Errors: only k2 (the failed row) was ever
  // mounted. k1 and k3 exist in the store but have never had a DOM node.
  window._rpLastFullRenderFilterContext = { feed: 'errors', node: 'all', project: 'all', density: 'basic' };
  window.__setAllowedKeys('waiting', ['queue:2']);
  const nodeK2 = mountCard(window, 'waiting', 'queue:2');

  window._rpFeedFilter = 'all';
  const handled = window._rpPipelineTryFastFeedFilterSwitch();

  assert.equal(handled, true);
  assert.equal(window.__createdCardCount, 2, 'exactly the two never-mounted rows are created, k2 is reused');
  assert.equal(window._rpPipelineNodeIndex.get('queue:2', 'waiting'), nodeK2, 'the already-mounted row is not touched');
  assert.ok(window._rpPipelineNodeIndex.get('queue:1', 'waiting'), 'k1 is mounted for the first time');
  assert.ok(window._rpPipelineNodeIndex.get('queue:3', 'waiting'), 'k3 is mounted for the first time');
  assert.equal(window._rpPipelineNodeIndex.get('queue:1', 'waiting').hidden, false);
});

test('#7643 a data change since the last render always falls back to the full render', () => {
  const { window } = createHarness();
  const items = [{ queueRowId: 1, renderKey: 'queue:1', section: 'waiting', status: 'pending' }];
  window._rpPipelineData = items;
  window._rpLastFullRenderDataRef = items;
  window.__setStoreItems(items);
  window._rpLastFullRenderFilterContext = { feed: 'all', node: 'all', project: 'all', density: 'basic' };
  window.__setAllowedKeys('waiting', ['queue:1']);
  mountCard(window, 'waiting', 'queue:1');

  // A real store update always replaces _rpPipelineData wholesale (see
  // _rpPipelineProjection in pipeline.js) — simulate that here.
  window._rpPipelineData = [...items];
  window._rpFeedFilter = 'errors';

  assert.equal(
    window._rpPipelineTryFastFeedFilterSwitch(),
    false,
    'the fast path must never run against data it did not itself just observe',
  );
});

test('#7643 an open Gate-1 editor blocks the fast path', () => {
  const { window } = createHarness();
  const items = [{ queueRowId: 1, renderKey: 'queue:1', section: 'waiting', status: 'pending' }];
  window._rpPipelineData = items;
  window._rpLastFullRenderDataRef = items;
  window.__setStoreItems(items);
  window._rpLastFullRenderFilterContext = { feed: 'all', node: 'all', project: 'all', density: 'basic' };
  window.__setAllowedKeys('waiting', ['queue:1']);
  mountCard(window, 'waiting', 'queue:1');
  window._gate1EditMode.add('coord-1');

  window._rpFeedFilter = 'errors';
  assert.equal(window._rpPipelineTryFastFeedFilterSwitch(), false);
});

test('#7643 an empty result for the new filter falls back to the full render (bespoke empty-state markup)', () => {
  const { window } = createHarness();
  const items = [{ queueRowId: 1, renderKey: 'queue:1', section: 'waiting', status: 'pending' }];
  window._rpPipelineData = items;
  window._rpLastFullRenderDataRef = items;
  window.__setStoreItems(items);
  window._rpLastFullRenderFilterContext = { feed: 'all', node: 'all', project: 'all', density: 'basic' };
  window.__setAllowedKeys('waiting', ['queue:1']);
  mountCard(window, 'waiting', 'queue:1');

  window._rpFeedFilter = 'errors';
  assert.equal(window._rpPipelineTryFastFeedFilterSwitch(), false, 'Errors has nothing to show, so the full render must build the empty state');
});

for (const density of ['advanced', 'pro']) test(`#7859 ${density} All → Errors → All settles the partitioned window during each filter call after pointerleave`, () => {
  const { window } = createHarness({ density, patterns: true, loadMore: true });
  const items = Array.from({ length: 39 }, (_, index) => ({
    queueRowId: index + 1,
    renderKey: `queue:${index + 1}`,
    section: 'waiting',
    status: [2, 5, 10, 20].includes(index + 1) ? 'failed' : 'pending',
  }));
  window._rpPipelineData = items;
  window._rpLastFullRenderDataRef = items;
  window.__setStoreItems(items);
  window._rpLastFullRenderFilterContext = { feed: 'all', node: 'all', project: 'all', density };
  const allWindow = window.OrbitPipelineStore.selectPipelineRenderWindow(items, 25, 25).items.map((item) => item.renderKey);
  window.__setAllowedKeys('waiting', allWindow);
  allWindow.forEach((key) => mountCard(window, 'waiting', key));
  const list = window.document.getElementById('rp-pipeline-list');
  list.dispatchEvent(new window.Event('pointermove'));
  list.dispatchEvent(new window.Event('pointerleave'));
  assert.equal(window._rpPipelineInteractionRenderHold.snapshot().active, true, 'post-leave grace still holds background motion');

  const errorsStart = performance.now();
  window.rpSetFeedFilter('errors');
  const errorsMs = performance.now() - errorsStart;
  assert.deepEqual(visibleKeys(window).sort(), ['queue:2', 'queue:5', 'queue:10', 'queue:20'].sort());
  assert.equal(window.document.getElementById('rp-patterns-lane').hidden, true);
  assert.equal(window.document.getElementById('rp-pipeline-load-more').hidden, true);
  assert.equal(window._rpPipelineInteractionRenderHold.snapshot().pending, false);
  assert.equal(window._rpPipelineReconcilePending, false);

  const allStart = performance.now();
  window.rpSetFeedFilter('all');
  const allMs = performance.now() - allStart;
  assert.deepEqual(visibleKeys(window).sort(), Array.from(allWindow).sort());
  assert.equal(window.document.getElementById('rp-patterns-lane').hidden, false);
  assert.equal(window.document.getElementById('rp-pipeline-load-more').hidden, false);
  assert.equal(window._rpPipelineInteractionRenderHold.snapshot().pending, false);
  assert.equal(window._rpPipelineReconcilePending, false);
  if (density === 'advanced') {
    console.log(`#7859 advanced switch-to-settled: All → Errors ${errorsMs.toFixed(2)} ms; Errors → All ${allMs.toFixed(2)} ms`);
  }
});
