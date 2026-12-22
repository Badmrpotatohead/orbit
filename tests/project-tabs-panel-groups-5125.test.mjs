import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const tabsSource = await readFile(new URL('src/modules/project-tabs.js', root), 'utf8');
const NEW_BOUNDS = { x: 10, y: 20, width: 900, height: 700, zIndex: 4 };

function loadApi() {
  const context = {
    console,
    AbortController,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: { getElementById: () => null },
    clearTimeout,
    clearInterval,
    state: { activeWindowId: null, windows: [] },
  };
  context.window = context;
  context.dispatchEvent = () => {};
  vm.createContext(context);
  vm.runInContext(tabsSource, context);
  return { api: context.OrbitProjectTabs, context };
}

function createModel({ ids = [], throwHook = null } = {}) {
  const { api } = loadApi();
  const calls = [];
  let generatorCalls = 0;
  const model = api.__test.createPanelGroupModel({
    generatePanelGroupId: () => {
      generatorCalls += 1;
      return ids.shift() || `pg_generated_${generatorCalls}`;
    },
    onLifecycleCommit: result => {
      calls.push(['lifecycle', result]);
      if (throwHook === 'lifecycle') throw new Error('lifecycle failed');
    },
    emitProjectTabMoved: event => {
      calls.push(['event', event]);
      if (throwHook === 'event') throw new Error('event failed');
    },
    requestPersistence: () => {
      calls.push(['persistence']);
      if (throwHook === 'persistence') throw new Error('persistence failed');
    },
  });
  return { model, calls, getGeneratorCalls: () => generatorCalls };
}

function registerGroup(model, panelGroupId, tabIds, activeProjectTabId = tabIds[0] || null) {
  tabIds.forEach(projectTabId => assert.equal(model._registerProjectTab(projectTabId, panelGroupId), true));
  if (activeProjectTabId) assert.equal(model._setActiveProjectTabId(panelGroupId, activeProjectTabId), true);
}

function groupRecord(panelGroupId, tabIds, activeProjectTabId = tabIds[0] || null) {
  return {
    panelGroupId,
    osWindowId: 'main',
    orderedTabIds: tabIds,
    activeProjectTabId,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    zIndex: 0,
  };
}

function canonicalState(groups, tabToGroup, liveProjectTabIds, focusedProjectTabId = null) {
  return {
    groups: new Map(groups.map(group => [group.panelGroupId, group])),
    tabToGroup: new Map(tabToGroup),
    liveProjectTabIds: new Set(liveProjectTabIds),
    focusedProjectTabId,
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('same-group reorder uses the transaction, normalizes its event, and no-op swaps nothing', () => {
  const { model, calls } = createModel();
  registerGroup(model, 'pg_main', ['A', 'B', 'C'], 'A');

  const moved = model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: 'pg_main', toIndex: -9 });
  assert.equal(moved.ok, true);
  assert.deepEqual(Array.from(model.getOrderedProjectTabIds('pg_main')), ['B', 'A', 'C']);
  assert.deepEqual({ fromIndex: moved.event.fromIndex, toIndex: moved.event.toIndex }, { fromIndex: 1, toIndex: 0 });
  assert.deepEqual(calls.map(call => call[0]), ['lifecycle', 'event', 'persistence']);

  const stateReference = model._getStateReferenceForTest();
  const noOp = model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: 'pg_main', toIndex: 0 });
  assert.deepEqual(plain(noOp), { ok: true, changed: false, fromIndex: 0, toIndex: 0 });
  assert.equal(model._getStateReferenceForTest(), stateReference);
  assert.equal(calls.length, 3);
});

test('cross-group merge activates the moved tab and ignores bounds for an existing target', () => {
  const { model, calls, getGeneratorCalls } = createModel();
  registerGroup(model, 'pg_main', ['A', 'B'], 'A');
  registerGroup(model, 'pg_other', ['C', 'D'], 'D');

  const result = model.moveProjectTabToGroup({
    projectTabId: 'B',
    toPanelGroupId: 'pg_other',
    toIndex: 1,
    activate: true,
    newWindowBounds: { malformed: true },
  });

  assert.equal(result.ok, true);
  assert.equal(getGeneratorCalls(), 0);
  assert.deepEqual(Array.from(model.getOrderedProjectTabIds('pg_other')), ['C', 'B', 'D']);
  assert.equal(model.getActiveProjectTabId('pg_other'), 'B');
  assert.equal(model.getActiveProjectTabId('pg_main'), 'A');
  assert.equal(result.lifecycle.targetActiveProjectTabIdBefore, 'D');
  assert.equal(result.lifecycle.targetActiveProjectTabIdAfter, 'B');
  assert.deepEqual(calls.map(call => call[0]), ['lifecycle', 'event', 'persistence']);
  assert.deepEqual(Object.keys(result.event), [
    'projectTabId', 'fromPanelGroupId', 'toPanelGroupId', 'fromIndex', 'toIndex',
    'sourceGroupRemoved', 'sourceActiveProjectTabId', 'targetActiveProjectTabId',
  ]);
});

