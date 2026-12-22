// #7148 — approval submission must not depend on card rendering.
//
// These tests run the ACTUAL handlers. Every function under test is extracted
// verbatim from src/dashboard.html / src/modules/mobile-*.js and evaluated with
// its real collaborators injected, and the approval core itself is the real
// src/modules/approval-submission.cjs evaluated in a fixture-scoped VM. Native
// IPC is a fault-injection seam; successful dispatch uses the production core.
// Behavioral assertions cover requests, guards, controls and messages; the two
// structural checks also prevent re-entry into retired optimistic approval.
//
// The defects reproduced before this prompt, and pinned here:
//   • a rendering exception thrown before submission swallowed the click
//     entirely — no request, a stuck "Approving…" button, a leaked in-flight
//     guard, and no error anywhere;
//   • the failure path ran an optimistic rollback (which could itself throw on
//     a duplicate mounted card) before releasing guards and showing the error;
//   • a client timeout was reported to the operator as "Approval failed", for
//     a request the server may well have applied.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDashboardHarness as buildRawDashboardHarness,
  dashboardSource,
  extractFunction,
  freshCore,
  makeButton,
  mobilePipelineSource,
  mobileProjectsSource,
  okResponse,
  pipelineSource,
  rejectResponse,
} from './helpers/approval-handler-harness.mjs';

// #8007: the fixture supplies IPC outcomes, not a retired HTTP approval route.
// Successful approvals use production main's dispatch classifier. Authorization
// itself is covered by approval-click-7987 with preload, controller and SQLite.
function buildDashboardHarness(overrides = {}) {
  let h;
  const core = freshCore({ requestNative: async identity => {
    h.calls.native.push(JSON.parse(JSON.stringify(identity)));
    if (h.handlers.nativeImpl) return h.handlers.nativeImpl(identity);
    if (identity.action === 'prepared-approval') return { approved: true, ok: true, result: { success: true } };
    return { approved: true, project: identity.project, rowIds: identity.rowIds,
      dispatch: await core.dispatchApprovedRows(identity.project, identity.rowIds, h.deps.fetch) };
  } });
  h = buildRawDashboardHarness({ ...overrides, core });
  h.calls.native = [];
  h.handlers.nativeImpl = overrides.nativeImpl;
  return h;
}

function selectionButton(h, items = [{ project: 'orbit', queueRowId: 1 }]) {
  const button = h.document.createElement('button');
  button.dataset.approvalSelection = JSON.stringify(items);
  return button;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Rendering / control-feedback failure BEFORE submission
// ─────────────────────────────────────────────────────────────────────────────
test('pipeline approve: a control-paint exception before submission does not stop the request', async () => {
  const h = buildDashboardHarness({ rows: [{ queueRowId: 41, id: 'q41', status: 'pending_approval' }] });
  const btn = makeButton(h.document, 41);
  Object.defineProperty(btn, 'innerHTML', {
    configurable: true,
    get() { return 'Approve'; },
    set() { throw new Error('render exploded'); },
  });

  const result = await h.api.pipelineApproveQueueItem('orbit', 41, 'Orbit', '7148', btn);

  assert.equal(h.calls.fetch.length, 1, 'the approval request must still be sent');
  assert.equal(h.calls.fetch[0].url, '/queue/orbit/41/dispatch-approved');
  assert.equal(result.outcome, 'confirmed');
  assert.equal(h.core.isInFlight(41), false, 'the in-flight guard must be released');
  assert.equal(btn.getAttribute('aria-busy'), null, 'the ephemeral in-flight decoration is released');
  assert.equal(btn.getAttribute('data-rp-approving'), null, 'the control is not left mid-approval');
});

test('a control whose label cannot be written is still re-enabled after a refusal', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 43, id: 'q43', status: 'pending_approval' }],
    nativeImpl: async () => ({ approved: false }),
  });
  const btn = makeButton(h.document, 43);
  Object.defineProperty(btn, 'innerHTML', {
    configurable: true,
    get() { return 'Approve'; },
    set() { throw new Error('render exploded'); },
  });

  const result = await h.api.pipelineApproveQueueItem('orbit', 43, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'rejected');
  assert.equal(btn.disabled, false, 'a button that could not be repainted must not stay dead');
  assert.equal(btn.getAttribute('onclick'), 'approve()', 'its click handler comes back');
  assert.equal(btn.getAttribute('aria-busy'), null);
  assert.equal(h.core.isInFlight(43), false);
});

test('project-detail approve: a control-paint exception before submission does not stop the request', async () => {
  const h = buildDashboardHarness({ rows: [{ queueRowId: 42, id: 'q42', status: 'pending_approval' }] });
  const btn = makeButton(h.document, 42);
  Object.defineProperty(btn, 'style', {
    configurable: true,
    get() { throw new Error('style access exploded'); },
  });

  const result = await h.api.pdQueueApproveItem('orbit', 42, 'win1', btn);

  assert.equal(h.calls.fetch.length, 1, 'the approval request must still be sent');
  assert.equal(result.outcome, 'confirmed');
  assert.equal(h.core.isInFlight(42), false);
  assert.equal(h.calls.pdReloads.length, 1, 'the queue tab still reloads');
});

test('approve all: a control-paint exception on one row does not stop that row or its neighbours', async () => {
  const items = [
    { queueRowId: 51, id: 'q51', status: 'pending_approval', project: 'orbit' },
    { queueRowId: 52, id: 'q52', status: 'pending_approval', project: 'orbit' },
  ];
  const h = buildDashboardHarness({ rows: items, pipelineData: items });
  const first = makeButton(h.document, 51);
  makeButton(h.document, 52);
  Object.defineProperty(first, 'innerHTML', {
    configurable: true,
    get() { return 'Approve'; },
    set() { throw new Error('render exploded'); },
  });

  const tally = await h.api.pipelineApproveAllQueued();

  assert.equal(h.calls.fetch.length, 2, 'both rows must be submitted');
  assert.equal(tally.confirmed, 2);
  assert.equal(h.core.inFlightKeys().length, 0, 'no guard may leak');
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Explicit server rejection
// ─────────────────────────────────────────────────────────────────────────────
test('the pressed card acknowledges approval synchronously without a speculative lane transition', async () => {
  let settle;
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 60, id: 'q60', status: 'pending_approval' }],
    fetchImpl: async () => new Promise((resolve) => { settle = resolve; }),
  });
  const btn = makeButton(h.document, 60);

  const pending = h.api.pipelineApproveQueueItem('orbit', 60, 'Orbit', '7148', btn);

  assert.equal(h.calls.fetch.length, 1, 'the request is under way in the click frame');
  assert.equal(btn.innerHTML, 'Approving…', 'the pressed control acknowledges the approval immediately');
  assert.equal(btn.disabled, true, 'the acknowledged control cannot submit a duplicate');
  assert.equal(btn.title, 'Approving this prompt.');
  assert.equal(h.calls.applied.length, 0, 'no lane or queue model projection occurs before server evidence');

  settle(okResponse());
  await pending;
  assert.equal(h.calls.applied.length, 1, 'the confirmed-only transition happens after the response');
});

