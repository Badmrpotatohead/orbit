import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createStartupWindowController } from '../electron/startup-window-controller.js';

const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const dashboardBounds = { x: 240, y: 120, width: 1600, height: 950 };

function windowFixture() {
  const events = new EventEmitter();
  const state = { bounds: { x: 410, y: 190, width: 1100, height: 700 }, visible: false, minimized: false, focused: false, maximized: false, destroyed: false };
  const calls = [];
  const window = {
    state, calls,
    isDestroyed: () => state.destroyed,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    isFocused: () => state.focused,
    isMaximized: () => state.maximized,
    getBounds: () => state.maximized ? { x: 0, y: 0, width: 2560, height: 1400 } : { ...state.bounds },
    getNormalBounds: () => ({ ...state.bounds }),
    setSkipTaskbar: () => {},
    setMinimumSize: (...args) => calls.push(['minimum', ...args]),
    setResizable: value => calls.push(['resizable', value]),
    setMaximizable: value => calls.push(['maximizable', value]),
    setFullScreenable: value => calls.push(['fullscreenable', value]),
    setBounds: bounds => { calls.push(['bounds', { ...bounds }]); state.bounds = { ...bounds }; },
    show: () => { calls.push(['show']); state.visible = true; window.focus(); },
    showInactive: () => { calls.push(['showInactive']); state.visible = true; },
    focus: () => { state.minimized = false; state.focused = true; events.emit('focus'); },
    maximize: () => { calls.push(['maximize']); state.maximized = true; },
    once: (event, callback) => { calls.push(['once', event]); events.once(event, callback); },
  };
  return window;
}

// Execute the production persistence function with its config import replaced
// by an in-memory store. No real user settings or Electron process are touched.
function persistenceFixture(window, controller) {
  const start = mainSource.indexOf('async function _saveWindowBounds()');
  const end = mainSource.indexOf('\nfunction _loadWindowBounds()', start);
  assert.ok(start >= 0 && end > start);
  const saveSource = mainSource.slice(start, end).replace("await import('../src/config.js')", 'await loadConfigModule()');
  let config = { settings: { windowBounds: { ...dashboardBounds }, windowMaximized: true } };
  let writes = 0;
  const save = new Function('win', 'startupWindows', 'existsSync', 'configPath', 'loadConfigModule', 'orbitStartupLog', `return ${saveSource};`)(
    window, controller, () => true, 'fixture-config.json', async () => ({ loadConfig: () => structuredClone(config), saveConfig: next => { config = next; writes++; } }), () => {},
  );
  return { save, get config() { return config; }, get writes() { return writes; } };
}

async function constructStartupFixture(controller, { saved = {}, primary, matching = primary }) {
  const start = mainSource.indexOf('async function createWindow() {') + 'async function createWindow() {'.length;
  const end = mainSource.indexOf('  const recoveryWindow = win;', start);
  assert.ok(start > 0 && end > start);
  const screen = { getPrimaryDisplay: () => ({ workArea: primary }), getDisplayMatching: () => ({ workArea: matching }) };
  const clampStart = mainSource.indexOf('function _clampBoundsToScreen(bounds)');
  const clampEnd = mainSource.indexOf('// ── Shared Boards window', clampStart);
  const clamp = new Function('screen', `return ${mainSource.slice(clampStart, clampEnd)}`)(screen);
  const window = windowFixture();
  const globals = {
    join, __dirname: 'fixture/electron', nativeImage: { createFromPath: () => null }, process: { platform: 'win32' },
    screen, _loadWindowBounds: () => structuredClone(saved), _clampBoundsToScreen: clamp,
    MAIN_WINDOW_OWNS_STARTUP_SURFACE: true,
    createSplashWindow: () => assert.fail('normal startup must not open a second window'),
    startupWindows: controller, ORBIT_VERSION: 'fixture', ORBIT_NODE_NAME: 'fixture', _bootReadinessId: 'fixture',
    BrowserWindow: function(options) { window.initialOptions = options; window.state.bounds = { x: options.x, y: options.y, width: options.width, height: options.height }; return window; },
  };
  return new Function(...Object.keys(globals), `return (async () => { let win; ${mainSource.slice(start, end)} return win; })();`)(...Object.values(globals));
}

