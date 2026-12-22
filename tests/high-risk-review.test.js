import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf-8');
const queueRoutesSrc = readFileSync(path.join(projectRoot, 'src/routes/queue.js'), 'utf-8');
const serverSrc = readFileSync(path.join(projectRoot, 'src/server.js'), 'utf-8');

test('Verify that high-risk review acceptance stays separate from queue approval', () => {
  assert.ok(pipelineSrc.includes("rpApplyReview(${item.queueRowId},'approve-only')"), 'Button should trigger approve-only action');
  assert.ok(pipelineSrc.includes('id="rp-apply-btn-${item.queueRowId}-approve"'), 'Button should have correct approve ID suffix');
  assert.ok(pipelineSrc.includes('>Accept review</button>'), 'Button label must explain that it accepts the review');
  assert.ok(pipelineSrc.includes('>Apply changes</button>'), 'Rewrite action must explain that it only applies changes');
  assert.equal(pipelineSrc.includes("'approve-and-run'"), false, 'approve-and-run should no longer be present in pipeline.js');
});

test('Verify that keeping the original prompt only resolves the review', () => {
  assert.ok(pipelineSrc.includes("rpApplyReview(${item.queueRowId},'run-original')"), 'Keep original must use the legacy acknowledgement action');
  assert.ok(pipelineSrc.includes('id="rp-apply-btn-${item.queueRowId}-orig"'), 'Keep original must have the correct control ID');
  assert.ok(pipelineSrc.includes('>Keep original</button>'), 'The control must not imply that it runs the prompt');
});

test('Verify that review-approve-only acknowledges without dispatching', () => {
  assert.ok(queueRoutesSrc.includes("app.post('/api/prompts/:id/review-approve-only'"), 'Backend must define the /review-approve-only route');
  const approveRouteStart = queueRoutesSrc.indexOf("app.post('/api/prompts/:id/review-approve-only'");
  assert.ok(approveRouteStart > 0);
  const approveRouteEnd = queueRoutesSrc.indexOf("app.post('/api/destructive-op/:requestId/respond'", approveRouteStart);
  const routeBody = queueRoutesSrc.slice(approveRouteStart, approveRouteEnd);

  assert.ok(routeBody.includes('setReviewAck(id)'), 'review acceptance must persist acknowledgement');
  assert.equal(routeBody.includes('queueApprovePrompt('), false, 'review acceptance must not create dispatch approval');
  assert.equal(routeBody.includes('_gateApprovalOnDependencies('), false, 'review acceptance must not move dependency-blocked prompts');
  assert.equal(routeBody.includes("spawnClaudeCode(entry.project, 'queue')"), false, 'review acceptance must not notify the scheduler');
});

test('Review actions accept every supported pre-run status and reject started prompts clearly', () => {
  assert.ok(queueRoutesSrc.includes('const REVIEW_PRE_RUN_STATUSES = new Set(['));
  for (const status of ['pending_approval', 'pending_review', 'pending', 'queued', 'waiting', 'staged', 'staged-approved']) {
    assert.ok(queueRoutesSrc.includes(`'${status}'`), `pre-run status ${status} must be reviewable`);
  }
  assert.ok(queueRoutesSrc.includes('Cannot apply review — prompt already ${entry.status}'));
  const reviewApplyStart = queueRoutesSrc.indexOf("app.post('/api/prompts/:id/review-apply'");
  const reviewApproveOnlyStart = queueRoutesSrc.indexOf("app.post('/api/prompts/:id/review-approve-only'");
  const reviewApproveOnlyEnd = queueRoutesSrc.indexOf("app.post('/api/destructive-op/:requestId/respond'", reviewApproveOnlyStart);
  assert.equal(queueRoutesSrc.slice(reviewApplyStart, reviewApproveOnlyStart).includes("entry.status !== 'pending_approval'"), false, 'review-apply must not require pending_approval');
  assert.equal(queueRoutesSrc.slice(reviewApproveOnlyStart, reviewApproveOnlyEnd).includes("entry.status !== 'pending_approval'"), false, 'review-approve-only must not require pending_approval');
});

test('Manual HTTP prompt queueing uses the shared review policy path', () => {
  const helperStart = serverSrc.indexOf('app._queueWorkspacePrompt = async');
  const manualRouteStart = serverSrc.indexOf("app.post('/prompt/:project'", helperStart);
  assert.ok(helperStart > 0, 'Manual prompt route must delegate through _queueWorkspacePrompt');
  assert.ok(manualRouteStart > helperStart, 'Manual prompt route must exist after its review-policy helper');
  const helperBody = serverSrc.slice(helperStart, manualRouteStart);
  const manualRouteEnd = serverSrc.indexOf("app.get('/api/sandbox/orphans'", manualRouteStart);
  assert.ok(manualRouteEnd > manualRouteStart, 'Manual prompt route end marker must exist');
  const manualRouteBody = serverSrc.slice(manualRouteStart, manualRouteEnd);

  assert.ok(manualRouteBody.includes('app._queueWorkspacePrompt('), 'Manual prompt route must delegate to the shared workspace helper');
  assert.equal(manualRouteBody.includes('queuePromptWithAtomicNumber('), false, 'Manual prompt route must not queue directly');
  assert.ok(helperBody.includes('queuePromptWithReviewPolicy({'), 'Manual prompt route must use shared review policy helper');
  assert.equal(helperBody.includes("reviewPrompt ? 'pending_review'"), false, 'Manual prompt route must not hardcode medium/high to pending_review');
  assert.equal(manualRouteBody.includes("reviewPrompt ? 'pending_review'"), false, 'Manual prompt route must not hardcode medium/high to pending_review');
});

test('Sandbox prompt queueing uses the shared review policy path', () => {
  const sandboxRouteStart = serverSrc.indexOf("app.post('/api/sandbox/sessions/:id/prompt'");
  assert.ok(sandboxRouteStart > 0, 'Sandbox prompt route must exist');
  const sandboxRouteEnd = serverSrc.indexOf("app.patch('/api/sandbox/sessions/:id'", sandboxRouteStart);
  assert.ok(sandboxRouteEnd > sandboxRouteStart, 'Sandbox prompt route end marker must exist');
  const sandboxRouteBody = serverSrc.slice(sandboxRouteStart, sandboxRouteEnd);

  assert.ok(sandboxRouteBody.includes('queuePromptWithReviewPolicy({'), 'Sandbox prompt route must use shared review policy helper');
  assert.equal(sandboxRouteBody.includes("reviewPrompt ? 'pending_review'"), false, 'Sandbox prompt route must not hardcode medium/high to pending_review');
});