test('a dispatch 409 preserves approval and shows the exact execution refusal', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 61, id: 'q61', status: 'pending_approval' }],
    fetchImpl: async () => rejectResponse(409, { error: 'Review is still required for this prompt.' }),
  });
  const btn = makeButton(h.document, 61);

  const result = await h.api.pipelineApproveQueueItem('orbit', 61, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.body.dispatchRejected, true);
  assert.deepEqual(
    h.calls.toasts.map((t) => t.msg),
    ['Approved. Dispatch refused: Review is still required for this prompt.'],
  );
  assert.equal(btn.innerHTML, 'Approved', 'saved approval is retained after dispatch refusal');
  assert.equal(btn.disabled, true);
  assert.equal(btn.getAttribute('onclick'), null);
  assert.equal(h.core.isInFlight(61), false);
});

test('a refusal restores the card in place, names the reason, and preserves its scroll container', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 611, id: 'q611', status: 'pending_approval' }],
    nativeImpl: async () => ({ approved: false }),
  });
  const list = h.document.createElement('div');
  list.scrollTop = 640;
  const card = h.document.createElement('article');
  list.appendChild(card);
  h.document.body.appendChild(list);
  const btn = makeButton(h.document, 611, { attach: false });
  card.appendChild(btn);

  const result = await h.api.pipelineApproveQueueItem('orbit', 611, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'rejected');
  assert.equal(btn.innerHTML, 'Approve', 'the original in-place control is restored');
  assert.equal(btn.disabled, false);
  assert.equal(list.scrollTop, 640, 'a refusal does not move the viewport');
  assert.equal(card.querySelector('[role="status"]').textContent, 'Approval refused: Approval was not committed.');
});

test('project-detail preserves approval and reports the dispatch refusal', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 62, id: 'q62', status: 'pending_approval' }],
    fetchImpl: async () => rejectResponse(409, { error: 'Dependency #7100 has not shipped.' }),
  });
  const btn = makeButton(h.document, 62);

  const result = await h.api.pdQueueApproveItem('orbit', 62, 'win1', btn);

  assert.equal(result.outcome, 'confirmed');
  assert.equal(h.calls.toasts[0].msg, 'Approved. Dispatch refused: Dependency #7100 has not shipped.');
  assert.equal(h.calls.pdReloads.length, 1, 'the queue tab reloads on failure too');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Timeout / connection loss after submission
// ─────────────────────────────────────────────────────────────────────────────
test('a timeout after submission is reported as unverified, never as a rejection', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 71, id: 'q71', status: 'pending_approval' }],
    nativeImpl: async () => { throw new Error('The server did not respond in time.'); },
  });
  const btn = makeButton(h.document, 71);

  const result = await h.api.pipelineApproveQueueItem('orbit', 71, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'uncertain');
  assert.equal(h.calls.toasts.length, 1);
  assert.equal(h.calls.toasts[0].msg, h.core.describeOutcome(result));
  assert.equal(h.calls.toasts[0].type, 'warning');
  assert.ok(!h.calls.toasts.some((t) => /Approval failed/.test(t.msg)), 'must not claim the server refused it');
  assert.equal(h.core.isInFlight(71), false, 'the guard must be released');
  assert.equal(btn.disabled, false, 'the control must not stay stuck in "Approving…"');
});

test('a dropped connection on the project-detail surface is reported as unverified', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 72, id: 'q72', status: 'pending_approval' }],
    nativeImpl: async () => { throw new Error('Failed to fetch'); },
  });
  makeButton(h.document, 72);

  const result = await h.api.pdQueueApproveItem('orbit', 72, 'win1', null);

  assert.equal(result.outcome, 'uncertain');
  assert.equal(h.calls.toasts[0].msg, h.core.describeOutcome(result));
  assert.equal(h.calls.pdReloads.length, 1);
});

test('a dispatch 5xx preserves approval and reports unknown launch', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 73, id: 'q73', status: 'pending_approval' }],
    fetchImpl: async () => ({ ok: false, status: 500, statusText: 'Internal Server Error', json: async () => ({ error: 'boom' }) }),
  });
  const result = await h.api.pipelineApproveQueueItem('orbit', 73, 'Orbit', '7148', makeButton(h.document, 73));
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.body.launchUnknown, true);
  assert.equal(h.calls.toasts[0].msg, h.core.describeOutcome(result));
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Malformed successful responses
// ─────────────────────────────────────────────────────────────────────────────
test('an unreadable dispatch response cannot erase approval or invent a launch', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 81, id: 'q81', status: 'pending_approval' }],
    fetchImpl: async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => { throw new SyntaxError('Unexpected token <'); } }),
  });
  const result = await h.api.pipelineApproveQueueItem('orbit', 81, 'Orbit', '7148', makeButton(h.document, 81));
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.body.launchUnknown, true);
  assert.equal(h.calls.applied.length, 0, 'nothing may be applied to the queue model without a readable answer');
  assert.equal(h.calls.titlebar.length, 0, 'no success banner');
  assert.equal(h.calls.toasts[0].msg, h.core.describeOutcome(result));
});

