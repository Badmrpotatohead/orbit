import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceSlice(startMarker, endMarker) {
  const start = pipeline.indexOf(startMarker);
  const end = pipeline.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return pipeline.slice(start, end);
}

test('only rows visibly awaiting approval render the generic approval-receipt checkmark', () => {
  const context = {
    _rpActionPolicy: () => ({ allowed: true }),
    _rpHeldForApprovalReceipt: () => true,
    rpPromptIsEditable: () => false,
  };
  vm.createContext(context);
  vm.runInContext(
    sourceSlice('function _rpPipelineActionMatrix', '// The approval-hold banner was removed.'),
    context,
  );

  assert.equal(context._rpShowsApprovalReceiptControl({ status: 'waiting' }), false);
  assert.equal(context._rpShowsApprovalReceiptControl({ status: 'pending' }), false);
  assert.equal(context._rpShowsApprovalReceiptControl({ status: 'queued' }), false);
  assert.equal(context._rpShowsApprovalReceiptControl({ status: 'retrying' }), false);
  assert.equal(context._rpShowsApprovalReceiptControl({ queueRowId: 1, status: 'pending_approval' }), true);
  assert.equal(context._rpShowsApprovalReceiptControl({ queueRowId: 2, status: 'pending_review' }), true);
  assert.equal(context._rpShowsApprovalReceiptControl({ queueRowId: 3, status: 'awaiting_approval' }), false);
});

test('Unqueue is available for every non-running pre-launch queue state except approval hold', () => {
  const context = {
    _rpActionPolicy: () => ({ allowed: true }),
    _rpHeldForApprovalReceipt: () => false,
    rpPromptIsEditable: () => true,
  };
  vm.createContext(context);
  vm.runInContext(
    sourceSlice('function _rpPipelineActionMatrix', '// The approval-hold banner was removed.'),
    context,
  );

  for (const status of ['pending', 'queued', 'waiting', 'retrying']) {
    assert.equal(context._rpPipelineActionMatrix({ queueRowId: 1, status }).unqueue, true, `${status} is queued`);
  }
  for (const status of ['pending_confirmation', 'pending_approval', 'pending_review', 'staged', 'staged-approved', 'running']) {
    assert.equal(context._rpPipelineActionMatrix({ queueRowId: 2, status }).unqueue, false, `${status} is not queued yet`);
  }
});

