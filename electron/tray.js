// ============================================================
// Orbit — System Tray
// ============================================================
// Context menu adapts to server state: start/stop/restart
// items are enabled/disabled based on the current state.

import { Tray, Menu, shell, nativeImage, app } from 'electron';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '../src/config.js';
import {
  startServer,
  stopServer,
  restartServer,
  getServerState,
  getServerPort,
  onStateChange,
} from '../src/server-manager.js';
import { resolveOrbitPort } from '../src/orbit-port.js';
import { canonicalLocalOrigin } from '../src/local-origin.js';
import { apolloLiveTrayItems } from './apollo-live-window.js';
import { setOpenAtLogin } from './login-item.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let tray = null;
let _relayStatus = { connected: false, reconnecting: false };
let _rebuildAndSet = null;
let _apolloLiveState = null;
let _apolloLiveActions = {};
let _updatesTrayState = { state: 'idle' };
let _updatesTrayActions = {};
let _sharingTrayState = null;
let _sharingTrayActions = {};

// #8152: reuse Orbit's single native tray, with service-derived Live state.
export function updateApolloLiveTray(state, actions = {}) {
  _apolloLiveState = state;
  _apolloLiveActions = actions;
  try { _rebuildAndSet?.(); } catch { /* tray may be shutting down */ }
}

export function updatesTrayItems(status, actions = {}, packaged = app.isPackaged) {
  if (!packaged) return [];

  const state = status?.state || 'idle';
  const version = status?.availableVersion || 'the new version';
  if (state === 'checking') {
    return [{ label: 'Checking for updates…', enabled: false }];
  }
  if (state === 'downloading') {
    const percent = Number.isFinite(status?.percent) ? ` ${status.percent}%` : '';
    return [{ label: `Downloading ${version}…${percent}`, enabled: false }];
  }
  if (state === 'downloaded' && Number.isFinite(status?.waitingPromptCount) && status.waitingPromptCount > 0) {
    return [{ label: `Update ready, waiting for ${status.waitingPromptCount} prompts to finish`, enabled: false }];
  }
  if (state === 'downloaded') {
    return [{
      label: `Restart to update to ${version}`,
      click() { void actions.applyDownloadedUpdate?.(); },
    }];
  }
  return [{ label: 'Check for updates', click() { void actions.checkNow?.(); } }];
}

export function updateUpdatesTray(status, actions) {
  _updatesTrayState = status || { state: 'idle' };
  if (actions) _updatesTrayActions = actions;
  try { _rebuildAndSet?.(); } catch { /* tray may be shutting down */ }
}

// #8623 — Shared computers. "Stop sharing this computer" shows only while
// sharing is on; "Share this computer…" only once the isolation proof passed.
// Both actions ask in a native dialog before anything changes.
export function sharingTrayItems(status, actions = {}) {
  if (!status) return [];
  if (status.wanted) {
    return [{ label: 'Stop sharing this computer', click() { void actions.stop?.(); } }, { type: 'separator' }];
  }
  if (status.isolation) {
    return [{ label: 'Share this computer\u2026', click() { void actions.turnOn?.(); } }, { type: 'separator' }];
  }
  return [];
}

export function updateSharingTray(status, actions) {
  const next = status ? { wanted: Boolean(status.wanted), isolation: Boolean(status.isolation) } : null;
  const changed = JSON.stringify(next) !== JSON.stringify(_sharingTrayState);
  _sharingTrayState = next;
  if (actions) _sharingTrayActions = actions;
  if (!changed) return;
  try { _rebuildAndSet?.(); } catch { /* tray may be shutting down */ }
}

// The same choice as Settings > General > "Minimize to tray" / "Quit entirely",
// stored in config.settings.closeToTray (unset means minimize). The window's
// close handler in main.js reads the config file on every close, so a change
// here applies to the next close without a restart.
export function closeBehaviorTrayItem(config, onChange) {
  return {
    label: 'Quit when window is closed',
    type: 'checkbox',
    checked: config?.settings?.closeToTray === false,
    click(item) { onChange(!item.checked); },
  };
}

export function saveCloseToTray(closeToTray) {
  const config = loadConfig();
  if (!config.settings) config.settings = {};
  config.settings.closeToTray = Boolean(closeToTray);
  saveConfig(config);
}

/** @type {(() => void)|null} */
let _quitFn = null;

/**
 * Set the quit callback — called by main.js so tray can trigger performQuit().
 * @param {() => void} fn
 */
export function setQuitHandler(fn) { _quitFn = fn; }

/**
 * Create the system tray icon and context menu.
 * Menu items auto-update when server state changes.
 * @param {import('electron').BrowserWindow} win
 * @returns {Tray}
 */