test('a malformed dispatch response retains approval without inventing row state', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 82, id: 'q82', status: 'pending_approval' }],
    fetchImpl: async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => 'approved' }),
  });
  const result = await h.api.pipelineApproveQueueItem('orbit', 82, 'Orbit', '7148', makeButton(h.document, 82));
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.body.launchUnknown, true);
  assert.equal(h.calls.applied.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Rendering failure AFTER confirmed acceptance
// ─────────────────────────────────────────────────────────────────────────────
test('a render exception after the server confirmed does not undo or contradict the approval', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 91, id: 'q91', status: 'pending_approval' }],
    applyConfirmed: () => { throw new Error('duplicate mounted card'); },
  });
  const btn = makeButton(h.document, 91);

  const result = await h.api.pipelineApproveQueueItem('orbit', 91, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'confirmed', 'the approval stays confirmed');
  assert.ok(!h.calls.toasts.some((t) => /Approval failed/.test(t.msg)), 'a render fault is not a rejection');
  assert.ok(!h.calls.toasts.some((t) => t.msg === h.core.UNCERTAIN_MESSAGE), 'a confirmed result is not downgraded to unverified');
  assert.equal(btn.innerHTML, 'Approved', 'the control settles as approved');
  assert.equal(h.core.isInFlight(91), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Cleanup or error-presentation exceptions
// ─────────────────────────────────────────────────────────────────────────────
test('a throwing toast and a throwing cleanup step still release every guard', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 101, id: 'q101', status: 'pending_approval' }],
    nativeImpl: async () => ({ approved: false }),
    toast: () => { throw new Error('toast exploded'); },
    paintMarkerDelete: () => { throw new Error('paint marker delete exploded'); },
  });
  const btn = makeButton(h.document, 101);

  const result = await h.api.pipelineApproveQueueItem('orbit', 101, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'rejected');
  assert.equal(h.core.isInFlight(101), false, 'the in-flight guard survives a throwing cleanup step');
  assert.equal(h.calls.paintMarkerDelete.length, 1, 'the paint-marker release was attempted');
  assert.equal(btn.innerHTML, 'Approve', 'control cleanup still ran after the earlier step threw');
  assert.equal(btn.disabled, false);
});

test('a throwing pre-submission marker does not prevent submission or cleanup', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 102, id: 'q102', status: 'pending_approval' }],
    paintMarkerAddThrows: true,
  });
  const result = await h.api.pipelineApproveQueueItem('orbit', 102, 'Orbit', '7148', makeButton(h.document, 102));
  assert.equal(result.outcome, 'confirmed');
  assert.equal(h.calls.fetch.length, 1);
  assert.equal(h.core.isInFlight(102), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Removed or replaced button / card nodes
// ─────────────────────────────────────────────────────────────────────────────
test('a button removed mid-flight neither throws nor blocks feedback or guard release', async () => {
  let detach = null;
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 111, id: 'q111', status: 'pending_approval' }],
    nativeImpl: async () => { detach(); return { approved: false }; },
  });
  const btn = makeButton(h.document, 111);
  detach = () => btn.remove();

  const result = await h.api.pipelineApproveQueueItem('orbit', 111, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'rejected');
  assert.equal(h.calls.toasts[0].msg, 'Approval failed: Approval was not committed.', 'feedback does not depend on the card still existing');
  assert.equal(h.core.isInFlight(111), false);
});

test('a button replaced by a re-render mid-flight is not repainted from a stale snapshot', async () => {
  let replace = null;
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 112, id: 'q112', status: 'pending_approval' }],
    nativeImpl: async () => { replace(); return { approved: false }; },
  });
  const btn = makeButton(h.document, 112);
  replace = () => {
    btn.remove();
    const fresh = makeButton(h.document, 112);
    fresh.innerHTML = 'Approve (re-rendered)';
  };

  await h.api.pipelineApproveQueueItem('orbit', 112, 'Orbit', '7148', btn);

  const live = h.document.getElementById('approve-btn-112');
  assert.equal(live.innerHTML, 'Approve (re-rendered)', 'the freshly rendered node keeps its own state');
  assert.equal(h.core.isInFlight(112), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Authoritative queue update arriving before the request settles
// ─────────────────────────────────────────────────────────────────────────────
test('cleanup does not restore the unapproved control when a queue update already confirmed approval', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 121, id: 'q121', status: 'pending_approval' }],
  });
  // The queue update lands first; then this client's own request times out.
  h.handlers.nativeImpl = async () => {
    h.rows.set('121', { queueRowId: 121, id: 'q121', status: 'pending', statusLabel: 'Queued', reviewAck: true });
    throw new Error('The server did not respond in time.');
  };
  const btn = makeButton(h.document, 121);

  const result = await h.api.pipelineApproveQueueItem('orbit', 121, 'Orbit', '7148', btn);

  assert.equal(result.outcome, 'uncertain');
  assert.equal(btn.innerHTML, 'Approved', 'cleanup must not repaint the previous unapproved appearance');
  assert.equal(btn.getAttribute('aria-busy'), null, 'the ephemeral in-flight decoration is still released');
  assert.equal(h.core.isInFlight(121), false);
});

test('a still-pending row does get its Approve control back after an unverified outcome', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 122, id: 'q122', status: 'pending_approval' }],
    nativeImpl: async () => { throw new Error('Failed to fetch'); },
  });
  const btn = makeButton(h.document, 122);
  await h.api.pipelineApproveQueueItem('orbit', 122, 'Orbit', '7148', btn);
  assert.equal(btn.innerHTML, 'Approve');
  assert.equal(btn.disabled, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Repeated clicks and retries
// ─────────────────────────────────────────────────────────────────────────────
test('a second click while the first is in flight sends no second request', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 131, id: 'q131', status: 'pending_approval' }],
    fetchImpl: async () => { await gate; return okResponse(); },
  });
  const btn = makeButton(h.document, 131);

  const first = h.api.pipelineApproveQueueItem('orbit', 131, 'Orbit', '7148', btn);
  const second = await h.api.pipelineApproveQueueItem('orbit', 131, 'Orbit', '7148', btn);
  assert.equal(second.outcome, 'skipped', 'the duplicate click is dropped');
  assert.equal(h.calls.fetch.length, 1, 'exactly one approval request');
  release();
  const firstResult = await first;
  assert.equal(firstResult.outcome, 'confirmed');
  assert.equal(h.calls.fetch.length, 1);
  assert.equal(h.core.isInFlight(131), false);
});

