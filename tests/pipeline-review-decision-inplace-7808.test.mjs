// #7808 — accepting (or skipping) a review must change the card in place,
// immediately, without moving or resizing it.
//
// Reproduced first: clicking Accept review calls
// applyOptimisticAction(queueRowId, 'reviewAck'). The row is reducer-owned, so the
// old flow took _rpRenderOptimisticPipelineAction -> _rpPipelineScheduleReconcile
// and left the paint to the keyed reconciler. Under the Pipeline hold every card
// is locked and a review decision changes the card's structural fingerprint, so
// the reconciler deferred the whole replacement
// (pipeline-store.js reconcileKeyedSectionPlanSlice -> adapter.markDeferred('replace')):
// the optimistic state was in the store and nothing painted until an unheld
// render, i.e. a refresh.
//
// The fix routes a review decision down the existing patchOnly path
// (_rpPatchOptimisticPipelineState) and paints it into the mounted review block:
// the decision controls become one same-size non-interactive label and the block
// takes the accepted accent. The card node, its size and its position do not
// change, and the canonical acknowledged block lands on the reconcile that the
// hold release schedules.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const PIPELINE_MODULES = [
  'pipeline-item-contract.js',
  'pipeline-action-policy.cjs',
  'pipeline-store.js',
  'slot-capacity.js',
  'pipeline.js',
];

// Brace matcher that skips strings, template literals and comments, so a quote or
// brace inside a comment cannot end the assignment early.
function matchingIndex(source, openIndex, open = '{', close = '}') {
  let depth = 1;
  let index = openIndex + 1;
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
    if (char === open) depth += 1;
    else if (char === close) depth -= 1;
    index += 1;
  }
  return index - 1;
}

function extractAssignment(source, lhs) {
  const start = source.indexOf(`${lhs}=function`);
  assert.notEqual(start, -1, `${lhs} must be assigned in the source`);
  const paramsOpen = source.indexOf('(', start);
  const paramsClose = matchingIndex(source, paramsOpen, '(', ')');
  const bodyOpen = source.indexOf('{', paramsClose);
  const bodyClose = matchingIndex(source, bodyOpen);
  return source.slice(start, bodyClose + 1);
}

function isHidden(el) {
  if (!el) return true;
  if (el.hidden === true || el.hasAttribute?.('hidden')) return true;
  if (el.getAttribute?.('aria-hidden') === 'true') return true;
  if (el.inert === true) return true;
  const style = el.getAttribute?.('style') || '';
  return /display:\s*none/.test(style) || /visibility:\s*hidden/.test(style);
}

// jsdom implements no layout engine, so getBoundingClientRect() is all zeros for
// every element and could never fail. This deterministic model measures the box
// the hold rule protects from the DOM the renderer actually produced: the card is
// a vertical stack of its direct children, and a visible review block contributes
// one row per visible child. A re-render that replaces the review block, a repaint
// that hides one, or a swap that changes the block's rows changes the measured
// box; a same-node label swap inside the block's action row cannot.
function measureElement(el) {
  for (let node = el; node; node = node.parentElement) {
    if (!node.isConnected) return { top: 120, left: 24, width: 720, height: 0 };
    if (isHidden(node)) return { top: 120, left: 24, width: 720, height: 0 };
    if (node.classList?.contains('rp-pipeline-card')) {
      let height = 0;
      for (const child of node.children) {
        if (isHidden(child)) continue;
        height += child.classList.contains('prompt-review')
          ? Array.from(child.children).filter((row) => !isHidden(row)).length * 28
          : 28;
      }
      return { top: 120, left: 24, width: 720, height };
    }
  }
  return { top: 0, left: 0, width: 0, height: 0 };
}