test('detach generation retries collisions and supplied new IDs bypass the generator', () => {
  const generated = createModel({ ids: ['pg_collision', 'pg_collision', 'pg_detached'] });
  registerGroup(generated.model, 'pg_main', ['A', 'B'], 'A');
  registerGroup(generated.model, 'pg_collision', ['C'], 'C');
  const result = generated.model.moveProjectTabToGroup({ projectTabId: 'B', newWindowBounds: NEW_BOUNDS });

  assert.equal(result.ok, true);
  assert.equal(generated.getGeneratorCalls(), 3);
  assert.equal(result.event.toPanelGroupId, 'pg_detached');
  assert.deepEqual(plain(generated.model.getPanelGroup('pg_detached')), {
    panelGroupId: 'pg_detached',
    osWindowId: 'main',
    orderedTabIds: ['B'],
    activeProjectTabId: 'B',
    bounds: { x: 10, y: 20, width: 900, height: 700 },
    zIndex: 4,
  });

  const supplied = createModel();
  registerGroup(supplied.model, 'pg_main', ['A', 'B'], 'A');
  const suppliedResult = supplied.model.moveProjectTabToGroup({
    projectTabId: 'B',
    toPanelGroupId: 'pg_exact',
    newWindowBounds: NEW_BOUNDS,
  });
  assert.equal(suppliedResult.ok, true);
  assert.equal(supplied.getGeneratorCalls(), 0);
  assert.equal(suppliedResult.event.toPanelGroupId, 'pg_exact');
});

test('five generated-ID collisions fail atomically without hooks', () => {
  const fixture = createModel({ ids: Array(5).fill('pg_collision') });
  registerGroup(fixture.model, 'pg_main', ['A', 'B'], 'A');
  registerGroup(fixture.model, 'pg_collision', ['C'], 'C');
  const before = fixture.model._getStateReferenceForTest();

  const result = fixture.model.moveProjectTabToGroup({ projectTabId: 'B', newWindowBounds: NEW_BOUNDS });
  assert.equal(result.code, 'GROUP_ID_COLLISION');
  assert.equal(fixture.getGeneratorCalls(), 5);
  assert.equal(fixture.model._getStateReferenceForTest(), before);
  assert.equal(fixture.calls.length, 0);
});

test('activate false preserves an existing target but a new target always activates', () => {
  const existing = createModel();
  registerGroup(existing.model, 'pg_main', ['A', 'B'], 'A');
  registerGroup(existing.model, 'pg_other', ['C'], 'C');
  const merged = existing.model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: 'pg_other', activate: false });
  assert.equal(merged.ok, true);
  assert.equal(existing.model.getActiveProjectTabId('pg_other'), 'C');
  assert.equal(merged.lifecycle.targetActiveProjectTabIdAfter, 'C');

  const created = createModel({ ids: ['pg_new'] });
  registerGroup(created.model, 'pg_main', ['A', 'B'], 'A');
  const detached = created.model.moveProjectTabToGroup({ projectTabId: 'B', activate: false, newWindowBounds: NEW_BOUNDS });
  assert.equal(detached.ok, true);
  assert.equal(created.model.getActiveProjectTabId('pg_new'), 'B');
});

test('source-active selection prefers the right neighbor, then the left neighbor', () => {
  const right = createModel();
  registerGroup(right.model, 'pg_main', ['A', 'B', 'C'], 'B');
  registerGroup(right.model, 'pg_other', ['D'], 'D');
  const rightResult = right.model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: 'pg_other', activate: false });
  assert.equal(right.model.getActiveProjectTabId('pg_main'), 'C');
  assert.equal(rightResult.lifecycle.sourceActiveProjectTabIdAfter, 'C');

  const left = createModel();
  registerGroup(left.model, 'pg_main', ['A', 'B'], 'B');
  registerGroup(left.model, 'pg_other', ['D'], 'D');
  const leftResult = left.model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: 'pg_other', activate: false });
  assert.equal(left.model.getActiveProjectTabId('pg_main'), 'A');
  assert.equal(leftResult.lifecycle.sourceActiveProjectTabIdAfter, 'A');
});