test('the duplicate guard survives a detached button — it is not stored on the DOM', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 132, id: 'q132', status: 'pending_approval' }],
    fetchImpl: async () => { await gate; return okResponse(); },
  });
  const btn = makeButton(h.document, 132);
  const first = h.api.pipelineApproveQueueItem('orbit', 132, 'Orbit', '7148', btn);
  btn.remove();
  const fresh = makeButton(h.document, 132); // a re-render with a clean dataset
  const second = await h.api.pipelineApproveQueueItem('orbit', 132, 'Orbit', '7148', fresh);
  assert.equal(second.outcome, 'skipped');
  assert.equal(h.calls.fetch.length, 1);
  release();
  await first;
});

test('an explicit rejection leaves the row retryable, and the retry submits exactly once', async () => {
  let attempt = 0;
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 133, id: 'q133', status: 'pending_approval' }],
    nativeImpl: async identity => {
      attempt += 1;
      return attempt === 1 ? { approved: false } : { approved: true, project: identity.project, rowIds: identity.rowIds };
    },
  });
  const btn = makeButton(h.document, 133);
  const rejected = await h.api.pipelineApproveQueueItem('orbit', 133, 'Orbit', '7148', btn);
  assert.equal(rejected.outcome, 'rejected');
  const retried = await h.api.pipelineApproveQueueItem('orbit', 133, 'Orbit', '7148', btn);
  assert.equal(retried.outcome, 'confirmed');
  assert.equal(h.calls.native.length, 2, 'one request per settled click, no extras');
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. Approve All with mixed results and an exception on an early item
// ─────────────────────────────────────────────────────────────────────────────
test('approve all reports confirmed, refused, unverified and skipped project selections separately', async () => {
  const items = [
    { queueRowId: 201, status: 'pending_approval', project: 'orbit' },
    { queueRowId: 202, status: 'pending_approval', project: 'refused' },
    { queueRowId: 203, status: 'pending_approval', project: 'lost' },
    { queueRowId: 204, status: 'pending_approval', project: 'orbit', complexity: 'high' },
  ];
  const h = buildDashboardHarness({ rows: items, pipelineData: items, nativeImpl: async identity => {
    if (identity.project === 'refused') return { approved: false };
    if (identity.project === 'lost') throw new Error('connection lost');
    return { approved: true, project: identity.project, rowIds: identity.rowIds };
  } });
  const tally = await h.api.pipelineApproveAllQueued();
  assert.deepEqual(tally, { confirmed: 1, rejected: 1, uncertain: 1, skipped: 1 });
  assert.match(h.calls.toasts[0].msg, /orbit: Approved/);
  assert.match(h.calls.toasts[0].msg, /refused: Approval failed: Approval was not committed/);
  assert.match(h.calls.toasts[0].msg, /lost: Approval status not confirmed: connection lost/);
  assert.deepEqual(h.calls.native.map(x => x.rowIds), [[201], [202], [203]]);
  assert.equal(h.core.inFlightKeys().length, 0);
});

test('bulk refresh and toast faults cannot discard the saved result or strand later rows', async () => {
  for (const surface of ['pipeline', 'project']) {
    const items = [211, 212, 213].map(queueRowId => ({ queueRowId, status: 'pending_approval', project: 'orbit' }));
    let refreshFaults = 0, toastFaults = 0;
    const h = buildDashboardHarness({ rows: items, pipelineData: items,
      refresh: () => { refreshFaults++; throw new Error('bulk render fault'); },
      toast: () => { toastFaults++; throw new Error('bulk toast fault'); },
    });
    const result = surface === 'pipeline' ? await h.api.pipelineApproveAllQueued()
      : await h.api.pdQueueApproveAll('orbit', selectionButton(h, items));
    assert.equal((result.tally || result).confirmed, 3, 'presentation cannot discard approval truth');
    assert.equal(h.calls.fetch.length, 3, 'every selected row is dispatched');
    assert.equal(refreshFaults, 2, 'both real refresh paths were exercised');
    assert.equal(toastFaults, 1, 'the real feedback path was exercised');
    assert.equal(h.core.inFlightKeys().length, 0);
  }
});

test('approve all skips rows already in flight instead of double-submitting them', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const items = [
    { queueRowId: 221, id: 'q221', status: 'pending_approval', project: 'orbit' },
    { queueRowId: 222, id: 'q222', status: 'pending_approval', project: 'orbit' },
  ];
  const h = buildDashboardHarness({
    rows: items,
    pipelineData: items,
    fetchImpl: async (url) => { if (url.includes('/221/')) await gate; return okResponse(); },
  });
  for (const item of items) makeButton(h.document, item.queueRowId);

  const single = h.api.pipelineApproveQueueItem('orbit', 221, 'Orbit', '221', h.document.getElementById('approve-btn-221'));
  const tally = await h.api.pipelineApproveAllQueued();
  assert.equal(tally.confirmed, 1, 'only the row that was not already in flight');
  assert.equal(h.calls.fetch.filter((c) => c.url.includes('/221/')).length, 1, 'no duplicate approval effect for the in-flight row');
  release();
  await single;
  assert.equal(h.core.inFlightKeys().length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// project-detail "Approve all" (rendered selection, native project batches)
// ─────────────────────────────────────────────────────────────────────────────
test('project-detail approve all preserves saved approval and reports partial dispatch honestly', async () => {
  const h = buildDashboardHarness({ fetchImpl: async url => url.includes('/2/')
    ? rejectResponse(409, { error: 'runner unavailable' }) : okResponse() });
  const result = await h.api.pdQueueApproveAll('orbit', selectionButton(h,
    [1, 2, 3].map(queueRowId => ({ project: 'orbit', queueRowId }))));
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.tally.confirmed, 3);
  assert.deepEqual(Array.from(result.dispatchOutcomes, x => x.outcome), ['confirmed', 'rejected', 'confirmed']);
  assert.match(h.calls.toasts[0].msg, /Approved\. Dispatch refused: runner unavailable/);
  assert.equal(h.calls.fetch.length, 3);
  assert.ok(h.calls.refreshes >= 2);
});

test('project-detail approve all reports an unverified batch as unverified', async () => {
  const h = buildDashboardHarness({
    nativeImpl: async () => { throw new Error('connection lost'); },
  });
  const result = await h.api.pdQueueApproveAll('orbit', selectionButton(h));
  assert.equal(result.outcome, 'uncertain');
  assert.equal(h.calls.toasts[0].msg, h.core.describeOutcome(result));
  assert.ok(h.calls.refreshes >= 2, 'the queue is reconciled even when the outcome is unknown');
});

// ─────────────────────────────────────────────────────────────────────────────
// Dependency-wait approvals still settle as approvals
// ─────────────────────────────────────────────────────────────────────────────
test('a dependency-blocked approval is a confirmed approval, not a failure', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 231, id: 'q231', status: 'pending_approval' }],
    fetchImpl: async () => okResponse({
      waiting: true,
      waitingFor: ['#7100'],
      entry: {
        status: 'waiting',
        dispatchEligibility: { eligible: true, authority: 'human_approved' },
      },
    }),
  });
  const result = await h.api.pipelineApproveQueueItem('orbit', 231, 'Orbit', '7148', makeButton(h.document, 231));
  assert.equal(result.outcome, 'confirmed');
  assert.equal(h.calls.applied.length, 1);
  assert.equal(h.calls.applied[0].serverItem.status, 'waiting');
  assert.equal(h.calls.applied[0].serverItem.dispatchEligibility.eligible, true);
  assert.equal(h.calls.applied[0].serverItem.preApproved, undefined);
  assert.equal(h.calls.toasts[0].msg, 'Approved — waiting for a dependency to finish first.');
});

