import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;
const contract = context.OrbitPipelineItemContract;

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index++) {
    if (source[index] === '{') depth++;
    if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`${name} must have balanced braces`);
}

const item = (queueRowId, status = 'completed', extra = {}) => ({
  id: `${status}-orbit-${queueRowId}`,
  queueRowId,
  project: 'orbit',
  promptNumber: queueRowId,
  status,
  completedAt: `2026-07-24T12:${String(queueRowId % 60).padStart(2, '0')}:00Z`,
  updatedAt: `2026-07-24T12:${String(queueRowId % 60).padStart(2, '0')}:00Z`,
  liveSession: false,
  ...extra,
});

function canonical(state) {
  return JSON.parse(JSON.stringify({ itemsByKey: state.itemsByKey, order: state.order }));
}

function observeHistory(overlay) {
  // Ordering is entirely derived from the current authoritative completion
  // timestamp, so observing a terminal row must not create sort state.
  return overlay;
}

test('reducer replay is deterministic and idempotent', () => {
  const snapshot = { type: 'POLL_SNAPSHOT', items: [item(2), item(1)] };
  const first = store.reducePipeline(store.createPipelineState(), snapshot);
  const replay = store.reducePipeline(first, snapshot);
  const independent = store.reducePipeline(store.createPipelineState(), snapshot);
  assert.equal(replay, first);
  assert.deepEqual(canonical(first), canonical(independent));
});

test('stale and non-terminal events cannot regress a newer terminal item', () => {
  const terminal = store.reducePipeline(store.createPipelineState(), {
    type: 'SSE_TRANSITION',
    item: item(10064, 'completed', { sessionId: 'orbit--q10064', updatedAt: '2026-07-24T12:30:00Z' }),
  });
  const stale = store.reducePipeline(terminal, {
    type: 'SSE_TRANSITION',
    item: item(10064, 'running', { liveSession: true, updatedAt: '2026-07-24T12:20:00Z' }),
  });
  assert.equal(stale.itemsByKey['queue:10064'].status, 'completed');
  assert.equal(stale.itemsByKey['queue:10064'].liveSession, false);
});

test('equivalent snapshot and SSE sequences converge', () => {
  const values = [item(4), item(3, 'failed', { error: null, liveSession: false })];
  const snapshot = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: values });
  const transitions = values.reduce(
    (state, value) => store.reducePipeline(state, { type: 'SSE_TRANSITION', item: value }),
    store.createPipelineState(),
  );
  assert.deepEqual(canonical(snapshot), canonical(transitions));
});

test('renderKey deduplicates lifecycle aliases and preserves explicit false and null', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(9, 'running', { id: 'running-orbit-9', liveSession: true, error: 'old' }),
      item(9, 'completed', { id: 'done-orbit-9', liveSession: false, error: null }),
    ],
  });
  assert.deepEqual(Array.from(state.order), ['queue:9']);
  assert.equal(state.itemsByKey['queue:9'].liveSession, false);
  assert.equal(state.itemsByKey['queue:9'].error, null);
});

test('lean snapshots cannot erase expansion, content, dismissal, or pending interaction overlay', () => {
  let state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [item(11)] });
  let overlay = observeHistory(store.createOverlayState(), state);
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: 'queue:11', expanded: true, now: 2 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_PROMPT_CONTENT', renderKey: 'queue:11', content: 'loaded', loaded: true, now: 3 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_PENDING_INTERACTION', renderKey: 'queue:11', pending: 'copy', now: 4 });
  state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [item(11, 'completed', { content: undefined })] });
  const model = store.selectHistoryViewModels(state, overlay)[0];
  assert.equal(model.overlay.expanded, true);
  assert.equal(model.item.content, 'loaded');
  assert.equal(model.item.contentOmitted, false);
  assert.equal(model.overlay.pendingInteraction, 'copy');
});

test('overlay cleanup is bounded without dropping live or protected interaction state', () => {
  let overlay = store.createOverlayState(10);
  for (let index = 1; index <= 30; index++) {
    overlay = store.reduceOverlay(overlay, {
      type: 'SET_PENDING_INTERACTION',
      renderKey: `queue:${index}`,
      pending: index === 30 ? 'active' : null,
      now: index,
    });
  }
  overlay = store.pruneOverlay(overlay, new Set(['queue:29', 'queue:30']), {
    limit: 10,
    protectedKey: 'queue:30',
  });
  assert.ok(overlay.order.length <= 10);
  assert.ok(overlay.entries['queue:29']);
  assert.equal(overlay.entries['queue:30'].pendingInteraction, 'active');

  let guarded = store.createOverlayState(10);
  for (let index = 1; index <= 30; index++) {
    guarded = store.reduceOverlay(guarded, {
      type: 'SET_PENDING_INTERACTION',
      renderKey: `guarded:${index}`,
      pending: 'active',
      now: index,
    });
  }
  guarded = store.pruneOverlay(guarded, new Set(guarded.order), {
    limit: 10,
    protectedKey: 'guarded:30',
  });
  assert.equal(guarded.order.length, 10, 'even pathological interaction state remains hard bounded');
  assert.ok(guarded.entries['guarded:30']);
});

