import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const floatingSource = await readFile(new URL('src/modules/floating-windows.js', root), 'utf8');
const controllerStart = floatingSource.indexOf('// ── Project tab pointer drag controller ──');
const controllerEnd = floatingSource.indexOf('// ── End project tab pointer drag controller ──');
assert.ok(controllerStart >= 0 && controllerEnd > controllerStart, 'project-tab drag controller section exists');
const controllerSource = floatingSource.slice(controllerStart, controllerEnd);

class FakeClassList {
  constructor(value = '') { this.values = new Set(value.split(/\s+/).filter(Boolean)); }
  add(...values) { values.forEach(value => this.values.add(value)); }
  remove(...values) { values.forEach(value => this.values.delete(value)); }
  contains(value) { return this.values.has(value); }
  toggle(value, force) {
    const add = force === undefined ? !this.contains(value) : !!force;
    if (add) this.add(value); else this.remove(value);
    return add;
  }
}

class FakeElement {
  constructor(className = '', rect = {}) {
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, ...rect };
    this.className = className;
  }
  set className(value) { this._className = value; this.classList = new FakeClassList(value); }
  get className() { return this._className; }
  setAttribute() {}
  getBoundingClientRect() { return this.rect; }
  querySelectorAll(selector) { return selector === '.project-tab' ? this.children : []; }
  remove() { this.ownerList?.splice(this.ownerList.indexOf(this), 1); }
}

