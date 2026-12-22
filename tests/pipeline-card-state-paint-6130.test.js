import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

const queuePatchSource = extractFunction(dashboardSource, '_queuePipelineCardPatch');
const inPlacePatchSource = extractFunction(pipelineSource, '_rpPipelinePatchOwnedCardStateInPlace');
const flushStart = dashboardSource.indexOf('window._rpFlushPipelinePatchQueueAfterScroll = function');
const flushEnd = dashboardSource.indexOf('// Pipeline subscriber:', flushStart);
const scrollFlushSource = dashboardSource.slice(flushStart, flushEnd);

const sectionForStatus = (status) => ({
  pending_approval: 'approval',
  pending_review: 'approval',
  pending: 'launchpad',
  queued: 'launchpad',
  retrying: 'launchpad',
  running: 'running',
  cancel_requested: 'needs-attention',
  failed: 'history',
}[status] || 'needs-attention');

function setup(previousStatus, options = {}) {
  const section = sectionForStatus(previousStatus);
  const storeStatus = options.storeStatus || previousStatus;
  const dom = new JSDOM(`<!doctype html><body>
    <div id="rp-${section}-reducer-root">
      <div data-rp-reducer-cards="${section}">
        <article data-render-key="queue:193" data-rp-reducer-owned="${section}" data-status="${previousStatus}">
          <div data-card-state>${previousStatus}</div>
          <button id="approve-btn-193">Approve</button>
          <button data-action="edit">Edit</button>
          <button data-action="cancel">Cancel</button>
          <div data-review-unavailable>Review unavailable — approve manually</div>
        </article>
      </div>
    </div>
  </body>`, { runScripts: 'outside-only' });
  const win = dom.window;
  win.__frames = [];
  win.__patchStats = { patchSuccess: 0, patchFallback: 0 };
  win.__movementReconciles = 0;
  win.__fullRenders = 0;
  win.__deferred = [];
  win.requestAnimationFrame = (callback) => { win.__frames.push(callback); return win.__frames.length; };
  win.cancelAnimationFrame = () => {};
  win.flushFrame = () => {
    const callbacks = win.__frames.splice(0);
    for (const callback of callbacks) callback();
  };
  win._rpIsScrolling = options.scrolling === true;
  win.eval(`
    const PIPELINE_PATCH_QUEUE_MAX = 500;
    const _pipelinePatchQueue = new Map();
    const _pipelinePatchReducerOwnedRows = new Set();
    const _pipelinePatchMovementRows = new Set();
    var _pipelinePatchTimer = null;
    const _rpPipelineStoreState = { itemsByKey: {
      'queue:193': { queueRowId: 193, promptNumber: 6130, renderKey: 'queue:193', status: '${storeStatus}' }
    } };
    const _rpPipelineOverlayState = {};
    const _dashState = { pipeline: { items: new Map([[193, { queueRowId: 193 }]]) } };
    const OrbitPipelineItemContract = {
      normalizePipelineItem(item) { return { ...item, renderKey: item.renderKey || 'queue:' + item.queueRowId }; }
    };
    const OrbitPipelineStore = {
      normalizeItem: OrbitPipelineItemContract.normalizePipelineItem,
      selectSectionViewModels(state, overlay, section, options) {
        return Object.values(state.itemsByKey)
          .filter(item => _rpPipelineReducerSectionForItem(item) === section && options.includeItem(item))
          .map(item => ({
            item,
            renderKey: item.renderKey,
            visibleFingerprint: item.renderKey + ':' + item.status,
            structuralFingerprint: item.renderKey + ':' + section,
          }));
      },
    };
    function _rpPipelineReducerSectionForItem(item) { return (${sectionForStatus.toString()})(item.status); }
    function _rpPipelineReducerOwnsItem(item) { return !!item; }
    function _rpPipelineDispatch(action) {
      _rpPipelineStoreState.itemsByKey[action.item.renderKey] = action.item;
      return true;
    }
    function _rpPipelineReducerCardNode(nextSection, model) {
      const node = document.createElement('article');
      node.dataset.renderKey = model.renderKey;
      node.dataset.rpReducerOwned = nextSection;
      node.dataset.status = model.item.status;
      node.innerHTML = '<div data-card-state>' + model.item.status + '</div>';
      return node;
    }
    function _rpViewportTransactionMarkMutation() {}
    function _rpRunViewportTransaction(options, mutate) { return mutate(); }
    function _rpPipelineScheduleReconcile() { window.__movementReconciles += 1; }
    function _rpDeferPipelineFlush(kind) { window.__deferred.push(kind); }
    function rpPipelineRender() { window.__fullRenders += 1; }
    // #6596 gated the keyed node index behind a perf flag. This harness never
    // builds a node index, so it always takes the querySelectorAll fallback that
    // the DOM fixture above supports.
    function _rpPipelinePerfFlag() { return false; }
    function _rpPipelinePerfIncrement() {}
    ${inPlacePatchSource}
    function rpPipelinePatchSingleCard(promptNumber, item, patchOptions) {
      const patched = patchOptions.contentOnly === true
        ? _rpPipelinePatchOwnedCardStateInPlace(item)
        : true;
      if (patched) window.__patchStats.patchSuccess += 1;
      else window.__patchStats.patchFallback += 1;
      return patched;
    }
    ${queuePatchSource}
    ${scrollFlushSource}
  `);
  return win;
}

