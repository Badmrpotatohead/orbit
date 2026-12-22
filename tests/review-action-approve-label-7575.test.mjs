// #7575 — acting on a review must never paint the prompt's approve control as
// "Approved".
//
// The card renderer used to compute its approving state from
// _apvApprovalInFlight(), _pendingApprovals.has(), and _rpApproveOptimisticPending.
// _pendingApprovals is the generic optimistic mutation guard: applyOptimisticAction()
// takes it for every non-approval optimizer, and rpApplyReview / rpSkipReview are
// such optimizers. So a review request painted the disabled "Approved" busy control,
// and because review settlement passes skipPipelineRefresh and the Pipeline hold
// keeps the card in place, the wrong label stayed on screen until the next refresh —
// reading to the operator as "the prompt is approved" when it is not.
//
// These tests drive the REAL review handlers against a fetch that does not settle on
// its own, render the card WHILE the request is pending, and assert the approve
// control is the plain, still-clickable check button before, during, and after the
// request. The generic guard must still block duplicate clicks, and a real approval
// must still paint the in-flight "Approved" label.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  buildDashboardHarness,
  dashboardSource,
  extractFunction,
  freshCore,
} from './helpers/approval-handler-harness.mjs';

const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const PIPELINE_MODULES = [
  'pipeline-item-contract.js',
  'pipeline-action-policy.cjs',
  'pipeline-store.js',
  'slot-capacity.js',
  'pipeline.js',
];

function setup(fetchImpl, { approvalCore = null } = {}) {
  const dom = new JSDOM('<main id="rp-pipeline-content"></main>', {
    runScripts: 'outside-only', url: 'http://localhost',
  });
  const win = dom.window;
  win.setInterval = win.setTimeout = win.requestAnimationFrame = () => 0;
  win.fetch = fetchImpl;
  win.state = { statuses: [], pipelineData: [] };
  win._rpPipelineData = [];
  win._pendingApprovals = new Set();
  win._untrackedWarnings = new Map();
  win.esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  win.escJsAttr = win.esc;
  win._helpIcon = () => '';
  win._persistedMsgHtml = () => '';
  win.fmtDate = value => String(value ?? '');
  win.marked = { parse: value => `<p>${String(value ?? '')}</p>` };
  win._dirtyHashes = new Map();
  win._rpNormalizeViewportReason = reason => String(reason || '');
  win.showToast = () => {};
  // #7808 made the review handlers take the single-card patch path
  // (rpPipelinePatchSingleCard), which the app's viewport-transaction module
  // brackets; the harness supplies the same nesting contract.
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
  win._rpDensityMode = 'advanced';
  // A pending_approval card lazily kicks off a sandbox-session fetch that re-renders
  // the whole pipeline panel on completion — unrelated here and undefined outside the
  // full app shell, so no-op it (same reason as completed-card-review-collapsed-7221).
  win.rpPipelineRender = () => {};
  if (approvalCore) {
    // The REAL dashboard predicate, evaluated against the REAL approval registry.
    // The card renderer prefers _apvApprovalInFlight() when it exists, which is how
    // the shipped app wires it (dashboard.html loads pipeline.js in the same realm).
    win.OrbitApprovalSubmission = approvalCore;
    win.eval(extractFunction(dashboardSource, '_apvCore'));
    win.eval(extractFunction(dashboardSource, '_apvApprovalInFlight'));
  }
  return dom;
}

function reviewableItem(overrides = {}) {
  return {
    id: 'orbit-7575', queueRowId: 7777, project: 'orbit', promptNumber: 7575,
    description: 'Acting on a review must not paint the prompt as Approved',
    status: 'pending_approval', section: 'approval', reviewAck: 0, reviewSkipped: 0,
    reviewText: 'Two OPTIONAL findings remain available for reference.',
    content: 'Prompt text for #7575.', time: new Date().toISOString(),
    ...overrides,
  };
}

// The approve control on this card is id="approve-btn-7777". The busy variant is
// emitted with data-rp-approving="1", aria-busy, disabled and the "Approved" label;
// the plain variant is the still-clickable green check button.
function approveControlTag(html) {
  return (html.match(/<button[^>]*id="approve-btn-7777"[^>]*>/) || [null])[0];
}

