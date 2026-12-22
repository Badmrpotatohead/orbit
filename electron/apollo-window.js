// ============================================================
// Orbit — Apollo AI BrowserWindow
// ============================================================
// A dedicated Electron BrowserWindow, owned by mainWindow, that hosts Apollo Live
// (the meeting assistant). Created hidden at startup, toggled via Ctrl+` global shortcut.
// Loads dashboard.html#apollo. The desktop Apollo chat is gone (#8579): no message,
// context or artifact channels remain here.
// NEVER destroyed — close button hides the window.
//
// ============================================================

import { BrowserWindow, globalShortcut, screen, ipcMain, dialog } from 'electron';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import {
  rejectPendingApolloApprovals,
  registerApolloApprovalResponseHandler,
  startApolloApprovalCleanup,
} from './apollo-approval-registry.js';
import { orbitDir, configPath as _cfgPath } from '../src/paths.js';
import { resolveOrbitPort } from '../src/orbit-port.js';
import { createApolloLiveWindowBridge } from './apollo-live-window.js';
import { createApolloLiveWindowController } from './apollo-live-native-window.js';
import { updateApolloLiveTray } from './tray.js';
import { loadConfig as _loadConfigSafe, saveConfig as _saveConfigSafe } from '../src/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

let apolloWindow = null;
let _apolloLiveBridge = null;
let _apolloLiveWindow = null;
let _apolloLiveMainWindow = null;
let _pendingApolloTour = null;     // stored when dashboard hands off a cross-window onboarding tour
let _apolloRendererReady = false;   // set when Apollo renderer sends 'apollo:renderer-ready'
let _apolloTaskbarHasConversation = false;
let _apolloCloseDialogOpen = false;
let _imageStudioHighlightBridge = null;
// The onboarding completion walkthrough lives in the main dashboard window.
// Keep Apollo out of its way only while that modal is open, then restore the
// exact visible state the user had before the walkthrough.
let _apolloHiddenForOnboardingCompletion = false;

const HIGHLIGHT_TARGETS_META = {
  'pipeline-tab': { window: 'dashboard' },
  'approve-button': { window: 'dashboard' },
  'qubic-sidebar': { window: 'dashboard' },
  'image-studio-sidebar': { window: 'dashboard' },
  'settings-execution-tiers': { window: 'dashboard' },
  'settings-sivants': { window: 'dashboard' },
  'settings-vault': { window: 'dashboard' },
  'projects-import-button': { window: 'dashboard' },
  'terminal-tab': { window: 'dashboard' },
  'artifacts-panel-toggle': { window: 'dashboard' },
  'new-prompt-button': { window: 'dashboard' },
  'is-icon-gen-tab': { window: 'image-studio' },
  'is-model-dropdown': { window: 'image-studio' },
  'is-size-dropdown': { window: 'image-studio' },
  'is-passes-counter': { window: 'image-studio' },
  'is-prompt-field': { window: 'image-studio' },
  'is-generate-button': { window: 'image-studio' },
  'is-pick-winners-tab': { window: 'image-studio' },
  'is-send-to-apollo': { window: 'image-studio' },
};

const KNOWN_HIGHLIGHT_TARGETS = new Set(Object.keys(HIGHLIGHT_TARGETS_META));

export function setImageStudioHighlightBridge(bridge) {
  _imageStudioHighlightBridge = bridge || null;
}

// ── Debounced config manager ─────────────────────────────────
// All writes to the canonical Orbit config file go through this.
const configPath = _cfgPath;
let _configCache = null;
let _flushTimer = null;

function ensureConfigLoaded() {
  if (_configCache !== null) return;
  try {
    mkdirSync(orbitDir, { recursive: true });
    if (existsSync(configPath)) {
      _configCache = JSON.parse(readFileSync(configPath, 'utf-8'));
    } else {
      _configCache = {};
    }
  } catch {
    _configCache = {};
  }
}

function getConfig(key) {
  ensureConfigLoaded();
  return key.split('.').reduce((obj, k) => obj?.[k], _configCache);
}

