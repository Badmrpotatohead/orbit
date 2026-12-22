// Operator rule (Chris, 2026-09-12): while the cursor is inside the Pipeline,
// cards CANNOT move. Status may change in place so approvals are visibly
// accepted, but no insert, removal, reorder, lane change or redraw moves a card
// until the operator presses Refresh or the cursor has been off the Pipeline for
// at least 3 seconds.
//
// The previous hold released after 10s of pointer quiet and had a 15s absolute
// ceiling, approving a card released it, programmatic force renders bypassed it,
// and the keyed reconciler held only the one card being pressed. Approving a run
// of prompts therefore moved cards under the cursor and misdirected clicks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');

// Brace matcher that skips strings, template literals and comments, so a quote
// or brace inside a comment cannot end the function early.
function extractFunction(source, name) {
  const match = new RegExp(`\\b(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  let index = open + 1;
  let quote = null;
  while (index < source.length && depth > 0) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      if (char === '\\') { index += 2; continue; }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; index += 1; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    index += 1;
  }
  assert.equal(depth, 0, `${name} must have balanced braces`);
  return source.slice(match.index, index);
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(callback, ms) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), callback });
      return id;
    },
    clearTimer(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= end && (!due || timer.at < due[1].at)) due = [id, timer];
        }
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = end;
    },
  };
}

function createHold(extra = {}) {
  const dom = new JSDOM('<div id="pipeline"></div>', { runScripts: 'outside-only' });
  dom.window.document.hasFocus = () => true;
  dom.window.eval(extractFunction(pipelineSource, '_rpCreatePipelineInteractionRenderHold'));
  const clock = createFakeClock();
  const released = [];
  const hold = dom.window._rpCreatePipelineInteractionRenderHold({
    leaveReleaseMs: 3_000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onRelease: (request) => released.push(JSON.parse(JSON.stringify(request))),
    ...extra,
  });
  const container = dom.window.document.getElementById('pipeline');
  hold.bind(container);
  const fire = (target, type) => target.dispatchEvent(new dom.window.Event(type));
  return { dom, clock, released, hold, container, fire };
}

function createRefreshBoard(t) {
  const dom = new JSDOM('<div id="pipeline"></div>', { runScripts: 'outside-only' });
  const { window } = dom;
  t.after(() => window.close());
  window.document.hasFocus = () => true;
  const clock = createFakeClock();
  const container = window.document.getElementById('pipeline');
  const fire = (target, type) => target.dispatchEvent(new window.Event(type));
  container.innerHTML = `
    <button id="rp-pipeline-force-refresh-btn">Refresh</button>
    <div id="rp-pipeline-content">Loading…</div>
  `;
  const content = window.document.getElementById('rp-pipeline-content');
  const button = window.document.getElementById('rp-pipeline-force-refresh-btn');
  const initializer = pipelineSource.slice(
    pipelineSource.indexOf('var _rpPipelineUserRefreshMotionActive ='),
    pipelineSource.indexOf('function _rpPipelinePointerHoldBlocksMotion('),
  );
  const freezeState = pipelineSource.slice(
    pipelineSource.indexOf('const RP_FREEZE_THRESHOLD ='),
    pipelineSource.indexOf('const _rpItemFieldGuards'),
  );
  const functions = [
    'rpPipelineRender', 'rpPipelineForceRefresh', '_rpPipelineFinalizeBoundedPlan',
    '_rpCreatePipelineInteractionRenderHold',
    '_rpPipelinePointerHoldBlocksMotion', '_rpPipelineNotePointerHoldDeferral',
    '_rpPipelineBeginUserRefreshMotion', '_rpPipelineEndUserRefreshMotionWhenIdle',
    '_rpFreezeEvaluate', '_rpFreezeExit', '_rpFreezeIsActive',
    '_rpFreezeNormalizeStatus', '_rpFreezeThresholdCount',
    '_rpFreezeStatusBucket', '_rpFreezeIsApprovalStatus', '_rpFreezeIsWaitingStatus',
    '_rpFreezeIsRunningStatus', '_rpFreezeIsTerminalStatus',
    '_rpFreezeMeaningfulChangeKeys', '_rpFreezeAccumulateChangeKeys', '_rpFreezeAccumulateChanges',
    '_rpFreezeUpdateRefreshButton', '_rpPipelineReducerDeferredCount',
    '_rpPipelineUpdateFreezeAfterCommit', '_rpApplyFreezeRefreshPayload',
  ];
  window.setTimeout = clock.setTimer;
  window.clearTimeout = clock.clearTimer;
  window.requestAnimationFrame = callback => clock.setTimer(callback, 16);
  window.console.log = line => t.diagnostic(line);
  window.eval(`
    const OrbitPipelineItemContract = { TERMINAL_PIPELINE_STATUSES: new Set(['completed']) };
    const OrbitPipelineStore = { PIPELINE_SECTIONS: ['launchpad', 'queued', 'running', 'history'] };
    const RP_PIPELINE_POINTER_LEAVE_RELEASE_MS = 3000;
    const RP_PIPELINE_MAX_DEFER_MS = 1000;
    const _rpPinnedLayoutCards = new Set();
    const _rpFrozenPipelineSectionByRenderKey = new Map();
    const _rpPipelinePendingLaneMovements = new Map();
    const _dirtyHashes = new Map();
    let _rpPipelineLastCommittedGeneration = null;
    let _rpPipelineReconcileFrame = null;
    let _rpPipelineReconcilePending = false;
    let _rpPendingLayoutChanges = 0;
    let _rpIsScrolling = false;
    let _rpPipelineData = [];
    let generation = 0;
    let activePlan = null;
    const _rpPipelineReconcileAuthority = {
      active: () => activePlan,
      complete: () => { activePlan = null; },
    };
    const _rpPipelinePerfFlag = () => false;
    const _rpNormalizeMutationOptions = options => options;
    const _rpNormalizeViewportReason = reason => reason;
    const _rpViewportReasonResetsScroll = () => false;
    const _rpPipelineQueueUrl = () => '/api/queue/all';
    const _cacheInvalidate680 = () => {};
    const _rpPipelineMonotonicNow = () => performance.now();
    const _rpDeferPipelineWorkUntilFocusPaint = () => null;
    const _rpRunViewportTransaction = (_options, commit) => commit();
    const _rpPipelineCheckBoundedShadowParity = () => {};
    const _rpPipelineRecordReconcileEvidence = (_plan, phase) => console.log('[pipeline-test] ' + phase);
    const _rpSetPendingLayoutChanges = count => { _rpPendingLayoutChanges = count; };
    const _rpPipelineSelectedModels = section => _rpPipelineData.filter(row => row.section === section);
    const _rpPipelineProjection = () => _rpPipelineData;
    const _rpPipelineReplaceSnapshot = (_previous, payload) => payload.items;
    const _rpPipelineOutboundItems = () => [];
    const _rpPipelineDispatch = action => { _rpPipelineData = action.items; };
    async function rpPipelineRefresh(options) {
      _rpPipelineData = window.serverRows;
      rpPipelineRender(options);
    }
    function _rpPipelineRenderInTransaction(options) {
      _rpPipelineScheduleReconcile(options);
    }
    function _rpPipelineScheduleReconcile(options) {
      const plan = { generation: String(++generation), options: { ...options, skipConservationCheck: true } };
      activePlan = plan;
      requestAnimationFrame(() => {
        if (activePlan !== plan) return;
        const held = _rpPipelinePointerHoldBlocksMotion();
        _rpPipelineReconcilePending = held;
        if (!held) {
          document.getElementById('rp-pipeline-content').innerHTML = OrbitPipelineStore.PIPELINE_SECTIONS
            .map(section => '<div data-rp-reducer-cards="' + section + '">'
              + _rpPipelineSelectedModels(section).map(row => '<article data-render-key="' + row.renderKey + '"></article>').join('')
              + '</div>').join('');
        }
        _rpPipelineFinalizeBoundedPlan(plan);
      });
    }
    ${freezeState}
    ${initializer}
    ${functions.map(name => extractFunction(pipelineSource, name)).join('\n')}
    _rpPipelineInteractionRenderHold.bind(document.getElementById('pipeline'));
  `);
  const cards = () => [...content.querySelectorAll('[data-render-key]')].map(node => node.dataset.renderKey);
  const rows = count => [
    ...Array.from({ length: count }, (_, i) => ({ renderKey: 'approval-' + i, section: 'launchpad', status: 'pending_approval' })),
    { renderKey: 'queued', section: 'queued', status: 'queued' },
    { renderKey: 'running', section: 'running', status: 'running' },
    { renderKey: 'history', section: 'history', status: 'completed' },
  ].map(row => ({ ...row, id: row.renderKey }));
  const publish = async (count, manual = false) => {
    window.serverRows = rows(count);
    if (manual) await window.rpPipelineForceRefresh('user-refresh-hold');
    else if (window._rpFreezeIsActive()) window._rpApplyFreezeRefreshPayload({ items: window.serverRows });
    else await window.rpPipelineRefresh({ reason: 'sse' });
  };
  return { window, clock, container, fire, content, button, cards, rows, publish };
}

test('first Pipeline open commits every section above the threshold with the pointer inside', async t => {
  const board = createRefreshBoard(t);
  board.window.eval("_rpPipelineLastCommittedGeneration = 'off-panel:0'");
  board.fire(board.container, 'pointerenter');
  await board.publish(11);
  assert.equal(board.content.textContent, 'Loading…');
  assert.equal(board.window._rpFreezeIsActive(), false);
  board.clock.advance(32);
  assert.deepEqual(board.cards(), board.rows(11).map(row => row.renderKey));
  assert.equal(board.window._rpFreezeIsActive(), true);
});

test('Refresh applies held arrivals and pins only after the complete commit', async t => {
  const board = createRefreshBoard(t);
  board.fire(board.container, 'pointerenter');
  await board.publish(11);
  board.clock.advance(32);
  await board.publish(12);
  assert.ok(!board.cards().includes('approval-11'));
  assert.equal(board.button.querySelector('.rp-freeze-refresh-label').textContent, 'Refresh (1)');
  await board.publish(12, true);
  assert.equal(board.window._rpFreezeIsActive(), false);
  board.clock.advance(32);
  assert.deepEqual(board.cards(), board.rows(12).map(row => row.renderKey));
  assert.equal(board.window._rpFreezeIsActive(), true);
  assert.equal(board.button.querySelector('.rp-freeze-refresh-label').textContent, 'Refresh');
});

test('leaving the Pipeline or blurring the window applies held and subsequent arrivals', async t => {
  for (const event of ['pointerleave', 'blur']) {
    const board = createRefreshBoard(t);
    board.fire(board.container, 'pointerenter');
    await board.publish(11);
    board.clock.advance(32);
    await board.publish(12);
    assert.ok(!board.cards().includes('approval-11'));
    if (event === 'blur') board.window.document.hasFocus = () => false;
    board.fire(event === 'blur' ? board.window : board.container, event);
    board.clock.advance(event === 'blur' ? 32 : 3032);
    assert.deepEqual(board.cards(), board.rows(12).map(row => row.renderKey));
    await board.publish(13);
    board.clock.advance(32);
    assert.deepEqual(board.cards(), board.rows(13).map(row => row.renderKey));
  }
});

test('a cursor parked in the Pipeline holds motion indefinitely; leaving releases after exactly 3s', () => {
  const { clock, released, hold, container, fire } = createHold();

  fire(container, 'pointerenter');
  assert.equal(hold.blocksMotion(), true);
  assert.equal(hold.defer({ reason: 'sse' }), true);
  assert.equal(hold.defer({ reason: 'approval-confirmed', force: true }), true,
    'a programmatic force render is held like any other structural render');

  clock.advance(10 * 60_000);
  assert.equal(released.length, 0, 'no quiet timeout and no absolute ceiling while the cursor is inside');
  assert.equal(hold.snapshot().active, true);

  fire(container, 'pointerleave');
  assert.equal(hold.blocksMotion(), true, 'the 3s grace after leaving still holds motion');
  clock.advance(2_999);
  assert.equal(released.length, 0);
  clock.advance(1);
  assert.equal(released.length, 1);
  assert.equal(released[0].interactionRelease, true);
  assert.equal(hold.blocksMotion(), false);
  assert.equal(hold.snapshot().active, false);
});

test('returning within 3s cancels the release; Refresh and overlay-only updates are never held', () => {
  const { clock, released, hold, container, fire } = createHold();

  fire(container, 'pointerenter');
  assert.equal(hold.defer({ reason: 'poll' }), true);
  fire(container, 'pointerleave');
  clock.advance(2_000);
  fire(container, 'pointerenter');
  clock.advance(60_000);
  assert.equal(released.length, 0, 're-entering before 3s keeps everything held');

  assert.equal(hold.defer({ reason: 'user-refresh-hold', force: true }), false);
  assert.equal(hold.defer({ reason: 'user-refresh', force: true }), false);
  assert.equal(hold.defer({ reason: 'reducer-expansion', overlayOnly: true }), false);

  hold.release('manual-refresh', { flush: false });
  assert.equal(released.length, 0, 'a manual refresh renders itself; the hold does not flush twice');
  assert.equal(hold.snapshot().present, true, 'the cursor is still inside after pressing Refresh');
  assert.equal(hold.blocksMotion(), true, 'later background changes are held again');
});

test('a Refresh motion window lets the refresh move cards even with the cursor inside', () => {
  let refreshing = false;
  const { hold, container, fire } = createHold({ motionOverride: () => refreshing });

  fire(container, 'pointerenter');
  assert.equal(hold.blocksMotion(), true);
  refreshing = true;
  assert.equal(hold.blocksMotion(), false);
  assert.equal(hold.defer({ reason: 'poll' }), false);
  refreshing = false;
  assert.equal(hold.blocksMotion(), true);
});

test('switching away from the window counts as leaving, and reducer deferrals flush on release', () => {
  const { dom, clock, released, hold, container, fire } = createHold();

  fire(container, 'pointerenter');
  hold.noteDeferred({ reason: 'pointer-hold' });
  fire(dom.window, 'blur');
  clock.advance(3_000);
  assert.equal(hold.blocksMotion(), false);
  assert.equal(released.length, 1, 'a held reconcile flushes even when no full render was deferred');
});

test('#7859 a bounded reconcile queued in the post-leave hold stays pending before its first keyed slice', () => {
  const { dom, clock, released, hold, container, fire } = createHold();
  dom.window._rpPipelineInteractionRenderHold = hold;
  dom.window.eval(extractFunction(pipelineSource, '_rpPipelinePointerHoldBlocksMotion'));
  dom.window.eval(extractFunction(pipelineSource, '_rpPipelineNotePointerHoldDeferral'));
  dom.window.eval(`
    var _rpPipelineStoreState = { revision: 2 };
    var _rpPipelineOverlayState = { revision: 0 };
    var _rpPipelineLastCommittedGeneration = '1:0';
    var _rpPipelineReconcileMetrics = {};
    var _rpPipelineReconcilePending = false;
    var _rpPipelineBoundedPlanSequence = 0;
    var _RP_PIPELINE_RECONCILE_TIMEOUT_MS = 1000;
    var _RP_PIPELINE_RECONCILE_SHADOW_SAMPLE_RATE = 10;
    var __activePlan = null;
    var _rpPipelineReconcileAuthority = {
      admit(request) {
        if (__activePlan) return { action: 'coalesced', plan: __activePlan };
        __activePlan = { interactionFence: request.interactionFence };
        return { action: 'admitted', plan: __activePlan };
      },
    };
    var __scheduledFrames = 0;
    function _rpPipelinePerfIncrement() {}
    function _rpPipelineMonotonicNow() { return 0; }
    function _rpPipelineCaptureInteractionFence() { return _rpPipelinePointerHoldBlocksMotion() ? 'held' : 'released'; }
    function _rpPipelineScheduleBoundedFrame() { __scheduledFrames++; }
  `);
  dom.window.eval(extractFunction(pipelineSource, '_rpPipelineQueueBoundedReconcile'));

  fire(container, 'pointermove');
  fire(container, 'pointerleave');
  dom.window._rpPipelineQueueBoundedReconcile({ reason: 'background-reconcile' });
  assert.equal(dom.window.__scheduledFrames, 1);
  assert.equal(dom.window._rpPipelineReconcilePending, true);
  assert.equal(hold.snapshot().pending, true, 'the release obligation exists before any keyed mutation runs');
  clock.advance(3_000);
  assert.equal(released.length, 1, 'the existing hold release flushes the queued reconcile');
  dom.window._rpPipelineQueueBoundedReconcile({ ...released[0], force: true });
  assert.equal(dom.window.__activePlan.interactionFence, 'released',
    'a forced reconcile reuses the plan with the new interaction fence');
});

test('#7859 deferred section insert and removal mark the hold pending and land after release', () => {
  const { dom, clock, hold, container, fire } = createHold();
  const { window } = dom;
  window.eval(contractSource);
  window.eval(storeSource);
  container.insertAdjacentHTML('beforeend', '<div id="rp-pipeline-content"><div id="rp-waiting-reducer-root"><div data-rp-reducer-cards="waiting"></div></div></div>');
  window._rpPipelineInteractionRenderHold = hold;
  window.eval(extractFunction(pipelineSource, '_rpPipelinePointerHoldBlocksMotion'));
  window.eval(extractFunction(pipelineSource, '_rpPipelineNotePointerHoldDeferral'));
  window.eval(`
    var _rpPipelineReconcilePending = false;
    var _rpPipelineReconcileMetrics = { waiting: { inserts: 0, removals: 0, moves: 0, replacements: 0, fieldPatches: 0 } };
    var __models = [];
    var __nodes = new Map();
    var _rpPipelineNodeIndex = { get: (key) => __nodes.get(key) || null };
    function _rpPipelineModelsForPlanning() { return __models; }
    function _rpPipelineUpdateSectionHeader() {}
    function _rpPipelineSectionIsCollapsed() { return false; }
    function _rpPipelinePerfFlag() { return true; }
    function _rpPipelineCardInteractionLocked() { return false; }
    function _rpPipelineReducerCardNode(_section, model) {
      const node = document.createElement('article');
      node.dataset.renderKey = model.renderKey;
      return node;
    }
    function _rpPipelinePatchReducerCard() { return true; }
    function _rpPipelineRegisterMountedNode(node, model) { __nodes.set(model.renderKey, node); }
    function _rpPipelineDisposeMountedNode(node) { __nodes.delete(node.dataset.renderKey); }
    function _rpObservePipelineCards() {}
    function _rpViewportTransactionMarkMutation() {}
  `);
  window.eval(extractFunction(pipelineSource, '_rpPipelineReconcileSectionDom'));
  const oldModel = { renderKey: 'old', visibleFingerprint: 'old', structuralFingerprint: 'old', item: { renderKey: 'old' } };
  const nextModel = { renderKey: 'next', visibleFingerprint: 'next', structuralFingerprint: 'next', item: { renderKey: 'next' } };
  window.__models = [oldModel];
  window._rpPipelineReconcileSectionDom('waiting');
  const mountedKeys = () => Array.from(window.document.querySelectorAll('[data-rp-reducer-cards="waiting"] > [data-render-key]'),
    (node) => node.dataset.renderKey);
  assert.deepEqual(mountedKeys(), ['old']);

  fire(container, 'pointermove');
  fire(container, 'pointerleave');
  window.__models = [nextModel];
  window._rpPipelineReconcileSectionDom('waiting');
  assert.deepEqual(mountedKeys(), ['old'], 'neither card moves during the hold');
  assert.equal(window._rpPipelineReconcilePending, true);
  assert.equal(hold.snapshot().pending, true);
  clock.advance(3_000);
  window._rpPipelineReconcileSectionDom('waiting');
  assert.deepEqual(mountedKeys(), ['next']);
});

test('#8008a Show 25 more completes render and reconcile under the pointer', () => {
  for (const virtualizedHistory of [false, true]) {
    const dom = new JSDOM(
      '<div id="pipeline"><div id="cards"></div><button id="rp-pipeline-load-more">Show 25 more</button></div>',
      { runScripts: 'outside-only' },
    );
    dom.window.document.hasFocus = () => true;
    dom.window._rpPipelineUpdateFreezeAfterCommit = () => {};
    const { window } = dom;
    const rafQueue = [];
    window.requestAnimationFrame = (callback) => { rafQueue.push(callback); return rafQueue.length; };
    window._rpPipelineMonotonicNow = () => 0;
    window._rpPipelineReconcileFrame = null;
    window._rpPipelineReconcileAuthority = { active: () => false };
    window.eval(contractSource);
    window.eval(storeSource);
    if (virtualizedHistory) window.eval(fs.readFileSync(path.join(root, 'src/modules/pipeline-history-virtualizer.js'), 'utf8'));

    window.__loadMoreItems = Array.from({ length: 60 }, (_, index) => ({
      id: `history-${index}`,
      renderKey: `history:${index}`,
      title: `History ${index}`,
      section: 'history',
    }));
    window.eval(`
      var PIPELINE_DOM_WINDOW = 25;
      var _rpPipelineWindowSize = 25;
      var _rpPipelineReconcilePending = false;
      var _rpPipelineUserRefreshMotionActive = false;
      var _rpPipelineUserRefreshMotionToken = 0;
      var _rpPipelineInteractionRenderHold;
      var __loadMoreVirtualizedHistory = ${virtualizedHistory};
      var __loadMoreHistoryVirtualizer = __loadMoreVirtualizedHistory
        ? OrbitPipelineHistoryVirtualizer.createHistoryVirtualizer({ estimatedHeight: 40, overscan: 1, maxMounted: 100 })
        : null;
      var __loadMoreReconcileMetrics = { inserts: 0, removals: 0, moves: 0, replacements: 0, fieldPatches: 0 };
      var __loadMoreAdapter = {
        createNode(model) {
          var node = document.createElement('article');
          node.dataset.renderKey = model.renderKey;
          node.textContent = model.item.title;
          return node;
        },
        patchNode(node, model) { node.textContent = model.item.title; return true; },
        isInteractionLocked() { return _rpPipelinePointerHoldBlocksMotion(); },
        shouldDeferInsert() { return _rpPipelinePointerHoldBlocksMotion(); },
        shouldDeferRemoval() { return _rpPipelinePointerHoldBlocksMotion(); },
        markDeferred() { _rpPipelineReconcilePending = true; },
      };
      function rpPipelineRender(options = {}) {
        if (_rpPipelineInteractionRenderHold.defer({ ...options, fullRender: true })) {
          _rpPipelineReconcilePending = true;
          return false;
        }
        var admitted = window.__loadMoreItems.slice(0, _rpPipelineWindowSize).map(item => ({
          renderKey: item.renderKey,
          visibleFingerprint: item.title,
          structuralFingerprint: item.title,
          item,
        }));
        var models = admitted;
        if (__loadMoreHistoryVirtualizer) {
          __loadMoreHistoryVirtualizer.setModels(admitted);
          models = __loadMoreHistoryVirtualizer.calculateWindow({ scrollTop: 0, viewportHeight: 100000 }).models;
        }
        OrbitPipelineStore.reconcileKeyedSection(document.getElementById('cards'), models, __loadMoreAdapter, __loadMoreReconcileMetrics);
        var button = document.getElementById('rp-pipeline-load-more');
        if (window.__loadMoreItems.length <= _rpPipelineWindowSize) button?.remove();
        else if (button) button.textContent = 'Show 25 more';
        return true;
      }
    `);
    window.eval([
      extractFunction(pipelineSource, '_rpCreatePipelineInteractionRenderHold'),
      extractFunction(pipelineSource, '_rpPipelinePointerHoldBlocksMotion'),
      extractFunction(pipelineSource, '_rpPipelineNotePointerHoldDeferral'),
      extractFunction(pipelineSource, '_rpPipelineBeginUserRefreshMotion'),
      extractFunction(pipelineSource, '_rpPipelineEndUserRefreshMotionWhenIdle'),
      extractFunction(pipelineSource, 'rpPipelineLoadMore'),
      `
        _rpPipelineInteractionRenderHold = _rpCreatePipelineInteractionRenderHold({
          leaveReleaseMs: 3_000,
          motionOverride: () => _rpPipelineUserRefreshMotionActive === true,
        });
        var __loadMoreContainer = document.getElementById('pipeline');
        _rpPipelineInteractionRenderHold.bind(__loadMoreContainer);
        document.getElementById('rp-pipeline-load-more').addEventListener('click', () => rpPipelineLoadMore());
      `,
    ].join('\n'));

    assert.equal(window.rpPipelineRender({ force: true, reason: 'initial' }), true);
    const container = window.document.getElementById('pipeline');
    const cards = () => Array.from(window.document.querySelectorAll('#cards > [data-render-key]'), (node) => node.dataset.renderKey);
    const drainActionMotion = () => { while (rafQueue.length) rafQueue.shift()(); };
    const clickLoadMore = () => {
      const button = window.document.getElementById('rp-pipeline-load-more');
      assert.ok(button, 'Show 25 more remains available before exhaustion');
      button.dispatchEvent(new window.Event('click', { bubbles: true }));
      drainActionMotion();
    };
    container.dispatchEvent(new window.Event('pointerenter'));
    container.scrollTop = 240;
    const preservedScrollTop = container.scrollTop;
    clickLoadMore();
    assert.equal(cards().length, 50, `${virtualizedHistory ? 'virtualized' : 'ordinary'} History mounts the first 25-card expansion`);
    assert.deepEqual(cards(), Array.from({ length: 50 }, (_, index) => `history:${index}`));
    assert.equal(container.scrollTop, preservedScrollTop, 'Show 25 more preserves the existing scroll position');
    assert.equal(window._rpPipelineInteractionRenderHold.blocksMotion(), true, 'background motion is held again after the action settles');
    assert.equal(window.rpPipelineRender({ force: true, reason: 'background-poll' }), false, 'background render stays deferred while the pointer remains inside');
    assert.equal(cards().length, 50, 'background deferral does not mutate mounted cards');

    clickLoadMore();
    assert.equal(cards().length, 60, `${virtualizedHistory ? 'virtualized' : 'ordinary'} History mounts the remainder`);
    assert.equal(window.document.getElementById('rp-pipeline-load-more'), null, 'Show 25 more is removed at exhaustion');
    assert.deepEqual(cards(), Array.from({ length: 60 }, (_, index) => `history:${index}`));
    if (virtualizedHistory) assert.equal(window.__loadMoreHistoryVirtualizer.snapshot().rowCount, 60, 'virtualized History reconciles all admitted rows');
  }
});

test('the keyed reconciler holds inserts, moves and removals for every card while held, and still patches status in place', () => {
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  const store = context.OrbitPipelineStore;

  const dom = new JSDOM('<div id="root"></div>');
  const doc = dom.window.document;
  const rootElement = doc.getElementById('root');
  const model = (key, visible, structural) => ({
    renderKey: key,
    visibleFingerprint: visible,
    structuralFingerprint: structural ?? visible,
  });
  let held = false;
  const deferred = [];
  const adapter = {
    createNode(m) {
      const node = doc.createElement('article');
      node.dataset.renderKey = m.renderKey;
      node.textContent = m.visibleFingerprint;
      return node;
    },
    patchNode(node, m) { node.textContent = m.visibleFingerprint; return true; },
    isInteractionLocked: () => held,
    shouldDeferInsert: () => held,
    shouldDeferRemoval: () => held,
    markDeferred: (type) => deferred.push(type),
  };
  const keys = () => Array.from(rootElement.children, (node) => node.dataset.renderKey);

  store.reconcileKeyedSection(rootElement, [model('a', 'a-waiting', 'sa'), model('b', 'b', 'sb'), model('c', 'c', 'sc')], adapter);
  assert.deepEqual(keys(), ['a', 'b', 'c']);

  held = true;
  // c jumps to the top, a is approved (content-only change), b leaves, d arrives.
  const next = [model('c', 'c', 'sc'), model('a', 'a-approved', 'sa'), model('d', 'd', 'sd')];
  store.reconcileKeyedSection(rootElement, next, adapter);
  assert.deepEqual(keys(), ['a', 'b', 'c'], 'no card moved, appeared or disappeared while held');
  assert.equal(rootElement.children[0].textContent, 'a-approved', 'status still changed in place');
  assert.ok(deferred.includes('insert'), 'the held insert was reported as deferred');
  assert.ok(deferred.includes('remove'), 'the held removal was reported as deferred');
  assert.ok(deferred.includes('move'), 'the held reorder was reported as deferred');

  held = false;
  store.reconcileKeyedSection(rootElement, next, adapter);
  assert.deepEqual(keys(), ['c', 'a', 'd'], 'every deferred motion lands on the first pass after release');
});

test('production wiring honours the hold on every path that moves a card', () => {
  const fence = extractFunction(pipelineSource, '_rpReleaseApprovalInteractionFence');
  assert.doesNotMatch(fence, /_rpPipelineInteractionRenderHold\.release\(/,
    'approving a card must not release the Pipeline hold');
  assert.doesNotMatch(pipelineSource, /release\('review-applied'/,
    'applying a review must not release the Pipeline hold');

  const section = extractFunction(pipelineSource, '_rpPipelineReconcileSectionDom');
  assert.match(section, /shouldDeferInsert:/, 'the section adapter defers inserts');
  assert.match(section, /shouldDeferInsert:[\s\S]*notePointerHoldDeferral\('pointer-hold-insert'\)/,
    'the insert decision records a pending hold before the keyed slice can skip it');
  assert.match(section, /shouldDeferRemoval:[\s\S]*notePointerHoldDeferral\('pointer-hold-removal'\)/,
    'the removal decision records a pending hold before the keyed slice can skip it');
  assert.match(section, /typeof _rpPipelinePointerHoldBlocksMotion === 'function'/, 'the section adapter binds the hold');
  assert.match(section, /isInteractionLocked: \(node, model\) => \{\s*if \(pointerHoldBlocksMotion\(\)\) return true;/, 'every card locks while held');
  assert.match(section, /shouldDeferRemoval: \(node\) => \{\s*if \(pointerHoldBlocksMotion\(\)\) \{[\s\S]*?return true;\s*\}/, 'removals wait while held');

  const removal = extractFunction(pipelineSource, '_rpRemoveCardPreservingScroll');
  assert.match(removal, /_rpPipelinePointerHoldBlocksMotion\(\)/, 'a dismissed card is hidden in place while held');

  const refresh = extractFunction(pipelineSource, 'rpPipelineForceRefresh');
  assert.match(refresh, /_rpPipelineBeginUserRefreshMotion\(/);
  assert.match(refresh, /_rpPipelineEndUserRefreshMotionWhenIdle\(/);

  assert.doesNotMatch(pipelineSource, /RP_PIPELINE_INTERACTION_QUIET_MS/);
  assert.match(pipelineSource, /const RP_PIPELINE_POINTER_LEAVE_RELEASE_MS = 3_000;/);
});

// #8090 — live capture: with the cursor over the Pipeline, scrolling History
// moved the virtual window and wrote its spacers, but the hold kept every card
// that left the window mounted. Each such card was counted twice (spacer + node)
// and shoved the list down one card height per row scrolled past.
test('#8090 the virtual History window slides under the pointer hold; only arriving rows wait', () => {
  const { dom, clock, hold, container, fire } = createHold();
  const { window } = dom;
  window.eval(contractSource);
  window.eval(storeSource);
  window.eval(fs.readFileSync(path.join(root, 'src/modules/pipeline-history-virtualizer.js'), 'utf8'));
  container.insertAdjacentHTML('beforeend', '<div id="rp-pipeline-content"><div id="rp-history-reducer-root"><div data-rp-reducer-cards="history"></div></div></div>');
  window._rpPipelineInteractionRenderHold = hold;
  window.eval(extractFunction(pipelineSource, '_rpPipelinePointerHoldBlocksMotion'));
  window.eval(extractFunction(pipelineSource, '_rpPipelineNotePointerHoldDeferral'));
  window.eval(`
    var _rpPipelineReconcilePending = false;
    var _rpPipelineReconcileMetrics = { history: { inserts: 0, removals: 0, moves: 0, replacements: 0, fieldPatches: 0 } };
    var _rpHistoryVirtualizer = OrbitPipelineHistoryVirtualizer.createHistoryVirtualizer({ estimatedHeight: 200, overscan: 2 });
    var _rpHistoryVirtualizerModels = null;
    var _rpHistoryWindowRange = { start: 0, end: 0 };
    var _rpIsScrolling = true;
    var __nodes = new Map();
    var _rpPipelineNodeIndex = { get: (key) => __nodes.get(key) || null };
    function _rpPipelineModelsForPlanning() { return _rpHistoryVirtualizerModels; }
    function _rpPipelineSetHistoryVirtualizerModels(models) { _rpHistoryVirtualizer.setModels(models); _rpHistoryVirtualizerModels = models; }
    function _rpPipelineRememberHistoryModels() {}
    function _rpPipelineClearHistoryModels() {}
    function _rpFindPipelineScrollContainer() { return null; }
    function _rpPipelinePerfIncrement() {}
    function _rpPipelineUpdateSectionHeader() {}
    function _rpPipelineSectionIsCollapsed() { return false; }
    function _rpPipelinePerfFlag() { return true; }
    function _rpPipelineCardInteractionLocked() { return false; }
    function _rpPipelineReducerCardNode(_section, model) {
      const node = document.createElement('article');
      node.dataset.renderKey = model.renderKey;
      return node;
    }
    function _rpPipelinePatchReducerCard() { return true; }
    function _rpPipelineRegisterMountedNode(node, model) { __nodes.set(model.renderKey, node); }
    function _rpPipelineDisposeMountedNode(node) { __nodes.delete(node.dataset.renderKey); }
    function _rpObservePipelineCards() {}
    function _rpViewportTransactionMarkMutation() {}
  `);
  window.eval(extractFunction(pipelineSource, '_rpPipelineReconcileSectionDom'));
  const model = (key) => ({ renderKey: key, visibleFingerprint: key, structuralFingerprint: key, item: { renderKey: key } });
  const historyModels = Array.from({ length: 40 }, (_, index) => model(`row:${index}`));
  window._rpPipelineSetHistoryVirtualizerModels(historyModels);
  const scrollTo = (scrollTop) => window._rpPipelineReconcileSectionDom('history', {
    virtualWindowOnly: true,
    historyViewport: { list: null, scrollTop, sectionTop: 0, viewportHeight: 1000 },
  });
  const mountedKeys = () => Array.from(
    window.document.querySelectorAll('[data-rp-history-window] > [data-render-key]'),
    (node) => node.dataset.renderKey,
  );
  const windowKeys = () => Array.from(
    window._rpHistoryVirtualizer.windowRange(window._rpHistoryWindowRange.start, window._rpHistoryWindowRange.end).keys,
  );

  scrollTo(0);
  assert.deepEqual(mountedKeys(), windowKeys());

  fire(container, 'pointerenter');
  assert.equal(hold.blocksMotion(), true);
  for (const scrollTop of [400, 1200, 2600, 4000, 5200]) {
    scrollTo(scrollTop);
    assert.deepEqual(mountedKeys(), windowKeys(),
      `at scrollTop ${scrollTop} the mounted cards are exactly the window the spacers were sized for`);
    const topSpacer = Number.parseFloat(window.document.querySelector('[data-rp-history-spacer="top"]').style.height);
    assert.equal(topSpacer, window._rpHistoryWindowRange.start * 200, 'no row is counted by both the spacer and a node');
  }
  scrollTo(800);
  assert.deepEqual(mountedKeys(), windowKeys(), 'scrolling back up re-mounts rows above under the hold');

  // A row that did not exist in History before this pass is a real arrival and
  // still waits for the hold.
  const arriving = model('row:new');
  window._rpHistoryVirtualizer.setModels([arriving, ...historyModels]);
  window.eval('_rpPipelineModelsForPlanning = () => _rpHistoryVirtualizer.windowRange(0, 41).models;');
  scrollTo(0);
  assert.equal(mountedKeys().includes('row:new'), false, 'a newly arrived History row is held while the cursor is in the Pipeline');
  assert.equal(window._rpPipelineReconcilePending, true);

  fire(container, 'pointerleave');
  clock.advance(3_000);
  window._rpHistoryVirtualizerModels = [arriving, ...historyModels];
  scrollTo(0);
  assert.equal(mountedKeys()[0], 'row:new', 'the arrival lands once the hold releases');
});