export function createTray(win) {
  // Use the rocket ship icon from assets, not the placeholder teal circle (electron/icon.png)
  const repoRoot = join(__dirname, '..');
  let icon;
  if (process.platform === 'darwin') {
    // Use the pre-sized 16x16 mac icon; Electron will auto-select @2x on Retina
    const iconPath = join(repoRoot, 'assets', 'icons', 'mac', 'icon_16x16.png');
    icon = nativeImage.createFromPath(iconPath);
  } else {
    // Windows / Linux: resize the high-res PNG down to tray size. Linux panels
    // (AppIndicator / StatusNotifierItem) draw tray icons at 22–24px and scale
    // the image themselves, so a 16px source shows up blurry there.
    const iconPath = join(repoRoot, 'assets', 'icons', 'png', '512x512.png');
    const size = process.platform === 'linux' ? 32 : 16;
    icon = nativeImage.createFromPath(iconPath).resize({ width: size, height: size, quality: 'best' });
  }
  tray = new Tray(icon);
  tray.setToolTip('Orbit — Tunnel Offline');

  // macOS tray behavior: ignore double-click (context menu only)
  // TODO: Use a template image (iconTemplate.png) for auto dark/light mode tinting
  if (process.platform === 'darwin') {
    tray.setIgnoreDoubleClickEvents(true);
  }

  function rebuildMenu() {
    const config = loadConfig();
    const autoStart = config.electron?.openAtLogin ?? false;
    const state = getServerState();

    // Determine which server actions are available
    const canStart   = state === 'idle' || state === 'offline' || state === 'error';
    const canStop    = state === 'starting' || state === 'online';
    const canRestart = state === 'starting' || state === 'online';

    const tunnelLabel = _relayStatus.connected
      ? '\u{1F7E2} Tunnel: Online'
      : _relayStatus.reconnecting
        ? '\u{1F7E1} Tunnel: Connecting\u2026'
        : '\u{1F534} Tunnel: Offline';

    const menu = Menu.buildFromTemplate([
      ...apolloLiveTrayItems(_apolloLiveState, _apolloLiveActions),
      {
        label: 'Open Orbit',
        click() {
          try {
            if (win && !win.isDestroyed()) {
              if (win.isMinimized()) win.restore();
              win.show();
              win.focus();
            }
          } catch { /* window may be destroyed during quit */ }
        },
      },
      { label: tunnelLabel, enabled: false },
      { type: 'separator' },
      {
        label: 'Start Server',
        enabled: canStart,
        click() { startServer(); },
      },
      {
        label: 'Stop Server',
        enabled: canStop,
        click() { stopServer(); },
      },
      {
        label: 'Restart Server',
        enabled: canRestart,
        click() { restartServer(); },
      },
      { type: 'separator' },
      {
        label: 'Open in Browser',
        click() {
          const config = loadConfig();
          const port = getServerPort() || resolveOrbitPort({ configuredPort: config.port });
          shell.openExternal(canonicalLocalOrigin(port));
        },
      },
      {
        label: 'Auto-start on Login',
        type: 'checkbox',
        checked: autoStart,
        click(item) {
          const config = loadConfig();
          if (!config.electron) config.electron = {};
          config.electron.openAtLogin = item.checked;
          // Keep settings.launchAtStartup in sync for the Settings panel
          if (!config.settings) config.settings = {};
          config.settings.launchAtStartup = item.checked;
          saveConfig(config);
          setOpenAtLogin(item.checked);
          rebuildAndSet();
        },
      },
      closeBehaviorTrayItem(config, (closeToTray) => { saveCloseToTray(closeToTray); rebuildAndSet(); }),
      { type: 'separator' },
      ...sharingTrayItems(_sharingTrayState, _sharingTrayActions),
      ...updatesTrayItems(_updatesTrayState, _updatesTrayActions),
      {
        label: 'Quit Orbit',
        click() {
          if (_quitFn) { _quitFn(); return; }
          // Fallback if quit handler not registered
          app.isQuiting = true;
          app.quit();
        },
      },
    ]);

    return menu;
  }

  function rebuildAndSet() {
    tray.setContextMenu(rebuildMenu());
  }

  _rebuildAndSet = rebuildAndSet;

  // Initial menu
  rebuildAndSet();

  // Rebuild menu on state changes so enabled/disabled stays current
  onStateChange(() => {
    try { rebuildAndSet(); } catch { /* ignore — tray may be destroyed during quit */ }
  });

  // Left-click on tray: show/focus window
  tray.on('click', () => {
    try {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      if (win.isVisible()) { win.focus(); } else { win.show(); }
    } catch { /* ignore */ }
  });

  return tray;
}

/**
 * Update relay/tunnel status shown in tray tooltip and context menu.
 * @param {{ connected: boolean, reconnecting?: boolean }} status
 */
export function updateRelayStatus(status) {
  _relayStatus = status || { connected: false, reconnecting: false };
  if (!tray) return;
  const label = _relayStatus.connected ? 'Online' : _relayStatus.reconnecting ? 'Connecting' : 'Offline';
  tray.setToolTip(`Orbit \u2014 Tunnel ${label}`);
  if (_rebuildAndSet) {
    try { _rebuildAndSet(); } catch { /* ignore */ }
  }
}

/**
 * Destroy the tray icon and stop it from emitting callbacks.
 */
export function destroyTray() {
  if (tray) {
    try { tray.destroy(); } catch { /* ignore */ }
    tray = null;
  }
  _rebuildAndSet = null;
}