function setConfig(key, value) {
  ensureConfigLoaded();
  const keys = key.split('.');
  let obj = _configCache;
  for (let i = 0; i < keys.length - 1; i++) {
    obj[keys[i]] ??= {};
    obj = obj[keys[i]];
  }
  obj[keys[keys.length - 1]] = value;
  flushConfigDebounced();
}

function _mergeAndFlush() {
  if (_configCache === null) return;
  try {
    // Read fresh from disk, merge only the apollo-window keys we manage
    const fresh = _loadConfigSafe();
    if (!fresh.apollo) fresh.apollo = {};
    if (_configCache.apollo) {
      Object.assign(fresh.apollo, _configCache.apollo);
    }
    // #8213: Persist the companion's geometry separately from regular Apollo.
    if (_configCache.apolloLive) {
      fresh.apolloLive ??= {};
      for (const key of ['windowBounds', 'pinned']) {
        if (Object.prototype.hasOwnProperty.call(_configCache.apolloLive, key)) fresh.apolloLive[key] = _configCache.apolloLive[key];
      }
    }
    _saveConfigSafe(fresh);
  } catch { /* ignore */ }
}

function _sendApolloHidden(mainWindow) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send('apollo:hidden');
  mainWindow.webContents.send('apollo:state', { ready: _apolloRendererReady, busy: false, visible: false });
  mainWindow.webContents.send('apollo:taskbar-state', { hasConversation: _apolloTaskbarHasConversation });
}

function _getOnboardingPath(config) {
  return config?.onboarding?.pathChosen ?? config?.settings?.onboardingPath ?? null;
}

function _isApolloCloseInterceptActive(config) {
  const pathChosen = _getOnboardingPath(config);
  return config?.firstLaunchAttempted === true
    && config?.firstLaunchCompleted !== true
    && (pathChosen === null || pathChosen === undefined || pathChosen === 'guided');
}

function getOnboardingApolloWindowBounds(mainWindow) {
  let workArea;
  try {
    const bounds = mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.getBounds()
      : screen.getPrimaryDisplay().bounds;
    ({ workArea } = screen.getDisplayNearestPoint({
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    }));
  } catch {
    ({ workArea } = screen.getPrimaryDisplay());
  }

  const width = Math.min(900, Math.round(workArea.width * 0.65));
  const height = Math.min(800, Math.round(workArea.height * 0.85));
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(workArea.y + (workArea.height - height) / 2);

  return { width, height, x, y };
}

function _incrementSetupArcDismissCount(config) {
  const current = typeof config.setupArcDismissCount === 'number' ? config.setupArcDismissCount : 0;
  config.setupArcDismissCount = current + 1;
}

async function _postLocalServerEvent(path, body) {
  try {
    const config = _loadConfigSafe() || {};
    const port = config._port || resolveOrbitPort({ configuredPort: config.port });
    await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
  } catch (err) {
    console.warn(`[onboarding] Local server event ${path} failed: ${err?.message || err}`);
  }
}

function runApolloCloseAnimation(mainWindow, { recordDismissal = true } = {}) {
  if (!apolloWindow || apolloWindow.isDestroyed()) return;

  const hideAndNotify = () => {
    if (!apolloWindow || apolloWindow.isDestroyed()) return;
    apolloWindow.hide();
    _sendApolloHidden(mainWindow);
  };

  let screenBounds;
  try {
    screenBounds = apolloWindow.getBounds();
  } catch (err) {
    console.warn('[apollo-anim] getBounds failed, hiding immediately');
    hideAndNotify();
    return;
  }

  if (!_canAnimateApollo(mainWindow)) {
    hideAndNotify();
    return;
  }

  try {
    mainWindow.webContents.send('apollo:closing', { screenBounds, recordDismissal });
    setTimeout(hideAndNotify, 220);
    return;
  } catch { /* skip the animation; the hide below still runs */ }
  hideAndNotify();
}