function assertPlainApproveControl(html, when) {
  assert.equal(/data-rp-approving="1"/.test(html), false, `${when}: the card must not claim an approval is in flight`);
  assert.equal(/>Approved</.test(html), false, `${when}: the "Approved" label must not be painted`);
  const tag = approveControlTag(html);
  assert.ok(tag, `${when}: the approve control must still be rendered`);
  assert.match(tag, /pipelineApproveQueueItem/, `${when}: the approve control must stay the actionable Approve handler`);
  assert.match(tag, /title="Approve"/, `${when}: the approve control must keep its Approve affordance`);
  assert.doesNotMatch(tag, /\bdisabled\b/, `${when}: the approve control must never be disabled while a review is acting`);
}

function assertBusyApproveControl(html, when) {
  assert.match(html, /data-rp-approving="1"/, `${when}: an in-flight approval must still paint the busy control`);
  assert.match(html, />Approved</, `${when}: an in-flight approval must still paint the "Approved" label`);
  const tag = approveControlTag(html);
  assert.ok(tag, `${when}: the busy control must be rendered`);
  assert.match(tag, /\bdisabled\b/, `${when}: the busy control is intentionally not clickable`);
  assert.match(tag, /aria-busy="true"/, `${when}: the busy control must announce its busy state`);
}

// The review handlers fire more than one request (the review POST plus unrelated
// fire-and-forget housekeeping such as /api/dismissed-patterns), so the deferred
// fetch resolves every call — current and future — from one release.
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

function settledReviewResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      entry: { id: 'orbit-7575', queueRowId: 7777, status: 'pending_approval', reviewAck: 1, reviewSkipped: 0 },
    }),
  };
}

const flushOnce = () => new Promise(resolve => setImmediate(resolve));
async function flush(times = 3) {
  for (let i = 0; i < times; i += 1) await flushOnce();
}

const REVIEW_INVOCATIONS = [
  ['apply approve-only', win => win.rpApplyReview(7777, 'approve-only'), '/api/prompts/7777/review-approve-only'],
  ['apply apply-only', win => win.rpApplyReview(7777, 'apply-only'), '/api/prompts/7777/review-apply'],
  ['apply run-original', win => win.rpApplyReview(7777, 'run-original'), '/api/prompts/7777/review-apply'],
  ['apply with no action argument', win => win.rpApplyReview(7777), '/api/prompts/7777/review-apply'],
  ['skip', win => win.rpSkipReview(7777), '/api/prompts/7777/review-skip'],
];

for (const [label, invoke, expectedUrl] of REVIEW_INVOCATIONS) {
  test(`#7575 ${label}: the approve control stays plain before, during, and after the review request`, async () => {
    const fetchImpl = deferredFetch();
    const dom = setup(fetchImpl);
    const win = dom.window;
    try {
      const review = reviewableItem();
      win._rpPipelineData = [review];

      assertPlainApproveControl(win._rpCardHtml(review), 'before the request');

      const request = invoke(win);
      await flush();

      const posts = fetchImpl.calls
        .filter(call => call.init && call.init.method === 'POST')
        .map(call => call.url);
      assert.deepEqual(posts, [expectedUrl], 'the review request must be in flight and unsettled');

      // The card is rendered WHILE the request is pending. This is the assertion the
      // original bug slipped past: only the settled card was ever checked, and the
      // wrong label lived exactly in the unsettled window.
      assertPlainApproveControl(win._rpCardHtml(review), 'while the review request is in flight');

      // The generic mutation guard still blocks duplicate actions during a review;
      // it simply must not decide the approve control's label (the fix is the
      // decoupling, not the removal of the guard).
      assert.equal(win._pendingApprovals.has(7777), true, 'the review request must still take the mutation guard');
      assert.equal(win.applyOptimisticAction(7777, 'reviewAck'), null, 'a duplicate review action must still be blocked');

      fetchImpl.release(settledReviewResponse());
      await request;
      await flush();

      assertPlainApproveControl(win._rpCardHtml(review), 'after the review request settles');
      assert.equal(win._pendingApprovals.has(7777), false, 'the mutation guard must be released once the review settles');
    } finally {
      await flush(2);
      dom.window.close();
    }
  });
}

