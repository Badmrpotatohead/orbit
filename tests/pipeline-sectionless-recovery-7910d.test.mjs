// #7910d — recover the Pipeline from stale sectionless state.
//
// The observed failure: a pre-#7413 startup snapshot (rows with no server
// `section`) was admitted into the canonical store, and the first authoritative
// /queue/all snapshot could not replace it — sectionOf(prior) threw inside
// _reduceUpserts, killing the whole refresh, and the retry overlay then owned
// #rp-pipeline-content while the keyed-node index still held detached cards.
//
// These tests pin the mechanism: sectionless rows are rejected at the dispatch
// boundary and at restore, an invalid prior loses to a valid authoritative row
// regardless of version order, the retry overlay retires ownership and lets an
// identical payload repaint, and operator visibility is authoritative over a
// stale document.hidden.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const nodeIndexSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-node-index.js'), 'utf8');
const startupSnapshotSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-startup-snapshot.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const paramsClose = source.indexOf(')', match.index);
  const open = source.indexOf('{', paramsClose);
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) {
      if (char === '*' && source[index + 1] === '/') { blockComment = false; index += 1; }
      continue;
    }
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') { lineComment = true; index += 1; continue; }
    if (char === '/' && source[index + 1] === '*') { blockComment = true; index += 1; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth === 0) return source.slice(match.index, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function sourceSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `${startMarker} must exist`);
  assert.ok(end > start, `${endMarker} must exist after ${startMarker}`);
  return source.slice(start, end);
}

function createStoreContext() {
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    Date, JSON, Map, Set, Object, Array, Number, String, WeakMap, Math, Error,
  });
  context.globalThis = context;
  context.window = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  assert.ok(context.OrbitPipelineStore?.reducePipeline, 'OrbitPipelineStore must load');
  return context;
}

const queueItem = (id, status, section, extra = {}) => ({
  id: `orbit-${id}`,
  queueRowId: id,
  project: 'orbit',
  promptNumber: id,
  status,
  section,
  revision: extra.revision ?? 1,
  updatedAt: extra.updatedAt || `2026-09-20T12:${String(id % 60).padStart(2, '0')}:00Z`,
  ...extra,
});

test('a sectionless prior row cannot throw, and a valid authoritative snapshot replaces it despite older versions', () => {
  const context = createStoreContext();
  const store = context.OrbitPipelineStore;

  // The stale state a pre-#7413 snapshot used to plant: running, no section,
  // and a version newer than the authoritative row that supersedes it.
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [{ queueRowId: 12520, project: 'orbit', status: 'running', updatedAt: '2026-09-20T10:16:00Z' }],
  });
  assert.ok(state.itemsByKey['queue:12520'], 'sectionless prior is present as the stale state under test');

  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [queueItem(12520, 'pending_approval', 'approval', { updatedAt: '2026-09-19T09:01:00Z' })],
    authoritativeForNonTerminal: true,
    authoritativeForSelectedWindow: true,
  });

  assert.equal(state.itemsByKey['queue:12520'].section, 'approval');
  assert.equal(state.itemsByKey['queue:12520'].status, 'pending_approval');
  const models = store.selectSectionViewModels(state, store.createOverlayState(), 'approval');
  assert.deepEqual([...models].map((model) => model.renderKey), ['queue:12520']);

  // A second sectionless key with an even newer version is replaced too.
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [
      queueItem(12520, 'pending_approval', 'approval'),
      { queueRowId: 12537, project: 'orbit', status: 'running', updatedAt: '2026-09-21T10:16:00Z' },
    ],
  });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [
      queueItem(12520, 'pending_approval', 'approval'),
      queueItem(12537, 'completed', 'history', { updatedAt: '2026-09-18T08:00:00Z' }),
    ],
    authoritativeForNonTerminal: true,
    authoritativeForSelectedWindow: true,
  });
  assert.equal(state.itemsByKey['queue:12537'].section, 'history');
  assert.equal(state.itemsByKey['queue:12537'].status, 'completed');
});

