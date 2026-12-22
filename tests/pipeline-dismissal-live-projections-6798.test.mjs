import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { canonicalDismissKeyForRow, isPipelineItemDismissed } from '../src/pipeline-dismissal.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const agentRouteSource = readFileSync(path.join(root, 'src/routes/agent.js'), 'utf8');
const queueRouteSource = readFileSync(path.join(root, 'src/routes/queue.js'), 'utf8');

function sourceSlice(startMarker, endMarker) {
  const start = pipelineSource.indexOf(startMarker);
  const end = pipelineSource.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return pipelineSource.slice(start, end);
}

function extractFunction(source, name) {
  const match = new RegExp(`\\b(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    else if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

function loadStore() {
  const context = { window: {}, console, JSON, Object, Array, Number, String, Date, Set, Map };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(storeSource, context);
  return context.window.OrbitPipelineStore || context.OrbitPipelineStore;
}

function failed(queueRowId, project = 'cadenze') {
  return {
    id: `queued-${project}-${queueRowId}`,
    renderKey: `queue:${queueRowId}`,
    queueRowId,
    project,
    status: 'failed',
    pipelineOutcome: { kind: 'actionable_failure', actionAvailable: true },
    _fingerprint: `failed:${project}:${queueRowId}`,
  };
}

function installProjectionHarness(items) {
  const cards = items.map(item => `<article class="rp-pipeline-card" data-render-key="${item.renderKey}" data-rp-reducer-owned="history" data-item-id="${item.id}" data-queue-row-id="${item.queueRowId}"><button>Dismiss</button></article>`).join('');
  const legacyRows = items.map(item => `<div data-pipeline-row-id="queue:${item.queueRowId}"></div>`).join('');
  const dom = new JSDOM(`<!doctype html><div id="rp-failed-badge"></div><div id="rp-filter-attention-badge"></div><div id="rp-pipeline-list" style="overflow:auto"><div id="rp-pipeline-content"><div data-rp-reducer-cards="history">${cards}</div></div></div><div id="pipeline-content-test" style="overflow:auto"><div id="pipeline-rows">${legacyRows}</div></div>`);
  const { window } = dom;
  window.CSS ||= {};
  window.CSS.escape ||= value => String(value).replace(/["\\]/g, '\\$&');
  const nodeIndex = new Map(items.map(item => [item.renderKey, window.document.querySelector(`[data-render-key="${item.renderKey}"]`)]));
  const dashItems = new Map(items.map(item => [item.queueRowId, structuredClone(item)]));
  const context = {
    window,
    document: window.document,
    CSS: window.CSS,
    console,
    JSON,
    Object,
    Array,
    Number,
    String,
    Date,
    Set,
    Map,
    structuredClone,
    state: { pipelineData: structuredClone(items) },
    _dashState: {
      pipeline: { items: dashItems, fingerprint: '' },
      notifications: 0,
      _notify() { this.notifications += 1; },
    },
    _rpPipelineData: structuredClone(items),
    _rpPipelineLastAuthoritativePayload: new Map([
      ['pipeline:/queue/all', { items: structuredClone(items), total: items.length }],
    ]),
    _apiCache680: new Map([
      ['/agent/pipeline', { data: structuredClone(items), ts: 1 }],
      ['/queue/all', { data: { items: structuredClone(items), total: items.length }, ts: 1 }],
    ]),
    _rpPipelineNodeIndex: {
      get(key) { return nodeIndex.get(String(key)) || null; },
      unregister(key, node) { if (nodeIndex.get(String(key)) === node) nodeIndex.delete(String(key)); },
    },
    _rpPipelinePerfFlag: name => name === 'pipelineKeyedNodeIndex',
    _rpPipelineCardStateKey: item => item.renderKey || `queue:${item.queueRowId}`,
    _rpDeepClone: value => structuredClone(value),
    _rpPipelineLiveItems() { return context._rpPipelineData; },
    _rpViewportTransactionIsActive: () => true,
    _rpRunViewportTransaction: (_options, operation) => operation(),
    _rpViewportTransactionMarkMutation() {},
    _rpPipelineDisposeMountedNode(node) {
      context._rpPipelineNodeIndex.unregister(node?.dataset?.renderKey, node);
    },
    _rpFindPipelineItem(list, identity) {
      return list.find(item => item.renderKey === String(identity) || String(item.queueRowId) === String(identity)) || null;
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpPipelineDismissalIdentity', 'function _rpReapplyOptimisticPipelineState'), context);
  vm.runInContext(extractFunction(pipelineSource, '_rpRemoveCardPreservingScroll'), context);
  vm.runInContext(extractFunction(pipelineSource, '_rpIsActionableFailure'), context);
  vm.runInContext(extractFunction(pipelineSource, '_rpUpdatePipelineFailureCounts'), context);
  return { context, dom, nodeIndex };
}

test('#6798 dismiss removes one visible failed card and both Error counts in the same interaction cycle', () => {
  const target = failed(223);
  const unrelated = failed(224, 'orbit');
  const { context, nodeIndex } = installProjectionHarness([target, unrelated]);
  const action = { dismissalIdentity: context._rpPipelineDismissalIdentity(target) };

  context._rpPipelineData = [unrelated];
  context._rpApplyDismissedClientProjections(action);
  context._rpCommitDismissedPipelineCaches(action);

  assert.equal(context.document.querySelector('[data-render-key="queue:223"]'), null);
  assert.ok(context.document.querySelector('[data-render-key="queue:224"]'));
  assert.equal(context.document.querySelector('[data-pipeline-row-id="queue:223"]'), null);
  assert.equal(context.document.getElementById('rp-failed-badge').textContent, '1');
  assert.equal(context.document.getElementById('rp-filter-attention-badge').textContent, '1');
  assert.deepEqual(context.state.pipelineData.map(item => item.queueRowId), [224]);
  assert.deepEqual([...context._dashState.pipeline.items.keys()], [224]);
  assert.equal(nodeIndex.has('queue:223'), false, 'keyed node index must not retain the removed node');
  assert.equal(nodeIndex.has('queue:224'), true, 'unrelated node remains indexed');
  assert.deepEqual(context._apiCache680.get('/agent/pipeline').data.map(item => item.queueRowId), [224]);
  assert.deepEqual(context._apiCache680.get('/queue/all').data.items.map(item => item.queueRowId), [224]);
  assert.deepEqual(context._rpPipelineLastAuthoritativePayload.get('pipeline:/queue/all').items.map(item => item.queueRowId), [224]);
});

test('#6798 dismissal tombstone rejects repeated poll, SSE, refresh, and reconciliation attempts', () => {
  const store = loadStore();
  const target = failed(223);
  const unrelated = failed(224, 'orbit');
  const dismissedRenderKeys = [target.renderKey];
  let state = store.reducePipeline(null, { type: 'POLL_SNAPSHOT', items: [target, unrelated] });
  state = store.reducePipeline(state, { type: 'REMOVE_ITEM', renderKey: target.renderKey });

  for (let cycle = 0; cycle < 12; cycle += 1) {
    state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [target, unrelated], dismissedRenderKeys });
    state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: target, dismissedRenderKeys });
    state = store.reducePipeline(state, { type: 'COMPLETION_OVERLAY', item: target, dismissedRenderKeys });
    assert.equal(state.itemsByKey[target.renderKey], undefined, `dismissed card returned in cycle ${cycle}`);
    assert.equal(state.itemsByKey[unrelated.renderKey].queueRowId, 224);
  }
});

test('#6798 persisted dismissal is honored by both server feeds after data-source reload', () => {
  const persisted = new Set([canonicalDismissKeyForRow('cadenze', 223)]);
  assert.equal(isPipelineItemDismissed('queued-cadenze-223', persisted), true);
  assert.equal(isPipelineItemDismissed('done-cadenze-q223', persisted), true);
  assert.match(agentRouteSource, /app\.get\('\/agent\/pipeline'[\s\S]*isPipelineItemDismissed\(items\[i\]\.id, _pipelineDismissedIds\)/);
  assert.match(queueRouteSource, /dismissedIds: \[\.\.\._pipelineDismissedIds\]\.map\(String\)/);
  assert.match(queueRouteSource, /isPipelineItemDismissed\(items\[i\]\.id, _pipelineDismissedIds\)/);
});

test('#6798 rejected dismiss rolls back the card and shows only an error toast', async () => {
  const events = [];
  let cardMounted = true;
  const target = failed(223);
  const context = {
    console,
    _rpPipelineData: [target],
    _rpFindPipelineItemByQueueRowId: () => target,
    _rpFindPipelineItem: () => target,
    _rpActionPolicy: () => ({ allowed: true }),
    applyOptimisticAction() { events.push('optimistic'); cardMounted = false; return { actionType: 'dismiss' }; },
    async _rpFetchWithOptimisticTimeout() {
      events.push('request');
      return { ok: false, status: 503, statusText: 'Unavailable', async json() { return { error: 'dismiss rejected' }; } };
    },
    _rpRollbackOptimisticAction() { events.push('rollback'); cardMounted = true; },
    async _rpCompleteOptimisticAction() { events.push('complete'); },
    showToast(message, type) { events.push(`toast:${type}:${message}`); },
  };
  vm.createContext(context);
  vm.runInContext(extractFunction(pipelineSource, 'rpPipelineDismissFailed'), context);

  await context.rpPipelineDismissFailed(223);

  assert.equal(cardMounted, true);
  assert.deepEqual(events, ['optimistic', 'request', 'rollback', 'toast:error:dismiss rejected']);
  assert.equal(events.some(event => event.startsWith('toast:success:')), false);
});

test('#6798 rapid dismissals leave no stale nodes, duplicates, or unrelated removals', () => {
  const items = [failed(301), failed(302), failed(303), failed(399, 'orbit')];
  const { context, nodeIndex } = installProjectionHarness(items);

  for (const target of items.slice(0, 3)) {
    const identity = context._rpPipelineDismissalIdentity(target);
    context._rpPipelineData = context._rpFilterDismissedPipelineItems(context._rpPipelineData, identity);
    const action = { dismissalIdentity: identity };
    context._rpApplyDismissedClientProjections(action);
    context._rpCommitDismissedPipelineCaches(action);
  }

  assert.deepEqual(context._rpPipelineData.map(item => item.queueRowId), [399]);
  assert.deepEqual(context.state.pipelineData.map(item => item.queueRowId), [399]);
  assert.deepEqual([...context._dashState.pipeline.items.keys()], [399]);
  assert.deepEqual([...nodeIndex.keys()], ['queue:399']);
  assert.equal(context.document.querySelectorAll('.rp-pipeline-card').length, 1);
  assert.equal(context.document.querySelector('.rp-pipeline-card').dataset.queueRowId, '399');
  assert.equal(new Set(context._rpPipelineData.map(item => item.renderKey)).size, context._rpPipelineData.length);
});

test('#6798 accepted dismiss completes local projections before the success toast and skips feed refresh', () => {
  const body = extractFunction(pipelineSource, 'rpPipelineDismissFailed');
  assert.ok(body.indexOf("await _rpCompleteOptimisticAction(optimistic, { skipPipelineRefresh: true })") < body.indexOf("showToast('Removed from pipeline.', 'success')"));
  assert.doesNotMatch(body, /rpPipelineRefresh|refreshPipeline|rpPipelineRender/);
});
