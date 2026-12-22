import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createApolloLiveWindowBridge, apolloLiveTrayItems } from '../electron/apollo-live-window.js';

function fixture() {
  const handlers = new Map();
  const makeWindow = () => {
    const sent = [];
    const window = { sent, minimum: [360, 300], bounds: { x: 17, y: 21, width: 900, height: 680 },
      shown: 0, inactive: 0, focused: 0, pinned: false, isDestroyed: () => false,
      show() { this.shown++; }, showInactive() { this.inactive++; }, focus() { this.focused++; },
      getMinimumSize() { return this.minimum; }, setMinimumSize(...value) { this.minimum = value; },
      getBounds() { return { ...this.bounds }; }, setBounds(value) { this.bounds = value; },
      isAlwaysOnTop() { return this.pinned; }, setAlwaysOnTop(value) { this.pinned = value; } };
    window.webContents = { mainFrame: {}, isDestroyed: () => false, send: (...args) => sent.push(args) };
    return window;
  };
  const apollo = makeWindow(), dashboard = makeWindow();
  const state = { ready: false, calls: [], tray: null, snapshot: { session: { id: 'session-1', status: 'transcribing', assistant: {} } } };
  const bridge = createApolloLiveWindowBridge({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    getApolloWindow: () => apollo, getMainWindow: () => dashboard, ensureApolloWindow: () => {},
    isRendererReady: () => state.ready, updateTray: (meeting, actions) => { state.tray = { meeting, actions }; },
    callTool: async (tool, args) => {
      state.calls.push({ tool, args });
      if (state.fail) throw new Error('provider disconnected');
      if (tool === 'apollo_live_status' && state.readStatus) return state.readStatus();
      return tool === 'apollo_live_status' ? state.snapshot : { session: { ...state.snapshot.session, status: 'stop_unconfirmed' } };
    },
  });
  const event = window => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  const invoke = (name, payload, sender = apollo) => handlers.get(`apollo-live:${name}`)(event(sender), payload);
  return { apollo, dashboard, state, bridge, invoke, handlers, event };
}

test('#8152 reveal waits for readiness and preserves Chat without focusing', async () => {
  const f = fixture();
  f.state.snapshot.session.assistant.enabled = true;
  const originalBounds = { ...f.apollo.bounds };
  assert.deepEqual(f.invoke('open', { sessionId: 'session-1', focus: false }, f.dashboard), { ok: true });
  assert.equal(f.apollo.sent.length, 0);
  assert.equal(f.apollo.inactive, 1); assert.equal(f.apollo.focused, 0);
  assert.deepEqual(f.apollo.bounds, originalBounds);
  f.state.ready = true; await f.bridge.deliverPending(); await f.bridge.deliverPending();
  assert.deepEqual(f.apollo.sent, [['apollo-live:open', { sessionId: 'session-1' }]]);
});

test('#8152 native controls reject other windows, subframes and invalid payloads', async () => {
  const f = fixture();
  for (const name of ['get-state', 'set-pinned', 'set-mode', 'open-review', 'update-meeting-state']) {
    assert.equal((await f.invoke(name, true, f.dashboard)).ok, false);
    assert.equal((await f.handlers.get(`apollo-live:${name}`)({ sender: f.apollo.webContents, senderFrame: {} }, true)).ok, false);
  }
  assert.equal(f.invoke('open', { sessionId: '../unsafe' }).ok, false);
  assert.equal(f.invoke('open', null).ok, false);
  assert.equal(f.invoke('open-review', null).ok, false);
  assert.equal((await f.invoke('update-meeting-state', null)).ok, false);
  assert.equal(f.invoke('set-pinned', 'yes').ok, false);
  assert.deepEqual(f.invoke('set-pinned', true), { pinned: true });
});

test('#8152 mode constraints restore normal minimum without replacing geometry', () => {
  const f = fixture(); const bounds = { ...f.apollo.bounds };
  f.invoke('set-mode', 'live'); assert.deepEqual(f.apollo.minimum, [340, 460]);
  f.invoke('set-mode', 'chat'); assert.deepEqual(f.apollo.minimum, [360, 300]);
  assert.deepEqual(f.apollo.bounds, bounds);
});

