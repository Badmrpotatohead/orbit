// A dedicated, unprivileged browser surface for the hosted Triage application.
// Never send a URL, response body, cookie or title back to Orbit's renderer.
export const TRIAGE_ORIGIN = 'https://triage.studioanchor.app';
export const TRIAGE_PARTITION = 'persist:orbit-triage';
const ATTACHMENT_HOSTS = new Map([
  ['https://app.blc.dance', '/api/bug-report'],
  ['https://blc-app-one.vercel.app', '/api/bug-report'],
]);

// Right-rail tools have reserved space beside Triage. Other overlays remain modal.
export function hasTriageBlockingPanel(panels) {
  return Array.from(panels || []).some((name) => typeof name !== 'string' || !name.startsWith('rp-'));
}

export function isTriageUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === TRIAGE_ORIGIN && !url.username && !url.password;
  } catch { return false; }
}

export function isTriageAuthorizationUrl(value) {
  if (typeof value !== 'string' || !isTriageUrl(value)) return false;
  const url = new URL(value);
  return value === `${TRIAGE_ORIGIN}/orbit/authorize?request=${url.searchParams.get('request')}`
    && url.pathname === '/orbit/authorize' && !url.hash
    && url.searchParams.size === 1
    && url.searchParams.getAll('request').length === 1
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(url.searchParams.get('request') || '');
}

export function isAttachmentUrl(value) {
  try {
    const url = new URL(value);
    if (ATTACHMENT_HOSTS.get(url.origin) !== url.pathname || url.username || url.password) return false;
    return url.searchParams.size === 2
      && url.searchParams.getAll('attachment').length === 1 && Boolean(url.searchParams.get('attachment'))
      && url.searchParams.getAll('token').length === 1 && Boolean(url.searchParams.get('token'));
  } catch { return false; }
}

export function isTriageAttachmentUrl(value) {
  if (!isTriageUrl(value)) return false;
  const url = new URL(value);
  if (!/^\/api\/files\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(url.pathname)) return false;
  return !url.hash && (url.search === '' || (url.searchParams.size === 1 && url.searchParams.get('download') === '1'));
}

function bounded(value, low, high) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(low, Math.min(high, Math.round(n))) : low;
}

