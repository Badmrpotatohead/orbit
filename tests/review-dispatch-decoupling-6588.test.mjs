import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const queueRoutes = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');

function sourceSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return source.slice(start, end);
}

test('#6588 accepting a review acknowledges it while preserving Launchpad status', () => {
  const context = { _rpDeepClone: value => structuredClone(value) };
  vm.createContext(context);
  vm.runInContext(
    sourceSlice(pipeline, 'function _rpOptimisticPostActionItem', 'function _rpApplyOptimisticToList'),
    context,
  );

  const accepted = context._rpOptimisticPostActionItem({
    queueRowId: 6588,
    status: 'pending_approval',
    statusLabel: 'Launchpad',
    reviewAck: 0,
    reviewStatus: 'completed',
  }, 'reviewAck');

  assert.equal(accepted.reviewAck, true);
  assert.equal(accepted.reviewStatus, 'acknowledged');
  assert.equal(accepted.status, 'pending_approval');
  assert.equal(accepted.statusLabel, 'Launchpad');
});

test('#6588 review endpoints update review state without approving or dispatching', () => {
  const applyRoute = sourceSlice(
    queueRoutes,
    "app.post('/api/prompts/:id/review-apply'",
    "app.post('/api/prompts/:id/review-approve-only'",
  );
  const acceptRoute = sourceSlice(
    queueRoutes,
    "app.post('/api/prompts/:id/review-approve-only'",
    "app.post('/api/destructive-op/:requestId/respond'",
  );

  for (const route of [applyRoute, acceptRoute]) {
    assert.match(route, /setReviewAck\(id\)/);
    assert.doesNotMatch(route, /queueApprovePrompt\(/);
    assert.doesNotMatch(route, /_gateApprovalOnDependencies\(/);
    assert.doesNotMatch(route, /queueSetWaiting\(|queueUpdateStatus\(|UPDATE prompts SET status/);
    assert.doesNotMatch(route, /spawnClaudeCode\(/);
    assert.doesNotMatch(route, /type: 'queue:approval'/);
  }
  assert.match(applyRoute, /queueUpdateContent\(id,/);
  assert.match(acceptRoute, /queueUpdateContent\(id,/);
});

test('#6588 only the explicit card approval route authorizes queue transition', () => {
  const approveRoute = sourceSlice(
    queueRoutes,
    "app.post('/queue/:project/:id/approve'",
    "app.post('/api/prompts/:id/review-ack'",
  );

  assert.match(approveRoute, /_gateApprovalOnDependencies\(entry,/);
  assert.match(approveRoute, /queueApprovePrompt\(Number\(id\),/);
  assert.match(approveRoute, /spawnClaudeCode\(slug, 'queue'\)/);
  assert.match(pipeline, /id="approve-btn-\$\{item\.queueRowId\}"[\s\S]*?pipelineApproveQueueItem\(/);
  assert.match(pipeline, />Accept review<\/button>/);
});