// ─────────────────────────────────────────────────────────────────────────────
// Nothing is projected before the server answers
// ─────────────────────────────────────────────────────────────────────────────
test('no queue state is touched before the response arrives', async () => {
  let observedDuringFlight = null;
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 241, id: 'q241', status: 'pending_approval' }],
  });
  h.handlers.fetchImpl = async () => {
    observedDuringFlight = {
      applied: h.calls.applied.length,
      status: h.rows.get('241').status,
    };
    return okResponse();
  };
  await h.api.pipelineApproveQueueItem('orbit', 241, 'Orbit', '7148', makeButton(h.document, 241));
  assert.deepEqual(observedDuringFlight, { applied: 0, status: 'pending_approval' },
    'the row must still be awaiting approval while the request is in flight');
  assert.equal(h.calls.applied.length, 1, 'the row moves only on server evidence');
});

// ─────────────────────────────────────────────────────────────────────────────
// Repeated fault-injection stress, individual + batch, queue updates interleaved
// ─────────────────────────────────────────────────────────────────────────────
test('fault-injection stress: no leaked guards, stuck controls, false rejections or stranded items', async () => {
  const FAULTS = [
    'ok', 'reject', 'timeout', 'malformed', 'server-error',
    'render-before', 'render-after', 'toast-throws', 'node-removed', 'queue-update-first',
  ];
  const exercised = new Set();

  for (let round = 0; round < 30; round += 1) {
    const rowIds = [1000 + round * 10, 1001 + round * 10, 1002 + round * 10];
    const items = rowIds.map((id) => ({ queueRowId: id, id: `q${id}`, status: 'pending_approval', project: 'orbit' }));
    const faultFor = new Map(rowIds.map((id, index) => [String(id), FAULTS[(round + index) % FAULTS.length]]));

    const h = buildDashboardHarness({ rows: items, pipelineData: items });
    const buttons = new Map(rowIds.map((id) => [String(id), makeButton(h.document, id)]));

    h.handlers.applyConfirmed = (queueRowId) => {
      if (faultFor.get(String(queueRowId)) === 'render-after') { exercised.add('render-after'); throw new Error('render-after fault'); }
      return true;
    };
    h.handlers.toast = (msg) => {
      if ([...faultFor.values()].includes('toast-throws')) { exercised.add('toast-throws'); throw new Error('toast fault'); }
    };
    h.handlers.fetchImpl = async (url) => {
      const id = String(url.split('/')[3]);
      const fault = faultFor.get(id);
      if (['ok', 'reject', 'timeout', 'malformed', 'server-error', 'node-removed', 'queue-update-first'].includes(fault)) exercised.add(fault);
      if (fault === 'node-removed') buttons.get(id).remove();
      if (fault === 'queue-update-first') h.rows.set(id, { queueRowId: Number(id), id: `q${id}`, status: 'pending', reviewAck: true });
      if (fault === 'timeout') throw new Error('The server did not respond in time.');
      if (fault === 'reject') return rejectResponse(409, { error: 'nope' });
      if (fault === 'server-error') return { ok: false, status: 503, statusText: 'Unavailable', json: async () => ({}) };
      if (fault === 'malformed') return { ok: true, status: 200, statusText: 'OK', json: async () => { throw new SyntaxError('bad'); } };
      return okResponse();
    };
    for (const [id, fault] of faultFor) {
      if (fault !== 'render-before') continue;
      Object.defineProperty(buttons.get(id), 'innerHTML', {
        configurable: true,
        get() { return 'Approve'; },
        set() { exercised.add('render-before'); throw new Error('render-before fault'); },
      });
    }

    // Individual click on the first row, batch on the rest, overlapping.
    const individual = h.api.pipelineApproveQueueItem('orbit', rowIds[0], 'Orbit', String(rowIds[0]), buttons.get(String(rowIds[0])));
    const batch = h.api.pipelineApproveAllQueued();
    const [single, tally] = await Promise.all([individual, batch]);

    assert.equal(single.outcome, 'confirmed', `round ${round}: saved approval was lost`);
    assert.equal(h.core.inFlightKeys().length, 0, `round ${round}: leaked in-flight guard`);

    // Every eligible row was submitted at least once — nothing stranded.
    for (const id of rowIds) {
      const attempts = h.calls.fetch.filter((c) => c.url.includes(`/${id}/`)).length;
      assert.equal(attempts, 1, `round ${round}: row ${id} must dispatch exactly once`);
    }

    // No control left stuck mid-action.
    for (const [id, btn] of buttons) {
      if (!btn.isConnected) continue;
      assert.equal(btn.getAttribute('aria-busy'), null, `round ${round}: row ${id} left aria-busy`);
      assert.equal(btn.getAttribute('data-rp-approving'), null, `round ${round}: row ${id} left mid-approval`);
      const settledApproved = String(rowIds[0]) === id; // the single click committed before dispatch
      if (!settledApproved) {
        assert.equal(btn.disabled, false, `round ${round}: row ${id} left disabled without a confirmed approval`);
      }
    }

    // All approvals in this matrix committed before dispatch or rendering faults.
    assert.ok(!h.calls.toasts.some(t => /Approval failed|Approval status not confirmed/.test(t.msg)),
      `round ${round}: saved approval was contradicted by feedback`);

    const total = tally.confirmed + tally.rejected + tally.uncertain + tally.skipped;
    assert.equal(tally.confirmed, 2, `round ${round}: batch approval was lost`);
    assert.equal(total, 2, `round ${round}: batch lost items (${JSON.stringify(tally)})`);
    h.dom.window.close();
  }
  assert.deepEqual([...exercised].sort(), [...FAULTS].sort(), 'every fault reached its actual injection point');
});

