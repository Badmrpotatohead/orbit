import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf-8');

test('Verify Review with Apollo optimistic UI loading state behavior in source code', () => {
  // 1. Ensure clicking "Review with Apollo" sets reviewing/loading state immediately
  assert.ok(
    pipelineSrc.includes("const btn = document.getElementById(`rp-apollo-review-btn-${queueRowId}`);"),
    'Must retrieve the button element by ID to update its UI state immediately'
  );
  assert.ok(
    pipelineSrc.includes("btn.disabled = true;"),
    'Must immediately disable the button'
  );
  assert.ok(
    pipelineSrc.includes("Reviewing…"),
    'Must change the label to a reviewing label'
  );
  assert.ok(
    pipelineSrc.includes("progress_activity"),
    'Must show a small spinner/progress indicator'
  );
});

test('Verify Review with Apollo double-submit protection', () => {
  // 2. Avoid double-submits from repeated clicks while the request is in flight
  assert.ok(
    pipelineSrc.includes("if (!key || _rpApolloReviewInFlight.has(key)) return;"),
    'Must prevent duplicate submissions if review is already in-flight for that queue row'
  );
});

test('Verify success clears loading state and handles timeout', () => {
  // 3. Keep the state visible until the review request resolves, fails, or the row refreshes with a review result
  assert.ok(
    pipelineSrc.includes("_rpStartApolloReviewTimeout(key);"),
    'Must start the timeout/polling timer on success to keep loading state active'
  );
  assert.ok(
    pipelineSrc.includes("_rpSyncApolloReviewInFlightFromData"),
    'Must sync and clear the loading state once the completed review data arrives'
  );
});

test('Verify failure restores the button and shows error state', () => {
  // 4. On failure, restore the button and show a clear error state/message so the user can retry
  assert.ok(
    pipelineSrc.includes("_rpClearApolloReviewInFlight(key, { clearError: false });"),
    'Must clear in-flight status but preserve the failure message on error'
  );
  assert.ok(
    pipelineSrc.includes("_rpSetApolloReviewError(key, message);"),
    'Must set the Apollo review error message to display in the card UI'
  );
});

test('Verify normal queue approve/run behavior is unchanged', () => {
  // 5. Normal queue approve/run behavior is unchanged
  assert.ok(
    pipelineSrc.includes("rpApplyReview(${item.queueRowId},'approve-only')") || pipelineSrc.includes("rpApplyReview(${item.queueRowId},'approve')") || pipelineSrc.includes("rpApplyReview(${item.queueRowId},'run-original')"),
    'Normal approval/run actions must remain intact'
  );
});

test('Verify Apollo review mutual exclusion of timeout/error vs success and loading', () => {
  // 6. Verify mutual exclusion
  assert.ok(
    pipelineSrc.includes("_rpApolloReviewErrorTimes"),
    'Must track timestamps of Apollo review errors'
  );
  assert.ok(
    pipelineSrc.includes("isLoading || (hasSuccessfulReview && successTime >= errorTime)"),
    'Must hide error state if loading or if a newer successful review exists'
  );
});

test('Verify stale request errors are cleared when review succeeds, reconciles, or retries', () => {
  assert.ok(
    pipelineSrc.includes('const hasSuccessfulReview = _rpHasCompletedApolloReview(item) || item?.reviewAck;'),
    'Sync block must identify successful reviews or acknowledged states'
  );
  assert.ok(
    pipelineSrc.includes("_rpSetApolloReviewError(queueRowId, null)") && pipelineSrc.includes("_rpSetApolloReviewError(nextRowId, null)"),
    'Reconciliation must clear errors for both current and next queueRowId'
  );
  assert.ok(
    pipelineSrc.includes("_rpSetApolloReviewError(key, null)") && pipelineSrc.includes("_rpSetPromptReviewRetryState(key, { kind: 'loading'"),
    'Retry review path must clear stale errors when a new request starts'
  );
});

test('Reconcile is gated by completed Apollo verdicts, not truthy audit sentinels', () => {
  assert.match(
    pipelineSrc,
    /const _RP_COMPLETED_APOLLO_REVIEW_VERDICTS = new Set\(\[\s*'READY',\s*'NEEDS_FIX',\s*'NEEDS_CLARIFICATION',\s*'HIGH_RISK',\s*\]\);/,
    'Completed Apollo verdict set should include current and legacy real verdicts',
  );
  assert.ok(
    /const _basicReconcileHtml = [^;]*_rpHasCompletedApolloReview\(item\) && item\.queueRowId/.test(pipelineSrc),
    'Compact Reconcile button must require a completed Apollo review verdict',
  );
  assert.ok(
    pipelineSrc.includes('manual_config_required') && pipelineSrc.includes('skipped_by_tier_config'),
    'Review audit sentinels should remain documented as non-verdict states',
  );
});