test('#8152 Review handoff carries IDs only to the existing dashboard', () => {
  const f = fixture();
  assert.deepEqual(f.invoke('open-review', { sessionId: 'session-1', draftId: 'draft-1', arbitrary: 'ignored' }), { ok: true });
  assert.deepEqual(f.dashboard.sent, [['apollo-live:review', { sessionId: 'session-1', draftId: 'draft-1' }]]);
  assert.equal(f.dashboard.focused, 1);
});

test('#8152 tray Stop rechecks exact session and sends guarded leave without inventing confirmation', async () => {
  const f = fixture();
  await f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'transcribing', assistantEnabled: true });
  f.state.calls = [];
  assert.equal(f.apollo.inactive, 0, 'status polling must not reveal window');
  f.state.snapshot.session.id = 'session-2';
  assert.equal((await f.bridge.stop()).ok, false);
  assert.deepEqual(f.state.calls.map(c => c.tool), ['apollo_live_status']);
  f.state.snapshot.session.id = 'session-1';
  await f.bridge.stop();
  assert.deepEqual(f.state.calls.at(-1), { tool: 'apollo_live_leave', args: { sessionId: 'session-1' } });
  assert.equal(f.state.tray.meeting.status, 'stop_unconfirmed');
  f.state.fail = true; assert.equal((await f.bridge.stop()).ok, false);
  assert.equal(f.state.tray.meeting.status, 'stop_unconfirmed');
});

test('#8152 tray states disclose uncertainty and do not invent unsupported provider state', () => {
  assert.deepEqual(apolloLiveTrayItems({ sessionId: 'session-1', assistantEnabled: false }), []);
  const items = status => apolloLiveTrayItems({ sessionId: 'session-1', assistantEnabled: true, status });
  assert.match(items('stop_unconfirmed')[0].label, /leave not confirmed/);
  assert.equal(items('stopped')[2].enabled, false);
  assert.equal(items('join_failed')[2].enabled, true);
  assert.match(items('unknown_provider')[0].label, /status unavailable/);
});

test('#8152 stopped assistant still exposes Stop for failed join and uncertain departure', async () => {
  const f = fixture();
  for (const status of ['join_failed', 'stop_unconfirmed', 'leave_failed', 'recovery_required']) {
    f.state.snapshot = { session: { id: 'session-1', status, assistant: { enabled: false } } };
    await f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'ended', assistantEnabled: false });
    assert.equal(f.state.tray.meeting.status, status);
    assert.equal(f.state.tray.meeting.assistantEnabled, true);
    assert.equal(apolloLiveTrayItems(f.state.tray.meeting)[2].enabled, true);
  }
  f.state.snapshot.session.status = 'join_failed';
  assert.equal((await f.bridge.stop()).ok, true);
  assert.equal(f.state.calls.at(-1).tool, 'apollo_live_leave');
});

test('#8152 service clear removes tray and pending reveal while failed status preserves recovery', async () => {
  const f = fixture();
  await f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'transcribing', assistantEnabled: true });
  f.state.fail = true;
  await f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'ended', assistantEnabled: false });
  assert.equal(f.state.tray.meeting.status, 'transcribing');
  f.state.fail = false;
  f.invoke('open', { sessionId: 'session-1', focus: false });
  f.state.snapshot = { session: null };
  await f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'unknown', assistantEnabled: false });
  assert.equal(f.state.tray.meeting, null);
  f.state.ready = true; await f.bridge.deliverPending();
  assert.equal(f.apollo.sent.length, 0);
});

test('#8152 automatic pending reveal rechecks removal, while manual ended history is allowed', async () => {
  const f = fixture();
  f.invoke('open', { sessionId: 'session-1', focus: false });
  f.state.snapshot = { session: null }; f.state.ready = true;
  await f.bridge.deliverPending(); assert.equal(f.apollo.sent.length, 0);
  f.state.ready = false;
  f.state.snapshot = { session: { id: 'session-1', status: 'ended', assistant: { enabled: false } } };
  f.invoke('open', { sessionId: 'session-1', focus: false }); f.state.ready = true;
  await f.bridge.deliverPending(); assert.equal(f.apollo.sent.length, 0);
  f.state.ready = false;
  f.invoke('open', { sessionId: 'session-1', focus: true }); f.state.ready = true;
  await f.bridge.deliverPending();
  assert.deepEqual(f.apollo.sent, [['apollo-live:open', { sessionId: 'session-1' }]]);
});