// ─────────────────────────────────────────────────────────────────────────────
// Mobile surfaces
// ─────────────────────────────────────────────────────────────────────────────
function buildMobilePipelineHarness(overrides = {}) {
  const core = freshCore();
  const toasts = [];
  const calls = [];
  const g = {
    OrbitApprovalSubmission: core,
    pipelineApproveQueueItem: overrides.approve || (async () => ({ outcome: 'confirmed' })),
  };
  const deps = {
    g,
    _toast: (msg, type, project) => toasts.push({ msg, type, project }),
    _shell: () => null,
    _doRefresh: () => calls.push('refresh'),
  };
  const body = ['_approvalCore', '_reportApprovalOutcome', '_approveOne', '_approveAll']
    .map((name) => extractFunction(mobilePipelineSource, name)).join('\n\n');
  const names = Object.keys(deps);
  const factory = new Function(...names, `${body}\nreturn { _approveOne, _approveAll };`);
  return { api: factory(...names.map((n) => deps[n])), toasts, core, calls };
}

test('mobile pipeline: a refused approval is reported as refused, not as approved', async () => {
  const h = buildMobilePipelineHarness({
    approve: async () => ({ outcome: 'rejected', reason: 'review required' }),
  });
  const settled = await h.api._approveOne('orbit', 301, 'Orbit', '301', null);
  assert.equal(settled, 'rejected');
  assert.equal(h.toasts[0].msg, 'Approval failed: review required');
});

test('mobile pipeline: an unverified approval is reported as unverified', async () => {
  const h = buildMobilePipelineHarness({
    approve: async () => ({ outcome: 'uncertain', reason: 'timeout' }),
  });
  const settled = await h.api._approveOne('orbit', 302, 'Orbit', '302', null);
  assert.equal(settled, 'uncertain');
  assert.equal(h.toasts[0].msg, h.core.UNCERTAIN_MESSAGE);
});

test('mobile pipeline approve all: one throwing item does not strand the rest, and the tally is mixed', async () => {
  const seen = [];
  const h = buildMobilePipelineHarness({
    approve: async (project, queueRowId) => {
      seen.push(queueRowId);
      if (queueRowId === 2) throw new Error('boom');
      if (queueRowId === 3) return { outcome: 'rejected', reason: 'nope' };
      if (queueRowId === 4) return { outcome: 'uncertain', reason: 'timeout' };
      return { outcome: 'confirmed' };
    },
  });
  const tally = await h.api._approveAll([1, 2, 3, 4, 5].map((n) => ({ project: 'orbit', queueRowId: n })));
  assert.deepEqual(seen, [1, 2, 3, 4, 5], 'every item is attempted');
  assert.deepEqual(tally, { confirmed: 2, rejected: 1, uncertain: 2, skipped: 0 });
});

function buildMobileProjectsHarness(fetchImpl, requestNative) {
  const nativeCalls = [];
  const core = freshCore({ requestNative: requestNative && (async identity => {
    nativeCalls.push(identity);
    return requestNative(identity);
  }) });
  const toasts = [];
  const loads = [];
  const fetchCalls = [];
  const g = {
    OrbitApprovalSubmission: core,
    fetch: async (url, init) => { fetchCalls.push({ url, init }); return fetchImpl(url, init); },
  };
  const deps = {
    g,
    _toast: (msg, type, slug) => toasts.push({ msg, type, slug }),
    _postJson: async () => ({}),
    _loadQueue: (slug, force) => loads.push({ slug, force }),
  };
  const body = extractFunction(mobileProjectsSource, '_approveQueue');
  const names = Object.keys(deps);
  const factory = new Function(...names, `${body}\nreturn { _approveQueue };`);
  return { api: factory(...names.map((n) => deps[n])), toasts, loads, fetchCalls, nativeCalls, core };
}

test('mobile projects without desktop authority refuse approval and still reload', async () => {
  const h = buildMobileProjectsHarness(async () => { throw new Error('must not use raw approval HTTP'); });
  const result = await h.api._approveQueue('orbit', 401, null);
  assert.equal(result.outcome, 'rejected');
  assert.match(h.toasts[0].msg, /Approve click in Orbit desktop/);
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.loads.length, 1);
  assert.equal(h.core.isInFlight(401), false);
});

test('mobile projects: a desktop refusal restores retryability without a raw HTTP request', async () => {
  const h = buildMobileProjectsHarness(async () => assert.fail('raw approval request'), async () => ({ approved: false }));
  const result = await h.api._approveQueue('orbit', 402, null);
  assert.equal(result.outcome, 'rejected');
  assert.equal(h.toasts[0].msg, 'Approval failed: Approval was not committed.');
  assert.equal(h.core.isInFlight(402), false);
});