function flushConfigDebounced() {
  if (_flushTimer) clearTimeout(_flushTimer);
  _flushTimer = setTimeout(() => {
    _mergeAndFlush();
    _flushTimer = null;
  }, 500);
}

// Force flush on quit (synchronous)
export function flushConfigSync() {
  if (_flushTimer) {
    clearTimeout(_flushTimer);
    _flushTimer = null;
  }
  _mergeAndFlush();
}

// ── S.2 — Minimize-to-button ghost animation ─────────────────
// The animation lives entirely in the dashboard renderer (Approach C). Main
// only hands it the Apollo window's screen bounds and gates on the dashboard
// actually being visible — there is nothing to animate against otherwise.

/** True when the dashboard window can host the ghost animation. */
function _canAnimateApollo(mainWindow) {
  try {
    return !!(mainWindow && !mainWindow.isDestroyed()
      && mainWindow.webContents && !mainWindow.webContents.isDestroyed()
      && mainWindow.isVisible());
  } catch {
    return false;
  }
}

/**
 * Make the persistent Apollo window visible, animated if the dashboard can
 * host the reverse ghost. When animating, the real window is shown only after
 * the ~300ms ghost-expand completes so it never appears mid-animation.
 * afterVisible() runs once the window is actually shown (or immediately when
 * Apollo was already visible).
 */
function _isCompletedFirstLaunchOnboarding(config) {
  const settings = config?.settings && typeof config.settings === 'object' ? config.settings : null;
  return config?.firstLaunchCompleted === true
    || settings?.onboardingComplete === true
    || settings?.onboardingMilestones?.completedOnboarding === true
    || settings?.onboardingPath === 'skipped'
    || settings?.onboardingPath === 'power';
}

// The first-launch caller is not a sufficient focus gate: delayed IPC and
// restored windows can arrive after the user has moved to another app. Verify
// and consume the persisted, one-shot handoff immediately before revealing.
function _consumeFirstLaunchFocusHandoff() {
  try {
    const config = _loadConfigSafe();
    const eligible = config?.firstLaunchAttempted === true
      && config?.firstLaunchPath === 'first_time'
      && config?.firstLaunchHandoffPending === true
      && !_isCompletedFirstLaunchOnboarding(config);
    if (!eligible) return false;
    config.firstLaunchHandoffPending = false;
    _saveConfigSafe(config);
    return true;
  } catch (err) {
    console.warn(`[onboarding] first-launch focus handoff denied: ${err?.message || err}`);
    return false;
  }
}

function _showApollo({ focus = false } = {}) {
  if (!apolloWindow || apolloWindow.isDestroyed()) return;
  if (focus) {
    apolloWindow.show();
    apolloWindow.focus();
  } else {
    apolloWindow.showInactive();
  }
}

function _revealApollo(mainWindow, afterVisible, { focus = false, firstLaunchHandoff = false } = {}) {
  if (!apolloWindow || apolloWindow.isDestroyed()) return;
  // Evaluate this as late as possible: a delayed animation may run after the
  // user has switched applications or the one-shot handoff was invalidated.
  const shouldFocusNow = () => firstLaunchHandoff ? _consumeFirstLaunchFocusHandoff() : focus;
  if (apolloWindow.isVisible()) {
    if (shouldFocusNow()) {
      try { apolloWindow.focus(); } catch { /* ignore */ }
    }
    if (afterVisible) afterVisible();
    return;
  }

  let bounds = null;
  if (_canAnimateApollo(mainWindow)) {
    try { bounds = apolloWindow.getBounds(); } catch { bounds = null; }
  }

  if (!bounds) {
    // No animation possible — show immediately, without activation unless it
    // is a verified user gesture or the one-time first-launch handoff.
    _showApollo({ focus: shouldFocusNow() });
    if (afterVisible) afterVisible();
    return;
  }

  try { mainWindow.webContents.send('apollo:opening', { screenBounds: bounds }); }
  catch { /* ignore — fall through to the delayed show anyway */ }
  setTimeout(() => {
    if (!apolloWindow || apolloWindow.isDestroyed()) return;
    _showApollo({ focus: shouldFocusNow() });
    if (afterVisible) afterVisible();
  }, 310);
}

