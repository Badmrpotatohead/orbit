// #8152/#8213: Native controls for the dedicated companion, never a meeting owner.
const id = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const liveWindow = window => window && !window.isDestroyed() && window.webContents && !window.webContents.isDestroyed();
export function isApolloLiveSender(event, window) {
  return !!(liveWindow(window) && event?.sender === window.webContents
    && event.senderFrame && event.senderFrame === window.webContents.mainFrame);
}

export function createApolloLiveWindowBridge({ ipcMain, getApolloWindow, getMainWindow, ensureApolloWindow,
  isRendererReady, updateTray, callTool, getChatWindow = () => null, markRendererReady = () => {}, setPinned }) {
  let pending = null;
  let lastRequest = null;
  let meeting = null;
  let stopping = false;
  let stateRevision = 0;
  const normalMinimum = new WeakMap();
  const onlyApollo = event => isApolloLiveSender(event, getApolloWindow());
  const refusal = () => ({ ok: false, error: 'Apollo Live window request denied.' });
  const getState = () => ({ pinned: !!getApolloWindow()?.isAlwaysOnTop?.() });
  function setMode(mode) {
    const window = getApolloWindow();
    if (!liveWindow(window) || !['live', 'chat'].includes(mode)) return refusal();
    if (!normalMinimum.has(window)) normalMinimum.set(window, window.getMinimumSize());
    const bounds = window.getBounds();
    window.setMinimumSize(...(mode === 'live' ? [340, 460] : normalMinimum.get(window)));
    // Changing constraints must not shrink or replace the user's position/size.
    const [width, height] = window.getMinimumSize();
    window.setBounds({ ...bounds, width: Math.max(bounds.width, width), height: Math.max(bounds.height, height) });
    return { ok: true };
  }
  async function deliverPending() {
    const window = getApolloWindow();
    if (!pending || !liveWindow(window) || !isRendererReady()) return;
    const request = pending;
    try {
      const snapshot = await callTool('apollo_live_status', {});
      if (pending !== request || getApolloWindow() !== window || !liveWindow(window) || !isRendererReady()) return;
      const session = snapshot?.session;
      pending = null;
      if (session?.id !== request.sessionId || !session.assistant
        || (!request.manual && (session.assistant.enabled !== true || ['stopped', 'ended'].includes(session.status)))) return;
      window.webContents.send('apollo-live:open', { sessionId: request.sessionId });
    } catch { /* A failed status check must never auto-select a stale meeting. */ }
  }
  function open(payload = {}) {
    if (!payload || typeof payload !== 'object' || !id(payload.sessionId)) return refusal();
    try { ensureApolloWindow(); } catch (error) { return { ok: false, error: String(error.message || error) }; }
    const window = getApolloWindow();
    if (!liveWindow(window)) return refusal();
    pending = { sessionId: payload.sessionId, manual: payload.focus === true };
    lastRequest = pending;
    setMode('live');
    if (payload.focus === true) {
      if (window.isMinimized?.()) window.restore();
      window.show(); window.focus();
    }
    else window.showInactive();
    deliverPending();
    return { ok: true };
  }
  function refreshTray() {
    const sessionId = meeting?.sessionId;
    updateTray(meeting, {
      open: () => sessionId === meeting?.sessionId && open({ sessionId, focus: true }),
      stop: () => stop(sessionId).catch(() => {}),
    });
  }
  async function stop(expectedSessionId = meeting?.sessionId) {
    if (!meeting || stopping || !meeting.assistantEnabled || expectedSessionId !== meeting.sessionId) return refusal();
    const sessionId = meeting.sessionId;
    stopping = true;
    ++stateRevision; // Drop status reads started before this explicit Stop.
    try {
      const snapshot = await callTool('apollo_live_status', {});
      const session = snapshot?.session;
      if (session?.id !== sessionId || !session.assistant || ['stopped', 'ended'].includes(session.status)) return refusal();
      const result = await callTool('apollo_live_leave', { sessionId });
      // Never infer success from HTTP acknowledgement; use only service state.
      if (meeting?.sessionId === sessionId && result?.session?.id === sessionId) {
        ++stateRevision;
        meeting = { sessionId, status: result.session.status, assistantEnabled: !!result.session.assistant };
        refreshTray();
      }
      return { ok: true };
    } catch (error) {
      if (meeting?.sessionId === sessionId) { ++stateRevision; meeting = { ...meeting, status: 'stop_unconfirmed' }; refreshTray(); }
      return { ok: false, error: String(error?.message || error) };
    } finally { stopping = false; }
  }
  ipcMain.handle('apollo-live:open', (event, payload) =>
    onlyApollo(event) || isApolloLiveSender(event, getMainWindow()) || isApolloLiveSender(event, getChatWindow()) ? open(payload) : refusal());
  ipcMain.handle('apollo-live:ready', event => {
    if (!onlyApollo(event)) return refusal();
    markRendererReady();
    // Reloading restores the selected meeting without revealing a hidden window.
    if (!pending) pending = lastRequest;
    deliverPending();
    return { ok: true };
  });
  ipcMain.handle('apollo-live:minimize', event => {
    if (!onlyApollo(event)) return refusal();
    getApolloWindow().minimize();
    return { ok: true };
  });
  ipcMain.handle('apollo-live:close', event => {
    if (!onlyApollo(event)) return refusal();
    getApolloWindow().close();
    return { ok: true };
  });
  ipcMain.handle('apollo-live:get-state', event => onlyApollo(event) ? getState() : refusal());
  ipcMain.handle('apollo-live:set-pinned', (event, pinned) => {
    if (!onlyApollo(event) || typeof pinned !== 'boolean') return refusal();
    if (setPinned) setPinned(pinned); else getApolloWindow().setAlwaysOnTop(pinned);
    return getState();
  });
  ipcMain.handle('apollo-live:set-mode', (event, mode) => onlyApollo(event) ? setMode(mode) : refusal());
  ipcMain.handle('apollo-live:open-review', (event, payload = {}) => {
    const dashboard = getMainWindow();
    if (!onlyApollo(event) || !payload || typeof payload !== 'object' || !id(payload.sessionId) || !id(payload.draftId) || !liveWindow(dashboard)) return refusal();
    dashboard.webContents.send('apollo-live:review', { sessionId: payload.sessionId, draftId: payload.draftId });
    if (dashboard.isMinimized?.()) dashboard.restore();
    dashboard.show(); dashboard.focus();
    return { ok: true };
  });
  ipcMain.handle('apollo-live:update-meeting-state', async (event, payload = {}) => {
    if (!onlyApollo(event) || !payload || typeof payload !== 'object' || !id(payload.sessionId) || typeof payload.status !== 'string'
      || !/^[a-z_]{1,64}$/.test(payload.status) || typeof payload.assistantEnabled !== 'boolean') return refusal();
    const revision = ++stateRevision;
    try {
      // Renderer reports can be stale (or claim a false terminal status). Only
      // the meeting service owns lifecycle truth; an assistant object remains
      // present after its generation has stopped while bot removal is pending.
      const snapshot = await callTool('apollo_live_status', {});
      if (revision !== stateRevision) return { ok: true };
      const session = snapshot?.session;
      if (session && session.id !== payload.sessionId) return refusal();
      meeting = session ? { sessionId: session.id, status: session.status, assistantEnabled: !!session.assistant } : null;
      if (!session) { pending = null; lastRequest = null; }
      refreshTray();
      return { ok: true };
    } catch (error) {
      // Keep the existing Stop recovery affordance when status lookup fails.
      return { ok: false, error: String(error?.message || error) };
    }
  });
  return { deliverPending, open, stop };
}

export function apolloLiveTrayItems(meeting, actions = {}) {
  if (!meeting?.assistantEnabled || !id(meeting.sessionId)) return [];
  const terminal = ['stopped', 'ended'].includes(meeting.status);
  const labels = { stopped: 'stopped', ended: 'ended', join_failed: 'join failed', stopping: 'leaving',
    stop_unconfirmed: 'leave not confirmed', leave_failed: 'leave failed', waiting_for_transcript: 'waiting for transcript',
    transcribing: 'listening', degraded: 'connection interrupted', recovery_required: 'recovery required', storage_failed: 'storage failed' };
  return [
    { label: `Apollo Live — ${labels[meeting.status] || 'status unavailable'}`, enabled: false },
    { label: 'Open Apollo Live', click: actions.open },
    { label: 'Stop Apollo Live', enabled: !terminal && meeting.status !== 'stopping', click: actions.stop },
    { type: 'separator' },
  ];
}
