// #7646 — a row parked back to pending_approval while its approval receipt
// is still authoritative (stable-provisioning-failure park, operator Reset)
// must show its own enabled Approve control, and the approval line must read
// as history rather than a current approval. Failing-first: before the fix,
// approve-btn-<rowId> was suppressed by _rpPipelineActionMatrix's
// `!authoritativeApproved` guard, even though the approve endpoint would
// accept the row (the operator's only way out was the unrelated "Approve
// all" button, which filters on status, not eligibility).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import OrbitPipelineActionPolicy from '../src/modules/pipeline-action-policy.cjs';
import {
  currentApprovalDecision,
  currentlyApprovable,
  historicalApprovalProvenanceText,
} from '../orbit-mobile/src/components/mobile/pipelineApprovalState.js';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function sourceSlice(startMarker, endMarker) {
  const start = pipeline.indexOf(startMarker);
  const end = pipeline.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return pipeline.slice(start, end);
}

function loadActionMatrix() {
  const context = {
    _rpActionPolicy: (action, item, ctx) => OrbitPipelineActionPolicy.evaluatePipelineAction(action, item, ctx),
    _rpHeldForApprovalReceipt: () => false,
    rpPromptIsEditable: (status) => ['pending', 'pending_approval', 'pending_review', 'staged', 'staged-approved', 'waiting'].includes(status),
  };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpPipelineActionMatrix', '// The approval-hold banner was removed.'), context);
  return context._rpPipelineActionMatrix;
}

function loadProvenanceHtml() {
  const context = { esc: (value) => String(value) };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpApprovalProvenanceText', 'function _rpUnqueueNoticeHtml'), context);
  return context._rpApprovalProvenanceHtml;
}

const reparked = Object.freeze({
  queueRowId: 12286,
  status: 'pending_approval',
  dispatchEligibility: { eligible: true, reason: null, authority: 'human_approved' },
  approvalProvenance: 'Approved by Chris - Dashboard - 2:52 PM',
});

test('#7646 a re-parked pending_approval row with a valid receipt renders an enabled Approve control', () => {
  const actionMatrix = loadActionMatrix();
  const matrix = actionMatrix(reparked);
  assert.equal(matrix.approve, true, 'approve-btn-12286 must render and be enabled');
});

test('#7646 the approval line reads as history, not a current approval', () => {
  const provenanceHtml = loadProvenanceHtml();
  const html = provenanceHtml(reparked);
  assert.match(html, /Previously approved by Chris - Dashboard - 2:52 PM — needs approval to retry/);
  assert.doesNotMatch(html, />Approved by Chris - Dashboard - 2:52 PM</);
});

test('#7646 review-still-pending lock behaviour is unaffected by receipt authority', () => {
  const underReview = { status: 'pending_approval', reviewAck: 0, reviewSkipped: 0 };
  const authoritative = { ...underReview, dispatchEligibility: { eligible: true, authority: 'human_approved' } };
  const notAuthoritative = { ...underReview, dispatchEligibility: { eligible: false, reason: 'approval_receipt_missing', authority: 'missing' } };
  // _rpApproveIsLocked wraps this exact policy call; its outcome must not
  // move when only dispatchEligibility changes.
  assert.equal(
    OrbitPipelineActionPolicy.evaluatePipelineAction('approve', authoritative).allowed,
    OrbitPipelineActionPolicy.evaluatePipelineAction('approve', notAuthoritative).allowed,
  );
});

test('#7646 a genuinely approved row in pending/waiting still shows no Approve button', () => {
  const actionMatrix = loadActionMatrix();
  const eligibility = { eligible: true, reason: null, authority: 'human_approved' };
  assert.equal(actionMatrix({ queueRowId: 1, status: 'pending', dispatchEligibility: eligibility }).approve, false);
  assert.equal(actionMatrix({ queueRowId: 2, status: 'waiting', dispatchEligibility: eligibility }).approve, false);
});

test('#7646 the card button hits the same approve endpoint Approve all uses', () => {
  assert.match(
    pipeline.slice(pipeline.indexOf('function _rpPipelineActionMatrix')),
    /onclick="event\.stopPropagation\(\); pipelineApproveQueueItem\('\$\{escJsAttr\(item\.project\)\}', \$\{item\.queueRowId\}/,
  );
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const fnStart = dashboard.indexOf('async function pipelineApproveQueueItem');
  assert.notEqual(fnStart, -1, 'pipelineApproveQueueItem must exist');
  const approveFnWindow = dashboard.slice(fnStart, fnStart + 2000);
  assert.match(approveFnWindow, /url: `\/queue\/\$\{project\}\/\$\{queueRowId\}\/approve`/);
});

test('#7646 mobile PWA gate matches the desktop decision point', () => {
  assert.equal(currentlyApprovable(reparked), true);
  assert.equal(currentApprovalDecision(reparked).needsApprovalToRetry, true);
  assert.equal(
    currentApprovalDecision(reparked).approvalProvenanceText,
    'Previously approved by Chris - Dashboard - 2:52 PM — needs approval to retry',
  );
  assert.equal(
    historicalApprovalProvenanceText('Auto-approved - Project developer setting'),
    'Previously auto-approved - Project developer setting — needs approval to retry',
  );
  // Genuinely approved, non-reparked rows are unaffected.
  assert.equal(currentlyApprovable({ status: 'pending', dispatchEligibility: reparked.dispatchEligibility }), false);
  assert.equal(currentlyApprovable({ status: 'waiting', dispatchEligibility: reparked.dispatchEligibility }), false);
});