// Track whether IPC handlers have been registered (must only happen once).
let _ipcRegistered = false;

// ── Create only the BrowserWindow (no IPC side-effects) ──────
// Safe to call multiple times — recreates the window if destroyed.
function createApolloWindowInner(mainWindow) {
  const savedBounds = getConfig('apollo.windowBounds');
  const display = screen.getPrimaryDisplay();
  const defaultBounds = {
    width:  400,
    height: 520,
    x: Math.round(display.bounds.x + display.bounds.width / 2 - 200),
    y: Math.round(display.bounds.y + display.bounds.height / 2 - 260),
  };

  apolloWindow = new BrowserWindow({
    ...(savedBounds ?? defaultBounds),
    // #2316 — minWidth keeps the window from being dragged narrower than the
    // Preferences panel's 340px readable minimum (avoids horizontal overflow).
    minWidth:  360,
    minHeight: 300,
    frame:     false,
    parent:    mainWindow,
    skipTaskbar: true,
    resizable: true,
    show:      false,
    // Deliver the FIRST click straight to the content when Apollo is the inactive window,
    // instead of macOS's default "one click to focus, another to act." Kills the extra
    // refocus tap when moving between Orbit and Apollo — the #1 floating-window annoyance.
    acceptFirstMouse: true,
    webPreferences: {
      preload:          join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration:  false,
    },
  });

  // Load the dashboard with #apollo hash route from the current main URL
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return;
  try {
    const baseUrl = mainWindow.webContents.getURL().split('?')[0].split('#')[0];
    apolloWindow.loadURL(`${baseUrl}#apollo`);
  } catch (err) {
    console.error('[Orbit] Failed to load Apollo URL:', err.message);
  }
  apolloWindow.webContents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
    if (!isMainFrame || !_apolloRendererReady) return;
    rejectPendingApolloApprovals('renderer_closed');
    _apolloRendererReady = false;
  });

  // NEVER destroy on close — hide instead.
  // S.2 — before hiding, hand the dashboard the Apollo window's screen bounds
  // so it can animate a ghost element from here into the Apollo button. The
  // hide() below ALWAYS runs, even if getBounds() throws — the window must
  // never be left visible after a close.
  apolloWindow.on('close', async (e) => {
    if (!apolloWindow || apolloWindow.isDestroyed()) return;
    e.preventDefault();

    if (apolloWindow._skipCloseIntercept) {
      runApolloCloseAnimation(mainWindow);
      return;
    }

    if (_apolloCloseDialogOpen) {
      apolloWindow.focus();
      return;
    }

    let config;
    try {
      config = _loadConfigSafe();
    } catch (err) {
      console.warn(`[onboarding] close-intercept config read failed: ${err?.message || err}`);
      runApolloCloseAnimation(mainWindow);
      return;
    }

    if (!_isApolloCloseInterceptActive(config)) {
      runApolloCloseAnimation(mainWindow);
      return;
    }

    _apolloCloseDialogOpen = true;
    try {
      const { response } = await dialog.showMessageBox(apolloWindow, {
        type: 'question',
        title: 'Orbit Setup',
        message: 'Want to keep going with setup, or take a break?',
        detail: 'You can always pick up where you left off.',
        buttons: [
          'Keep going',
          'Take a break',
          "I'm done with onboarding",
        ],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });

      if (!apolloWindow || apolloWindow.isDestroyed()) return;

      if (response === 0) {
        apolloWindow.focus();
        return;
      }

      if (response === 1) {
        _incrementSetupArcDismissCount(config);
        _saveConfigSafe(config);
        runApolloCloseAnimation(mainWindow, { recordDismissal: false });
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('show-resume-banner');
          }
        }, 400);
        return;
      }

      if (response === 2) {
        config.firstLaunchCompleted = true;
        _incrementSetupArcDismissCount(config);
        _saveConfigSafe(config);
        runApolloCloseAnimation(mainWindow, { recordDismissal: false });
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('onboarding-complete', { reason: 'user-dismissed' });
        }
        _postLocalServerEvent('/api/onboarding/complete', { reason: 'user-dismissed' });
        return;
      }
    } catch (err) {
      console.warn(`[onboarding] close-intercept dialog failed: ${err?.message || err}`);
      runApolloCloseAnimation(mainWindow);
    } finally {
      _apolloCloseDialogOpen = false;
    }

    return;
  });

  // Persist bounds on move/resize via debounced config manager.
  const persistBounds = () => {
    if (apolloWindow && !apolloWindow.isDestroyed()) {
      setConfig('apollo.windowBounds', apolloWindow.getBounds());
    }
  };
  apolloWindow.on('moved', persistBounds);
  apolloWindow.on('resized', persistBounds);
  apolloWindow.on('closed', () => {
    rejectPendingApolloApprovals('renderer_closed');
  });
}