test('#8152 newer pending meeting invalidates an older readiness lookup', async () => {
  const f = fixture(); let resolveOld;
  f.invoke('open', { sessionId: 'session-1', focus: false }); f.state.ready = true;
  f.state.readStatus = () => new Promise(resolve => { resolveOld = resolve; });
  const old = f.bridge.deliverPending();
  f.state.readStatus = null; f.state.snapshot = { session: { id: 'session-2', status: 'transcribing', assistant: { enabled: true } } };
  f.invoke('open', { sessionId: 'session-2', focus: false });
  await f.bridge.deliverPending();
  resolveOld({ session: { id: 'session-1', status: 'transcribing', assistant: { enabled: true } } }); await old;
  assert.deepEqual(f.apollo.sent, [['apollo-live:open', { sessionId: 'session-2' }]]);
});

test('#8152 a late old status response cannot replace newer service truth', async () => {
  const f = fixture(); let resolveOld;
  f.state.readStatus = () => new Promise(resolve => { resolveOld = resolve; });
  const old = f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'ended', assistantEnabled: false });
  f.state.readStatus = null;
  f.state.snapshot = { session: { id: 'session-1', status: 'stop_unconfirmed', assistant: { enabled: false } } };
  await f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'stop_unconfirmed', assistantEnabled: false });
  resolveOld({ session: { id: 'session-1', status: 'ended', assistant: {} } }); await old;
  assert.equal(f.state.tray.meeting.status, 'stop_unconfirmed');
});

test('#8152 an old native menu cannot stop a replacement meeting', async () => {
  const f = fixture();
  await f.invoke('update-meeting-state', { sessionId: 'session-1', status: 'transcribing', assistantEnabled: true });
  const oldActions = f.state.tray.actions;
  f.state.snapshot.session.id = 'session-2';
  await f.invoke('update-meeting-state', { sessionId: 'session-2', status: 'transcribing', assistantEnabled: true });
  f.state.calls = [];
  assert.equal((await oldActions.stop()).ok, false);
  assert.equal(f.state.calls.length, 0);
  oldActions.open(); assert.equal(f.apollo.inactive + f.apollo.shown, 0);
});

test('#8152 preload Live bridge refuses remote workspaces and unsubscribes guarded events', async () => {
  const source = await readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  const ipcRenderer = new EventEmitter(); const calls = []; const exposed = {};
  ipcRenderer.sendSync = () => ({ enabled: false });
  ipcRenderer.invoke = async (...args) => { calls.push(args); return { ok: true }; };
  let selected = { nodeId: 'local' };
  vm.runInNewContext(source, {
    console,
    process: { argv: ['electron'], platform: 'win32' },
    localStorage: { getItem: key => key === 'orbit.selected-workspace.v1' ? JSON.stringify(selected) : 'local' },
    require: name => {
      if (name === 'electron') return { ipcRenderer, contextBridge: { exposeInMainWorld: (key, value) => { exposed[key] = value; } } };
      throw new Error('optional module unavailable');
    },
  });
  const seen = []; const unsubscribe = exposed.orbit.apolloLive.onOpen(payload => seen.push(payload.sessionId));
  ipcRenderer.emit('apollo-live:open', {}, { sessionId: 'session-1' });
  await exposed.orbit.apolloLive.open({ sessionId: 'session-1', focus: false });
  assert.equal(calls.length, 1);
  selected = { nodeId: 'remote' };
  await assert.rejects(exposed.orbit.apolloLive.setPinned(true), error => error.code === 'workspace_selection_changed');
  ipcRenderer.emit('apollo-live:open', {}, { sessionId: 'session-2' });
  assert.deepEqual(seen, ['session-1']);
  unsubscribe(); selected = { nodeId: 'local' };
  ipcRenderer.emit('apollo-live:open', {}, { sessionId: 'session-3' });
  assert.deepEqual(seen, ['session-1']);
  assert.equal(ipcRenderer.listenerCount('apollo-live:open'), 0);
});