test('the dispatch boundary rejects sectionless new rows, admits mixed server snapshots, and keeps sectionless patches of placed rows', () => {
  const context = vm.createContext({ console: { warn() {}, log() {}, error() {} } });
  context.globalThis = context;
  context.window = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  vm.runInContext(`
    var _rpPipelineStoreState = OrbitPipelineStore.createPipelineState();
    var _rpPipelineOverlayState = OrbitPipelineStore.createOverlayState();
    var _rpPipelineData = [];
    var _rpPipelineSectionlessWarned = new Set();
    var __reconcileSchedules = 0;
    function _rpApplyApprovalInFlightLaneGuardToAction(action) { return action; }
    function _rpPipelineProjection() {
      return _rpPipelineStoreState.order.map((key) => _rpPipelineStoreState.itemsByKey[key]).filter(Boolean);
    }
    function _rpPipelineStageLaneMovements() {}
    function _rpPipelineDispatchOverlay() {}
    function _rpPipelineReconcileTerminalNotifications() {}
    function _rpPipelineTraceEvent() {}
    function _rpPipelinePerfFlag() { return false; }
    function _rpPipelineScheduleReconcile() { __reconcileSchedules += 1; }
    function _rpPipelineReducerSectionForItem(item) {
      return OrbitPipelineStore.derivePresentation(item).section;
    }
  `, context);
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineSectionlessRejection'), context, { filename: 'sectionless-gate.js' });
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineWarnSectionless'), context, { filename: 'sectionless-warn.js' });
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineDispatch'), context, { filename: 'pipeline-dispatch.js' });

  const valid = queueItem(71, 'pending_approval', 'approval');
  const sectionless = { id: 'legacy-raw', queueRowId: 72, project: 'orbit', status: 'running' };

  // A poll that is entirely sectionless is not a server payload: nothing lands.
  assert.equal(
    context._rpPipelineDispatch({ type: 'POLL_SNAPSHOT', items: [sectionless] }, { reason: 'legacy-payload' }),
    false,
  );
  assert.equal(context._rpPipelineStoreState.order.length, 0);

  // A mixed snapshot keeps the server-authored row and drops the malformed one.
  assert.equal(
    context._rpPipelineDispatch({ type: 'POLL_SNAPSHOT', items: [valid, { ...sectionless, queueRowId: 73 }] }, { reason: 'mixed-poll' }),
    true,
  );
  assert.ok(context._rpPipelineStoreState.itemsByKey['queue:71'], 'valid server row is admitted');
  assert.equal(context._rpPipelineStoreState.itemsByKey['queue:73'], undefined, 'sectionless new row is not admitted');

  // A sectionless patch of an already-placed row merges under the prior section.
  assert.equal(
    context._rpPipelineDispatch({ type: 'SSE_TRANSITION', item: { queueRowId: 71, status: 'running', liveSession: true } }, { reason: 'patch' }),
    true,
  );
  assert.equal(context._rpPipelineStoreState.itemsByKey['queue:71'].section, 'approval');
  assert.equal(context._rpPipelineStoreState.itemsByKey['queue:71'].status, 'running');
});

test('the client-produced queue-pause card declares its own attention lane and passes admission', () => {
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    state: {
      statuses: [{
        slug: 'orbit',
        project: 'Orbit',
        queuePausedReason: { type: 'merge-conflict', pauseSource: 'system-pause', headline: 'Conflict', detail: 'Unresolved paths' },
      }],
    },
    OrbitPipelineActionPolicy: { isConflictPauseReason: () => true },
  });
  context.globalThis = context;
  context.window = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  vm.runInContext(extractFunction(pipelineSource, '_rpQueuePausedReasons'), context, { filename: 'pause-reasons.js' });
  vm.runInContext(extractFunction(pipelineSource, '_rpQueuePausePipelineItems'), context, { filename: 'pause-items.js' });

  const items = context._rpQueuePausePipelineItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].syntheticType, 'queue-pause');
  assert.equal(items[0].section, 'needs-attention');
  assert.equal(context.OrbitPipelineStore.hasServerAuthoredSection(items[0]), true);
});