// ── Create the Apollo window + register IPC (call once at startup) ─
export function createApolloWindow(mainWindow, requestHostedFeature = async () => true) {
  createApolloWindowInner(mainWindow);
  _apolloLiveMainWindow = mainWindow;
  if (!_apolloLiveWindow) {
    _apolloLiveWindow = createApolloLiveWindowController({
      BrowserWindow, screen, preload: join(__dirname, 'apollo-live-preload.cjs'), getConfig, setConfig,
      getOrigin: () => {
        const config = _loadConfigSafe() || {};
        return `http://127.0.0.1:${config._port || resolveOrbitPort({ configuredPort: config.port })}`;
      },
    });
  }
  if (!_apolloLiveBridge) {
    _apolloLiveBridge = createApolloLiveWindowBridge({
      ipcMain,
      getApolloWindow: () => _apolloLiveWindow.getWindow(),
      getChatWindow: () => apolloWindow,
      getMainWindow: () => _apolloLiveMainWindow,
      ensureApolloWindow: () => _apolloLiveWindow.ensure(),
      isRendererReady: () => _apolloLiveWindow.isReady(),
      markRendererReady: () => _apolloLiveWindow.markReady(),
      setPinned: pinned => _apolloLiveWindow.setPinned(pinned),
      updateTray: updateApolloLiveTray,
      callTool: async (tool, args) => {
        const config = _loadConfigSafe() || {};
        const port = config._port || resolveOrbitPort({ configuredPort: config.port });
        const origin = `http://127.0.0.1:${port}`;
        const response = await fetch(`${origin}/api/plugins/orbit-apollo-live/call-tool`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
          body: JSON.stringify({ tool, args }),
          signal: AbortSignal.timeout(15_000), // Same bounded request window as the Live renderer.
        });
        const body = await response.json();
        if (!response.ok || body.ok !== true) throw new Error(body.error || 'Apollo Live meeting request failed.');
        if (body.result?.error && !Object.prototype.hasOwnProperty.call(body.result, 'session')) {
          throw new Error(String(body.result.error));
        }
        return body.result;
      },
    });
  }

  // IPC handlers registered only once — recreating the window must not re-register
  if (!_ipcRegistered) {
    _ipcRegistered = true;

    // S.2 — the dashboard renderer needs the dashboard window's screen
    // position to translate Apollo's screen bounds into DOM coordinates.
    ipcMain.handle('get-window-screen-position', () => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) return mainWindow.getBounds();
      } catch { /* ignore */ }
      return { x: 0, y: 0, width: 0, height: 0 };
    });

    ipcMain.on('apollo:toggle', async () => {
      if (apolloWindow?.isVisible() || _loadConfigSafe()?.settings?.apolloUseOwnKey || await requestHostedFeature('apollo')) toggleApollo(mainWindow);
    });
    // Titlebar pill — always resets to global context (no project) when showing.
    ipcMain.on('apollo:toggle-global', async () => {
      if (apolloWindow?.isVisible() || _loadConfigSafe()?.settings?.apolloUseOwnKey || await requestHostedFeature('apollo')) toggleApolloGlobal(mainWindow);
    });
    ipcMain.on('apollo:state', (_event, data) => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('apollo:state', data || {});
      }
    });
    ipcMain.on('apollo:start-tour', (_event, payload = {}) => {
      const deferTour = payload?.deferTour === true;
      if (!deferTour) {
        _pendingApolloTour = {
          id: String(payload?.id || 'apolloIntro').slice(0, 64),
          reason: String(payload?.reason || 'dashboard-handoff').slice(0, 96),
        };
      }
      if (!apolloWindow || apolloWindow.isDestroyed() || !apolloWindow.isVisible()) {
        // Tours are renderer-driven guidance, not a user request to switch
        // applications. They may reveal Apollo, but must never activate it.
        openApolloWindow(mainWindow, { onboarding: true, focus: false });
      }
      if (!deferTour) _deliverPendingApolloTour();
    });
    // Apollo renderer signals it has finished async init and its IPC listener is live.
    // Deliver a pending dashboard-handoff tour that arrived while loading.
    ipcMain.on('apollo:renderer-ready', (event) => {
      if (!apolloWindow || apolloWindow.isDestroyed()) return;
      if (event.sender !== apolloWindow.webContents) return; // only accept from Apollo window
      _apolloRendererReady = true;
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('apollo:state', { ready: true, busy: false, visible: !!apolloWindow?.isVisible() });
      }
      _deliverPendingApolloTour();
    });
    ipcMain.on('apollo:taskbar-state', (_event, data) => {
      _apolloTaskbarHasConversation = !!data?.hasConversation;
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('apollo:taskbar-state', { hasConversation: _apolloTaskbarHasConversation });
      }
    });
    ipcMain.on('apollo:hide', () => {
    if (apolloWindow && !apolloWindow.isDestroyed()) {
      apolloWindow.hide();
    }
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('apollo:hidden');
      mainWindow.webContents.send('apollo:state', { ready: _apolloRendererReady, busy: false, visible: false });
      mainWindow.webContents.send('apollo:taskbar-state', { hasConversation: _apolloTaskbarHasConversation });
    }
  });
    registerApolloApprovalResponseHandler(ipcMain, () => apolloWindow);
    startApolloApprovalCleanup(() => apolloWindow);
    ipcMain.on('main:open-panel', (_event, panel) => {
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return;
      mainWindow.webContents.send('open-panel', panel);
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    });
    const KNOWN_HIGHLIGHT_STYLES = new Set(['pulse', 'spotlight']);
    const sendToWindow = (targetWindow, channel, payload) => {
      if (!targetWindow || targetWindow.isDestroyed()) return false;
      if (!targetWindow.webContents || targetWindow.webContents.isDestroyed()) return false;
      targetWindow.webContents.send(channel, payload);
      return true;
    };
    ipcMain.on('onboarding:highlight', (_event, payload) => {
      if (!KNOWN_HIGHLIGHT_TARGETS.has(payload?.target)) {
        console.warn('[highlight] Unknown target rejected:', payload?.target);
        return;
      }
      if (payload.style && !KNOWN_HIGHLIGHT_STYLES.has(payload.style)) {
        console.warn('[highlight] Unknown style rejected:', payload.style);
        return;
      }
      const safePayload = {
        target: payload.target,
        style: payload.style || 'pulse',
        message: typeof payload.message === 'string' ? payload.message.slice(0, 120) : null,
        autoClear: payload.autoClear !== false,
        timeout: Math.min(Number(payload.timeout) || 30000, 120000),
      };
      const meta = HIGHLIGHT_TARGETS_META[safePayload.target];
      if (meta?.window === 'image-studio') {
        Promise.resolve()
          .then(() => _imageStudioHighlightBridge?.ensureOpen?.())
          .then(() => {
            const imageStudioWindow = _imageStudioHighlightBridge?.getWindow?.();
            if (!sendToWindow(imageStudioWindow, 'onboarding:highlight', safePayload)) {
              console.warn('[highlight] Image Studio window unavailable for target:', safePayload.target);
            }
          })
          .catch(err => console.warn('[highlight] Image Studio highlight failed:', err?.message || err));
        return;
      }
      sendToWindow(mainWindow, 'onboarding:highlight', safePayload);
    });
    ipcMain.on('onboarding:clear-highlight', (_event, { target } = {}) => {
      const meta = target ? HIGHLIGHT_TARGETS_META[target] : null;
      if (meta?.window === 'image-studio') {
        const imageStudioWindow = _imageStudioHighlightBridge?.getWindow?.();
        sendToWindow(imageStudioWindow, 'onboarding:clear-highlight', { target });
        return;
      }
      sendToWindow(mainWindow, 'onboarding:clear-highlight', { target });
    });
    ipcMain.on('onboarding:clear-all-highlights', () => {
      const imageStudioWindow = _imageStudioHighlightBridge?.getWindow?.();
      sendToWindow(mainWindow, 'onboarding:clear-all-highlights');
      sendToWindow(imageStudioWindow, 'onboarding:clear-all-highlights');
    });
  }

  return apolloWindow;
}