function setup(fetchImpl) {
  const dom = new JSDOM(`<!doctype html><body>
    <div id="rp-pipeline-list">
      <div id="rp-pipeline-content">
        <section id="rp-approval-reducer-root" data-rp-reducer-owned="approval"><div data-rp-reducer-cards="approval"></div></section>
        <section id="rp-launchpad-reducer-root" data-rp-reducer-owned="launchpad"><div data-rp-reducer-cards="launchpad"></div></section>
        <section id="rp-running-reducer-root" data-rp-reducer-owned="running"><div data-rp-reducer-cards="running"></div></section>
      </div>
    </div>
  </body>`, { runScripts: 'outside-only', url: 'http://localhost' });
  const win = dom.window;
  const toasts = [];
  win.setInterval = win.setTimeout = win.requestAnimationFrame = () => 0;
  win.cancelAnimationFrame = () => {};
  win.fetch = fetchImpl;
  win.state = { statuses: [], pipelineData: [], settings: {} };
  win._rpPipelineData = [];
  win._pendingApprovals = new Set();
  win._untrackedWarnings = new Map();
  win._dirtyHashes = new Map();
  win.esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  win.escJsAttr = win.esc;
  win._helpIcon = () => '';
  win._persistedMsgHtml = () => '';
  win.fmtDate = value => String(value ?? '');
  win.marked = { parse: value => `<p>${String(value ?? '')}</p>` };
  win._rpNormalizeViewportReason = reason => String(reason || '');
  win.showToast = (message, type) => { toasts.push({ message, type }); };
  // Shell concerns: the full Pipeline panel render and the reducer-rows renderer
  // are not this contract's surface. rpPipelineRender is re-stubbed after the
  // module load, because the module's own declaration would otherwise win.
  win.renderPipelineRows = () => {};
  // The real viewport transaction module owns this pair; the harness keeps the
  // same nesting contract (active for the duration of the mutation).
  let viewportTransactionActive = false;
  win._rpViewportTransactionIsActive = () => viewportTransactionActive;
  win._rpRunViewportTransaction = (_options, mutate) => {
    const prior = viewportTransactionActive;
    viewportTransactionActive = true;
    try { return mutate(); } finally { viewportTransactionActive = prior; }
  };
  win._rpViewportTransactionMarkMutation = () => {};
  for (const file of PIPELINE_MODULES) {
    win.eval(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'));
  }
  win.rpPipelineRender = () => {};
  win._rpDensityMode = 'advanced';
  // The shipped single-card patch body, installed by the full render transaction in
  // the app; this harness runs the card-level path only, so install the same code.
  win.eval(extractAssignment(pipelineSource, '_rpPipelinePatchSingleCardImpl'));
  win.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return measureElement(this);
  };
  return { dom, win, toasts };
}

function reviewItem(overrides = {}) {
  return {
    id: 'orbit-7808', queueRowId: 7808, project: 'orbit', projectName: 'Orbit', promptNumber: 7808,
    description: 'Review accept must paint in place',
    status: 'pending_approval', section: 'approval', complexity: 'medium',
    reviewAck: 0, reviewSkipped: 0, reviewStatus: 'completed', reviewVerdict: 'NEEDS_FIX',
    reviewText: JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{ severity: 'IMPORTANT', message: 'Failure conditions are thin.' }],
      patches: [{ operation: 'replace_text', reason: 'Add the missing verification line.' }],
    }),
    content: 'Prompt text for #7808.', time: new Date().toISOString(),
    ...overrides,
  };
}

function mountCard(win) {
  const item = win.OrbitPipelineStore.normalizeItem(reviewItem());
  win._rpPipelineData = [item];
  win._rpPipelineStoreState = win.OrbitPipelineStore.reducePipeline(
    win.OrbitPipelineStore.createPipelineState(),
    { type: 'POLL_SNAPSHOT', items: [item] },
  );
  const models = win.OrbitPipelineStore.selectSectionViewModels(
    win._rpPipelineStoreState,
    win._rpPipelineOverlayState,
    'approval',
  );
  assert.equal(models.length, 1, 'the review card must select into the approval lane');
  const card = win._rpPipelineReducerCardNode('approval', models[0]);
  win.document.querySelector('[data-rp-reducer-cards="approval"]').append(card);
  return card;
}

function engageHold(win) {
  const container = win.document.getElementById('rp-pipeline-content');
  win._rpPipelineInteractionRenderHold.bind(container);
  container.dispatchEvent(new win.Event('pointerenter'));
  assert.equal(win._rpPipelinePointerHoldBlocksMotion(), true, 'the hold must be engaged for this contract');
  return container;
}