describe('compact launch window and saved dashboard geometry', () => {
  it('centers 1100 × 700 on the dashboard monitor, including negative coordinates', () => {
    const controller = createStartupWindowController();
    assert.deepEqual(controller.compactStartupBounds({ x: -2560, y: 40, width: 2560, height: 1400 }), { x: -1830, y: 390, width: 1100, height: 700 });
    assert.deepEqual(controller.compactStartupBounds(), { x: 0, y: 0, width: 1100, height: 700 });
  });

  it('scales down to fit a small display work area', () => {
    const bounds = createStartupWindowController().compactStartupBounds({ x: 0, y: 0, width: 800, height: 560 });
    assert.equal(bounds.width, 800);
    assert.ok(bounds.height <= 560 && bounds.y >= 0 && bounds.y + bounds.height <= 560);
    assert.ok(Math.abs(bounds.width / bounds.height - 1100 / 700) < 0.01);
  });

  it('constructs a compact first launch and restores a centered display-relative dashboard by default', async () => {
    const controller = createStartupWindowController();
    const window = await constructStartupFixture(controller, { primary: { x: 0, y: 0, width: 1920, height: 1040 } });
    assert.deepEqual(window.state.bounds, { x: 410, y: 170, width: 1100, height: 700 });
    assert.equal(window.initialOptions.resizable, false);
    assert.equal(window.initialOptions.maximizable, false);
    assert.equal(window.initialOptions.fullscreenable, false);
    assert.equal(controller.canSaveMainWindowBounds(window), false);
    controller.revealMainWindow(window, { reason: 'dashboard-ready' });
    assert.deepEqual(window.state.bounds, { x: 96, y: 52, width: 1728, height: 936 });
    assert.equal(controller.canSaveMainWindowBounds(window), true);
  });

  it('constructs the compact window on the saved secondary monitor and restores its saved position', async () => {
    const controller = createStartupWindowController();
    const bounds = { x: -2200, y: 150, width: 1800, height: 1000 };
    const window = await constructStartupFixture(controller, {
      saved: { bounds, maximized: true },
      primary: { x: 0, y: 0, width: 1920, height: 1040 },
      matching: { x: -2560, y: 0, width: 2560, height: 1400 },
    });
    assert.deepEqual(window.state.bounds, { x: -1830, y: 350, width: 1100, height: 700 });
    controller.revealMainWindow(window, { startupSurface: true });
    assert.equal(window.state.maximized, false);
    controller.revealMainWindow(window, { reason: 'dashboard-ready' });
    assert.deepEqual(window.state.bounds, bounds);
    assert.equal(window.state.maximized, true);
  });

  for (const maximized of [false, true]) {
    it(`keeps startup compact, then restores saved bounds and maximized=${maximized} exactly once`, () => {
      const controller = createStartupWindowController();
      const window = windowFixture();
      controller.beginCompactStartup(window, { bounds: dashboardBounds, maximized });
      controller.revealMainWindow(window, { startupSurface: true, loadWindowBounds: () => ({ maximized: true }) });
      assert.equal(controller.canSaveMainWindowBounds(window), false);
      assert.equal(window.state.bounds.width, 1100);
      assert.equal(window.state.maximized, false);
      assert.deepEqual(window.calls, [['show']]);

      controller.revealMainWindow(window, { reason: 'dashboard-shell-ready' });
      assert.deepEqual(window.state.bounds, dashboardBounds);
      assert.equal(window.state.maximized, maximized);
      assert.equal(controller.canSaveMainWindowBounds(window), true);
      assert.ok(window.calls.some(c => c[0] === 'resizable' && c[1]));
      assert.equal(window.calls.filter(c => c[0] === 'bounds').length, 1);
      assert.equal(window.calls.filter(c => c[0] === 'show').length, 1);
      const calls = structuredClone(window.calls);
      controller.revealMainWindow(window, { reason: 'dashboard-ready' });
      controller.revealMainWindow(window, { reason: 'main-window-dashboard-bridge' });
      assert.deepEqual(window.calls, calls);
    });
  }

  it('does not save compact bounds on move, hide, close, or a quit during startup', async () => {
    const controller = createStartupWindowController();
    const window = windowFixture();
    controller.beginCompactStartup(window, { bounds: dashboardBounds, maximized: true });
    const persistence = persistenceFixture(window, controller);
    for (const event of ['move', 'hide', 'close', 'quit']) {
      window.state.bounds.x += 10;
      await persistence.save();
      assert.equal(persistence.writes, 0, event);
      assert.deepEqual(persistence.config.settings.windowBounds, dashboardBounds);
      assert.equal(persistence.config.settings.windowMaximized, true);
    }
    controller.revealMainWindow(window, { reason: 'dashboard-ready' });
    await persistence.save();
    assert.equal(persistence.writes, 1);
    assert.deepEqual(persistence.config.settings.windowBounds, dashboardBounds);
    assert.equal(persistence.config.settings.windowMaximized, true);
    window.state.bounds = { x: 80, y: 60, width: 1280, height: 820 };
    window.state.maximized = false;
    await persistence.save();
    assert.deepEqual(persistence.config.settings.windowBounds, window.state.bounds);
    assert.equal(persistence.config.settings.windowMaximized, false);
  });

  it('preserves the saved maximized preference during a background launch until first focus', async () => {
    const controller = createStartupWindowController();
    const window = windowFixture();
    const persistence = persistenceFixture(window, controller);
    controller.beginCompactStartup(window, { bounds: dashboardBounds, maximized: true });
    controller.revealMainWindow(window, { startupSurface: true, background: true });
    assert.deepEqual(window.calls, [['showInactive']]);
    controller.revealMainWindow(window, { reason: 'dashboard-shell-ready' });
    controller.revealMainWindow(window, { reason: 'dashboard-ready' });
    assert.deepEqual(window.state.bounds, dashboardBounds);
    assert.equal(window.state.maximized, false);
    assert.equal(window.calls.filter(c => c[0] === 'once').length, 1);
    assert.equal(window.calls.filter(c => c[0] === 'show').length, 0);
    await persistence.save();
    assert.equal(persistence.writes, 0);
    assert.equal(persistence.config.settings.windowMaximized, true);
    window.focus();
    assert.equal(window.state.maximized, true);
    assert.equal(controller.canSaveMainWindowBounds(window), true);
    await persistence.save();
    assert.deepEqual(persistence.config.settings.windowBounds, dashboardBounds);
    assert.equal(persistence.config.settings.windowMaximized, true);
  });

  it('defers maximize if the user switches to another app while startup is loading', () => {
    const controller = createStartupWindowController();
    const window = windowFixture();
    controller.beginCompactStartup(window, { bounds: dashboardBounds, maximized: true });
    controller.revealMainWindow(window, { startupSurface: true });
    window.state.focused = false;
    controller.revealMainWindow(window, { reason: 'dashboard-ready' });
    assert.equal(window.state.maximized, false);
    assert.equal(window.calls.filter(c => c[0] === 'show').length, 1);
    window.focus();
    assert.equal(window.state.maximized, true);
  });

  it('leaves a minimized startup window alone until the user returns', () => {
    const controller = createStartupWindowController();
    const window = windowFixture();
    controller.beginCompactStartup(window, { bounds: dashboardBounds });
    controller.revealMainWindow(window, { startupSurface: true });
    window.state.minimized = true; window.state.focused = false;
    controller.revealMainWindow(window, { reason: 'dashboard-ready' });
    assert.equal(window.state.bounds.width, 1100);
    assert.equal(window.calls.filter(c => c[0] === 'show').length, 1);
    assert.equal(controller.canSaveMainWindowBounds(window), false);
    window.focus();
    assert.deepEqual(window.state.bounds, dashboardBounds);
    assert.equal(controller.canSaveMainWindowBounds(window), true);
  });

  it('restores sign-in geometry and ignores deferred work after window destruction', () => {
    const controller = createStartupWindowController();
    const signIn = windowFixture();
    controller.beginCompactStartup(signIn, { bounds: dashboardBounds });
    controller.revealMainWindow(signIn, { reason: 'sign-in setup.html' });
    assert.deepEqual(signIn.state.bounds, dashboardBounds);
    assert.ok(signIn.calls.findIndex(c => c[0] === 'bounds') < signIn.calls.findIndex(c => c[0] === 'show'));
    const window = windowFixture();
    controller.beginCompactStartup(window, { bounds: dashboardBounds, maximized: true });
    controller.revealMainWindow(window, { startupSurface: true, background: true });
    controller.revealMainWindow(window, { reason: 'dashboard-ready' });
    window.state.destroyed = true;
    window.focus();
    assert.equal(window.state.maximized, false);
  });

  it('wires compact construction and its persistence guard into the single-window startup path', () => {
    const create = mainSource.slice(mainSource.indexOf('async function createWindow()'), mainSource.indexOf('// ── IPC: Apollo stuck-session'));
    assert.match(create, /screen\.getDisplayMatching\(windowOpts\)/);
    assert.match(create, /initialWindowOpts = startupWindows\.compactStartupBounds\(workArea\)/);
    assert.match(create, /new BrowserWindow\(\{\s+\.\.\.initialWindowOpts/);
    assert.match(create, /startupWindows\.beginCompactStartup\(win, \{ bounds: windowOpts, maximized: saved\.maximized \}\)/);
    assert.match(create, /reason: 'main-window-startup-surface'.*startupSurface: true/);
    assert.ok(create.indexOf('beginCompactStartup') < create.indexOf("win.on('hide'"));
  });
});