// ── Toggle visibility ────────────────────────────────────────
function toggleApollo(mainWindow) {
  // If the window was somehow destroyed, recreate it before showing
  if (!apolloWindow || apolloWindow.isDestroyed()) {
    createApolloWindowInner(mainWindow);
    if (!apolloWindow || apolloWindow.isDestroyed()) return;
    _apolloRendererReady = false; // new window — renderer must re-signal readiness
    apolloWindow.show();
    apolloWindow.focus();
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('apollo:shown');
    return;
  }
  if (apolloWindow.isVisible()) {
    apolloWindow.hide();
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('apollo:hidden');
      mainWindow.webContents.send('apollo:taskbar-state', { hasConversation: _apolloTaskbarHasConversation });
    }
  } else {
    // S.2 — animate Apollo back in from the button before showing it.
    _revealApollo(mainWindow, () => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('apollo:shown');
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('apollo:state', { ready: _apolloRendererReady, busy: false, visible: true });
      }
      // Renderer already ready (persistent window) — deliver immediately
      if (_apolloRendererReady) _deliverPendingApolloTour();
    });
  }
}

// ── Toggle from titlebar pill — always loads global (no project) context ────
function toggleApolloGlobal(mainWindow, { focus = true, firstLaunchHandoff = false } = {}) {
  if (!apolloWindow || apolloWindow.isDestroyed()) {
    createApolloWindowInner(mainWindow);
    if (!apolloWindow || apolloWindow.isDestroyed()) return;
    _apolloRendererReady = false;
    _showApollo({ focus: firstLaunchHandoff ? _consumeFirstLaunchFocusHandoff() : focus });
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('apollo:shown');
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('apollo:state', { ready: _apolloRendererReady, busy: false, visible: true });
    }
    return;
  }
  if (apolloWindow.isVisible()) {
    // Use the same animated close path as the window close intercept so the
    // dashboard can collapse Apollo back into the pill instead of hiding it
    // instantly.
    runApolloCloseAnimation(mainWindow);
  } else {
    // S.2 — animate Apollo back in from the button before showing it.
    _revealApollo(mainWindow, () => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('apollo:shown');
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('apollo:state', { ready: _apolloRendererReady, busy: false, visible: true });
      }
      if (_apolloRendererReady) _deliverPendingApolloTour();
    }, { focus, firstLaunchHandoff });
  }
}

