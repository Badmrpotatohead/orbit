import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `${name} must exist`);
  const open = pipelineSource.indexOf('{', pipelineSource.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  let quote = null;
  let escaped = false;
  while (cursor < pipelineSource.length && depth > 0) {
    const char = pipelineSource[cursor++];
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
  return pipelineSource.slice(match.index, cursor);
}

function createLaneGuardHarness() {
  return new Function(`
    const _rpApprovalInFlightLaneGuards = new Map();
    const RP_APPROVAL_PROJECTION_LATCH_MS = 30_000;
    function _rpPipelineCardStateKey(item) { return item.renderKey || 'queue:' + item.queueRowId; }
    ${extractFunction('_rpApprovalInFlightLaneGuardKey')}
    ${extractFunction('_rpApprovalInFlightLaneGuardIsPending')}
    ${extractFunction('_rpRegisterApprovalInFlightLaneGuard')}
    ${extractFunction('_rpReleaseApprovalInFlightLaneGuard')}
    ${extractFunction('_rpApplyApprovalInFlightLaneGuard')}
    return {
      register: _rpRegisterApprovalInFlightLaneGuard,
      release: _rpReleaseApprovalInFlightLaneGuard,
      apply: _rpApplyApprovalInFlightLaneGuard,
    };
  `)();
}

test('approval immediately projects as a queued, acknowledged card', () => {
  const optimistic = extractFunction('_rpOptimisticPostActionItem');
  assert.match(optimistic, /next\.status = options\.approveStatus \|\| 'pending'/);
  assert.match(optimistic, /next\.placementStatus = options\.approveStatus \|\| 'pending'/);
  assert.match(optimistic, /next\.reviewAck = true/);
  assert.match(optimistic, /next\.reviewStatus = 'acknowledged'/);
  assert.match(optimistic, /next\.liveSession = false/);
});

test('stale poll snapshots cannot revert an approved card to interactive review', () => {
  const harness = createLaneGuardHarness();
  const action = {
    actionType: 'approve',
    renderKey: 'queue:6551',
    optimisticItem: { status: 'pending', reviewAck: true, reviewStatus: 'acknowledged' },
  };
  assert.equal(harness.register(action), true);
  assert.deepEqual(harness.apply({ queueRowId: 6551, status: 'pending_review', reviewAck: 0, reviewStatus: 'completed' }), {
    queueRowId: 6551,
    status: 'pending',
    placementStatus: 'pending',
    statusLabel: 'Queued',
    liveSession: false,
    reviewAck: true,
    reviewSkipped: 0,
    reviewStatus: 'acknowledged',
  });
  assert.deepEqual(harness.apply({ queueRowId: 6551, status: 'pending', reviewAck: 1, reviewStatus: 'acknowledged' }), {
    queueRowId: 6551,
    status: 'pending',
    reviewAck: 1,
    reviewStatus: 'acknowledged',
  });
  assert.deepEqual(harness.apply({ queueRowId: 6551, status: 'pending_review', reviewAck: 0 }), {
    queueRowId: 6551,
    status: 'pending_review',
    reviewAck: 0,
  });
});

test('review acceptance latch acknowledges without projecting into the queue', () => {
  const harness = createLaneGuardHarness();
  assert.equal(harness.register({
    actionType: 'reviewAck',
    renderKey: 'queue:6575',
    optimisticItem: { status: 'pending_approval', reviewAck: true },
  }), true);
  const projected = harness.apply({ queueRowId: 6575, status: 'pending_approval', reviewAck: 0 });
  assert.equal(projected.status, 'pending_approval');
  assert.equal(projected.reviewAck, true);
  assert.equal(projected.reviewStatus, 'acknowledged');
});

test('structured approval provenance renders its readable value instead of an object coercion', () => {
  const provenanceText = new Function(`${extractFunction('_rpApprovalProvenanceText')}; return _rpApprovalProvenanceText;`)();
  const provenanceHtml = new Function(`
    const esc = String;
    ${extractFunction('_rpApprovalProvenanceText')}
    ${extractFunction('_rpApprovalProvenanceHtml')}
    return _rpApprovalProvenanceHtml;
  `)();
  assert.equal(provenanceText({ text: 'Approved by operator' }), 'Approved by operator');
  assert.equal(provenanceText({ provenance: { source: 'Queue policy' } }), 'Queue policy');
  assert.equal(provenanceText({ source: 'Manual approval' }), 'Manual approval');
  assert.equal(provenanceText({ unknown: 'ignored' }), '');
  assert.match(provenanceHtml({ approvalProvenance: { text: 'Approved by operator' } }), /Approved by operator/);
  assert.doesNotMatch(provenanceHtml({ approvalProvenance: { text: 'Approved by operator' } }), /\[object Object\]/);
});
