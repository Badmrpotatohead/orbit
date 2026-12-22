// #5964 — the Approve control refused approvals the server accepted.
//
// Root causes fixed:
//   1. src/queue.js `setReviewSkipped` updated the DB but never broadcast the change
//      (unlike its sibling `setReviewAck`, right above it). A row's cached client-side
//      pipeline item never learned review_skipped had flipped to 1, so the client's
//      local approve policy kept reading the stale value and refused to even attempt
//      the request — while the server, reading the fresh DB row, would have accepted it.
//   2. src/dashboard.html `pipelineApproveQueueItem` hard-stopped on a *local* policy
//      verdict before ever contacting the server. Any staleness in the client's cached
//      item (review state or otherwise) turned into a dead Approve button, and the
//      server's real 409 `disabledReason` was never seen by the operator.
//
// This file checks both fixes at the source level (fast, no server/DB harness needed)
// and exercises the shared `evaluatePipelineAction('approve', ...)` policy — the same
// function both client and server call — against representative rows for the three
// review states named in the prompt's VERIFY section: manual_config_required,
// review_recommended, and review_skipped=1.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  buildDashboardHarness,
  extractFunction,
  makeButton,
} from './helpers/approval-handler-harness.mjs';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const policy = require('../src/modules/pipeline-action-policy.cjs');
const queueSource = fs.readFileSync(path.join(root, 'src/queue.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

function fnBody(source, exportedName) {
  const start = source.indexOf(`export function ${exportedName}(`);
  assert.ok(start >= 0, `${exportedName} not found`);
  const nextExport = source.indexOf('\nexport function ', start + 1);
  return source.slice(start, nextExport > 0 ? nextExport : start + 2000);
}

test('setReviewSkipped broadcasts the change, same as setReviewAck', () => {
  const ackBody = fnBody(queueSource, 'setReviewAck');
  const skipBody = fnBody(queueSource, 'setReviewSkipped');
  assert.match(ackBody, /_broadcastQueueChanged\(/, 'sanity: setReviewAck broadcasts');
  assert.match(skipBody, /_broadcastQueueChanged\(/, 'setReviewSkipped must broadcast so cached pipeline items learn review_skipped changed');
  assert.match(skipBody, /reviewSkipped:\s*afterRow\?\.review_skipped/, 'broadcast payload must carry the fresh review_skipped value');
});

// #7148 rewrote this handler: there is no optimistic projection any more, and
// outcomes are classified rather than thrown. The #5964 contract is unchanged
// and is now checked by RUNNING the real handler — a stale local verdict must
// never stop the request, and a server refusal must surface the SERVER's reason.
test('a local policy block never stops the request, and the server reason is what the operator sees', async () => {
  const h = buildDashboardHarness({
    rows: [{ queueRowId: 5964, id: 'q5964', status: 'pending_approval' }],
    // The client's cached row is stale, so its local verdict says "blocked".
    policy: { evaluatePipelineAction: () => ({ allowed: false, disabledReason: 'stale local verdict' }) },
    fetchImpl: async () => ({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      json: async () => ({ error: 'Review is still required for this prompt.' }),
    }),
  });
  const btn = makeButton(h.document, 5964);

  const result = await h.api.pipelineApproveQueueItem('blc', 5964, 'BLC', '1125', btn);

  assert.equal(h.calls.fetch.length, 1, 'the request must be sent despite the local block');
  assert.equal(h.calls.fetch[0].url, '/queue/blc/5964/approve');
  assert.equal(result.outcome, 'rejected');
  assert.equal(
    h.calls.toasts[0].msg,
    'Approval failed: Review is still required for this prompt.',
    'the operator sees the server reason, not a fabricated local-only message',
  );
  assert.ok(
    !h.calls.toasts.some((t) => /stale local verdict/.test(t.msg)),
    'the advisory local verdict is never shown as the failure reason',
  );
  assert.equal(btn.disabled, false, 'the control stays actionable after a refusal');
});

test('the local policy verdict is still computed as fast advisory feedback', () => {
  const body = extractFunction(dashboardSource, 'pipelineApproveQueueItem');
  assert.match(body, /OrbitPipelineActionPolicy\.evaluatePipelineAction\('approve'/);
  assert.match(body, /deferring to server/, 'a local block logs and defers; it never returns early');
});

// Representative rows for the three review states named in VERIFY. Field names are
// snake_case (as routes/queue.js passes the raw DB row to evaluatePipelineAction) to
// double as a check that the server-side call site is exercised too, not just the
// client's camelCase pipeline item shape.
function dbRow(id, extra = {}) {
  return {
    id,
    queue_row_id: id,
    status: 'pending_approval',
    project: 'blc',
    complexity: 'medium',
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:00:00Z',
    ...extra,
  };
}

test('manual_config_required is advisory (Prompt #5992) — it never blocks approval', () => {
  // blc #1125 — queued with mode === "manual" for a config reason; review_ack_suggested
  // is set by setReviewAckSuggested at queue time (see pipeline-action-policy.cjs
  // comment on the verdict-to-gate contract). #5992 reverses the #5961 decision to
  // gate approval on this — the high-complexity recommendation panel already covers
  // the same concern, so this is advisory-only like review_recommended.
  const row = dbRow(1125, {
    review_verdict: 'manual_config_required',
    review_ack_suggested: 1,
    review_ack: 0,
    review_skipped: 0,
  });
  const result = policy.evaluatePipelineAction('approve', row);
  assert.equal(result.allowed, true);
  assert.equal(result.disabledReason, null);
});

test('review_recommended is advisory — it never blocks approval', () => {
  // blc #1127 — a policy audit state, not a required ack. "Recommended" is not
  // "required": there is no review in flight to wait for.
  const row = dbRow(1127, {
    review_verdict: 'review_recommended',
    review_ack_suggested: 0,
    review_ack: 0,
    review_skipped: 0,
  });
  const result = policy.evaluatePipelineAction('approve', row);
  assert.equal(result.allowed, true);
  assert.equal(result.disabledReason, null);
});

test('review_skipped=1 keeps approval allowed for a row flagged for manual review', () => {
  // blc #1128 — was manual_config_required (review_ack_suggested=1) and was explicitly
  // dismissed via POST /api/prompts/:id/review-skip. That endpoint sets review_skipped
  // = 1 on the row; approval must read as allowed regardless (it already is, per #5992).
  const row = dbRow(1128, {
    review_verdict: 'manual_config_required',
    review_ack_suggested: 1,
    review_ack: 0,
    review_skipped: 1,
  });
  const result = policy.evaluatePipelineAction('approve', row);
  assert.equal(result.allowed, true);
  assert.equal(result.disabledReason, null);
});

test('policy parity: the same row evaluates identically whether shaped as a server DB row or a client pipeline item', () => {
  const serverRow = dbRow(9001, {
    review_verdict: 'manual_config_required',
    review_ack_suggested: 1,
    review_ack: 0,
    review_skipped: 1,
  });
  const clientItem = {
    id: 9001,
    queueRowId: 9001,
    status: 'pending_approval',
    project: 'orbit',
    complexity: 'medium',
    createdAt: '2026-08-01T10:00:00Z',
    updatedAt: '2026-08-01T10:00:00Z',
    reviewVerdict: 'manual_config_required',
    reviewAckSuggested: 1,
    reviewAck: 0,
    reviewSkipped: 1,
  };
  const serverResult = policy.evaluatePipelineAction('approve', serverRow);
  const clientResult = policy.evaluatePipelineAction('approve', clientItem);
  assert.deepEqual(serverResult, clientResult);
  assert.equal(serverResult.allowed, true);
});