test('moving the final source tab removes only the empty group', () => {
  const { model } = createModel();
  registerGroup(model, 'pg_main', ['A'], 'A');
  registerGroup(model, 'pg_other', ['B'], 'B');
  const result = model.moveProjectTabToGroup({ projectTabId: 'A', toPanelGroupId: 'pg_other', activate: false });

  assert.equal(result.event.sourceGroupRemoved, true);
  assert.equal(model.getPanelGroup('pg_main'), null);
  assert.equal(model.panelGroupIdForTab('A'), 'pg_other');
  assert.deepEqual(Array.from(model.getOrderedProjectTabIds('pg_other')), ['B', 'A']);
});

test('independent live ownership catches duplicates, missing tabs, and extraneous membership with rollback', () => {
  const corruptions = [
    canonicalState(
      [groupRecord('pg_one', ['A']), groupRecord('pg_two', ['B', 'A'], 'B')],
      [['A', 'pg_one'], ['B', 'pg_two']],
      ['A', 'B'],
      'A',
    ),
    canonicalState(
      [groupRecord('pg_one', ['A']), groupRecord('pg_two', ['B'])],
      [['A', 'pg_one'], ['B', 'pg_two']],
      ['A', 'B', 'MISSING'],
      'A',
    ),
    canonicalState(
      [groupRecord('pg_one', ['A', 'EXTRA'], 'A'), groupRecord('pg_two', ['B'])],
      [['A', 'pg_one'], ['B', 'pg_two']],
      ['A', 'B'],
      'A',
    ),
    canonicalState(
      [groupRecord('pg_one', ['A']), groupRecord('pg_two', ['B'])],
      [['A', 'pg_one'], ['B', 'pg_two'], ['EXTRA', 'pg_two']],
      ['A', 'B'],
      'A',
    ),
  ];

  corruptions.forEach(state => {
    const fixture = createModel();
    fixture.model._seedStateForTest(state);
    const before = fixture.model._getStateReferenceForTest();
    const result = fixture.model.moveProjectTabToGroup({ projectTabId: 'A', toPanelGroupId: 'pg_two', activate: true });
    assert.equal(result.code, 'INVARIANT_FAILED');
    assert.equal(fixture.model._getStateReferenceForTest(), before);
    assert.equal(fixture.calls.length, 0);
  });
});

test('missing and malformed new-window bounds reject before cloning or generating', () => {
  const invalidBounds = [
    undefined,
    {},
    { ...NEW_BOUNDS, x: Infinity },
    { ...NEW_BOUNDS, y: Number.NaN },
    { ...NEW_BOUNDS, width: 0 },
    { ...NEW_BOUNDS, width: -1 },
    { ...NEW_BOUNDS, height: 0 },
    { ...NEW_BOUNDS, height: -1 },
    { ...NEW_BOUNDS, zIndex: Infinity },
    { ...NEW_BOUNDS, width: '900' },
  ];

  invalidBounds.forEach(bounds => {
    const fixture = createModel({ ids: ['pg_unused'] });
    registerGroup(fixture.model, 'pg_main', ['A', 'B'], 'A');
    const before = fixture.model._getStateReferenceForTest();
    const result = fixture.model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: null, newWindowBounds: bounds });
    assert.equal(result.code, 'INVALID_BOUNDS');
    assert.equal(fixture.model._getStateReferenceForTest(), before);
    assert.equal(fixture.getGeneratorCalls(), 0);
    assert.equal(fixture.calls.length, 0);
  });
});

test('cross-group indices append or clamp for omitted, non-finite, high, and negative inputs', () => {
  const cases = [
    { toIndex: undefined, expected: ['C', 'D', 'B'], eventIndex: 2 },
    { toIndex: Number.NaN, expected: ['C', 'D', 'B'], eventIndex: 2 },
    { toIndex: 99, expected: ['C', 'D', 'B'], eventIndex: 2 },
    { toIndex: -99, expected: ['B', 'C', 'D'], eventIndex: 0 },
    { toIndex: 1.9, expected: ['C', 'B', 'D'], eventIndex: 1 },
  ];
  cases.forEach(({ toIndex, expected, eventIndex }) => {
    const { model } = createModel();
    registerGroup(model, 'pg_main', ['A', 'B'], 'A');
    registerGroup(model, 'pg_other', ['C', 'D'], 'C');
    const result = model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: 'pg_other', toIndex });
    assert.deepEqual(Array.from(model.getOrderedProjectTabIds('pg_other')), expected);
    assert.equal(result.event.toIndex, eventIndex);
  });
});