function deferredFetch() {
  const calls = [];
  const waiters = [];
  let released = null;
  const impl = (url, init) => {
    calls.push({ url, init });
    if (released) return Promise.resolve(released);
    return new Promise(resolve => { waiters.push(resolve); });
  };
  impl.calls = calls;
  impl.release = (response) => {
    released = response;
    for (const resolve of waiters.splice(0)) resolve(response);
  };
  return impl;
}

function reviewResponse(overrides = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      entry: { id: 'orbit-7808', queueRowId: 7808, status: 'pending_approval', reviewAck: 1, reviewSkipped: 0, ...overrides },
    }),
  };
}

const flushOnce = () => new Promise(resolve => setImmediate(resolve));
async function flush(times = 3) {
  for (let i = 0; i < times; i += 1) await flushOnce();
}

function acceptedChip(card) {
  return card.querySelector('button[data-rp-review-decision]');
}

for (const [label, action, expectedUrl, expectedDecision, expectedText] of [
  ['accept', 'approve-only', '/api/prompts/7808/review-approve-only', 'accepted', 'Review accepted'],
  ['apply', 'apply-only', '/api/prompts/7808/review-apply', 'accepted', 'Review accepted'],
  ['keep original', 'run-original', '/api/prompts/7808/review-apply', 'accepted', 'Review accepted'],
]) {
  test(`#7808 ${label} paints the accepted state in the mounted review block under the hold`, async () => {
    const fetchImpl = deferredFetch();
    const { dom, win, toasts } = setup(fetchImpl);
    try {
      const card = mountCard(win);
      engageHold(win);
      const block = card.querySelector('.prompt-review--warn');
      assert.ok(block, 'the pending review block must be mounted');
      assert.ok(card.querySelector('[data-rp-apply-id="7808"]'), 'the accept control must be mounted');
      const cardBefore = card.getBoundingClientRect();
      const blockRowsBefore = Array.from(block.children);
      const cardNodeBefore = card;
      const cardFingerprintBefore = card.dataset.fingerprint;

      const request = win.rpApplyReview(7808, action);
      await flush();

      // The request is in flight: the card already shows the decision.
      const chip = acceptedChip(card);
      assert.ok(chip, 'the accepted state must paint before the response settles');
      assert.equal(chip.getAttribute('data-rp-review-decision'), expectedDecision);
      assert.equal(chip.textContent, expectedText);
      assert.equal(chip.disabled, true, 'the label must be non-interactive');
      assert.equal(chip.hasAttribute('hidden'), false);
      assert.equal(chip.getAttribute('aria-hidden'), null);
      assert.notEqual(win.getComputedStyle(chip).display, 'none');
      assert.notEqual(win.getComputedStyle(chip).visibility, 'hidden');
      assert.equal(chip.isConnected, true, 'the label must be the rendered element, not an un-hidden leftover');
      assert.ok(chip.getBoundingClientRect().height > 0, 'the label must occupy rendered space');
      assert.equal(card.querySelector('[data-rp-apply-id="7808"]'), null, 'the decision controls must be gone');
      assert.equal(card.querySelector('.rp-skip-review-btn'), null, 'the skip control must be gone');

      // Same node, same place, same box: nothing moved or resized.
      assert.equal(cardNodeBefore.isConnected, true);
      assert.strictEqual(card, cardNodeBefore, 'the card node must not be replaced');
      assert.strictEqual(block.isConnected, true);
      assert.strictEqual(blockNodeOf(card), block, 'the review block must not be replaced');
      assert.deepEqual(Array.from(block.children), blockRowsBefore, 'the review block rows must not change');
      assert.deepEqual(card.getBoundingClientRect(), cardBefore, 'the card rect must be identical');

      const posts = fetchImpl.calls.filter(call => call.init && call.init.method === 'POST').map(call => call.url);
      assert.deepEqual(posts, [expectedUrl], 'the review request must be in flight');

      fetchImpl.release(reviewResponse());
      await request;
      await flush();

      // Same frame the response settles: the accepted state is still what paints.
      const settledChip = acceptedChip(card);
      assert.ok(settledChip, 'the accepted state must survive the response');
      assert.equal(settledChip.textContent, expectedText);
      assert.equal(Number(win._rpPipelineStoreState.itemsByKey['queue:7808'].reviewAck), 1);
      assert.deepEqual(card.getBoundingClientRect(), cardBefore, 'the settle must not resize the card');
      assert.ok(toasts.some(toast => toast.type === 'success'), 'the settle must report success');
      // The hold release owns the canonical acknowledged block, so the deferral
      // must be recorded and the card must not have been re-rendered by the paint.
      assert.equal(win._rpPipelineInteractionRenderHold.snapshot().pending, true);
      assert.equal(card.dataset.fingerprint, cardFingerprintBefore,
        'the paint must not advance the card fingerprint that a re-render would change');
      assert.equal(card.querySelector('[data-review-acknowledged="true"]'), null,
        'the full acknowledged block must wait for the hold release');
    } finally {
      await flush(2);
      dom.window.close();
    }
  });
}

