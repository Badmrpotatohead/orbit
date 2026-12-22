import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const policy = require('../src/modules/pipeline-action-policy.cjs');
const policySource = fs.readFileSync(path.join(root, 'src/modules/pipeline-action-policy.cjs'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const routeSource = fs.readFileSync(path.join(root, 'src/routes/queue.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context);
vm.runInContext(storeSource, context);
const store = context.OrbitPipelineStore;

const item = (id, status, extra = {}) => ({
  id,
  queueRowId: id,
  renderKey: `queue:${id}`,
  project: 'orbit',
  status,
  createdAt: '2026-07-24T12:00:00Z',
  updatedAt: '2026-07-24T12:00:00Z',
  ...extra,
});

test('policy parity matrix returns one canonical UI/API result for every migrated action', () => {
  const now = Date.parse('2026-07-24T12:02:00Z');
  const matrix = [
    ['mark-shipped', item(1, 'failed'), {}, true, true],
    ['mark-shipped', item(2, 'running'), {}, false, true],
    ['approve', item(3, 'pending_approval', { complexity: 'medium', reviewRunning: true }), { now, firstObservedAt: now - 1000 }, false, false],
    ['approve', item(4, 'pending_approval', { complexity: 'medium', reviewRunning: true }), { now, firstObservedAt: now - policy.REVIEW_DELAY_MS - 1 }, true, false],
    ['force-cancel', item(5, 'running', { staleSinceMinutes: 29 }), {}, false, true],
    ['force-cancel', item(6, 'running', { staleSinceMinutes: 30 }), {}, true, true],
    ['pre-approve', item(7, 'waiting'), {}, true, false],
    ['pre-approve', item(8, 'pending'), {}, false, false],
    ['retry', item(9, 'failed'), {}, true, false],
    ['retry', item(19, 'finalizing_blocked'), {}, true, false],
    ['retry', item(10, 'cancelled'), {}, false, false],
    ['requeue', item(11, 'completed', { verdict: 'failed' }), {}, true, false],
    ['requeue', item(14, 'failed_setup'), {}, true, false],
    ['requeue', item(15, 'launch_failed'), {}, true, false],
    ['requeue', item(16, 'evidence_incomplete', { verdict: 'evidence_incomplete' }), {}, true, false],
    ['requeue', item(12, 'needs_input'), {}, false, false],
    ['dismiss', item(13, 'failed'), {}, true, false],
    ['dismiss', { status: 'failed' }, {}, false, false],
  ];
  for (const [action, row, actionContext, expectedAllowed, expectedConfirmation] of matrix) {
    const ui = policy.evaluatePipelineAction(action, row, actionContext);
    const api = policy.evaluatePipelineAction(action, row, actionContext);
    assert.deepEqual(ui, api, `${action}/${row.status} policy must be identical`);
    assert.equal(ui.allowed, expectedAllowed, `${action}/${row.status}`);
    assert.equal(ui.confirmationRequired, expectedConfirmation, `${action}/${row.status}`);
    assert.equal(ui.allowed || typeof ui.disabledReason === 'string', true);
  }
});

test('manual shipped recovery opens only after finalizing expires', () => {
  const now = Date.parse('2026-07-24T12:02:00Z');
  const expired = item(17, 'finalizing', { finalizingDeadlineAt: '2026-07-24T12:01:00Z' });
  const live = item(18, 'finalizing', { finalizingDeadlineAt: '2026-07-24T12:03:00Z' });
  assert.equal(policy.evaluatePipelineAction('mark-shipped', expired, { now }).allowed, true);
  assert.equal(policy.evaluatePipelineAction('mark-shipped', live, { now }).allowed, false);
  assert.match(pipelineSource, /_finalizingExpired && markShippedPolicy\.allowed[\s\S]{0,500}rpMoveOutcomeToShipped/);
  const route = serverSource.slice(
    serverSource.indexOf("app.post('/api/queue/:id/resolve-shipped'"),
    serverSource.indexOf("app.post('/api/queue/:id/resolve-superseded'"),
  );
  assert.ok(route.indexOf('alreadyResolved: true') < route.indexOf("evaluatePipelineAction('mark-shipped', row)"));
});

test('manual shipped confirmation does not require Git evidence', () => {
  const row = item(20, 'evidence_incomplete', {
    commitVerifiedHash: null,
    shipEvidence: { gitVerified: false },
  });
  assert.equal(policy.evaluatePipelineAction('mark-shipped', row).allowed, true);
  assert.equal(policy.evaluatePipelineAction('mark-shipped', row).confirmationRequired, true);
  assert.doesNotMatch(policySource, /mark-shipped[\s\S]{0,900}gitVerified/i);
  assert.doesNotMatch(pipelineSource.slice(
    pipelineSource.indexOf('function rpMoveOutcomeToShipped'),
    pipelineSource.indexOf('async function rpPipelineRetryFailedPrompt'),
  ), /_rpHasGitVerifiedShipEvidence/);
});

test('#5847 ordinary user pauses never render as Git-conflict pauses', () => {
  assert.equal(policy.isConflictPauseReason({
    type: 'user-pause',
    reason: 'manual',
    pauseSource: 'user-pause',
    restoredFromLastSession: true,
  }), false);
  assert.equal(policy.isConflictPauseReason({
    type: 'merge-conflict',
    reason: 'unmerged-files',
    pauseSource: 'system-pause',
    files: ['src/example.js'],
  }), true);
  assert.match(
    pipelineSource,
    /\.filter\(reason => reason && OrbitPipelineActionPolicy\.isConflictPauseReason\(reason\)\)/,
  );
});

test('Waiting no longer exposes a pre-approval toggle, and recovery is protected', () => {
  const combinedRoutes = `${routeSource}\n${serverSource}`;
  assert.equal((combinedRoutes.match(/app\.patch\('\/api\/queue\/:id\/pre-approve'/g) || []).length, 0);
  assert.doesNotMatch(routeSource, /queueSetWaitingPreApproval/);
  assert.match(routeSource, /app\.post\('\/api\/queue\/:id\/reset-waiting-approval', requireLocalhost/);
  assert.match(routeSource, /evaluatePipelineAction\('pre-approve'/);
  assert.match(routeSource, /queueResetWaitingToPendingApproval/);
  assert.match(routeSource, /app\.post\('\/queue\/:project\/:id\/requeue'[\s\S]*?decideRetryRoute\(\{ route: 'requeue'/);
  assert.match(routeSource, /RESOURCE_DISPOSITION_UNAVAILABLE|executeRetryRouteDecision/);
  assert.match(serverSource, /app\.post\('\/api\/queue\/dismiss\/:id'[\s\S]*?type: 'queue:changed'/);
  assert.doesNotMatch(routeSource, /app\.post\('\/queue\/:project\/:id\/respond'/);
  assert.doesNotMatch(pipelineSource, /rpPipelineRespondToInput|needs-input-field-/);
  assert.doesNotMatch(dashboardSource, /rpPipelineRespondToInput/);
});

test('UI and routes consume the same policy module without duplicate action policy modules', () => {
  assert.match(dashboardSource, /modules\/pipeline-action-policy\.cjs/);
  assert.match(pipelineSource, /OrbitPipelineActionPolicy\.evaluatePipelineAction/);
  assert.match(routeSource, /pipeline-action-policy\.cjs/);
  assert.match(serverSource, /pipeline-action-policy\.cjs/);
  assert.equal((fs.readdirSync(path.join(root, 'src/modules')).filter((name) => /pipeline-action-policy/.test(name))).length, 1);
  for (const action of ['force-cancel', 'retry', 'requeue', 'approve', 'pre-approve']) {
    assert.match(`${routeSource}\n${serverSource}`, new RegExp(`evaluatePipelineAction\\('${action}'`));
  }
});

test('Approval and Needs Attention share reducer ownership and atomic transitions', () => {
  const sections = ['approval', 'launchpad', 'waiting', 'running', 'verifying', 'needs-attention', 'history'];
  let state = store.createPipelineState();
  let overlay = store.createOverlayState();
  const key = 'queue:31';
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: key, expanded: true, now: 1 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_PROMPT_CONTENT', renderKey: key, content: 'loaded', loaded: true, now: 2 });
  const sequence = [
    item(31, 'pending_approval', { revision: 1 }),
    item(31, 'pending', { revision: 2 }),
    item(31, 'running', { revision: 3, liveSession: true }),
    item(31, 'awaiting_input', { revision: 4, liveSession: false }),
    item(31, 'pending', { revision: 5 }),
    item(31, 'completed', { revision: 6, completedAt: '2026-07-24T13:00:00Z' }),
  ];
  for (const next of sequence) {
    state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: next });
    const owners = sections.flatMap((section) => store.selectSectionViewModels(state, overlay, section))
      .filter((model) => model.renderKey === key);
    assert.equal(owners.length, 1, `${next.status} must have one owner`);
  }
  const history = store.selectSectionViewModels(state, overlay, 'history')[0];
  assert.equal(history.overlay.expanded, true);
  assert.equal(history.item.content, 'loaded');
});

test('optimistic action success and rejected-action rollback converge on canonical state', () => {
  const key = 'queue:35';
  const original = item(35, 'needs_input', { revision: 1 });
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [original],
  });
  let overlay = store.createOverlayState();
  overlay = store.reduceOverlay(overlay, {
    type: 'SET_OPTIMISTIC',
    renderKey: key,
    optimistic: { action: 'retry', pending: true },
    now: 1,
  });
  state = store.reducePipeline(state, {
    type: 'OPTIMISTIC_ACTION',
    item: item(35, 'pending', { revision: 2 }),
  });
  assert.equal(store.selectSectionViewModels(state, overlay, 'launchpad')[0].renderKey, key);

  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: item(35, 'needs_input', { revision: 3 }),
  });
  overlay = store.reduceOverlay(overlay, {
    type: 'SET_OPTIMISTIC',
    renderKey: key,
    optimistic: null,
    now: 2,
  });
  const rolledBack = store.selectSectionViewModels(state, overlay, 'needs-attention');
  assert.equal(rolledBack.length, 1);
  assert.equal(rolledBack[0].item.status, 'needs_input');
  assert.equal(rolledBack[0].overlay.optimistic, undefined);
  assert.equal(store.selectSectionViewModels(state, overlay, 'launchpad').length, 0);
});

test('unchanged polls and isolated transitions have no replacement, move, scroll, or duplicate churn', () => {
  const dom = new JSDOM('<div id="approval"></div><div id="needs-attention"></div>');
  const metrics = {
    approval: store.createReconcileMetrics(),
    'needs-attention': store.createReconcileMetrics(),
  };
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.visibleFingerprint;
      return node;
    },
  };
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [item(41, 'pending_approval'), item(42, 'needs_input')],
  });
  const overlay = store.createOverlayState();
  for (const section of Object.keys(metrics)) {
    store.reconcileKeyedSection(dom.window.document.getElementById(section), store.selectSectionViewModels(state, overlay, section), adapter, metrics[section]);
  }
  const before = JSON.stringify(metrics);
  for (let index = 0; index < 30; index++) {
    state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: state.order.map((key) => state.itemsByKey[key]) });
    for (const section of Object.keys(metrics)) {
      store.reconcileKeyedSection(dom.window.document.getElementById(section), store.selectSectionViewModels(state, overlay, section), adapter, metrics[section]);
    }
  }
  assert.equal(JSON.stringify(metrics), before);
  for (const section of Object.keys(metrics)) {
    const nodes = [...dom.window.document.getElementById(section).children];
    assert.equal(nodes.length, new Set(nodes.map((node) => node.dataset.renderKey)).size);
    assert.equal(metrics[section].scrollWrites, 0);
    assert.equal(metrics[section].overlayLosses, 0);
  }
  console.log('[PROMPT #5826 stress metrics]', JSON.stringify(metrics));
});

test('writer tripwire pins one dispatch and one reconciler for every migrated section', () => {
  assert.match(pipelineSource, /for \(const section of OrbitPipelineStore\.PIPELINE_SECTIONS\)/);
  assert.equal((pipelineSource.match(/function _rpPipelineDispatch\(/g) || []).length, 1);
  assert.equal((pipelineSource.match(/function _rpPipelineReconcileSectionDom\(/g) || []).length, 1);
  assert.doesNotMatch(storeSource, /ApprovalStore|NeedsAttentionStore|approvalStore|needsAttentionStore/);
  assert.doesNotMatch(dashboardSource, /getElementById\(['"]rp-(?:approval|needs-attention)-reducer-root/);
  assert.doesNotMatch(pipelineSource, /ReducerSectionIsEnabled|__ORBIT_PIPELINE/);
});
