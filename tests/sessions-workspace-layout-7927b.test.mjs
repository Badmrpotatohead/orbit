// #7927b — Sessions workspace column geometry: the handoff's numbers, the clamping
// rules, and persistence under `orbit-sessions-ws`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/sessions-workspace-layout.js', import.meta.url), 'utf8');

function loadLayout() {
  const sandbox = {};
  vm.runInNewContext(source, sandbox);
  return sandbox.OrbitSessionsLayout;
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    values,
  };
}

const L = loadLayout();

describe('the contract numbers', () => {
  it('rail 272/220–420, main ≥480, pane 460/320–820, strip 34', () => {
    assert.deepEqual({ ...L.RAIL }, { def: 272, min: 220, max: 420 });
    assert.equal(L.MAIN_MIN, 480);
    assert.deepEqual({ ...L.FILES }, { def: 460, min: 320, max: 820 });
    assert.equal(L.STRIP, 34);
    assert.equal(L.STORAGE_KEY, 'orbit-sessions-ws');
  });
});

describe('clampLayout', () => {
  for (const total of [1440, 1920]) {
    it(`defaults fit at ${total}px with every column at or above its minimum`, () => {
      const layout = L.clampLayout(total, null);
      assert.equal(layout.railW, 272);
      assert.equal(layout.paneW, 460);
      assert.equal(layout.mainW, total - 272 - 460);
      assert.ok(layout.mainW >= L.MAIN_MIN);
      assert.equal(layout.showStrip, false);
      assert.equal(layout.railW + layout.mainW + layout.paneW, total);
    });

    it(`maxima at ${total}px never squeeze main below 480`, () => {
      const layout = L.clampLayout(total, { railW: 9999, filesW: 9999 });
      assert.ok(layout.railW <= L.RAIL.max);
      assert.ok(layout.mainW >= L.MAIN_MIN || layout.showStrip, `main ${layout.mainW} at ${total}`);
      if (!layout.showStrip) assert.ok(layout.paneW >= L.FILES.min && layout.paneW <= L.FILES.max);
    });
  }

  it('the pane shrinks to fit the remaining space', () => {
    const layout = L.clampLayout(1200, { railW: 272, filesW: 820 });
    assert.equal(layout.paneW, 1200 - 272 - 480);
    assert.equal(layout.mainW, 480);
    assert.equal(layout.filesW, 820, 'the preference is kept for a wider window');
  });

  it('collapses itself to the strip when less than 320 would be left', () => {
    const layout = L.clampLayout(1000, { railW: 272, filesW: 460 });
    assert.equal(layout.autoCollapsed, true);
    assert.equal(layout.showStrip, true);
    assert.equal(layout.paneW, L.STRIP);
    assert.equal(layout.mainW, 1000 - 272 - L.STRIP);
  });

  it('a user-collapsed pane is the 34px strip at any width', () => {
    const layout = L.clampLayout(1920, { collapsed: true });
    assert.equal(layout.paneW, 34);
    assert.equal(layout.autoCollapsed, false);
    assert.equal(layout.showStrip, true);
  });

  it('saved widths are clamped the same way on restore', () => {
    const storage = memoryStorage({ 'orbit-sessions-ws': JSON.stringify({ railW: 5, filesW: 5000, collapsed: 'yes', active: 42 }) });
    // Spread: the module runs in its own vm realm, and strict deep equality compares prototypes.
    const restored = { ...L.load(storage) };
    assert.deepEqual(restored, { active: null, railW: 220, filesW: 820, collapsed: false });
    assert.deepEqual({ ...L.load(memoryStorage({ 'orbit-sessions-ws': '{not json' })) }, { ...L.normalizeState(null) });
  });
});

describe('dragging the splits to their minimum and maximum', () => {
  it('rail: 220 at the minimum, 420 at the maximum when there is room', () => {
    assert.equal(L.dragRail(1920, null, 0).railW, 220);
    assert.equal(L.dragRail(1920, null, 5000).railW, 420);
  });

  it('rail cannot push main under 480', () => {
    const state = L.dragRail(1200, { filesW: 460 }, 5000);
    const layout = L.clampLayout(1200, state);
    assert.ok(layout.mainW >= 480, `main ${layout.mainW}`);
  });

  it('pane: 320 at the minimum, 820 at the maximum when there is room, and dragging un-collapses', () => {
    assert.equal(L.dragFiles(1920, null, 0).filesW, 320);
    assert.equal(L.dragFiles(1920, null, 5000).filesW, 820);
    assert.equal(L.dragFiles(1920, { collapsed: true }, 500).collapsed, false);
  });

  it('pane cannot push main under 480', () => {
    const state = L.dragFiles(1440, { railW: 420 }, 5000);
    const layout = L.clampLayout(1440, state);
    assert.equal(layout.mainW, 480);
    assert.equal(layout.paneW, 1440 - 420 - 480);
  });
});

describe('persistence', () => {
  it('round-trips {active, railW, filesW, collapsed} under orbit-sessions-ws', () => {
    const storage = memoryStorage();
    L.save(storage, { active: 'session-1', railW: 300, filesW: 500, collapsed: true });
    assert.deepEqual(JSON.parse(storage.getItem('orbit-sessions-ws')), { active: 'session-1', railW: 300, filesW: 500, collapsed: true });
    assert.deepEqual({ ...L.load(storage) }, { active: 'session-1', railW: 300, filesW: 500, collapsed: true });
  });

  it('each session remembers its selected file, newest 50 kept', () => {
    const storage = memoryStorage();
    L.rememberFileSelection(storage, 'a', 'src/a.js');
    L.rememberFileSelection(storage, 'b', 'README.md');
    assert.equal(L.loadFileSelections(storage).a, 'src/a.js');
    assert.equal(L.loadFileSelections(storage).b, 'README.md');
    L.rememberFileSelection(storage, 'a', null);
    assert.equal(L.loadFileSelections(storage).a, undefined);
    for (let index = 0; index < 60; index += 1) L.rememberFileSelection(storage, `s${index}`, `f${index}`);
    const kept = L.loadFileSelections(storage);
    assert.equal(Object.keys(kept).length, 50);
    assert.equal(kept.s59, 'f59');
    assert.equal(kept.s0, undefined);
  });
});

describe('deep link', () => {
  it('parses #sessions and #sessions/<id>, and nothing else', () => {
    assert.deepEqual({ ...L.parseDeepLink('#sessions') }, { sessionId: null });
    assert.deepEqual({ ...L.parseDeepLink('#sessions/abc-123') }, { sessionId: 'abc-123' });
    assert.deepEqual({ ...L.parseDeepLink('#sessions/a%20b') }, { sessionId: 'a b' });
    assert.equal(L.parseDeepLink('#apollo'), null);
    assert.equal(L.parseDeepLink(''), null);
    assert.equal(L.deepLinkFor('a b'), '#sessions/a%20b');
    assert.equal(L.deepLinkFor(null), '#sessions');
  });
});
