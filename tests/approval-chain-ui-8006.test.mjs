import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { extractFunction } from './helpers/approval-handler-harness.mjs';

const security = readFileSync(new URL('../src/modules/security-mode.js', import.meta.url), 'utf8');
const unknown = { approved: true, launchUnknown: true, launchMessage: 'Execution response lost.' };
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('project queue refresh binds only rendered eligible rows, retaining prior selection while painting is deferred', async () => {
  const dom = new JSDOM('<body><div id="pd-queue-list-win"></div><button id="pd-approve-all-win"></button></body>');
  const button = dom.window.document.querySelector('button');
  let items = [{ id: 1, status: 'pending_approval', complexity: 'low' },
    { id: 2, project: 'other', status: 'pending_approval', complexity: 'medium' },
    { id: 3, status: 'pending_approval', complexity: 'high' }, { id: 4, status: 'running' }];
  const state = { settings: { approveAllIncludesHigh: false } };
  const context = vm.createContext({ window: dom.window, document: dom.window.document, state,
    el: { _queueViewMode: 'chronological' }, winId: 'win', slug: 'fixture', refreshInFlight: false,
    displayedView: () => 'list', _pdBeginAsyncRequest: () => ({}),
    _pdAsyncResultCurrent: () => true, _pdFinishAsyncRequest() {}, _setDataSourceStale() {}, _pdDetachedPollDelay() {},
    safeFetch: async path => path.includes('/api/queue/pause') ? { paused: false } : items,
    _pdQueuePauseContext: () => ({}), _pdQueueSyncPauseAction() {}, _pdQueueSelected: new Map(),
    _pdQueueCounts: () => ({}), _pdQueueSyncToolbar() {}, _isDirty: () => true,
    _pdQueuePauseBannerHtml: () => '', _pdQueueUpdateBulkButtons() {},
    renderPdQueueHTML: rows => rows.map(row => `<div>${row.id}</div>`).join(''),
  });
  const refresh = extractFunction(extractFunction(dashboard, 'loadPdQueueContent'), 'refresh');
  vm.runInContext(refresh, context);
  await context.refresh();
  assert.deepEqual(JSON.parse(button.dataset.approvalSelection), [
    { project: 'fixture', queueRowId: 1 }, { project: 'other', queueRowId: 2 },
  ]);
  dom.window._pdIsExpanding = true;
  items = [{ id: 5, status: 'pending_approval', complexity: 'low' }];
  await context.refresh();
  assert.equal(JSON.parse(button.dataset.approvalSelection)[0].queueRowId, 1);
  dom.window._pdIsExpanding = false;
  await context.refresh();
  assert.deepEqual(JSON.parse(button.dataset.approvalSelection), [{ project: 'fixture', queueRowId: 5 }]);
  dom.window.close();
});

test('Security retains the reviewed fix identity and polls it after saved approval with unknown execution', async () => {
  const polls = [], state = { fix: { id: 'fix-1', previewHash: 'reviewed' }, fixGate: true };
  const context = vm.createContext({ state, client: { approveFix: async () => unknown },
    setState: change => Object.assign(state, change), scheduleFixPoll: id => polls.push(id) });
  vm.runInContext(extractFunction(security, 'approveFix'), context);
  await context.approveFix();
  assert.equal(state.fix.id, 'fix-1'); assert.equal(state.fix.previewHash, 'reviewed');
  assert.equal(state.fixGate, false); assert.equal(state.loading, false);
  assert.match(state.error.message, /^Approved\. Execution response lost/);
  assert.deepEqual(polls, ['fix-1']);
});

test('Security campaign preserves its plan and reconciles unknown execution without inventing a step', async () => {
  const polls = [], plan = { id: 'plan-1' }, state = { view: 'plan', plan };
  const context = vm.createContext({ state, client: { approveCampaignStep: async () => unknown }, render() {},
    schedulePlanPoll: id => polls.push(id) });
  vm.runInContext(extractFunction(security, 'loadCampaignStep'), context);
  await context.loadCampaignStep('plan-1', 2, 'approve', 'reviewed');
  assert.equal(state.plan, plan); assert.equal(state.campaignStep.data, null);
  assert.equal(state.campaignStep.loading, false);
  assert.match(state.campaignStep.error.message, /^Approved\. Execution response lost/);
  assert.deepEqual(polls, ['plan-1']);
});
