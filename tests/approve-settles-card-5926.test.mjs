// A successful approve must settle the card immediately (2026-07-30).
//
// "I approved 3 blc prompts...they flipped...and disappeared. then they
//  eventually reappeared in the queue"
// "I still click approve but it visually doesn't change. about a MINUTE later,
//  then it switches over to running."
//
// The original defect: the success path was gated on isCoordinatorPrompt, so an
// ORDINARY prompt stayed in the approve-pending set after a successful approve.
// While a row sat in that set its SSE card patches were dropped, and only a
// user-initiated refresh cleared it — the card froze until the next poll, and
// the button label admitted it: "Approved — click Refresh to update".
//
// #7148 rewrote how approval reaches the card. The card no longer moves
// speculatively at click time and there is no optimistic rollback; the row is
// applied from the server's own answer, and the ephemeral in-flight paint
// marker is released unconditionally whatever the outcome. The invariants this
// file has always protected are unchanged and are now checked by running the
// real handler rather than by reading its source:
//
//   • a successful approve releases the in-flight marker for EVERY prompt;
//   • settling is a targeted single-row update, never a whole-pipeline refresh
//     (re-laying out every card to move one row is what made the list leap);
//   • the operator is never told to press Refresh;
//   • the failure path restores the button and releases every guard.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDashboardHarness,
  dashboardSource,
  extractFunction,
  makeButton,
  rejectResponse,
} from './helpers/approval-handler-harness.mjs';

test('a successful approve releases the in-flight marker for EVERY prompt', async () => {
  const h = buildDashboardHarness({ rows: [{ queueRowId: 5926, id: 'q5926', status: 'pending_approval' }] });
  const btn = makeButton(h.document, 5926);

  const result = await h.api.pipelineApproveQueueItem('blc', 5926, 'BLC', '1125', btn);

  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(h.calls.paintMarkerDelete, ['5926'], 'the ephemeral marker is released on success');
  assert.equal(h.core.isInFlight(5926), false, 'and so is the duplicate-click guard');
});

test('the row settles from the server answer, without a whole-pipeline refresh', async () => {
  const h = buildDashboardHarness({ rows: [{ queueRowId: 5927, id: 'q5927', status: 'pending_approval' }] });

  await h.api.pipelineApproveQueueItem('blc', 5927, 'BLC', '1126', makeButton(h.document, 5927));

  assert.equal(h.calls.applied.length, 1, 'exactly one targeted row update');
  assert.equal(h.calls.applied[0].serverItem.status, 'pending');
  assert.equal(h.calls.applied[0].serverItem.reviewAck, true);
  assert.equal(h.calls.fullRefreshes, 0, 'a full refresh would re-lay-out every card and make the list jump');
  assert.equal(h.rows.get('5927').status, 'pending', 'the local model reflects the confirmed row');
});

test('the operator is never told to press Refresh', async () => {
  const h = buildDashboardHarness({ rows: [{ queueRowId: 5928, id: 'q5928', status: 'pending_approval' }] });
  const btn = makeButton(h.document, 5928);

  await h.api.pipelineApproveQueueItem('blc', 5928, 'BLC', '1127', btn);

  const shown = [...h.calls.toasts.map((t) => t.msg), ...h.calls.titlebar, btn.innerHTML];
  for (const message of shown) {
    assert.ok(!/click Refresh to update/i.test(String(message)), `"${message}" documented the bug`);
  }
  assert.equal(btn.innerHTML, 'Approved');
});

test('the failure path restores the button and releases every guard', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 5929, id: 'q5929', status: 'pending_approval' }],
    fetchImpl: async () => rejectResponse(409, { error: 'review required' }),
  });
  const btn = makeButton(h.document, 5929);

  const result = await h.api.pipelineApproveQueueItem('blc', 5929, 'BLC', '1128', btn);

  assert.equal(result.outcome, 'rejected');
  assert.equal(btn.innerHTML, 'Approve');
  assert.equal(btn.disabled, false);
  assert.equal(btn.getAttribute('onclick'), 'approve()');
  assert.deepEqual(h.calls.paintMarkerDelete, ['5929']);
  assert.equal(h.core.isInFlight(5929), false);
  assert.equal(h.calls.applied.length, 0, 'a refused approval changes no queue state');
});

test('#7148 — the settle path is no longer gated on a prompt being a coordinator', () => {
  const body = extractFunction(dashboardSource, 'pipelineApproveQueueItem');
  assert.ok(
    !/isCoordinatorPrompt/.test(body),
    'ordinary prompts froze until a manual refresh while this gate existed',
  );
});