test('an unusable persisted startup snapshot is dropped before it can populate the reducer', () => {
  const context = vm.createContext({ console: { warn() {}, log() {}, error() {} } });
  context.globalThis = context;
  context.window = context;
  const storage = new Map();
  context.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  };
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  vm.runInContext(startupSnapshotSource, context, { filename: 'pipeline-startup-snapshot.js' });
  vm.runInContext(`
    var _rpPipelineData = [];
    var __dispatches = [];
    var __committed = [];
    function _rpPipelineProjection() { return __committed.slice(); }
    function _rpPipelineDispatch(action) {
      __dispatches.push(action);
      __committed = action.items || [];
      _rpPipelineData = __committed;
      return true;
    }
  `, context);
  vm.runInContext(extractFunction(pipelineSource, '_rpRestorePersistedPipelineSnapshot'), context, { filename: 'restore.js' });

  const contract = context.OrbitPipelineStartupSnapshot;
  const key = contract.STORAGE_KEY;

  // Legacy cache (no sections): rejected as a whole, storage dropped.
  const freshSavedAt = Date.now() - 1_000;
  storage.set(key, contract.encode([
    { id: 'queue:12085', queueRowId: 12085, project: 'orbit', status: 'running' },
    { id: 'queue:12086', queueRowId: 12086, project: 'orbit', status: 'completed' },
  ], { savedAt: freshSavedAt }));
  assert.equal(context._rpRestorePersistedPipelineSnapshot(), false);
  assert.equal(context.__dispatches.length, 0, 'an unusable snapshot never reaches the reducer');
  assert.equal(storage.has(key), false, 'the unusable snapshot is removed, not skipped silently');

  // A valid snapshot still restores.
  storage.set(key, contract.encode([queueItem(12087, 'running', 'running')], { savedAt: freshSavedAt }));
  assert.equal(context._rpRestorePersistedPipelineSnapshot(), true);
  assert.equal(context.__dispatches.length, 1);
  assert.equal(context.__dispatches[0].startupSnapshot, true);
  assert.equal(context.__committed.length, 1);
});