// ── Onboarding Phase 1b (#2361) — open Apollo for the first-launch arc ──
// Unlike toggleApolloGlobal, this never hides Apollo: it is a no-op when the
// window is already visible. Creates the window if it does not exist yet.
// Used by openApolloForFirstLaunch() in main.js after a first-time OAuth.
export function openApolloWindow(mainWindow, options = {}) {
  if (apolloWindow && !apolloWindow.isDestroyed() && apolloWindow.isVisible() && options?.onboarding !== true) return;
  if (options && options.onboarding === true) {
    if (!apolloWindow || apolloWindow.isDestroyed()) {
      createApolloWindowInner(mainWindow);
      if (!apolloWindow || apolloWindow.isDestroyed()) return;
      _apolloRendererReady = false;
    }
    try {
      apolloWindow.setBounds(getOnboardingApolloWindowBounds(mainWindow));
    } catch { /* keep normal bounds if centering fails */ }
    // Onboarding path: always show, never toggle-hide. The focus decision is
    // made inside _revealApollo at the instant of reveal, not trusted from a
    // caller that may have become stale while the app was backgrounded.
    if (!apolloWindow.isVisible()) {
      toggleApolloGlobal(mainWindow, {
        focus: options.focus === true,
        firstLaunchHandoff: options.focus !== false,
      });
    }
    return;
  }
  toggleApolloGlobal(mainWindow);
}