function makeHarness() {
  const bodyChildren = [];
  const listeners = new Map();
  const strips = [];
  const windowElements = [];
  const calls = [];
  const activated = [];
  const windows = [
    { id: 'A', x: 20, y: 30, width: 600, height: 400, zIndex: 9610, activeTab: 0, projectWindowMode: 'tabbed', tabs: [{ type: 'project-detail', project: 'alpha' }] },
    { id: 'B', x: 20, y: 30, width: 600, height: 400, zIndex: 9610, activeTab: 0, projectWindowMode: 'tabbed', tabs: [{ type: 'project-detail', project: 'beta' }] },
    { id: 'C', x: 20, y: 30, width: 600, height: 400, zIndex: 9610, activeTab: 0, projectWindowMode: 'tabbed', tabs: [{ type: 'project-detail', project: 'charlie' }] },
    { id: 'X', x: 420, y: 30, width: 500, height: 350, zIndex: 9611, activeTab: 0, projectWindowMode: 'tabbed', tabs: [{ type: 'project-detail', project: 'xray' }] },
    { id: 'Y', x: 420, y: 30, width: 500, height: 350, zIndex: 9611, activeTab: 0, projectWindowMode: 'tabbed', tabs: [{ type: 'project-detail', project: 'yankee' }] },
  ];
  const memberships = new Map([['A', 'pg_main'], ['B', 'pg_main'], ['C', 'pg_main'], ['X', 'pg_other'], ['Y', 'pg_other']]);
  const active = new Map([['pg_main', 'A'], ['pg_other', 'X']]);

  function makeTab(id, left, strip) {
    const tab = new FakeElement('win-tab project-tab' + (active.get(memberships.get(id)) === id ? ' active' : ''), {
      left, right: left + 100, top: 10, bottom: 50, width: 100, height: 40,
    });
    tab.dataset.projectTabId = id;
    tab.closest = selector => selector === '.project-tab-strip' ? strip : null;
    tab.setPointerCapture = pointerId => { tab.captured = pointerId; };
    tab.releasePointerCapture = pointerId => { tab.released = pointerId; };
    return tab;
  }

  function makeStrip(hostId, left, ids) {
    const strip = new FakeElement('win-tabs project-tab-strip', { left, right: left + 300, top: 10, bottom: 50, width: 300, height: 40 });
    const host = new FakeElement('orbit-window', { left, right: left + 320, top: 0, bottom: 420, width: 320, height: 420 });
    host.dataset.winId = hostId;
    host.closest = selector => selector === '.orbit-window' ? host : null;
    host.querySelector = selector => selector === '.project-tab-strip' ? strip : null;
    strip.closest = selector => selector === '.orbit-window' ? host : null;
    strip.children = ids.map((id, index) => makeTab(id, left + index * 100, strip));
    strips.push(strip);
    windowElements.push(host);
    return strip;
  }

  const sourceStrip = makeStrip('A', 0, ['A', 'B', 'C']);
  const targetStrip = makeStrip('X', 400, ['X', 'Y']);
  const workspace = new FakeElement('', { left: 0, right: 1000, top: 0, bottom: 800, width: 1000, height: 800 });
  workspace.contains = () => true;

  const document = {
    body: {
      appendChild(element) { element.ownerList = bodyChildren; bodyChildren.push(element); },
    },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    createElement() { return new FakeElement(); },
    getElementById(id) { return id === 'workspace' ? workspace : null; },
    elementFromPoint(x, y) { return this.elementsFromPoint(x, y)[0] || null; },
    elementsFromPoint(x, y) {
      for (let index = strips.length - 1; index >= 0; index--) {
        const strip = strips[index];
        const stripRect = strip.getBoundingClientRect();
        const host = strip.closest('.orbit-window');
        const hostRect = host.getBoundingClientRect();
        if (x >= stripRect.left && x <= stripRect.right && y >= stripRect.top && y <= stripRect.bottom) return [strip, host, workspace];
        if (x >= hostRect.left && x <= hostRect.right && y >= hostRect.top && y <= hostRect.bottom) return [host, workspace];
      }
      return [workspace];
    },
    querySelectorAll(selector) {
      if (selector === '.orbit-window .project-tab-strip') return strips;
      if (selector === '.orbit-window') return windowElements;
      if (selector === '.project-tab-drop-target') return strips.filter(strip => strip.classList.contains('project-tab-drop-target'));
      if (selector === '.project-tab-drop-indicator, .project-tab-drag-ghost') {
        return bodyChildren.filter(element => element.classList.contains('project-tab-drop-indicator') || element.classList.contains('project-tab-drag-ghost'));
      }
      if (selector === '.project-tab-drop-indicator') return bodyChildren.filter(element => element.classList.contains('project-tab-drop-indicator'));
      return [];
    },
  };

  const OrbitProjectTabs = {
    panelGroupIdForTab: id => memberships.get(id) || null,
    getActiveProjectTabId: groupId => active.get(groupId) || null,
    moveProjectTabToGroup(options) {
      calls.push(options);
      if (options.toPanelGroupId === null) {
        memberships.set(options.projectTabId, 'pg_detached');
        active.set('pg_detached', options.projectTabId);
        return { ok: true, changed: true, event: { toPanelGroupId: 'pg_detached', sourceActiveProjectTabId: 'A' } };
      }
      if (options.toPanelGroupId !== memberships.get(options.projectTabId)) {
        memberships.set(options.projectTabId, options.toPanelGroupId);
        active.set(options.toPanelGroupId, options.projectTabId);
      }
      return { ok: true, changed: true, event: { toPanelGroupId: options.toPanelGroupId, sourceActiveProjectTabId: 'A' } };
    },
    activateProjectView() {},
    deactivateProjectView() {},
  };
  const context = {
    console,
    document,
    OrbitProjectTabs,
    TAB_TEAROFF_THRESHOLD: 40,
    PROJECT_WINDOW_DEFAULT_MAX_WIDTH: 900,
    PROJECT_WINDOW_DEFAULT_MAX_HEIGHT: 680,
    WINDOW_Z_MIN: 9610,
    state: { windows, activeWindowId: 'A' },
    _isTabDragging: false,
    findWindow: id => windows.find(win => win.id === id),
    getActiveProjectDetailTab: win => win?.tabs?.[win.activeTab] || null,
    _projectDisplayForTab: win => ({ name: win?.tabs?.[0]?.project || 'Project', color: '#765' }),
    esc: value => String(value),
    getWorkspaceViewportOffset: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    _clampProjectWindowGeometryToViewport: (_win, geometry) => ({ x: Math.max(0, geometry.x), y: Math.max(0, geometry.y), width: geometry.width, height: geometry.height }),
    focusWindow() {},
    renderAllWindows() {},
    renderSidebar() {},
    saveLayoutDebounced() {},
    activateProjectTab: id => activated.push(id),
    setTimeout,
    clearTimeout,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(`${controllerSource}\nthis.dragApi = {
    down: _onProjectTabPointerDown,
    move: _onProjectTabPointerMove,
    up: _onProjectTabPointerUp,
    cancel: _onProjectTabPointerCancel,
    keydown: _onProjectTabDragKeyDown,
    resolve: _resolveProjectTabDragDestination,
    getState: () => _projectTabDragState,
  };`, context);

  function eventFor(tab, x, y, overrides = {}) {
    return {
      button: 0, isPrimary: true, pointerId: 7, clientX: x, clientY: y,
      currentTarget: tab, target: tab,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
      ...overrides,
    };
  }

  return { api: context.dragApi, bodyChildren, calls, activated, listeners, sourceStrip, targetStrip, eventFor };
}

test('project-tab pointer tracking preserves clicks and ignores close-button pointerdown', () => {
  const harness = makeHarness();
  const tab = harness.sourceStrip.children[1];
  harness.api.down(harness.eventFor(tab, 150, 30), 'B', 'A');
  harness.api.up(harness.eventFor(tab, 154, 32));
  assert.deepEqual(harness.activated, ['B']);
  assert.equal(harness.calls.length, 0);

  const closeTarget = { closest: selector => selector === '.project-tab-close' ? closeTarget : null };
  harness.api.down(harness.eventFor(tab, 150, 30, { target: closeTarget }), 'B', 'A');
  assert.equal(harness.api.getState(), null);
});

test('pointer drag reorders by tab midpoints through moveProjectTabToGroup', () => {
  const harness = makeHarness();
  const tab = harness.sourceStrip.children[1];
  harness.api.down(harness.eventFor(tab, 150, 30), 'B', 'A');
  harness.api.move(harness.eventFor(tab, 20, 30));
  assert.equal(tab.captured, 7);
  assert.ok(harness.bodyChildren.some(element => element.classList.contains('project-tab-drag-ghost')));
  harness.api.up(harness.eventFor(tab, 20, 30));
  assert.deepEqual(JSON.parse(JSON.stringify(harness.calls[0])), { projectTabId: 'B', toPanelGroupId: 'pg_main', toIndex: 0 });
});

test('vertical tear-off requires the 40px threshold and detaches only over open workspace', () => {
  const harness = makeHarness();
  const stateForDrag = {
    projectTabId: 'B', sourceGroupId: 'pg_main', sourceStrip: harness.sourceStrip,
    sourceStripRect: harness.sourceStrip.getBoundingClientRect(),
  };
  assert.equal(harness.api.resolve(stateForDrag, 350, 89).kind, 'reorder');
  assert.deepEqual(JSON.parse(JSON.stringify(harness.api.resolve(stateForDrag, 350, 90))), { kind: 'detach', openWorkspace: true });
  assert.deepEqual(JSON.parse(JSON.stringify(harness.api.resolve(stateForDrag, 450, 90))), { kind: 'detach', openWorkspace: false });

  const tab = harness.sourceStrip.children[1];
  harness.api.down(harness.eventFor(tab, 150, 30), 'B', 'A');
  harness.api.move(harness.eventFor(tab, 350, 90));
  harness.api.up(harness.eventFor(tab, 350, 90));
  assert.equal(harness.calls[0].projectTabId, 'B');
  assert.equal(harness.calls[0].toPanelGroupId, null);
  assert.equal(harness.calls[0].activate, true);
  assert.ok(harness.calls[0].newWindowBounds.width > 0);
});

test('cross-window strip drop resolves the target group and insertion index', () => {
  const harness = makeHarness();
  const destination = harness.api.resolve({
    projectTabId: 'B', sourceGroupId: 'pg_main', sourceStrip: harness.sourceStrip,
    sourceStripRect: harness.sourceStrip.getBoundingClientRect(),
  }, 540, 30);
  assert.equal(destination.kind, 'merge');
  assert.equal(destination.panelGroupId, 'pg_other');
  assert.equal(destination.toIndex, 1);
  assert.equal(destination.strip, harness.targetStrip);
});

test('Escape and pointercancel remove drag feedback without moving a tab', () => {
  for (const cancelWith of ['escape', 'pointercancel']) {
    const harness = makeHarness();
    const tab = harness.sourceStrip.children[1];
    harness.api.down(harness.eventFor(tab, 150, 30), 'B', 'A');
    harness.api.move(harness.eventFor(tab, 20, 30));
    if (cancelWith === 'escape') {
      harness.api.keydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    } else {
      harness.api.cancel(harness.eventFor(tab, 20, 30));
    }
    assert.equal(harness.api.getState(), null, cancelWith);
    assert.equal(harness.calls.length, 0, cancelWith);
    assert.equal(harness.bodyChildren.length, 0, cancelWith);
    assert.equal(harness.sourceStrip.classList.contains('project-tab-drop-target'), false, cancelWith);
  }
});

test('project-tab moves never route through teardown or resource re-keying', () => {
  assert.doesNotMatch(controllerSource, /disposeProjectView|_doCloseWindow|_rekeyTabResources/);
  assert.match(controllerSource, /OrbitProjectTabs\.moveProjectTabToGroup/);
});
