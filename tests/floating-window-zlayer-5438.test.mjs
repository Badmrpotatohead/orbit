// Regression guard for the floating-window layering contract.
//
// #5423 put windows permanently BELOW the sidebar; #5923 flipped them permanently
// ABOVE it, which left the sidebar and right-hand panels unreachable behind a
// maximized project window. Neither fixed order is correct. The rule now is
// last-clicked-wins: the persisted band stays 9610–9649, and floating-windows.js
// re-renders that same stack 60 lower (9550–9589) while a sidebar surface holds the
// top layer.
//
// Source-contract assertions plus a live exercise of the render/shift helpers, which
// are pulled out of floating-windows.js and evaluated in a vm so the arithmetic is
// tested rather than pattern-matched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dir = path.dirname(fileURLToPath(import.meta.url));
const jsSrc = fs.readFileSync(path.join(dir, '..', 'src', 'modules', 'floating-windows.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(dir, '..', 'src', 'dashboard.css'), 'utf8');

function num(src, re, label) {
  const m = re.exec(src);
  assert.ok(m, `${label} not found — window layering may have been reverted`);
  return Number(m[1]);
}

// Slice the stack-mode block out of the module and run it against a fake DOM. The
// block is self-contained: constants, the mode flag, and the three helpers.
function loadStackMode() {
  const start = jsSrc.indexOf('const WINDOW_Z_MIN = ');
  const end = jsSrc.indexOf('function _noteSurfaceInteraction(', start);
  assert.ok(start >= 0 && end > start, 'stack-mode block must remain discoverable');

  const elements = new Map();
  const context = {
    console,
    state: { windows: [] },
    document: { getElementById: id => elements.get(id) || null },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(
    `${jsSrc.slice(start, end)}
     this.api = { setWindowStackMode, getWindowStackMode, windowRenderZIndex,
                  WINDOW_Z_MIN, WINDOW_Z_MAX, SIDEBAR_WINS_Z_OFFSET, SIDEBAR_SURFACE_SELECTOR };`,
    context,
    { filename: 'floating-windows-stack-mode.js' },
  );

  const addWindow = (id, zIndex) => {
    const el = { style: { zIndex: String(zIndex) } };
    elements.set('win-' + id, el);
    context.state.windows.push({ id, zIndex });
    return el;
  };
  return { ...context.api, addWindow };
}

test('the persisted window band is still 9610–9649', () => {
  const min = num(jsSrc, /const\s+WINDOW_Z_MIN\s*=\s*(\d+)/, 'WINDOW_Z_MIN');
  const base = num(jsSrc, /const\s+WINDOW_Z_BASE\s*=\s*(\d+)/, 'WINDOW_Z_BASE');
  const max = num(jsSrc, /const\s+WINDOW_Z_MAX\s*=\s*(\d+)/, 'WINDOW_Z_MAX');
  assert.equal(min, 9610, 'WINDOW_Z_MIN must be 9610');
  assert.equal(base, 9610, 'WINDOW_Z_BASE must be 9610');
  assert.equal(max, 9649, 'WINDOW_Z_MAX must be 9649');
  assert.ok(min > 9605, 'a focused window must be able to sit above the sidebar panel (9605)');
  assert.ok(max < 9650, 'the window band must remain below menus (9650)');
});

test('the legacy below-sidebar band (9550–9589) is still recognized for migration', () => {
  const legMin = num(jsSrc, /const\s+LEGACY_WINDOW_Z_MIN\s*=\s*(\d+)/, 'LEGACY_WINDOW_Z_MIN');
  const legMax = num(jsSrc, /const\s+LEGACY_WINDOW_Z_MAX\s*=\s*(\d+)/, 'LEGACY_WINDOW_Z_MAX');
  assert.equal(legMin, 9550, 'legacy min must be the old 9550');
  assert.equal(legMax, 9589, 'legacy max must be the old 9589');
  assert.match(
    jsSrc,
    /hasLegacyWindowZIndex[\s\S]{0,200}LEGACY_WINDOW_Z_MIN[\s\S]{0,60}LEGACY_WINDOW_Z_MAX/,
    'loadLayout must flag legacy-band windows for z-index migration',
  );
});

test('windows mode renders the canonical band unchanged', () => {
  const api = loadStackMode();
  assert.equal(api.getWindowStackMode(), 'windows', 'windows own the top layer by default');
  assert.equal(api.windowRenderZIndex(9610), 9610);
  assert.equal(api.windowRenderZIndex(9631), 9631);
  assert.equal(api.windowRenderZIndex(9649), 9649);
});

test('sidebar mode drops the whole stack below the drawers without reordering it', () => {
  const api = loadStackMode();
  const back = api.addWindow('a', 9610);
  const mid = api.addWindow('b', 9620);
  const front = api.addWindow('c', 9640);

  api.setWindowStackMode('sidebar');
  assert.equal(api.getWindowStackMode(), 'sidebar');
  assert.equal(back.style.zIndex, '9550');
  assert.equal(mid.style.zIndex, '9560');
  assert.equal(front.style.zIndex, '9580');
  for (const el of [back, mid, front]) {
    assert.ok(Number(el.style.zIndex) < 9590,
      'every window must fall below the sidebar backdrops (9590) when the sidebar wins');
  }
  assert.ok(Number(back.style.zIndex) < Number(mid.style.zIndex)
    && Number(mid.style.zIndex) < Number(front.style.zIndex),
    'relative window order must survive the shift');
});

test('clicking a window puts the stack back on top, at the same relative order', () => {
  const api = loadStackMode();
  const back = api.addWindow('a', 9610);
  const front = api.addWindow('b', 9640);
  api.setWindowStackMode('sidebar');
  api.setWindowStackMode('windows');
  assert.equal(back.style.zIndex, '9610');
  assert.equal(front.style.zIndex, '9640');
});

test('the shift never pushes a window into another layer', () => {
  const api = loadStackMode();
  api.setWindowStackMode('sidebar');
  // Out-of-band and malformed values clamp before shifting, so nothing can land on
  // top of the taskbar or underneath the canvas.
  assert.equal(api.windowRenderZIndex(99999), 9649 - api.SIDEBAR_WINS_Z_OFFSET);
  assert.equal(api.windowRenderZIndex(0), 9610 - api.SIDEBAR_WINS_Z_OFFSET);
  assert.equal(api.windowRenderZIndex(undefined), 9550);
  assert.equal(api.windowRenderZIndex('not a number'), 9550);
});

test('the sidebar surfaces that claim the top layer are the real ones', () => {
  const api = loadStackMode();
  for (const selector of ['#left-sidebar-panel', '#right-panel-overlay', '.sidebar-drawer', '.shell-icon-strip']) {
    assert.ok(api.SIDEBAR_SURFACE_SELECTOR.includes(selector),
      `${selector} must be able to take the top layer`);
  }
  // Those selectors have to exist in the markup, or the handler silently never fires.
  const html = fs.readFileSync(path.join(dir, '..', 'src', 'dashboard.html'), 'utf8');
  assert.match(html, /id="left-sidebar-panel"/);
  assert.match(html, /id="right-panel-overlay"/);
  assert.match(html, /class="sidebar-drawer/);
  assert.match(html, /class="shell-icon-strip/);
});

test('a window click is routed through focusWindow, not the sidebar handler', () => {
  assert.match(
    jsSrc,
    /function _noteSurfaceInteraction[\s\S]{0,400}closest\('\.orbit-window'\)[\s\S]{0,200}return/,
    'pointerdowns inside a window must be left to focusWindow',
  );
  assert.match(
    jsSrc,
    /function focusWindow\([\s\S]{0,400}setWindowStackMode\('windows'\)/,
    'focusWindow must claim the top layer for the window band',
  );
  assert.match(
    jsSrc,
    /addEventListener\('pointerdown', _noteSurfaceInteraction, true\)/,
    'the sidebar handler must run in the capture phase',
  );
});

test('CSS layer tokens still bracket both window bands correctly', () => {
  const floating = num(cssSrc, /--z-floating-windows:\s*(\d+)/, '--z-floating-windows');
  const backdrops = num(cssSrc, /--z-sidebar-backdrops:\s*(\d+)/, '--z-sidebar-backdrops');
  const drawers = num(cssSrc, /--z-sidebar-drawers:\s*(\d+)/, '--z-sidebar-drawers');
  const panel = num(cssSrc, /--z-sidebar-panel:\s*(\d+)/, '--z-sidebar-panel');
  const menus = num(cssSrc, /--z-menus:\s*(\d+)/, '--z-menus');
  const taskbar = num(cssSrc, /--z-taskbar:\s*(\d+)/, '--z-taskbar');
  assert.equal(floating, 9610, '--z-floating-windows must be 9610');
  assert.equal(backdrops, 9590, '--z-sidebar-backdrops must remain 9590');
  assert.equal(drawers, 9600, '--z-sidebar-drawers must remain 9600');
  assert.ok(backdrops < drawers && drawers < panel && panel < floating,
    'layer order must be backdrops (9590) < drawers (9600) < sidebar panel (9605) < raised windows (9610)');
  assert.ok(floating < menus && menus < taskbar,
    'raised windows must stay below menus, and menus below the taskbar');
  // The lowered band has to clear the sidebar entirely.
  const lowered = floating - (9610 - 9550);
  assert.ok(lowered + 39 < backdrops,
    'the lowered band (top 9589) must sit entirely below the backdrops (9590)');
});

test('JS and CSS agree on the floating-window base z-index', () => {
  const jsMin = num(jsSrc, /const\s+WINDOW_Z_MIN\s*=\s*(\d+)/, 'WINDOW_Z_MIN');
  const cssFloating = num(cssSrc, /--z-floating-windows:\s*(\d+)/, '--z-floating-windows');
  assert.equal(jsMin, cssFloating, 'JS WINDOW_Z_MIN and CSS --z-floating-windows must match');
});

test('click-outside backdrops use the --z-sidebar-backdrops token (not a hardcoded window z)', () => {
  const uses = (cssSrc.match(/z-index:\s*var\(--z-sidebar-backdrops\)/g) || []).length;
  assert.ok(uses >= 2, `expected >=2 backdrops using var(--z-sidebar-backdrops), found ${uses}`);
  assert.match(
    cssSrc,
    /\.sidebar-drawer\s*\{[\s\S]{0,500}transform:\s*translateX\(-100%\);\s*transition:\s*transform 200ms ease-out/,
    'drawer close slide transition must remain intact',
  );
});