test('#7575 the generic mutation guard alone never paints Approved through the real dashboard predicate', async () => {
  const dom = setup(deferredFetch(), { approvalCore: freshCore() });
  const win = dom.window;
  try {
    const review = reviewableItem();
    win._rpPipelineData = [review];

    // Exactly the state a review apply leaves behind: the generic guard, held for
    // both the numeric id and its string key, with no approval anywhere.
    win._pendingApprovals.add(7777);
    win._pendingApprovals.add('7777');

    assert.equal(win._apvApprovalInFlight(7777), false, 'a held mutation guard is not an approval');
    assertPlainApproveControl(win._rpCardHtml(review), 'with only the generic mutation guard held');
  } finally {
    await flush(2);
    dom.window.close();
  }
});

test('#7575 a real in-flight approval still paints the busy Approved control on the same card', async () => {
  const core = freshCore();
  const dom = setup(deferredFetch(), { approvalCore: core });
  const win = dom.window;
  try {
    const review = reviewableItem();
    win._rpPipelineData = [review];

    assert.equal(core.beginInFlight(7777), true, 'the approval core takes the row');
    assert.equal(win._apvApprovalInFlight(7777), true, 'the approval registry is the authority');
    assertBusyApproveControl(win._rpCardHtml(review), 'while a real approval is in flight');

    core.endInFlight(7777);
    assertPlainApproveControl(win._rpCardHtml(review), 'after the real approval settles');
  } finally {
    await flush(2);
    dom.window.close();
  }
});

test('#7575 the approval path\u2019s own optimistic marker still paints the busy Approved control', async () => {
  const dom = setup(deferredFetch());
  const win = dom.window;
  try {
    const review = reviewableItem();
    win._rpPipelineData = [review];

    assertPlainApproveControl(win._rpCardHtml(review), 'before the approval marker');

    win._rpApproveOptimisticPendingAdd(7777, 30000);
    assertBusyApproveControl(win._rpCardHtml(review), 'with the approval marker set');

    win._rpApproveOptimisticPendingDelete(7777);
    assertPlainApproveControl(win._rpCardHtml(review), 'after the approval marker is cleared');
  } finally {
    await flush(2);
    dom.window.close();
  }
});

test('#7575 the dashboard approve predicate ignores the generic guard but honours approval sources', () => {
  const guarded = buildDashboardHarness({ pendingApprovals: new Set([271, '271']) });
  assert.equal(
    guarded.api._apvApprovalInFlight(271),
    false,
    'a review/retry/cancel mutation guard must not make the dashboard paint Approved',
  );

  const approving = buildDashboardHarness({ approveOptimisticPending: new Set([271]) });
  assert.equal(
    approving.api._apvApprovalInFlight(271),
    true,
    'the approval path\u2019s own marker must still paint Approved',
  );
});

test('#7575 both approving predicates read only approval sources', () => {
  // A structural lock: the wrong source was a one-line consultation, so a future
  // re-add is an easy regression and must fail here even if no render test runs.
  const start = pipelineSource.indexOf('const isApproving = ');
  const end = pipelineSource.indexOf('const isReconciling = ', start);
  assert.notEqual(start, -1, 'the card renderer must still compute isApproving');
  assert.ok(end > start, 'isReconciling must still follow isApproving');
  const predicate = pipelineSource.slice(start, end);
  assert.doesNotMatch(
    predicate,
    /_pendingApprovals/,
    'the card renderer must not read the generic mutation guard for its approval label',
  );
  assert.match(predicate, /_apvApprovalInFlight/, 'the approval registry must remain a source');
  assert.match(predicate, /_rpApproveOptimisticPending/, 'the approval path\u2019s own marker must remain a source');

  const helper = extractFunction(dashboardSource, '_apvApprovalInFlight');
  assert.doesNotMatch(
    helper,
    /_pendingApprovals/,
    'the dashboard predicate must not read the generic mutation guard either',
  );
  assert.match(helper, /_apvCore/, 'the approval registry must remain the dashboard authority');
});
