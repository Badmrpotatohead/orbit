// #6557 — operator approvals must visibly leave Approval even while the queue
// is paused and the pipeline's background-churn freeze is active.
//
// #7148 changed WHEN the re-anchor happens. It used to run on the click, from
// the optimistic action, and kept a snapshot so a server rejection could put the
// frozen placement back. Approval no longer projects anything before the server
// answers, so there is no speculative placement to undo — the re-anchor runs on
// confirmation and there is no restore. The behaviour #6557 protects is intact:
// a confirmed approval still leaves the Approval lane during a freeze, and an
// unfrozen pipeline still creates no frozen placement at all.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  dashboardSource,
  extractFunction,
  pipelineSource,
} from './helpers/approval-handler-harness.mjs';

function createHarness() {
  return new Function(`
    let _rpFreezeSticky = true;
    const _rpFrozenPipelineSectionByRenderKey = new Map([['q:6541', 'approval']]);
    function _rpFreezeIsActive() { return _rpFreezeSticky; }
    function _rpPipelineCardStateKey(item) { return item.renderKey; }
    function _rpPipelineReducerSectionForItem(item) {
      return item.status === 'pending_approval' ? 'approval' : 'waiting';
    }
    ${extractFunction(pipelineSource, '_rpReanchorFrozenPlacementForConfirmedApproval')}
    return {
      reanchor: _rpReanchorFrozenPlacementForConfirmedApproval,
      placement: () => _rpFrozenPipelineSectionByRenderKey.get('q:6541'),
      setFreeze: (value) => { _rpFreezeSticky = value; },
    };
  `)();
}

function confirmedRow(status = 'pending') {
  return { renderKey: 'q:6541', queueRowId: 6541, status };
}

test('a confirmed approval reanchors a frozen card into the queued lane', () => {
  const harness = createHarness();
  assert.equal(harness.reanchor(confirmedRow()), true);
  assert.equal(harness.placement(), 'waiting');
});

test('a row the server still reports as awaiting approval keeps the Approval lane', () => {
  const harness = createHarness();
  assert.equal(harness.reanchor(confirmedRow('pending_approval')), true);
  assert.equal(harness.placement(), 'approval', 'placement follows the confirmed row, never a guess');
});

test('normal unfrozen approvals do not create a frozen placement', () => {
  const harness = createHarness();
  harness.setFreeze(false);
  assert.equal(harness.reanchor(confirmedRow()), false);
  assert.equal(harness.placement(), 'approval');
});

test('individual approval applies confirmed state and bulk approval delegates to native authority', () => {
  const individual = extractFunction(dashboardSource, 'pipelineApproveQueueItem');
  const bulk = extractFunction(dashboardSource, 'pipelineApproveAllQueued');
  const apply = extractFunction(pipelineSource, '_rpApplyConfirmedApproval');

  assert.match(individual, /_apvApplyConfirmed\(queueRowId,/);
  assert.match(bulk, /APV\.submitNativeSelection\(items\)/);
  assert.match(bulk, /rpPipelineRefresh\(\{ force: true \}\)/);
  assert.match(apply, /_rpReanchorFrozenPlacementForConfirmedApproval\(confirmed\)/);
  // The freeze re-anchor is reachable only from the confirmed path.
  assert.ok(
    !/_rpReanchorFrozenPlacementForConfirmedApproval/.test(extractFunction(pipelineSource, 'applyOptimisticAction')),
    'the optimistic path must not re-anchor a frozen placement any more',
  );
});