function blockNodeOf(card) {
  return card.querySelector('.prompt-review[data-rp-review-decision]');
}

test('#7808 skip review paints the acknowledged state in place under the hold', async () => {
  const fetchImpl = deferredFetch();
  const { dom, win } = setup(fetchImpl);
  try {
    const card = mountCard(win);
    engageHold(win);
    const cardBefore = card.getBoundingClientRect();
    const block = card.querySelector('.prompt-review--warn');

    const request = win.rpSkipReview(7808);
    await flush();

    const chip = acceptedChip(card);
    assert.ok(chip, 'the acknowledged state must paint before the response settles');
    assert.equal(chip.getAttribute('data-rp-review-decision'), 'skipped');
    assert.equal(chip.textContent, 'Review acknowledged');
    assert.equal(chip.disabled, true);
    assert.ok(chip.getBoundingClientRect().height > 0);
    assert.equal(card.querySelector('.rp-skip-review-btn'), null);
    assert.equal(card.classList.contains('rp-pipeline-card'), true);
    assert.strictEqual(blockNodeOf(card), block);
    assert.deepEqual(card.getBoundingClientRect(), cardBefore);

    fetchImpl.release({ ok: true, status: 200, json: async () => ({ entry: { id: 'orbit-7808', queueRowId: 7808, status: 'pending_approval', reviewAck: 0, reviewSkipped: 1 } }) });
    await request;
    await flush();

    assert.equal(acceptedChip(card).textContent, 'Review acknowledged');
    assert.equal(Number(win._rpPipelineStoreState.itemsByKey['queue:7808'].reviewSkipped), 1);
    assert.deepEqual(card.getBoundingClientRect(), cardBefore);
  } finally {
    await flush(2);
    dom.window.close();
  }
});

test('#7808 a rejected review decision restores the pending block in the same node', async () => {
  const fetchImpl = deferredFetch();
  const { dom, win, toasts } = setup(fetchImpl);
  try {
    const card = mountCard(win);
    engageHold(win);
    const cardBefore = card.getBoundingClientRect();

    const request = win.rpApplyReview(7808, 'approve-only');
    await flush();
    assert.ok(acceptedChip(card), 'the optimistic accepted state must paint on click');

    fetchImpl.release({ ok: false, status: 409, json: async () => ({ error: 'This prompt changed after this review was created.' }) });
    await request;
    await flush();

    assert.equal(acceptedChip(card), null, 'the failed decision must not leave an accepted label');
    assert.ok(card.querySelector('[data-rp-apply-id="7808"]'), 'the pending decision controls must return');
    assert.ok(card.querySelector('.prompt-review--warn'), 'the pending review block must return');
    assert.equal(card.classList.contains('rp-pipeline-card'), true, 'the card node must be rebuilt in place, not replaced');
    assert.deepEqual(card.getBoundingClientRect(), cardBefore, 'the rollback must restore the pre-click box');
    assert.ok(toasts.some(toast => toast.type === 'error'), 'the failure must surface');
  } finally {
    await flush(2);
    dom.window.close();
  }
});