test('History selector uses authoritative completion timestamp order and dismissal visibility', () => {
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [item(1), item(2)],
  });
  let overlay = store.createOverlayState();
  assert.deepEqual(Array.from(store.selectHistoryViewModels(state, overlay), (model) => model.renderKey), ['queue:2', 'queue:1']);
  overlay = store.reduceOverlay(overlay, { type: 'SET_DISMISSED', renderKey: 'queue:1', dismissed: true, now: 3 });
  assert.deepEqual(
    Array.from(store.selectHistoryViewModels(state, overlay), (model) => model.renderKey),
    ['queue:2'],
    'the persisted-dismissal overlay is the shared source for the pipeline and history surfaces',
  );
  state = store.reducePipeline(state, { type: 'REMOVE_ITEM', renderKey: 'queue:1' });
  assert.deepEqual(Array.from(store.selectHistoryViewModels(state, overlay), (model) => model.renderKey), ['queue:2']);
  const stalePoll = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(1), item(2)],
    dismissedRenderKeys: ['queue:1'],
  });
  assert.deepEqual(
    Array.from(store.selectHistoryViewModels(stalePoll, overlay), (model) => model.renderKey),
    ['queue:2'],
    'a stale poll cannot resurrect the dismissed canonical row',
  );
  assert.deepEqual(
    Array.from(store.selectHistoryViewModels(state, overlay, {
      includeItem: value => value.queueRowId === 2,
      limit: 1,
    }), model => model.renderKey),
    ['queue:2'],
  );
  const selectorSource = extractFunction(storeSource, 'selectHistoryViewModels');
  assert.doesNotMatch(selectorSource, /\bdocument\b|\bfetch\b|localStorage|sessionStorage|liveSession|liveProcess/);
});

test('History selector orders external prompts chronologically across projects', () => {
  const external = item(null, 'completed', { id: 'external-orbit-501', promptNumber: 501, completedAt: '2026-07-24T12:59:00Z' });
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(100, 'completed', { promptNumber: 500 }),
      external,
      item(102, 'completed', { promptNumber: 502 }),
      item(101, 'completed', { id: 'done-image-q101', project: 'image-studio', promptNumber: 7 }),
    ],
  });
  assert.deepEqual(
    Array.from(store.selectHistoryViewModels(state, store.createOverlayState()), model => model.renderKey),
    ['prompt:orbit:501', 'queue:102', 'queue:101', 'queue:100'],
  );
});

test('History selector never lets canary or queue IDs outrank completion timestamps', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(10862, 'completed', { id: 'canary-a-33', project: 'canary', completedAt: '2026-08-22T16:10:00Z' }),
      item(10861, 'completed', { id: 'canary-a-32', project: 'canary', completedAt: '2026-08-22T16:05:00Z' }),
      item(10842, 'completed', { id: 'blc-1215', project: 'blc', completedAt: '2026-08-22T04:00:00Z' }),
      item(10839, 'completed', { id: 'orbit-6545', project: 'orbit', completedAt: '2026-08-22T15:55:00Z' }),
      item(10838, 'completed', { id: 'orbit-6544', project: 'orbit', completedAt: '2026-08-22T02:00:00Z' }),
    ],
  });
  assert.deepEqual(
    Array.from(store.selectHistoryViewModels(state, store.createOverlayState()), model => model.renderKey),
    ['queue:10862', 'queue:10861', 'queue:10839', 'queue:10842', 'queue:10838'],
  );
});