test('unknown reads are side-effect free, reverse lookup has no fallback, and snapshots are immutable', () => {
  const { model } = createModel();
  registerGroup(model, 'pg_main', ['A'], 'A');
  const before = model._getStateReferenceForTest();

  assert.equal(model.getPanelGroup('pg_unknown'), null);
  assert.equal(model.getActiveProjectTabId('pg_unknown'), null);
  assert.deepEqual(Array.from(model.getOrderedProjectTabIds('pg_unknown')), []);
  assert.equal(model.panelGroupIdForTab('UNKNOWN'), null);
  assert.equal(model._getStateReferenceForTest(), before);

  const snapshot = model.getPanelGroup('pg_main');
  snapshot.orderedTabIds.push('MUTATED');
  snapshot.bounds.width = 9999;
  snapshot.activeProjectTabId = 'MUTATED';
  assert.deepEqual(Array.from(model.getOrderedProjectTabIds('pg_main')), ['A']);
  assert.equal(model.getPanelGroup('pg_main').bounds.width, 1);
  assert.equal(model.getActiveProjectTabId('pg_main'), 'A');
});

test('each post-commit hook failure is recorded without rollback or blocking later hooks', () => {
  for (const throwHook of ['lifecycle', 'event', 'persistence']) {
    const fixture = createModel({ throwHook });
    registerGroup(fixture.model, 'pg_main', ['A', 'B'], 'A');
    registerGroup(fixture.model, 'pg_other', ['C'], 'C');
    const result = fixture.model.moveProjectTabToGroup({ projectTabId: 'B', toPanelGroupId: 'pg_other', activate: true });

    assert.equal(result.ok, true);
    assert.equal(fixture.model.panelGroupIdForTab('B'), 'pg_other');
    assert.deepEqual(fixture.calls.map(call => call[0]), ['lifecycle', 'event', 'persistence']);
    assert.deepEqual(Array.from(result.postCommitErrors, entry => entry.hook), [
      throwHook === 'lifecycle' ? 'onLifecycleCommit' : throwHook === 'event' ? 'emitProjectTabMoved' : 'requestPersistence',
    ]);
  }
});

test('temporary legacy main adapter preserves the shipped single-group tab strip contract', () => {
  const { api, context } = loadApi();
  context.state.windows = [
    { id: 'A', activeTab: 0, tabs: [{ type: 'project-detail', project: 'alpha' }] },
    { id: 'B', activeTab: 0, tabs: [{ type: 'project-detail', project: 'beta' }] },
  ];
  api.mountProjectView('A', 'alpha', 'main');
  api.mountProjectView('B', 'beta', 'main');
  api.setActiveProjectTabId('main', 'B');

  assert.deepEqual(Array.from(api.getOrderedProjectTabIds('main')), ['A', 'B']);
  assert.equal(api.getActiveProjectTabId('main'), 'B');
  assert.equal(api.panelGroupIdForTab('A'), 'pg_main');
  assert.equal(api.panelGroupIdForTab('UNKNOWN'), null);
  assert.equal(api.getPanelGroup('main').panelGroupId, 'pg_main');
  assert.equal(api.getActiveProjectTabId(''), null);
  assert.deepEqual(Array.from(api.getOrderedProjectTabIds('')), []);
});

test('legacy v1 windowSessions shape and Phase 2 self-validation remain unchanged', () => {
  const { api, context } = loadApi();
  context.state.activeWindowId = 'B';
  context.state.windows = [
    { id: 'A', activeTab: 0, tabs: [{ type: 'project-detail', project: 'alpha', instanceId: 'status_1' }] },
    { id: 'B', activeTab: 0, tabs: [{ type: 'project-detail', project: 'beta', instanceId: 'queue_1' }] },
  ];
  context.findWindow = id => context.state.windows.find(win => win.id === id);
  context.getActiveProjectDetailTab = win => win?.tabs?.[win.activeTab] || null;
  api.syncRegistryFromState();

  const sessions = plain(api.buildWindowSessions());
  assert.deepEqual(Object.keys(sessions[0]), ['osWindowId', 'bounds', 'maximized', 'activeProjectTabId', 'tabs']);
  assert.equal(sessions[0].osWindowId, 'main');
  assert.equal(sessions[0].bounds, null);
  assert.equal(sessions[0].maximized, false);
  assert.equal(sessions[0].activeProjectTabId, 'B');
  assert.deepEqual(sessions[0].tabs.map(tab => tab.projectTabId), ['A', 'B']);
  assert.deepEqual(plain(api.migrateToWindowSessions({ windowSessions: sessions })), sessions);
  assert.equal(api.selfTest().ok, true);
});