test('#7808 with no hold the canonical acknowledged block lands on the click, not a stranded label', async () => {
  const fetchImpl = deferredFetch();
  const { dom, win } = setup(fetchImpl);
  try {
    mountCard(win);
    assert.equal(win._rpPipelinePointerHoldBlocksMotion(), false, 'no hold is engaged for this case');

    const request = win.rpApplyReview(7808, 'approve-only');
    await flush();

    const mounted = win.document.querySelector('[data-rp-reducer-cards="approval"] .rp-pipeline-card');
    assert.ok(mounted, 'the card must stay mounted');
    assert.equal(mounted.querySelector('button[data-rp-review-decision]'), null,
      'with no hold the in-place label must be superseded, not stranded');
    assert.ok(mounted.querySelector('[data-review-acknowledged="true"]'),
      'the canonical acknowledged block must land in the same click when motion is not held');

    fetchImpl.release(reviewResponse());
    await request;
    await flush();
    assert.ok(mounted.querySelector('[data-review-acknowledged="true"]'));
  } finally {
    await flush(2);
    dom.window.close();
  }
});

test('#7808 the review decision takes the existing patchOnly path, not the scheduled render', () => {
  const apply = pipelineSource.slice(
    pipelineSource.indexOf('function applyOptimisticAction('),
    pipelineSource.indexOf('function _rpRestoreOptimisticList('),
  );
  assert.ok(apply.length > 0, 'applyOptimisticAction must exist');
  assert.match(
    apply,
    /if \(action\.reducerOwned && _rpReviewDecisionKind\(action\)\) _rpPatchOptimisticPipelineState\(action, options\);/,
    'a reducer-owned review decision must be patched on the click, before any scheduled reconcile',
  );
  // No new state, timer, latch or overlay: the paint consumes the existing
  // optimistic action and returns through the existing patch path.
  assert.doesNotMatch(apply, /setTimeout|setInterval|new Map\(|new Set\(/, 'no new paint state may be added to the optimizer');
  const paint = pipelineSource.slice(
    pipelineSource.indexOf('function _rpPaintReviewDecisionInPlace('),
    pipelineSource.indexOf('function _rpPatchOptimisticPipelineState('),
  );
  assert.ok(paint.length > 0, 'the in-place paint must exist');
  assert.doesNotMatch(paint, /localStorage|sessionStorage/, 'the paint must not persist new state');
});

test('#7808 the canonical acknowledged block replaces the paint on the next unheld reconcile', async () => {
  const fetchImpl = deferredFetch();
  const { dom, win } = setup(fetchImpl);
  try {
    const card = mountCard(win);
    const container = engageHold(win);
    const cardBefore = card.getBoundingClientRect();
    const request = win.rpApplyReview(7808, 'approve-only');
    await flush();
    fetchImpl.release(reviewResponse());
    await request;
    await flush();
    assert.ok(acceptedChip(card), 'the paint must hold while the cursor is inside');

    // Leaving the Pipeline releases the hold after the grace period. The hold's
    // release schedules the forced reconcile that owns the canonical block.
    container.dispatchEvent(new win.Event('pointerleave'));
    win._rpPipelineInteractionRenderHold.release('test-release');
    assert.equal(win._rpPipelineInteractionRenderHold.blocksMotion(), false);

    // The forced reconcile the release schedules is real and lands the canonical
    // acknowledged block; drive it synchronously because this harness stubs rAF.
    win._rpPipelineReconcileMigratedSections({ force: true, reason: 'test-release' });
    const acknowledgedCard = win.document.querySelector('[data-rp-reducer-cards="approval"] .rp-pipeline-card');
    assert.ok(acknowledgedCard, 'the card must still be mounted');
    assert.ok(acknowledgedCard.querySelector('[data-review-acknowledged="true"]'),
      'the full acknowledged block must appear once the hold is gone');
    assert.equal(acknowledgedCard.querySelector('button[data-rp-review-decision]'), null,
      'the in-place paint must be superseded, not left behind');
    assert.equal(acknowledgedCard.querySelector('[data-rp-apply-id="7808"]'), null);
    assert.equal(acknowledgedCard.getBoundingClientRect().width, cardBefore.width,
      'the lane width must not change across the hold release');
  } finally {
    await flush(2);
    dom.window.close();
  }
});