test('mixed-project history q10890 through q10887 is globally sorted by completion time', () => {
  const records = [
    [10898, 'canary', '2026-08-22T12:05:00Z'],
    [10887, 'orbit', '2026-08-22T12:01:00Z'],
    [10894, 'blc', '2026-08-22T12:09:00Z'],
    [10893, 'canary', '2026-08-22T12:06:00Z'],
    [10890, 'orbit', '2026-08-22T12:10:00Z'],
    [10889, 'blc', '2026-08-22T12:03:00Z'],
    [10899, 'orbit', '2026-08-22T12:07:00Z'],
    [10891, 'canary', '2026-08-22T12:08:00Z'],
    [10895, 'blc', '2026-08-22T12:04:00Z'],
    [10888, 'orbit', '2026-08-22T12:02:00Z'],
  ];
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: records.map(([queueRowId, project, completedAt]) => item(queueRowId, 'completed', {
      id: `mixed-${project}-q${queueRowId}`,
      project,
      completedAt,
    })),
  });
  assert.deepEqual(
    Array.from(store.selectHistoryViewModels(state, store.createOverlayState()), model => `q${model.item.queueRowId}`),
    ['q10890', 'q10894', 'q10891', 'q10899', 'q10893', 'q10898', 'q10895', 'q10889', 'q10888', 'q10887'],
  );
});

test('timestamped cards precede missing-time cards, whose deterministic fallback does not use queue row ID', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(900, 'completed', { id: 'a', project: 'same', promptNumber: 1, completedAt: null, completed_at: null }),
      item(1, 'completed', { id: 'z', project: 'same', promptNumber: 1, completedAt: null, completed_at: null }),
      item(2, 'completed', { id: 'timestamped', project: 'same', completedAt: '2026-08-22T12:00:00Z' }),
    ],
  });
  assert.deepEqual(
    Array.from(store.selectHistoryViewModels(state, store.createOverlayState()), model => model.renderKey),
    ['queue:2', 'queue:1', 'queue:900'],
  );
});

test('a late completed_at update reorders the existing card without replacing its DOM identity or overlay state', () => {
  const dom = new JSDOM('<div id="history"></div>', { pretendToBeVisual: true });
  const rootElement = dom.window.document.getElementById('history');
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('button');
      node.textContent = model.renderKey;
      return node;
    },
    patchNode: () => true,
    isInteractionLocked: () => false,
  };
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(10890, 'completed', { completedAt: '2026-08-22T12:10:00Z' }),
      item(10894, 'completed', { completedAt: '2026-08-22T12:09:00Z' }),
      item(10898, 'completed', { completedAt: null, completed_at: null }),
    ],
  });
  let overlay = store.createOverlayState();
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: 'queue:10898', expanded: true, now: 1 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_PROMPT_CONTENT', renderKey: 'queue:10898', content: 'loaded prompt', loaded: true, now: 2 });
  const metrics = store.createReconcileMetrics();
  store.reconcileKeyedHistory(rootElement, store.selectHistoryViewModels(state, overlay), adapter, metrics);
  const lateCard = rootElement.querySelector('[data-render-key="queue:10898"]');
  lateCard.focus();

  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: item(10898, 'completed', { completedAt: null, completed_at: '2026-08-22T12:11:00Z' }),
  });
  const models = store.selectHistoryViewModels(state, overlay);
  store.reconcileKeyedHistory(rootElement, models, adapter, metrics);

  assert.deepEqual(Array.from(models, model => model.renderKey), ['queue:10898', 'queue:10890', 'queue:10894']);
  assert.equal(rootElement.querySelector('[data-render-key="queue:10898"]'), lateCard);
  assert.equal(dom.window.document.activeElement, lateCard);
  assert.equal(models[0].overlay.expanded, true);
  assert.equal(models[0].item.content, 'loaded prompt');
});

test('terminal completion resolver keeps canonical fields first and supports projected aliases', () => {
  const canonical = store.resolveTerminalCompletionTimestamp({
    completedAt: '2026-08-22 12:00:00',
    time: '2026-08-22T13:00:00Z',
  });
  assert.equal(canonical.value, '2026-08-22 12:00:00');
  assert.equal(canonical.ms, Date.parse('2026-08-22T12:00:00Z'));
  assert.equal(
    store.resolveTerminalCompletionTimestamp({ timestamp: '2026-08-22T12:01:00Z' }).ms,
    Date.parse('2026-08-22T12:01:00Z'),
  );
});

