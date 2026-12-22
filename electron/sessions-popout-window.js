// #8597: Sessions in its own resizable window, beside the pipeline.
//
// The popped-out window is the dashboard page in a Sessions-only boot (`?sessionsPopout=1`),
// the same shape as the Apollo window's `#apollo` route. It is one more viewer of the same
// runtime Sessions the tab views: opening, closing, moving or resizing it only reads and
// saves window geometry. Nothing here launches a Session or sends any input to an agent.
import { displayConfigurationKey } from './boards-window-layout.js';

export const SESSIONS_POPOUT_MIN = Object.freeze({ width: 720, height: 500 });
const DEFAULT_SIZE = Object.freeze({ width: 1100, height: 760 });
const SAVE_DEBOUNCE_MS = 600;

function finite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function workAreas(displays) {
  return (Array.isArray(displays) ? displays : []).map(display => display?.workArea || display?.bounds).filter(Boolean);
}

/** Saved bounds, pulled back onto a connected display and never below the minimum size. */
export function clampSessionsPopoutBounds(bounds, displays = []) {
  const areas = workAreas(displays);
  const fallback = areas[0] || { x: 0, y: 0, width: 1280, height: 800 };
  const source = bounds && typeof bounds === 'object' ? bounds : null;
  const area = (source && areas.find((candidate) => {
    const x = finite(source.x, candidate.x);
    const y = finite(source.y, candidate.y);
    const width = finite(source.width, DEFAULT_SIZE.width);
    const height = finite(source.height, DEFAULT_SIZE.height);
    return x + width >= candidate.x + 100 && x <= candidate.x + candidate.width - 100
      && y + height >= candidate.y + 50 && y <= candidate.y + candidate.height - 50;
  })) || fallback;
  const width = Math.max(SESSIONS_POPOUT_MIN.width, Math.min(finite(source?.width, DEFAULT_SIZE.width), area.width));
  const height = Math.max(SESSIONS_POPOUT_MIN.height, Math.min(finite(source?.height, DEFAULT_SIZE.height), area.height));
  const x = source ? finite(source.x, area.x + 60) : area.x + 60;
  const y = source ? finite(source.y, area.y + 60) : area.y + 60;
  return {
    x: Math.min(Math.max(x, area.x), Math.max(area.x, area.x + area.width - width)),
    y: Math.min(Math.max(y, area.y), Math.max(area.y, area.y + area.height - height)),
    width,
    height,
  };
}

/** `{ open, bounds }` for the current display arrangement; a different arrangement keeps `open` only. */
export function restoreSessionsPopoutState(saved, displays = []) {
  const entry = saved?.byDisplay?.[displayConfigurationKey(displays)];
  return {
    open: saved?.open === true,
    bounds: clampSessionsPopoutBounds(entry?.bounds, displays),
  };
}

export function sessionsPopoutUrl(baseUrl, sessionId = '') {
  const base = String(baseUrl || '').split('?')[0].split('#')[0];
  const id = /^[\w-]{1,128}$/.test(String(sessionId || '')) ? String(sessionId) : '';
  return `${base}?sessionsPopout=1${id ? `&session=${encodeURIComponent(id)}` : ''}`;
}

/**
 * Owns the one popped-out Sessions window. Everything it touches is injected so the
 * window creation, saved bounds, minimum size and close-returns-to-tab behaviour are
 * testable without Electron.
 */
export function createSessionsPopoutController({
  BrowserWindow, screen, loadConfig, saveConfig, getMainWindow, getBaseUrl, preloadPath,
  isQuitting = () => false, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, log = () => {},
}) {
  let popout = null;
  let saveTimer = null;
  const live = target => !!target && !target.isDestroyed() && !!target.webContents && !target.webContents.isDestroyed();
  const displays = () => { try { return screen.getAllDisplays(); } catch { return []; } };

  function readSaved() {
    try { return loadConfig()?.settings?.sessionsPopoutWindow || {}; } catch { return {}; }
  }

  function save(partial = {}) {
    try {
      const config = loadConfig();
      if (!config.settings) config.settings = {};
      const all = displays();
      const key = displayConfigurationKey(all);
      const current = config.settings.sessionsPopoutWindow || {};
      const bounds = live(popout)
        ? clampSessionsPopoutBounds(popout.getBounds(), all)
        : restoreSessionsPopoutState(current, all).bounds;
      config.settings.sessionsPopoutWindow = {
        ...current,
        ...partial,
        byDisplay: { ...(current.byDisplay || {}), [key]: { bounds } },
      };
      saveConfig(config);
    } catch (error) {
      log(`sessionsPopout save error: ${error?.message || error}`);
    }
  }

  function scheduleSave() {
    if (saveTimer) clearTimeoutFn(saveTimer);
    saveTimer = setTimeoutFn(() => { saveTimer = null; save(); }, SAVE_DEBOUNCE_MS);
  }

  function notifyMain(open, sessionId = null) {
    const main = getMainWindow?.();
    if (live(main)) main.webContents.send('sessions-popout:state', { open, sessionId });
  }

  function create(sessionId) {
    const { bounds } = restoreSessionsPopoutState(readSaved(), displays());
    const created = new BrowserWindow({
      ...bounds,
      minWidth: SESSIONS_POPOUT_MIN.width,
      minHeight: SESSIONS_POPOUT_MIN.height,
      title: 'Orbit Sessions',
      resizable: true,
      backgroundColor: '#101314',
      webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    popout = created;
    created.setMenuBarVisibility?.(false);
    created.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    created.on('resize', scheduleSave);
    created.on('move', scheduleSave);
    created.on('closed', () => {
      if (saveTimer) { clearTimeoutFn(saveTimer); saveTimer = null; }
      if (popout === created) popout = null;
      // Quitting closes every window; that is not the user putting Sessions back in the tab.
      if (isQuitting()) return;
      save({ open: false });
      notifyMain(false);
    });
    created.loadURL(sessionsPopoutUrl(getBaseUrl(), sessionId)).catch((error) => log(`sessionsPopout load error: ${error?.message || error}`));
    return created;
  }

  function open({ sessionId = '' } = {}) {
    if (live(popout)) {
      if (popout.isMinimized?.()) popout.restore();
      popout.show();
      popout.focus();
      // Already open: point it at the requested Session rather than opening a second window.
      if (/^[\w-]{1,128}$/.test(String(sessionId || ''))) popout.webContents.send('sessions-popout:show-session', { sessionId });
      return { ok: true, created: false };
    }
    create(sessionId);
    save({ open: true });
    notifyMain(true, sessionId || null);
    return { ok: true, created: true };
  }

  /** Dock back: closing the window is what returns Sessions to the main window's tab. */
  function close() {
    if (!live(popout)) return { ok: true, closed: false };
    popout.close();
    return { ok: true, closed: true };
  }

  /** At launch: reopen the window if it was open when Orbit last quit. */
  function restore() {
    if (live(popout) || readSaved().open !== true) return { ok: true, restored: false };
    create('');
    notifyMain(true);
    return { ok: true, restored: true };
  }

  function getState() {
    // Before restore() has run, the saved flag is what the window is about to become.
    return { open: live(popout) || (popout === null && readSaved().open === true) };
  }

  return { open, close, restore, getState, isOpen: () => live(popout), getWindow: () => popout };
}
