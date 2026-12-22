// Orbit startup-window controller.
// Centralizes the splash/main-window invariants so startup z-order fixes do not
// reintroduce desktop-topmost, blank-main, or focus-steal regressions.

export const STARTUP_WINDOW_INVARIANTS = Object.freeze({
  splashDesktopTopmost: false,
  showHiddenMainBeforeDashboardReady: false,
  focusSplashFromKeepAlive: false,
  focusMainBeforeSplashClose: false,
  // Later startup stages (shell ready, dashboard ready, a bridge reload) must not
  // re-show a main window that is already on screen. On Windows show() re-activates
  // it and pulls Orbit in front of whatever the user switched to while it loaded.
  reshowVisibleMainOnReveal: false,
});

function isLiveWindow(windowRef) {
  return !!(windowRef && typeof windowRef.isDestroyed === 'function' && !windowRef.isDestroyed());
}

function safeCall(fn) {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
}

export function createStartupWindowController({ log = () => {} } = {}) {
  // Temporary launch geometry replaces applying dashboard bounds/maximize at
  // the initial loading-page reveal. It never becomes a persisted preference.
  const compactMainWindows = new WeakMap();
  const safeLog = (message) => {
    try { log(message); } catch { /* ignore */ }
  };

  function compactStartupBounds(workArea = { x: 0, y: 0, width: 1100, height: 700 }) {
    const scale = Math.min(1, workArea.width / 1100, workArea.height / 700);
    const width = Math.round(1100 * scale);
    const height = Math.round(700 * scale);
    return {
      x: workArea.x + Math.floor((workArea.width - width) / 2),
      y: workArea.y + Math.floor((workArea.height - height) / 2),
      width,
      height,
    };
  }

  function beginCompactStartup(mainWindow, { bounds, maximized = false }) {
    compactMainWindows.set(mainWindow, { bounds: { ...bounds }, maximized, boundsRestored: false, waitingForFocus: false });
  }

  function canSaveMainWindowBounds(mainWindow) {
    return !compactMainWindows.has(mainWindow);
  }

  function restoreDashboardBounds(mainWindow, saved) {
    if (saved.boundsRestored) return;
    mainWindow.setMinimumSize(Math.min(900, saved.bounds.width), Math.min(700, saved.bounds.height));
    mainWindow.setBounds(saved.bounds);
    mainWindow.setResizable(true);
    mainWindow.setMaximizable(true);
    mainWindow.setFullScreenable(true);
    saved.boundsRestored = true;
  }

  function finishCompactStartup(mainWindow, saved) {
    if (!isLiveWindow(mainWindow) || compactMainWindows.get(mainWindow) !== saved) return;
    try {
      restoreDashboardBounds(mainWindow, saved);
      if (saved.maximized) mainWindow.maximize();
      compactMainWindows.delete(mainWindow);
      safeLog(`[startup] dashboard window geometry restored bounds=${JSON.stringify(saved.bounds)} maximized=${saved.maximized}`);
    } catch (error) {
      safeLog(`[startup] dashboard window geometry restore failed: ${error?.message || error}`);
    }
  }

  function finishCompactStartupOnFocus(mainWindow, saved) {
    if (saved.waitingForFocus) return;
    saved.waitingForFocus = true;
    mainWindow.once('focus', () => {
      saved.waitingForFocus = false;
      finishCompactStartup(mainWindow, saved);
    });
  }

  function isSplashAlive(splashWindow) {
    return !!(
      isLiveWindow(splashWindow)
      && splashWindow.webContents
      && typeof splashWindow.webContents.isDestroyed === 'function'
      && !splashWindow.webContents.isDestroyed()
    );
  }

  function splashWindowOptions() {
    return {
      alwaysOnTop: false,
    };
  }

  function keepSplashAboveOrbit(splashWindow, reason) {
    if (!isSplashAlive(splashWindow)) return false;
    safeCall(() => splashWindow.setAlwaysOnTop(false));
    safeCall(() => splashWindow.moveTop());
    safeLog(`[startup] splash kept above Orbit window (${reason})`);
    return true;
  }

  function shouldShowHiddenMainBeforeDashboardReady({ bridgingSplash } = {}) {
    if (bridgingSplash) return false;
    return false;
  }

  function revealMainWindow(mainWindow, { reason, loadWindowBounds = () => ({}), background = false, startupSurface = false } = {}) {
    if (!isLiveWindow(mainWindow)) return false;
    safeCall(() => mainWindow.setSkipTaskbar(false));
    const alreadyShown = (() => {
      try { return !!(mainWindow.isVisible?.() || mainWindow.isMinimized?.()); } catch { return false; }
    })();
    const compact = compactMainWindows.get(mainWindow);
    const dashboardGeometry = startupSurface ? null : compact;
    if (dashboardGeometry) {
      // Restore ordinary geometry without activating the window. A minimized
      // window waits for the user; maximize also waits if it would steal focus.
      safeCall(() => {
        if (mainWindow.isMinimized?.()) {
          finishCompactStartupOnFocus(mainWindow, dashboardGeometry);
          return;
        }
        restoreDashboardBounds(mainWindow, dashboardGeometry);
        if (!dashboardGeometry.maximized || (alreadyShown && mainWindow.isFocused?.())) {
          finishCompactStartup(mainWindow, dashboardGeometry);
        } else if (alreadyShown || background) {
          finishCompactStartupOnFocus(mainWindow, dashboardGeometry);
        }
      });
    }
    if (alreadyShown) {
      safeLog(`[startup] main window already shown; reveal left focus and z-order alone (${reason})`);
      return true;
    }
    if (background) {
      // Login/wake/background launches open without taking focus. maximize()
      // activates on Windows, so a saved maximized state waits for first focus.
      safeCall(() => mainWindow.showInactive());
      safeCall(() => {
        if (!compact && !startupSurface && loadWindowBounds()?.maximized) mainWindow.once('focus', () => safeCall(() => mainWindow.maximize()));
      });
      safeLog(`[startup] main window shown inactive for background launch (${reason})`);
      return true;
    }
    safeCall(() => mainWindow.show());
    safeCall(() => {
      if (dashboardGeometry) finishCompactStartup(mainWindow, dashboardGeometry);
      else if (!compact && !startupSurface && loadWindowBounds()?.maximized) mainWindow.maximize();
    });
    safeLog(`[startup] main window reveal requested (${reason})`);
    return true;
  }

  function closeSplashAfterReveal(splashWindow, { reason, mainWindow } = {}) {
    if (!isLiveWindow(splashWindow)) return false;
    safeCall(() => splashWindow.setAlwaysOnTop(false));
    safeLog(`[startup] splash topmost released (${reason})`);
    // Hand focus to the main window only if the user was still on the splash.
    const splashHadFocus = (() => {
      try { return !!splashWindow.isFocused?.(); } catch { return false; }
    })();
    safeCall(() => splashWindow.close());
    if (splashHadFocus && isLiveWindow(mainWindow)) safeCall(() => mainWindow.focus());
    return true;
  }

  function focusStartupSurface({ splashWindow, mainWindow, userInitiated = false } = {}) {
    if (!userInitiated) return false;
    if (isSplashAlive(splashWindow)) {
      return safeCall(() => splashWindow.focus());
    }
    if (!isLiveWindow(mainWindow)) return false;
    safeCall(() => {
      if (mainWindow.isMinimized?.()) mainWindow.restore();
    });
    safeCall(() => {
      if (!mainWindow.isVisible?.()) mainWindow.show();
    });
    return safeCall(() => mainWindow.focus());
  }

  return {
    compactStartupBounds,
    beginCompactStartup,
    canSaveMainWindowBounds,
    isSplashAlive,
    splashWindowOptions,
    keepSplashAboveOrbit,
    shouldShowHiddenMainBeforeDashboardReady,
    revealMainWindow,
    closeSplashAfterReveal,
    focusStartupSurface,
  };
}