test('the finished-ago label uses the same terminal completion resolver as history ordering', () => {
  assert.match(pipelineSource, /OrbitPipelineStore\.resolveTerminalCompletionTimestamp\(item\)/);
  assert.match(pipelineSource, /rpPipelineRelativeTime\(finishTime\)/);
  assert.match(pipelineSource, /function _rpPipelinePatchHistoryCard\([\s\S]*?data-rp-card-time/);
  assert.match(pipelineSource, /const isCompleted = OrbitPipelineStore\.isTerminalStatus\(item\.status\)/);
});

test('pipeline uses one exported timestamp resolver for patterns, transcript trimming, and card fingerprints', () => {
  const timestampContext = vm.createContext({ window: {} });
  vm.runInContext(`${extractFunction(pipelineSource, '_rpItemTimestampMs')}\nwindow._rpItemTimestampMs = _rpItemTimestampMs;`, timestampContext);
  const resolveTime = timestampContext.window._rpItemTimestampMs;
  assert.equal(typeof resolveTime, 'function');
  assert.equal(
    resolveTime({ completedAt: '2026-07-24T12:00:00Z', updatedAt: '2026-07-25T12:00:00Z' }),
    Date.parse('2026-07-24T12:00:00Z'),
    'completedAt remains the canonical first-choice field',
  );
  const patternSource = extractFunction(pipelineSource, '_rpPatternTimeMs');
  const stripSource = extractFunction(pipelineSource, '_stripOldEntryTranscripts');
  const fingerprintSource = extractFunction(pipelineSource, '_rpCardFingerprint');
  assert.match(patternSource, /_rpItemTimestampMs\(item\)/);
  assert.match(stripSource, /_rpItemTimestampMs\(a\).*_rpItemTimestampMs\(b\)/s);
  assert.match(fingerprintSource, /_rpItemTimestampMs\(item\)/);
});

test('keyed reconciler has zero unchanged-poll churn and isolates one changed item', () => {
  const dom = new JSDOM('<div id="history"></div>');
  const rootElement = dom.window.document.getElementById('history');
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = `${model.renderKey}:${model.item.status}:${model.item.notes || ''}`;
      return node;
    },
    isInteractionLocked: () => false,
  };
  let state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [item(1), item(2)] });
  let overlay = observeHistory(store.createOverlayState(), state);
  const metrics = store.createReconcileMetrics();
  let models = store.selectHistoryViewModels(state, overlay);
  store.reconcileKeyedHistory(rootElement, models, adapter, metrics);
  const firstNodes = [...rootElement.children];
  const firstByKey = new Map(firstNodes.map((node) => [node.dataset.renderKey, node]));
  const before = { ...metrics };
  state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [item(1), item(2)] });
  models = store.selectHistoryViewModels(state, overlay);
  store.reconcileKeyedHistory(rootElement, models, adapter, metrics);
  assert.deepEqual(JSON.parse(JSON.stringify(metrics)), before);
  assert.equal(rootElement.children[0], firstNodes[0]);
  assert.equal(rootElement.children[1], firstNodes[1]);

  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: item(1, 'completed', { notes: 'changed', updatedAt: '2026-07-24T12:59:00Z' }) });
  models = store.selectHistoryViewModels(state, overlay);
  store.reconcileKeyedHistory(rootElement, models, adapter, metrics);
  assert.equal(metrics.replacements - before.replacements, 1);
  assert.equal(rootElement.querySelector('[data-render-key="queue:2"]'), firstByKey.get('queue:2'));
  assert.equal(metrics.moves - before.moves, 0);
});

test('freeze is state-first and release reconciles the latest state once without scroll writes', () => {
  const dom = new JSDOM('<div id="history"></div>');
  const rootElement = dom.window.document.getElementById('history');
  rootElement.scrollTop = 37;
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.item.status;
      return node;
    },
  };
  let state = store.createPipelineState();
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: item(7) });
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: item(7, 'completed', { notes: 'latest' }) });
  assert.equal(rootElement.children.length, 0);
  const overlay = observeHistory(store.createOverlayState(), state);
  const metrics = store.createReconcileMetrics();
  store.reconcileKeyedHistory(rootElement, store.selectHistoryViewModels(state, overlay), adapter, metrics);
  assert.equal(rootElement.children.length, 1);
  assert.equal(metrics.inserts, 1);
  assert.equal(metrics.scrollWrites, 0);
  assert.equal(rootElement.scrollTop, 37);
});

test('q10064 identity and liveness invariants remain canonical', () => {
  const normalized = contract.normalizePipelineItem({
    id: 'done-orbit-q10064',
    queueRowId: 10064,
    status: 'completed',
    sessionId: 'orbit--q10064',
    liveSession: true,
    liveProcess: { alive: false, pid: null },
  });
  assert.equal(normalized.renderKey, 'queue:10064');
  assert.equal(normalized.liveSession, false);
  assert.equal(contract.isTerminalPipelineStatus(normalized.status), true);
});