export function closeApolloWithoutIntercept() {
  if (!apolloWindow || apolloWindow.isDestroyed()) return;
  apolloWindow._skipCloseIntercept = true;
  apolloWindow.close();
  setTimeout(() => {
    if (apolloWindow && !apolloWindow.isDestroyed()) {
      apolloWindow._skipCloseIntercept = false;
    }
  }, 100);
}

/**
 * Temporarily removes a visible Apollo window from the z-order while the
 * dashboard presents the onboarding completion walkthrough.
 * Returns whether this call changed Apollo's visibility.
 */
export function suspendApolloForOnboardingCompletion() {
  if (!apolloWindow || apolloWindow.isDestroyed() || !apolloWindow.isVisible()) return false;
  _apolloHiddenForOnboardingCompletion = true;
  apolloWindow.hide();
  return true;
}

/**
 * Restores Apollo only when this completion walkthrough hid it. showInactive
 * preserves the dashboard modal's focus while returning Apollo to its normal
 * floating-window behavior and existing position.
 */
export function restoreApolloAfterOnboardingCompletion() {
  if (!_apolloHiddenForOnboardingCompletion) return false;
  _apolloHiddenForOnboardingCompletion = false;
  if (!apolloWindow || apolloWindow.isDestroyed()) return false;
  apolloWindow.showInactive();
  return true;
}

// Onboarding Phase 1b (#2361) — whether the current Apollo renderer has
// already signalled `apollo:renderer-ready`. The persistent Apollo window
// signals this once when its renderer loads (at startup), so callers waiting
// to open Apollo must check this rather than assume the event fires again.
export function isApolloRendererReady() {
  return _apolloRendererReady;
}

function _deliverPendingApolloTour() {
  if (!_pendingApolloTour) return;
  if (!apolloWindow || apolloWindow.isDestroyed()) return;
  if (!apolloWindow.isVisible()) return; // will be called again when window is shown
  if (!_apolloRendererReady) return; // renderer listener is not bound yet
  const payload = _pendingApolloTour;
  _pendingApolloTour = null;
  apolloWindow.webContents.send('apollo:start-tour', payload);
}

// ── Register Ctrl+` (Win/Linux) or Cmd+` (Mac) global shortcut ──
export function registerApolloShortcut(mainWindow) {
  const modifier = process.platform === 'darwin' ? 'Command' : 'Control';
  globalShortcut.register(`${modifier}+\``, () => toggleApolloGlobal(mainWindow));
}

// ── Unregister on quit ───────────────────────────────────────
export function unregisterApolloShortcut() {
  globalShortcut.unregisterAll();
}

// ── Clean up: allow actual close during quit ─────────────────
export function destroyApolloWindow() {
  _apolloLiveWindow?.destroy();
  if (apolloWindow && !apolloWindow.isDestroyed()) {
    rejectPendingApolloApprovals('renderer_closed');
    apolloWindow.removeAllListeners();
    apolloWindow.destroy(); // destroy() is immediate — no close event, no BrowserWindow access after this
    apolloWindow = null;
  }
  flushConfigSync();
}
