import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipeline);
  assert.ok(match, `${name} must exist`);
  const open = pipeline.indexOf('{', pipeline.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  let quote = null;
  let escaped = false;
  while (cursor < pipeline.length && depth > 0) {
    const char = pipeline[cursor++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return pipeline.slice(match.index, cursor);
}

const reviewInteractive = new Function(
  `${extractFunction('_rpReviewDecisionIsInteractive')}; return _rpReviewDecisionIsInteractive;`,
)();

import OrbitPipelineActionPolicy from '../src/modules/pipeline-action-policy.cjs';

const actionMatrix = new Function('OrbitPipelineActionPolicy', `
  function rpPromptIsEditable(status) {
    return ['pending', 'pending_approval', 'pending_review', 'staged', 'staged-approved', 'waiting'].includes(status);
  }
  function _rpHeldForApprovalReceipt() { return false; }
  function _rpActionPolicy(action, item, context = {}) {
    return OrbitPipelineActionPolicy.evaluatePipelineAction(action, item, context);
  }
  ${extractFunction('_rpPipelineActionMatrix')}
  return _rpPipelineActionMatrix;
`)(OrbitPipelineActionPolicy);

test('#6575 interactive review decisions exist only in approval hold states', () => {
  assert.equal(reviewInteractive({ status: 'pending_approval', reviewAck: 0 }), true);
  assert.equal(reviewInteractive({ status: 'pending_review', reviewAck: 0 }), true);
  assert.equal(reviewInteractive({ status: 'pending_review', reviewAck: 1 }), false);
  for (const status of ['pending', 'queued', 'waiting', 'launching', 'running', 'completed', 'failed']) {
    assert.equal(reviewInteractive({ status, reviewAck: 0 }), false, `${status} must be read-only`);
    assert.equal(actionMatrix({ queueRowId: 6575, status, reviewAck: 0 }).reviewInteractive, false);
  }
});

test('#6575 queued cards cannot render review action controls', () => {
  const reviewRenderer = extractFunction('rpApolloReviewHtml');
  assert.match(reviewRenderer, /if \(!_rpReviewDecisionIsInteractive\(item\)\) return '';/);
  const reviewBlockStart = pipeline.indexOf('const _reviewInteractive = _actionMatrix.reviewInteractive');
  const reviewBlockEnd = pipeline.indexOf('const _fpRegular = _rpCardFingerprint', reviewBlockStart);
  const reviewBlock = pipeline.slice(reviewBlockStart, reviewBlockEnd);
  assert.match(reviewBlock, /if \(!_reviewInteractive\) \{\s*if \(_rpHasReviewSummary\(item\)\) reviewHtml \+= _rpAcknowledgedReviewHtml\(item\);/);
  assert.match(reviewBlock, /if \(_reviewInteractive\) reviewHtml \+= rpApolloReviewHtml\(item\);/);
  assert.equal(actionMatrix({ queueRowId: 6575, status: 'pending', reviewAck: 1 }).approve, false);
});

test('#6575 every card layout consumes one authoritative action set', () => {
  assert.match(pipeline, /const _actionMatrix = _rpPipelineActionMatrix\(item\)/);
  assert.match(pipeline, /const _cardActionBtns = actionBtns/);
  assert.match(pipeline, /const _approveEditCancelHtml = _cardActionBtns/);
  assert.match(pipeline, /const _basicActionHtml = _cardActionBtns/);
  assert.match(pipeline, /const _roundedActionBtns = _cardActionBtns/);
  assert.doesNotMatch(pipeline, /const _basicApproveHtml\s*=/);
  assert.doesNotMatch(pipeline, /const _basicCancelHtml\s*=/);
});