test('approval paints the existing card within one frame and removes stale action/review subtrees', () => {
  const win = setup('pending_approval', { storeStatus: 'pending' });
  win.eval(`_queuePipelineCardPatch({
    queueRowId: 193,
    promptNumber: 6130,
    renderKey: 'queue:193',
    status: 'pending',
    reviewVerdict: 'REVIEW_UNAVAILABLE',
  })`);

  assert.ok(win.document.getElementById('approve-btn-193'), 'precondition: approve action is visible');
  assert.equal(win.__frames.length, 1, 'the shared mechanism queues one immediate paint');
  win.flushFrame();

  const card = win.document.querySelector('[data-render-key="queue:193"]');
  assert.equal(card.dataset.status, 'pending');
  assert.equal(card.querySelector('#approve-btn-193'), null);
  assert.equal(card.querySelector('[data-action="edit"]'), null);
  assert.equal(card.querySelector('[data-action="cancel"]'), null);
  assert.equal(card.querySelector('[data-review-unavailable]'), null);
  assert.equal(card.parentElement.dataset.rpReducerCards, 'approval', 'content paint does not move the card');
  assert.deepEqual(win.__patchStats, { patchSuccess: 1, patchFallback: 0 });
  assert.equal(win.__fullRenders, 0, 'one-card state paint never invokes the full-list renderer');
});

test('cancel, unqueue, and retry transitions all use the same immediate DOM paint', () => {
  const scenarios = [
    ['running', 'cancel_requested'],
    ['pending', 'pending_approval'],
    ['failed', 'retrying'],
  ];
  for (const [before, after] of scenarios) {
    const win = setup(before);
    win.eval(`_queuePipelineCardPatch({ queueRowId: 193, promptNumber: 6130, renderKey: 'queue:193', status: '${after}' })`);
    win.flushFrame();
    const card = win.document.querySelector('[data-render-key="queue:193"]');
    assert.equal(card.dataset.status, after, `${before} → ${after} paints the DOM`);
    assert.equal(card.querySelector('[data-action]'), null, `${after} drops stale actions`);
    assert.deepEqual(win.__patchStats, { patchSuccess: 1, patchFallback: 0 });
    assert.equal(win.__fullRenders, 0);
  }
});

test('section movement remains deferred while the card state paints during scrolling', () => {
  const win = setup('pending_approval', { scrolling: true, storeStatus: 'pending' });
  win.eval(`_queuePipelineCardPatch({ queueRowId: 193, promptNumber: 6130, renderKey: 'queue:193', status: 'pending' })`);
  win.flushFrame();

  const card = win.document.querySelector('[data-render-key="queue:193"]');
  assert.equal(card.dataset.status, 'pending', 'state content paints during the active scroll');
  assert.equal(card.parentElement.dataset.rpReducerCards, 'approval', 'the node has not moved sections');
  assert.equal(win.__movementReconciles, 0, 'movement has not reconciled mid-scroll');
  assert.ok(win.__deferred.includes('patch'), 'movement is handed to the scroll-idle flush');

  win._rpIsScrolling = false;
  win._rpFlushPipelinePatchQueueAfterScroll({ fullRender: false });
  assert.equal(win.__movementReconciles, 1, 'the keyed movement reconcile runs after scroll idle');
  assert.equal(win.__fullRenders, 0, 'scroll-idle movement still avoids a full-list render');
});

test('the bounded approval status guard remains intact', () => {
  // #7148 replaced the per-field DOM guard (_rpGuardItemFields(queueRowId,
  // ['status', 'statusLabel'], 30000)) with a shared, DOM-independent duplicate
  // click guard in OrbitApprovalSubmission (src/modules/approval-submission.cjs).
  // pipelineApproveQueueItem now routes through that core via _apvRunApproval,
  // which begins/ends the row's in-flight guard unconditionally in its finalizer.
  const start = dashboardSource.indexOf('async function pipelineApproveQueueItem');
  const end = dashboardSource.indexOf('async function rpForceWaitingToPending', start);
  const approveSource = dashboardSource.slice(start, end);
  assert.match(approveSource, /return _apvRunApproval\(\{/, 'approval routes through the shared bounded guard core');

  const approvalSubmissionSource = readFileSync(path.join(root, 'src/modules/approval-submission.cjs'), 'utf8');
  assert.match(
    approvalSubmissionSource,
    /INFLIGHT_TTL_MS\s*=\s*60_000/,
    'the in-flight guard remains bounded by a TTL so a lost settlement cannot strand a row',
  );
  assert.match(
    approvalSubmissionSource,
    /if\s*\(now - startedAt >= INFLIGHT_TTL_MS\)/,
    'isInFlight expires the guard once the TTL elapses',
  );
});