test('structural queue actions render before the standard prompt controls', () => {
  assert.match(
    pipeline,
    /const _decisionActions = `\$\{_approveBtn\}\$\{_rpQueueBypassButton\(item\)\}\$\{_moveToTopBtn\}\$\{_editBtn\}\$\{_cancelBtn\}`;/,
  );
  assert.match(
    pipeline,
    /actionBtns = `\$\{_unqueueBtn\}\$\{\s*_decisionActions\s*\?/,
  );
  // Remove dependency belongs on the Waiting card only, not on Launchpad cards.
  const pendingBranch = pipeline.slice(
    pipeline.indexOf("} else if (isPending && item.queueRowId)"),
    pipeline.indexOf('// Prompt-card action controls share', pipeline.indexOf("} else if (isPending && item.queueRowId)")),
  );
  assert.doesNotMatch(pendingBranch, /_rpClearDependencyButton/);
});

test('waiting approval indicators use receipt authority and expose anomaly recovery', () => {
  const context = {
    OrbitPipelineStore: {},
    _rpDependsOnTokens: value => String(value || '').split(',').map(token => token.trim()).filter(Boolean),
    _rpDependencyWaiting: item => item?.status === 'waiting' && String(item?.dependsOn || '').trim() !== '',
  };
  vm.createContext(context);
  vm.runInContext(
    sourceSlice('function orbitDependencyBlockInfo', 'function orbitIsDependencyBlocked'),
    context,
  );

  const approved = context.orbitDependencyBlockInfo({
    status: 'waiting',
    queueRowId: 3,
    dependsOn: '12',
    pre_approved: 0,
    dispatchEligibility: { eligible: true, authority: 'human_approved' },
  });
  assert.equal(approved.preApproved, true);
  assert.equal(approved.approvalAnomaly, false);

  const missing = context.orbitDependencyBlockInfo({
    status: 'waiting',
    queueRowId: 4,
    dependsOn: '12',
    pre_approved: 1,
    dispatchEligibility: { eligible: false, authority: 'missing' },
  });
  assert.equal(missing.preApproved, false);
  assert.equal(missing.approvalAnomaly, true);
  assert.match(missing.tooltip, /no approval receipt/i);

  const unprojected = context.orbitDependencyBlockInfo({ status: 'waiting', dependsOn: '12' });
  assert.equal(unprojected.approvalAnomaly, true);

  assert.doesNotMatch(pipeline, /_rpWaitingPreApprovalButtonHtml|rpPipelineSetWaitingPreApproval/);
  assert.doesNotMatch(dashboard, /pdQueueSetPreApproval|\/api\/queue\/\$\{queueRowId\}\/pre-approve/);
  assert.match(pipeline, /rpPipelineResetWaitingToPendingApproval/);
  assert.match(dashboard, /pdQueueResetWaitingToPendingApproval/);

  const pipelineWaitingBranch = pipeline.slice(
    pipeline.indexOf("} else if (item.status === 'waiting' && item.queueRowId)"),
    pipeline.indexOf("} else if (isPending && item.queueRowId)", pipeline.indexOf("} else if (item.status === 'waiting' && item.queueRowId)")),
  );
  assert.doesNotMatch(pipelineWaitingBranch, /Pre-approve|Undo/);

  const dashboardWaitingBranches = dashboard.match(/else if \(status === 'waiting'\) \{[\s\S]*?\n  \} else if \(/g) || [];
  assert.equal(dashboardWaitingBranches.length >= 2, true, 'both project-detail Waiting render paths must exist');
  for (const branch of dashboardWaitingBranches.slice(0, 2)) assert.doesNotMatch(branch, /Pre-approve|Undo/);
});

test('expanded and compact waiting-card paths use receipt status and anomaly recovery', () => {
  assert.doesNotMatch(pipeline, /_rpWaitingPreApprovalButtonHtml/);
  assert.match(pipeline, /actionBtns = `\$\{_waitingRecovery\}\$\{_rpClearDependencyButton\(item\)\}/);
  assert.match(pipeline, /const _basicActionHtml = _cardActionBtns;/);
  assert.doesNotMatch(pipeline, /const _basicWaitingPreApprovalHtml =/);
  assert.doesNotMatch(
    pipeline,
    /_basicApproveHtml = \([^\n]*item\.status === 'waiting'/,
  );
});

test('#6656 successful dependency removal releases the focused card before refreshing', async () => {
  const calls = [];
  const document = { body: {}, activeElement: null };
  const control = {
    contains: value => value === control,
    blur() {
      calls.push('blur');
      document.activeElement = document.body;
    },
  };
  document.activeElement = control;
  document.getElementById = id => id === 'waiting-clear-dep-btn-10962' ? control : null;

  const context = {
    console: { warn() {} },
    document,
    window: {},
    _rpSetWaitingPendingInteraction: (_queueRowId, pending) => calls.push(`pending:${pending}`),
    orbitQueueAction: async targets => {
      assert.deepEqual(JSON.parse(JSON.stringify(targets)), [
        { action: 'clear-dependency', project: 'orbit', rowId: 10962, parameters: {} },
      ]);
      return { ok: true };
    },
    showToast: () => calls.push('toast'),
    rpPipelineRefresh: async () => {
      assert.equal(document.activeElement, document.body, 'refresh must not inherit the focused-card interaction lock');
      calls.push('refresh');
    },
    userSafeErrorMessage: error => String(error?.message || error),
  };
  vm.createContext(context);
  vm.runInContext(
    `${sourceSlice('function _rpReleaseClearDependencyFocus', 'window.rpPipelineClearDependency = rpPipelineClearDependency;')}\nthis.runClearDependency = rpPipelineClearDependency;`,
    context,
  );

  await context.runClearDependency('orbit', 10962);

  assert.deepEqual(calls, [
    'pending:clear-dependency',
    'toast',
    'pending:null',
    'blur',
    'refresh',
  ]);
});