test('mobile projects: a control that cannot be painted still submits', async () => {
  const h = buildMobileProjectsHarness(async () => assert.fail('raw approval request'), async identity => ({ approved: true, project: identity.project, rowIds: identity.rowIds }));
  const brokenButton = { setAttribute() { throw new Error('paint exploded'); } };
  const result = await h.api._approveQueue('orbit', 403, brokenButton);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(h.nativeCalls.length, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// The removed machinery must stay removed, with no orphaned callers
// ─────────────────────────────────────────────────────────────────────────────
test('applyOptimisticAction refuses approvals instead of silently re-coupling them', () => {
  const body = extractFunction(pipelineSource, 'applyOptimisticAction');
  const fn = new Function('console', `${body}\nreturn applyOptimisticAction;`)({ warn: () => {} });
  assert.equal(fn(7148, 'approve'), null, 'approve must not go back through the optimistic plumbing');
});

test('every approval entry point reaches the shared core, and none re-enters optimistic approval', () => {
  const entryPoints = ['pipelineApproveQueueItem', 'pipelineApproveAllQueued', 'pdQueueApproveItem', 'pdQueueApproveAll'];
  for (const name of entryPoints) {
    const body = extractFunction(dashboardSource, name);
    assert.ok(
      /_apvRunApproval|_apvCore\(\)/.test(body),
      `${name} must submit through the shared approval core`,
    );
    assert.ok(
      !/applyOptimisticAction\s*\(/.test(body),
      `${name} must not call applyOptimisticAction`,
    );
    assert.ok(
      !/_rpRollbackOptimisticAction\s*\(/.test(body),
      `${name} must not carry an approval rollback`,
    );
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Identity-only native requests and server-side idempotency
// ─────────────────────────────────────────────────────────────────────────────
test('desktop submits exact identities without trusting renderer review headers as authority', async () => {
  const h = buildDashboardHarness({ rows: [{ queueRowId: 251, id: 'q251', status: 'pending_approval' }] });
  h.deps._rpCardFirstSeen.set('q251', 1750000000000);
  await h.api.pipelineApproveQueueItem('orbit', 251, 'Orbit', '7148', makeButton(h.document, 251));
  assert.deepEqual(h.calls.native, [{ action: 'approve', project: 'orbit', rowIds: [251] }]);
  assert.equal(h.calls.fetch[0].url, '/queue/orbit/251/dispatch-approved');
  assert.equal(h.calls.fetch[0].init.headers, undefined);
});

test('an already-approved server response is reported as approved without a second banner', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 252, id: 'q252', status: 'pending_approval' }],
    fetchImpl: async () => okResponse({ alreadyApproved: true, entry: { status: 'pending', statusLabel: 'Queued' } }),
  });
  const result = await h.api.pipelineApproveQueueItem('orbit', 252, 'Orbit', '7148', makeButton(h.document, 252));
  assert.equal(result.outcome, 'confirmed', 'server-side idempotency is a success, not a failure');
  assert.equal(h.calls.titlebar.length, 0, 'no duplicate "approved" banner for a repeat');
  assert.equal(h.calls.applied.length, 1, 'the row still settles from the server answer');
});

test('every desktop approval surface uses native identities and post-approval dispatch', async () => {
  for (const surface of ['pipeline', 'detail', 'batch']) {
    const h = buildDashboardHarness({ rows: [{ queueRowId: 261, id: 'q261', status: 'pending_approval' }] });
    if (surface === 'pipeline') await h.api.pipelineApproveQueueItem('orbit', 261, 'Orbit', '7148', makeButton(h.document, 261));
    if (surface === 'detail') await h.api.pdQueueApproveItem('orbit', 261, 'win1', makeButton(h.document, 261));
    if (surface === 'batch') await h.api.pdQueueApproveAll('orbit', selectionButton(h, [{ project: 'orbit', queueRowId: 261 }]));
    assert.deepEqual(h.calls.native, [{ action: 'approve', project: 'orbit', rowIds: [261] }]);
    assert.deepEqual(h.calls.fetch.map(x => x.url), ['/queue/orbit/261/dispatch-approved']);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Renderers must see an in-flight approval, whatever the DOM is doing
// ─────────────────────────────────────────────────────────────────────────────
test('a re-render during an in-flight approval draws the busy state, not a live Approve button', async () => {
  let observedDuringFlight = null;
  const h = buildDashboardHarness({ rows: [{ queueRowId: 271, id: 'q271', status: 'pending_approval' }] });
  h.handlers.fetchImpl = async () => {
    observedDuringFlight = h.api._apvApprovalInFlight(271);
    return okResponse();
  };

  assert.equal(h.api._apvApprovalInFlight(271), false, 'idle rows are not busy');
  await h.api.pipelineApproveQueueItem('orbit', 271, 'Orbit', '7148', makeButton(h.document, 271));

  assert.equal(observedDuringFlight, true, 'a renderer running mid-flight sees the approval');
  assert.equal(h.api._apvApprovalInFlight(271), false, 'and stops seeing it once the row settles');
});

// ─────────────────────────────────────────────────────────────────────────────
// Gate 1 coordinator approval
// ─────────────────────────────────────────────────────────────────────────────
test('gate 1: a coordinator-view rendering fault does not stop the request or the start', async () => {
  const h = buildDashboardHarness({
    gate1Cache: { 55: { title: 'Nightly sweep', project: 'orbit' } },
    coordModeShow: () => { throw new Error('coordinator view exploded'); },
  });
  const btn = h.document.createElement('button');
  btn.id = 'gate1-approve-55';
  btn.innerHTML = 'Looks Good — Start';
  h.document.body.appendChild(btn);

  const result = await h.api.gate1Approve(55);

  assert.equal(h.calls.native.length, 1, 'the request is sent');
  assert.deepEqual(h.calls.native[0], { action: 'prepared-approval', kind: 'coordinator', id: 55 });
  assert.equal(result.outcome, 'confirmed');
  assert.ok(h.calls.toasts.some((t) => t.msg === 'Job started — switching to Coordinator view.'));
  assert.ok(!h.calls.toasts.some((t) => /Approval failed/.test(t.msg)), 'a view fault is not a refusal');
  assert.equal(h.core.isInFlight('gate1:55'), false);
});

test('gate 1: a dropped connection is unverified and the control comes back', async () => {
  const h = buildDashboardHarness({ nativeImpl: async () => { throw new Error('Failed to fetch'); } });
  const btn = h.document.createElement('button');
  btn.id = 'gate1-approve-56';
  btn.innerHTML = 'Looks Good — Start';
  h.document.body.appendChild(btn);

  const result = await h.api.gate1Approve(56);

  assert.equal(result.outcome, 'uncertain');
  assert.equal(h.calls.toasts[0].msg, h.core.describeOutcome(result));
  assert.equal(btn.disabled, false);
  assert.equal(btn.innerHTML, 'Looks Good — Start');
  assert.equal(h.core.isInFlight('gate1:56'), false);
  assert.ok(h.calls.coordinatorRefreshes >= 1, 'the coordinator list is reconciled even when unverified');
});

test('gate 1: an unconfirmed preparation never claims a start or switches the view', async () => {
  const h = buildDashboardHarness({
    nativeImpl: async () => ({ ok: false, result: { error: 'Subtasks are still being planned.' } }),
  });
  const result = await h.api.gate1Approve(57);
  assert.equal(result.outcome, 'uncertain');
  assert.equal(result.reason, 'Subtasks are still being planned.');
  assert.equal(h.calls.toasts[0].msg, h.core.UNCERTAIN_MESSAGE);
  assert.equal(h.calls.coordViewSwitches, undefined, 'a refused gate never switches to Coordinator view');
});

// ─────────────────────────────────────────────────────────────────────────────
// Staged-prompt approval
// ─────────────────────────────────────────────────────────────────────────────
test('staged approval: a timeout is unverified and the pipeline still refreshes', async () => {
  const h = buildDashboardHarness({ fetchImpl: async () => { throw new Error('timed out'); } });
  const result = await h.api.pipelineApproveStaged('stage-9', 'orbit');
  assert.equal(result.outcome, 'uncertain');
  assert.equal(h.calls.toasts[0].msg, h.core.UNCERTAIN_MESSAGE);
  assert.ok(h.calls.refreshes >= 1);
});

test('staged approval: a confirmed response reports success and refreshes', async () => {
  const h = buildDashboardHarness({ fetchImpl: async () => okResponse({ ok: true }) });
  const result = await h.api.pipelineApproveStaged('stage-10', 'orbit');
  assert.equal(result.outcome, 'confirmed');
  assert.equal(h.calls.fetch[0].url, '/stage/orbit/approve/stage-10');
  assert.equal(h.calls.toasts[0].msg, 'Prompt approved — waiting for AI to queue it.');
  assert.ok(h.calls.refreshes >= 1);
});

test('approve all does not repaint a button resolved by an ambiguous id', async () => {
  const items = [
    { queueRowId: 281, id: 'q281', status: 'pending_approval', project: 'orbit' },
    { queueRowId: 282, id: 'q282', status: 'pending_approval', project: 'orbit' },
  ];
  const h = buildDashboardHarness({ rows: items, pipelineData: items });
  // id="approve-btn-<rowId>" is rendered by several panels at once, so the same
  // id can be in the document twice. Neither copy may be touched by the batch.
  const first = makeButton(h.document, 281);
  const duplicate = makeButton(h.document, 281);
  duplicate.innerHTML = 'Approve (other panel)';
  makeButton(h.document, 282);

  const tally = await h.api.pipelineApproveAllQueued();

  assert.equal(tally.confirmed, 2);
  assert.equal(first.innerHTML, 'Approve', 'the batch paints no per-row button');
  assert.equal(duplicate.innerHTML, 'Approve (other panel)', 'and certainly not one in another panel');
  assert.equal(first.disabled, false);
  assert.equal(duplicate.disabled, false);
  assert.equal(h.core.inFlightKeys().length, 0);
});

// Preserve coverage on both sides of the commit boundary. Dispatch evidence
// cannot stand in for an absent, corrupt or mismatched native receipt result.
test('unreadable or mismatched IPC results restore the control without inventing approval', async () => {
  for (const settlement of [null, 'approved', {},
    { approved: true, project: 'other', rowIds: [501] },
    { approved: true, project: 'orbit', rowIds: [502] }]) {
    const h = buildDashboardHarness({ nativeImpl: async () => settlement });
    const button = makeButton(h.document, 501);
    const result = await h.api.pipelineApproveQueueItem('orbit', 501, 'Orbit', '501', button);
    assert.equal(result.outcome, 'uncertain');
    assert.equal(button.disabled, false);
    assert.equal(button.innerHTML, 'Approve');
    assert.equal(h.calls.fetch.length, 0);
    assert.equal(h.calls.applied.length, 0);
    assert.equal(h.calls.titlebar.length, 0);
    assert.equal(h.core.isInFlight(501), false);
    assert.match(h.calls.toasts[0].msg, /Approval status not confirmed/);
    h.dom.window.close();
  }
});

test('project bulk with no rendered selection submits nothing and still reconciles', async () => {
  const h = buildDashboardHarness();
  const result = await h.api.pdQueueApproveAll('orbit', selectionButton(h, []));
  assert.equal(result.outcome, 'rejected');
  assert.equal(h.calls.native.length, 0);
  assert.equal(h.calls.fetch.length, 0);
  assert.equal(h.calls.refreshes, 2);
});

test('gate 1 saved approval with failed execution stays Approved without a fictitious start', async () => {
  const h = buildDashboardHarness({ nativeImpl: async () => ({ approved: true, ok: false,
    result: { error: 'Execution response lost.' } }) });
  const button = makeButton(h.document, 58);
  button.id = 'gate1-approve-58';
  const result = await h.api.gate1Approve(58);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.body.launchUnknown, true);
  assert.equal(button.innerHTML, 'Approved');
  assert.equal(button.disabled, true);
  assert.equal(h.calls.coordViewSwitches, undefined);
  assert.equal(h.core.isInFlight('gate1:58'), false);
  assert.equal(h.calls.toasts[0].msg, 'Approved. Execution response lost.');
});

test('mobile project desktop IPC loss remains uncertain and reloads without raw HTTP fallback', async () => {
  const h = buildMobileProjectsHarness(async () => assert.fail('raw approval HTTP'),
    async () => { throw new Error('Desktop response lost.'); });
  const result = await h.api._approveQueue('orbit', 404, null);
  assert.equal(result.outcome, 'uncertain');
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.nativeCalls.length, 1);
  assert.equal(h.loads.length, 1);
  assert.equal(h.core.isInFlight(404), false);
  assert.equal(result.reason, 'Desktop response lost.');
  assert.equal(h.toasts[0].msg, h.core.UNCERTAIN_MESSAGE);
});

test('native fixture scope cannot grant authority to another fixture', async () => {
  const authorized = buildDashboardHarness();
  const absent = freshCore({ requestNative: undefined });
  const result = await absent.submitApproval({ url: '/queue/orbit/601/approve' });
  assert.equal(result.outcome, 'rejected');
  assert.equal(authorized.calls.native.length, 0);
  assert.equal((await authorized.api.pipelineApproveQueueItem('orbit', 601, 'Orbit', '601')).outcome, 'confirmed');
});