test('the retry overlay retires keyed-node ownership and lets an identical payload repaint', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="rp-pipeline-content">
      <div id="rp-approval-reducer-root" data-rp-reducer-owned="approval">
        <div data-rp-reducer-cards="approval">
          <article data-render-key="queue:1" data-rp-reducer-owned="approval"></article>
        </div>
      </div>
    </div>
  </body></html>`);
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    document: dom.window.document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Set, Map, Object, Array, Number, String, WeakMap, Error,
  });
  context.globalThis = context;
  context.window = context;
  vm.runInContext(nodeIndexSource, context, { filename: 'pipeline-node-index.js' });
  context._rpPipelineNodeIndex = context.OrbitPipelineNodeIndex.createPipelineNodeIndex();
  const card = dom.window.document.querySelector('[data-render-key="queue:1"]');
  assert.equal(context._rpPipelineNodeIndex.register('queue:1', card, 'approval'), true);
  assert.equal(context._rpPipelineNodeIndex.snapshot().size, 1);

  context._rpPipelineData = [];
  context._dirtyHashes = new Map([['rp-pipeline', 'last-successful-hash']]);
  context._rpPipelineErrorPresentationActive = false;
  context._rpUnobservePipelineTree = () => {};
  context.OrbitRendererLifecycleRegistry = { dispose() {} };
  context.esc = (value) => String(value ?? '');
  context._rpRetryLabel = () => 'Retrying in 2s';

  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineDisposeMountedNode'), context, { filename: 'dispose-node.js' });
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineDrainMountedIndex'), context, { filename: 'drain-index.js' });
  vm.runInContext(extractFunction(dashboardSource, '_rpRenderPipelineRetrying'), context, { filename: 'retry-overlay.js' });

  context._rpRenderPipelineRetrying('Pipeline unavailable', 2);

  assert.equal(context._rpPipelineNodeIndex.snapshot().size, 0, 'the keyed-node index holds no detached cards after the overlay');
  assert.equal(card.isConnected, false, 'the reducer-owned card node was retired with its index entry');
  assert.equal(context._dirtyHashes.has('rp-pipeline'), false, 'the dirty hash is cleared so an identical payload counts as changed');
  assert.equal(context._rpPipelineErrorPresentationActive, true, 'error presentation is marked');
  assert.match(context.document.getElementById('rp-pipeline-content').innerHTML, /Pipeline unavailable/);

  // Useful data is never cleared to show the message.
  context._rpPipelineData = [queueItem(9, 'running', 'running')];
  const before = context.document.getElementById('rp-pipeline-content').innerHTML;
  context._rpRenderPipelineRetrying('Pipeline unavailable', 3);
  assert.equal(context.document.getElementById('rp-pipeline-content').innerHTML, before);
});

test('an unchanged payload no longer bypasses the render while the error presentation is active', () => {
  const context = vm.createContext({});
  context.globalThis = context;
  context.window = context;
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineUnchangedResultBypasses'), context, { filename: 'unchanged-bypass.js' });
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineChangeRequiresRender'), context, { filename: 'requires-render.js' });

  const unchanged = {
    context: true,
    force: false,
    errorPresentationActive: false,
    authoritativeUnchanged: true,
    sameVersion: true,
    sameAuxiliary: true,
    queuePauseStatusChanged: false,
  };
  assert.equal(context._rpPipelineUnchangedResultBypasses(unchanged), true, 'a normal unchanged poll still short-circuits');
  assert.equal(context._rpPipelineUnchangedResultBypasses({ ...unchanged, errorPresentationActive: true }), false, 'error DOM must not preserve itself');
  assert.equal(context._rpPipelineUnchangedResultBypasses({ ...unchanged, force: true }), false);
  assert.equal(context._rpPipelineUnchangedResultBypasses({ ...unchanged, sameAuxiliary: false }), false);
  assert.equal(context._rpPipelineUnchangedResultBypasses({ ...unchanged, queuePauseStatusChanged: true }), false);
  assert.equal(context._rpPipelineUnchangedResultBypasses({ ...unchanged, context: false }), false);

  assert.equal(context._rpPipelineChangeRequiresRender(false, false), false);
  assert.equal(context._rpPipelineChangeRequiresRender(true, false), true);
  assert.equal(context._rpPipelineChangeRequiresRender(false, true), true, 'an error overlay is itself a render requirement');
  assert.equal(context._rpPipelineChangeRequiresRender(true, true), true);
});

test('the refresh wires the error presentation into the unchanged bypass and the render decision', () => {
  assert.match(pipelineSource, /_rpPipelineUnchangedResultBypasses\(\{/);
  assert.match(pipelineSource, /errorPresentationActive: _rpPipelineErrorPresentationActive === true/);
  assert.match(pipelineSource, /_rpPipelineChangeRequiresRender\(_rpPipelineChanged, _rpErrorOverlayActive\)/);
  assert.match(pipelineSource, /if \(_rpPipelineErrorPresentationActive === true\) _rpPipelineErrorPresentationActive = false;/);
  assert.match(
    pipelineSource,
    /force: mutationOptions\.force === true \|\| _rpErrorOverlayActive/,
    'an error overlay forces the recovery render',
  );
  assert.match(
    pipelineSource,
    /typeof window\._rpOperatorCanSeeWindow === 'function'[\s\S]{0,120}document\.hidden !== true/,
    'the refresh gate prefers the operator helper and falls back to document.hidden',
  );
});

test('operator visibility is authoritative over a stale document.hidden, with document.hidden as the fallback', () => {
  const withHelper = vm.createContext({
    document: { hidden: true },
    window: { orbit: { operatorVisibility: { isVisible: () => true } } },
  });
  vm.runInContext(extractFunction(dashboardSource, '_rpOperatorCanSeeWindow'), withHelper);
  assert.equal(withHelper._rpOperatorCanSeeWindow(), true, 'a visible operator outranks a stale document.hidden');

  const helperHidden = vm.createContext({
    document: { hidden: false },
    window: { orbit: { operatorVisibility: { isVisible: () => false } } },
  });
  vm.runInContext(extractFunction(dashboardSource, '_rpOperatorCanSeeWindow'), helperHidden);
  assert.equal(helperHidden._rpOperatorCanSeeWindow(), false, 'the helper can veto when it reports not visible');

  const noHelperHidden = vm.createContext({ document: { hidden: true }, window: {} });
  vm.runInContext(extractFunction(dashboardSource, '_rpOperatorCanSeeWindow'), noHelperHidden);
  assert.equal(noHelperHidden._rpOperatorCanSeeWindow(), false, 'fallback: document.hidden when the helper is absent');
  const noHelperVisible = vm.createContext({ document: { hidden: false }, window: {} });
  vm.runInContext(extractFunction(dashboardSource, '_rpOperatorCanSeeWindow'), noHelperVisible);
  assert.equal(noHelperVisible._rpOperatorCanSeeWindow(), true, 'fallback: document visible when the helper is absent');
});

test('polling starts and keeps exactly one timer while the helper reports the operator visible despite document.hidden', () => {
  const timers = { intervals: new Set(), timeouts: [] };
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    document: { hidden: true },
    window: {},
    _rpPipelineData: [],
    _rightPanels: ['pipeline'],
    _rpPipelineSurfaceIsActive: () => true,
    rpPipelineRender: () => {},
    restoreQueueLedgerState: () => {},
    stopQueueLedgerPolling: () => {},
    _rpPipelineDesiredIntervalMs: () => 5000,
    POLL_OFFSET_RP_PIPELINE: 250,
    _rpPipelineStartTimer: null,
    _rpPipelineTimer: null,
    _rpPipelineTimerMs: 0,
    reconcileCliTabsWithLiveSessions: () => {},
    refreshes: [],
    setTimeout: (fn) => { const id = { fn }; timers.timeouts.push(id); return id; },
    clearTimeout: (id) => { timers.timeouts = timers.timeouts.filter((entry) => entry !== id); },
    setInterval: (fn) => { const id = { fn }; timers.intervals.add(id); return id; },
    clearInterval: (id) => { timers.intervals.delete(id); },
  });
  context.globalThis = context;
  context.window = context;
  vm.runInContext(extractFunction(dashboardSource, '_rpOperatorCanSeeWindow'), context, { filename: 'visibility.js' });
  vm.runInContext(extractFunction(dashboardSource, 'stopRpPipelinePolling'), context, { filename: 'stop-polling.js' });
  vm.runInContext(extractFunction(dashboardSource, 'startRpPipelinePolling'), context, { filename: 'start-polling.js' });
  context.window.orbit = { operatorVisibility: { isVisible: () => true } };
  context.rpPipelineRefresh = (options) => { context.refreshes.push(options || 'immediate'); };
  const installInterval = () => { const pending = timers.timeouts.shift(); if (pending) pending.fn(); };

  context.startRpPipelinePolling();
  installInterval();
  assert.deepEqual([...context.refreshes], ['immediate'], 'a visible operator starts even when document.hidden is stale');
  assert.equal(timers.intervals.size, 1, 'exactly one polling interval owns refreshes');

  context.startRpPipelinePolling();
  installInterval();
  assert.equal(timers.intervals.size, 1, 'restart replaces the timer instead of stacking a second owner');

  context.window.orbit.operatorVisibility.isVisible = () => false;
  for (const interval of timers.intervals) interval.fn();
  assert.equal(context.refreshes.length, 2, 'the interval does not refresh while the operator is not visible');
  context.stopRpPipelinePolling();
  assert.equal(timers.intervals.size, 0, 'stop drains the interval ownership');
});

test('repeated error/success cycles leave no duplicate cards, empty feed, or stale index entries', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="rp-pipeline-content"></div></body></html>');
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    document: dom.window.document,
    Date, JSON, Map, Set, Object, Array, Number, String, WeakMap, Math, Error,
  });
  context.globalThis = context;
  context.window = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  vm.runInContext(nodeIndexSource, context, { filename: 'pipeline-node-index.js' });
  const store = context.OrbitPipelineStore;
  const index = context.OrbitPipelineNodeIndex.createPipelineNodeIndex();
  const content = dom.window.document.getElementById('rp-pipeline-content');

  const sectionRoot = (section) => {
    let root = content.querySelector(`#rp-${section}-reducer-root`);
    if (!root) {
      root = dom.window.document.createElement('div');
      root.id = `rp-${section}-reducer-root`;
      root.dataset.rpReducerOwned = section;
      root.innerHTML = `<div data-rp-reducer-cards="${section}"></div>`;
      content.appendChild(root);
    }
    return root.querySelector('[data-rp-reducer-cards]');
  };

  let state = store.createPipelineState();
  const overlay = store.createOverlayState();
  const mount = () => {
    for (const section of store.PIPELINE_SECTIONS) {
      const models = store.selectSectionViewModels(state, overlay, section);
      const cardsRoot = sectionRoot(section);
      cardsRoot.replaceChildren();
      for (const model of models) {
        const node = dom.window.document.createElement('article');
        node.dataset.renderKey = model.renderKey;
        node.setAttribute('data-rp-reducer-owned', section);
        cardsRoot.appendChild(node);
        assert.equal(index.register(model.renderKey, node, section), true);
      }
    }
  };
  const drain = () => {
    for (const entry of index.mountedEntries()) index.unregister(entry.key, entry.node);
    index.clear();
    content.replaceChildren();
  };

  for (let cycle = 0; cycle < 6; cycle += 1) {
    // Error/retry presentation owns the panel…
    drain();
    content.innerHTML = '<div class="rp-pipeline-empty">Pipeline unavailable</div>';
    assert.equal(index.snapshot().size, 0);

    // …then an authoritative snapshot arrives (status alternates so the same
    // key moves lanes across cycles).
    const status = cycle % 2 === 0 ? 'running' : 'pending_approval';
    const section = cycle % 2 === 0 ? 'running' : 'approval';
    state = store.reducePipeline(state, {
      type: 'POLL_SNAPSHOT',
      items: [
        queueItem(8801, status, section, { revision: cycle + 1 }),
        queueItem(8802, 'pending', 'launchpad', { revision: cycle + 1 }),
      ],
      authoritativeForNonTerminal: true,
      authoritativeForSelectedWindow: true,
    });
    mount();

    const mounted = [...content.querySelectorAll('[data-render-key]')];
    const keys = mounted.map((node) => node.dataset.renderKey);
    assert.equal(new Set(keys).size, keys.length, `cycle ${cycle}: no duplicate cards`);
    assert.equal(keys.length, 2, `cycle ${cycle}: the selected window is fully mounted`);
    assert.equal(index.snapshot().size, 2, `cycle ${cycle}: index tracks exactly the mounted cards`);
    assert.deepEqual([...index.snapshot().invalid], [], `cycle ${cycle}: no stale index entries`);
    const expectedSection = cycle % 2 === 0 ? 'running' : 'approval';
    assert.ok(
      mounted.some((node) => node.dataset.renderKey === 'queue:8801' && node.getAttribute('data-rp-reducer-owned') === expectedSection),
      `cycle ${cycle}: the moved card follows its server section`,
    );
  }
});
