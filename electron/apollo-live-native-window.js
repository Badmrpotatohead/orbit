// #8213: A meeting companion has its own top-level window, not a parented Apollo chat.
export function createApolloLiveWindowController({ BrowserWindow, screen, preload, getOrigin, getConfig, setConfig }) {
  let window = null;
  let ready = false;
  let loadFailed = false;
  let pageURL = null;
  const usable = () => window && !window.isDestroyed();
  function load(created) {
    ready = false;
    loadFailed = false;
    created.loadURL(pageURL).catch(error => {
      if (window === created && !created.isDestroyed()) loadFailed = true;
      console.warn('[apollo-live] Companion page failed to load:', error.message);
    });
  }
  function bounds() {
    const saved = getConfig('apolloLive.windowBounds', null);
    const valid = saved && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(saved[key]));
    const area = (valid ? screen.getDisplayMatching(saved) : screen.getPrimaryDisplay()).workArea;
    const width = Math.min(area.width, Math.max(340, valid ? Math.round(saved.width) : 420));
    const height = Math.min(area.height, Math.max(460, valid ? Math.round(saved.height) : 700));
    return { width, height,
      x: Math.max(area.x, Math.min(valid ? Math.round(saved.x) : area.x + area.width - width - 24, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(valid ? Math.round(saved.y) : area.y + 48, area.y + area.height - height)) };
  }
  function ensure() {
    if (usable()) {
      if (loadFailed || window.webContents.isCrashed?.()) load(window);
      return window;
    }
    const origin = new URL(getOrigin());
    if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
      || origin.username || origin.password) throw new Error('Apollo Live requires the local Orbit server.');
    const url = new URL('/apollo-live.html', origin).href;
    pageURL = url;
    ready = false;
    const created = new BrowserWindow({
      ...bounds(), minWidth: 340, minHeight: 460, title: 'Apollo Live',
      frame: false, show: false, resizable: true, skipTaskbar: false,
      alwaysOnTop: getConfig('apolloLive.pinned', false) === true,
      backgroundColor: '#f5f1e9',
      webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    window = created;
    const saveBounds = () => {
      if (!created.isDestroyed() && !created.isMinimized() && !created.isMaximized()) {
        setConfig('apolloLive.windowBounds', created.getBounds());
      }
    };
    created.on('move', saveBounds);
    created.on('resize', saveBounds);
    created.on('close', event => { event.preventDefault(); saveBounds(); created.hide(); });
    created.on('closed', () => { if (window === created) { window = null; ready = false; } });
    created.webContents.on('did-start-loading', () => { if (window === created) ready = false; });
    created.webContents.on('render-process-gone', () => { if (window === created) ready = false; });
    created.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      if (window === created && mainFrame && code !== -3) { ready = false; loadFailed = true; }
    });
    const guardNavigation = (event, target) => { if (target !== url) event.preventDefault(); };
    created.webContents.on('will-navigate', guardNavigation);
    created.webContents.on('will-redirect', guardNavigation);
    created.webContents.on('will-attach-webview', event => event.preventDefault());
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    load(created);
    return created;
  }
  return {
    ensure,
    getWindow: () => usable() ? window : null,
    isReady: () => usable() && ready,
    markReady: () => { if (usable()) { ready = true; loadFailed = false; } },
    setPinned: pinned => { if (usable()) { window.setAlwaysOnTop(pinned); setConfig('apolloLive.pinned', pinned); } },
    destroy: () => { if (usable()) window.destroy(); window = null; ready = false; },
  };
}