test('static History writer allowlist pins one dispatch boundary and one DOM reconciler', () => {
  const HISTORY_STATE_WRITERS = [
    '_rpPipelineDispatch',
    '_rpPipelineDispatchOverlay',
  ];
  const HISTORY_DOM_WRITERS = [
    '_rpPipelineReconcileSectionDom',
    'reconcileKeyedSection',
  ];
  assert.deepEqual(HISTORY_STATE_WRITERS, [
    '_rpPipelineDispatch',
    '_rpPipelineDispatchOverlay',
  ]);
  assert.deepEqual(HISTORY_DOM_WRITERS, ['_rpPipelineReconcileSectionDom', 'reconcileKeyedSection']);
  assert.equal((pipelineSource.match(/_rpPipelineStoreState\s*=/g) || []).length, 2, 'only initialization and shared reducer dispatch may assign canonical state');
  assert.equal((pipelineSource.match(/_rpPipelineOverlayState\s*=/g) || []).length, 3, 'only initialization and shared overlay reducer/prune boundaries may assign overlay state');
  assert.match(pipelineSource, /function _rpPipelineReconcileSectionDom\(section, options = \{\}\)/);
  assert.match(pipelineSource, /function _rpUpdateSingleCard\(item\)[\s\S]*?_rpPipelineDispatch\(\{\s*type:\s*'SSE_TRANSITION'/);
  assert.match(pipelineSource, /function _rpFreezeMarkTerminalInPlace\(item\)[\s\S]*?_rpPipelineDispatch\(\{\s*type:\s*'SSE_TRANSITION'/);
  assert.match(dashboardSource, /function _removePipelineItemFromUi\(queueRowId\)[\s\S]*?_rpPipelineDispatch\(\{ type: 'SSE_TRANSITION'/);
  assert.doesNotMatch(pipelineSource, /_rpHistorySortTimeById/);
  const historyWriterStart = pipelineSource.indexOf('function _rpPipelineReconcileSectionDom(');
  const historyWriterEnd = pipelineSource.indexOf('function _rpPipelineReconcileMigratedSections(', historyWriterStart);
  const withoutHistoryWriter = pipelineSource.slice(0, historyWriterStart) + pipelineSource.slice(historyWriterEnd);
  assert.doesNotMatch(withoutHistoryWriter, /getElementById\(['"]rp-history-reducer-root['"]\)/,
    'no second function may obtain the reducer History DOM root');
  assert.doesNotMatch(dashboardSource, /getElementById\(['"]rp-history-reducer-root['"]\)/,
    'dashboard event paths may dispatch only and cannot write reducer History DOM');
});

test('History has one permanent reducer render path and no production fallback flag', () => {
  assert.match(pipelineSource, /_rpReducerRootHtml\('history'\)/);
  assert.equal((dashboardSource.match(/modules\/pipeline-store\.js/g) || []).length, 1);
  assert.doesNotMatch(pipelineSource, /HistoryReducerEnabled|PIPELINE_HISTORY_REDUCER|legacyHistory/i);
});

test('stress replay reports no duplicates, unchanged churn, scroll writes, overlay loss, or path divergence', () => {
  const dom = new JSDOM('<div id="history"></div>');
  const rootElement = dom.window.document.getElementById('history');
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.visibleFingerprint;
      return node;
    },
  };
  let state = store.createPipelineState();
  let overlay = store.createOverlayState(30);
  const metrics = store.createReconcileMetrics();
  const base = [item(20), item(19)];
  for (let poll = 0; poll < 25; poll++) {
    state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: base });
    overlay = observeHistory(overlay, state, poll + 1);
    store.reconcileKeyedHistory(rootElement, store.selectHistoryViewModels(state, overlay), adapter, metrics);
  }
  const unchanged = { ...metrics };
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: item(20, 'completed', { notes: 'terminal SSE', updatedAt: '2026-07-24T12:58:00Z' }) });
  state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: item(20, 'running', { updatedAt: '2026-07-24T12:10:00Z', liveSession: true }) });
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: 'queue:20', expanded: true, now: 30 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_PROMPT_CONTENT', renderKey: 'queue:20', content: 'loaded', loaded: true, now: 31 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_DISMISSED', renderKey: 'queue:19', dismissed: true, now: 32 });
  store.reconcileKeyedHistory(rootElement, store.selectHistoryViewModels(state, overlay), adapter, metrics);
  const keys = [...rootElement.children].map((node) => node.dataset.renderKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(state.itemsByKey['queue:20'].status, 'completed');
  assert.equal(store.selectHistoryViewModels(state, overlay)[0].item.content, 'loaded');
  assert.equal(metrics.inserts, 2);
  assert.equal(unchanged.replacements, 0);
  assert.equal(unchanged.moves, 0);
  assert.equal(unchanged.scrollWrites, 0);
  assert.equal(metrics.overlayLosses, 0);
});