export function createTriageViewController({ window, WebContentsView, BrowserWindow, openExternal, onState }) {
  let view = null;
  let attached = false;
  let visible = false;
  let parentSuspended = false;
  let blocked = false;
  let bounds = null;
  let loading = false;
  let error = null;
  let message = null;
  let location = 'inbox';
  let downloadSession = null;
  let openingBrowser = false;
  const popups = new Set();
  const privatePopupContents = new Set();

  const alive = () => window && !window.isDestroyed();
  const wc = () => view?.webContents && !view.webContents.isDestroyed() ? view.webContents : null;
  const state = () => ({
    loading, canGoBack: Boolean(wc()?.canGoBack()), canGoForward: Boolean(wc()?.canGoForward()),
    error, ...(message ? { message } : {}), location,
  });
  const emit = () => { if (alive()) onState(state()); };
  const rejectNavigation = (event) => {
    event?.preventDefault?.();
    error = 'navigation_blocked';
    message = 'This link cannot open inside Triage. Choose Connect Triage to sign in through your browser.';
    emit();
  };
  const guard = (event, target) => {
    if (!isTriageUrl(target)) { rejectNavigation(event); return; }
    if (new URL(target).pathname === '/sign-in') {
      event?.preventDefault?.();
      wc()?.loadURL(`${TRIAGE_ORIGIN}/orbit`).catch(() => {});
    }
  };
  const updateLocation = () => {
    const url = wc()?.getURL();
    if (isTriageUrl(url)) {
      const path = new URL(url).pathname;
      location = path === '/orbit' ? 'sign-in' : path.startsWith('/t/') ? 'ticket' : 'inbox';
    }
    emit();
  };
  const setBounds = () => {
    if (!bounds || !wc() || !alive()) return;
    const size = window.getContentBounds?.() || window.getBounds();
    const zoom = Math.max(0.25, Math.min(4, Number(window.webContents.getZoomFactor?.()) || 1));
    const x = bounded(Number(bounds.x) * zoom, 0, Math.max(0, size.width - 1));
    const y = bounded(Number(bounds.y) * zoom, 0, Math.max(0, size.height - 1));
    const width = bounded(Number(bounds.width) * zoom, 1, Math.max(1, size.width - x));
    const height = bounded(Number(bounds.height) * zoom, 1, Math.max(1, size.height - y));
    view.setBounds({ x, y, width, height });
  };
  const attach = () => {
    if (!view || !alive()) return;
    const desired = visible && !blocked && !parentSuspended;
    if (attached && !desired) {
      try { window.contentView.removeChildView(view); } catch { /* already detached */ }
      attached = false;
    } else if (!attached && desired) {
      window.contentView.addChildView(view);
      attached = true;
    }
    if (desired) setBounds();
  };
  const openAttachment = (url) => {
    const privateAttachment = isTriageAttachmentUrl(url);
    if ((!privateAttachment && !isAttachmentUrl(url)) || !alive()) return;
    const popup = new BrowserWindow({
      parent: window, width: 900, height: 700, show: true,
      webPreferences: { partition: privateAttachment ? TRIAGE_PARTITION : 'persist:orbit-triage-attachments', contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true },
    });
    popups.add(popup);
    const popupContents = popup.webContents;
    if (privateAttachment) privatePopupContents.add(popupContents);
    popup.on('closed', () => { popups.delete(popup); privatePopupContents.delete(popupContents); });
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    popup.webContents.session.setPermissionCheckHandler(() => false);
    popup.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    const permitted = privateAttachment ? isTriageAttachmentUrl : isAttachmentUrl;
    popup.webContents.on('will-navigate', (event, target) => { if (!permitted(target)) event.preventDefault(); });
    popup.webContents.on('will-redirect', (event, target) => { if (!permitted(target)) event.preventDefault(); });
    popup.loadURL(url).catch(() => popup.close());
  };
  const allowedSubframe = (target) => {
    if (isTriageUrl(target) || target === 'about:srcdoc' || target === 'about:blank') return true;
    try {
      const url = new URL(target);
      return url.origin === 'https://challenges.cloudflare.com';
    } catch { return false; }
  };
  const ensure = () => {
    if (wc() || !alive()) return;
    view = new WebContentsView({ webPreferences: {
      partition: TRIAGE_PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
    } });
    const content = wc();
    content.session.setPermissionCheckHandler(() => false);
    content.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    content.setWindowOpenHandler(({ url, disposition, referrer }) => {
      if (isTriageAuthorizationUrl(url)) {
        const current = content.getURL();
        const source = referrer?.url;
        if (isTriageUrl(current) && new URL(current).pathname === '/orbit'
          && isTriageUrl(source) && new URL(source).pathname === '/orbit'
          && ['foreground-tab', 'background-tab', 'new-window'].includes(disposition)
          && typeof openExternal === 'function') {
          if (!openingBrowser) {
            openingBrowser = true;
            Promise.resolve().then(() => openExternal(url)).catch(() => {
              error = 'browser_open_failed';
              message = 'Your browser could not open. Choose Connect Triage and try again.';
              emit();
            }).finally(() => { openingBrowser = false; });
          }
        } else rejectNavigation();
        return { action: 'deny' };
      }
      if (isTriageUrl(url) && new URL(url).pathname === '/orbit/authorize') {
        rejectNavigation(); return { action: 'deny' };
      }
      if (isTriageAttachmentUrl(url)) openAttachment(url);
      else if (isTriageUrl(url) && new URL(url).pathname.startsWith('/api/files/attachments/')) rejectNavigation();
      else if (isTriageUrl(url)) content.loadURL(new URL(url).pathname === '/sign-in' ? `${TRIAGE_ORIGIN}/orbit` : url).catch(() => {});
      else if (isAttachmentUrl(url)) openAttachment(url);
      else rejectNavigation();
      return { action: 'deny' };
    });
    content.on('will-frame-navigate', (event) => {
      if (event.isMainFrame) { if (!isAttachmentUrl(event.url)) guard(event, event.url); return; }
      if (allowedSubframe(event.url || '')) return;
      event.preventDefault();
    });
    content.on('will-navigate', (event, target) => {
      if (isAttachmentUrl(target)) { event.preventDefault(); openAttachment(target); return; }
      guard(event, target);
    });
    content.on('will-redirect', (event, target, _inPlace, isMainFrame) => {
      if (isMainFrame === false) {
        if (!allowedSubframe(target)) event.preventDefault();
      } else guard(event, target);
    });
    content.on('did-start-loading', () => { loading = true; error = null; message = null; emit(); });
    content.on('did-stop-loading', () => { loading = false; updateLocation(); });
    content.on('did-navigate', updateLocation);
    content.on('did-navigate-in-page', updateLocation);
    content.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame === false || code === -3) return;
      loading = false; error = 'load_failed'; message = 'Triage could not load. Try again.'; emit();
    });
    content.on('render-process-gone', () => { loading = false; error = 'view_crashed'; message = 'Triage closed unexpectedly. Reload to try again.'; emit(); });
    downloadSession = content.session;
    downloadSession.on('will-download', onDownload);
    content.loadURL(`${TRIAGE_ORIGIN}/orbit`).catch(() => {});
  };
  function onDownload(event, item, originContents) {
    const fromMain = originContents === wc() && isTriageUrl(item.getURL());
    const fromAttachment = privatePopupContents.has(originContents) && isTriageAttachmentUrl(item.getURL());
    if (!fromMain && !fromAttachment) { event.preventDefault(); return; }
    // Without a save path Electron displays its native Save dialog. Never
    // assign a path or redirect the private authenticated URL to a browser.
    item.setSaveDialogOptions({ defaultPath: item.getFilename() });
  }
  const clearNavigationError = () => { error = null; message = null; emit(); };
  const suspendParent = () => { parentSuspended = true; attach(); };
  const resumeParent = () => { parentSuspended = false; attach(); };
  window.on('hide', suspendParent);
  window.on('minimize', suspendParent);
  window.on('show', resumeParent);
  window.on('restore', resumeParent);
  return {
    getState: state,
    show(rect) {
      if (!rect || typeof rect !== 'object' || !alive()) return state();
      bounds = rect; visible = true; ensure(); attach(); emit(); return state();
    },
    hide() { visible = false; attach(); emit(); return state(); },
    setOverlay(open) { blocked = Boolean(open); attach(); },
    updateBounds: setBounds,
    navigate(request) {
      const content = wc();
      if (!content || !request || typeof request !== 'object') return state();
      switch (request.action) {
        case 'inbox': clearNavigationError(); content.loadURL(TRIAGE_ORIGIN).catch(() => {}); break;
        case 'back': if (content.canGoBack()) { clearNavigationError(); content.goBack(); } break;
        case 'forward': if (content.canGoForward()) { clearNavigationError(); content.goForward(); } break;
        case 'reload': clearNavigationError(); content.reload(); break;
        case 'connect': clearNavigationError(); content.loadURL(`${TRIAGE_ORIGIN}/orbit`).catch(() => {}); break;
      }
      return state();
    },
    destroy() {
      visible = false;
      window.removeListener('hide', suspendParent);
      window.removeListener('minimize', suspendParent);
      window.removeListener('show', resumeParent);
      window.removeListener('restore', resumeParent);
      if (view && attached && alive()) { try { window.contentView.removeChildView(view); } catch { /* detached */ } }
      attached = false;
      if (downloadSession) downloadSession.removeListener('will-download', onDownload);
      for (const popup of popups) { if (!popup.isDestroyed()) popup.close(); }
      privatePopupContents.clear();
      wc()?.close(); view = null; downloadSession = null;
    },
  };
}
