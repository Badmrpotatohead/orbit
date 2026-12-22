import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  STARTUP_WINDOW_INVARIANTS,
  createStartupWindowController,
} from '../electron/startup-window-controller.js';

function fakeWindow({ destroyed = false, webContentsDestroyed = false, visible = false, minimized = false, focused = false } = {}) {
  const calls = [];
  const windowRef = {
    webContents: {
      isDestroyed: () => webContentsDestroyed,
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    showInactive: (...args) => calls.push(['showInactive', ...args]),
    once: (event) => calls.push(['once', event]),
    setAlwaysOnTop: (...args) => calls.push(['setAlwaysOnTop', ...args]),
    moveTop: (...args) => calls.push(['moveTop', ...args]),
    setSkipTaskbar: (...args) => calls.push(['setSkipTaskbar', ...args]),
    show: (...args) => calls.push(['show', ...args]),
    maximize: (...args) => calls.push(['maximize', ...args]),
    focus: (...args) => calls.push(['focus', ...args]),
    close: (...args) => calls.push(['close', ...args]),
    restore: (...args) => calls.push(['restore', ...args]),
    calls,
  };
  return windowRef;
}

describe('startup-window-controller', () => {
  it('publishes the startup window invariants that prevent repeated regressions', () => {
    assert.deepEqual(STARTUP_WINDOW_INVARIANTS, {
      splashDesktopTopmost: false,
      showHiddenMainBeforeDashboardReady: false,
      focusSplashFromKeepAlive: false,
      focusMainBeforeSplashClose: false,
      reshowVisibleMainOnReveal: false,
    });
  });

  it('creates a non-desktop-topmost splash window option set', () => {
    const controller = createStartupWindowController();

    assert.deepEqual(controller.splashWindowOptions(), { alwaysOnTop: false });
  });

  it('keeps the splash above Orbit without focusing it or making it desktop-topmost', () => {
    const logs = [];
    const controller = createStartupWindowController({ log: (line) => logs.push(line) });
    const splash = fakeWindow();

    assert.equal(controller.keepSplashAboveOrbit(splash, 'test'), true);
    assert.deepEqual(splash.calls, [
      ['setAlwaysOnTop', false],
      ['moveTop'],
    ]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /splash kept above Orbit window \(test\)/);
  });

  it('does not show the hidden main window before dashboard-ready while the splash is bridging', () => {
    const controller = createStartupWindowController();

    assert.equal(controller.shouldShowHiddenMainBeforeDashboardReady({ bridgingSplash: true }), false);
    assert.equal(controller.shouldShowHiddenMainBeforeDashboardReady({ bridgingSplash: false }), false);
  });

  it('reveals the main window through one path and restores maximized state only when saved', () => {
    const controller = createStartupWindowController();
    const main = fakeWindow();

    assert.equal(
      controller.revealMainWindow(main, {
        reason: 'dashboard-ready',
        loadWindowBounds: () => ({ maximized: true }),
      }),
      true,
    );

    assert.deepEqual(main.calls, [
      ['setSkipTaskbar', false],
      ['show'],
      ['maximize'],
    ]);
  });

  it('does not re-show or re-maximize a main window that is already on screen', () => {
    const logs = [];
    const controller = createStartupWindowController({ log: (line) => logs.push(line) });
    for (const state of [{ visible: true }, { minimized: true }]) {
      const main = fakeWindow(state);
      assert.equal(controller.revealMainWindow(main, { reason: 'dashboard-ready', loadWindowBounds: () => ({ maximized: true }) }), true);
      assert.deepEqual(main.calls, [['setSkipTaskbar', false]]);
    }
    assert.match(logs[0], /already shown; reveal left focus and z-order alone \(dashboard-ready\)/);
  });

  it('shows a background launch inactive and defers maximize to first focus', () => {
    const controller = createStartupWindowController();
    const main = fakeWindow();
    controller.revealMainWindow(main, { reason: 'main-window-startup-surface', loadWindowBounds: () => ({ maximized: true }), background: true });
    assert.deepEqual(main.calls, [
      ['setSkipTaskbar', false],
      ['showInactive'],
      ['once', 'focus'],
    ]);
  });

  it('does not hand focus to the main window when the user had left the splash', () => {
    const controller = createStartupWindowController();
    const splash = fakeWindow({ focused: false });
    const main = fakeWindow();
    controller.closeSplashAfterReveal(splash, { reason: 'painted', mainWindow: main });
    assert.deepEqual(main.calls, []);
  });

  it('closes the splash before focusing the revealed main window', () => {
    const logs = [];
    const controller = createStartupWindowController({ log: (line) => logs.push(line) });
    const splash = fakeWindow({ focused: true });
    const main = fakeWindow();

    assert.equal(controller.closeSplashAfterReveal(splash, { reason: 'painted', mainWindow: main }), true);
    assert.deepEqual(splash.calls, [
      ['setAlwaysOnTop', false],
      ['close'],
    ]);
    assert.deepEqual(main.calls, [
      ['focus'],
    ]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /splash topmost released \(painted\)/);
  });

  it('only focuses startup surfaces for explicit user-initiated activation', () => {
    const controller = createStartupWindowController();
    const splash = fakeWindow();
    const main = fakeWindow({ minimized: true, visible: false });

    assert.equal(controller.focusStartupSurface({ splashWindow: splash, mainWindow: main, userInitiated: false }), false);
    assert.deepEqual(splash.calls, []);
    assert.deepEqual(main.calls, []);

    assert.equal(controller.focusStartupSurface({ splashWindow: splash, mainWindow: main, userInitiated: true }), true);
    assert.deepEqual(splash.calls, [['focus']]);
    assert.deepEqual(main.calls, []);
  });

  it('falls back to focusing the main window only when no live splash exists', () => {
    const controller = createStartupWindowController();
    const splash = fakeWindow({ destroyed: true });
    const main = fakeWindow({ minimized: true, visible: false });

    assert.equal(controller.focusStartupSurface({ splashWindow: splash, mainWindow: main, userInitiated: true }), true);
    assert.deepEqual(main.calls, [
      ['restore'],
      ['show'],
      ['focus'],
    ]);
  });
});
