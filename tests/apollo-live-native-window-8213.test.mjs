import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createApolloLiveWindowController } from '../electron/apollo-live-native-window.js';
import { createApolloLiveWindowBridge } from '../electron/apollo-live-window.js';

function fixture(initial = {}) {
  const config = { ...initial }, windows = [], calls = [], handlers = new Map();
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.pinned = options.alwaysOnTop; this.minimum = [options.minWidth, options.minHeight];
      this.webContents = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => this.destroyed === true,
        setWindowOpenHandler: handler => { this.popupHandler = handler; }, send: (...args) => { this.sent.push(args); } });
      this.sent = []; windows.push(this);
    }
    loadURL(url) { this.url = url; this.loads = (this.loads || 0) + 1; return Promise.resolve(); }
    reload() { this.webContents.emit('did-start-loading'); }
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    close() { const event = { preventDefault() { this.prevented = true; } }; this.emit('close', event); if (!event.prevented) this.destroy(); }
    hide() { this.hidden = true; }
    show() { this.hidden = false; }
    showInactive() { this.hidden = false; this.inactive = true; }
    focus() { this.focused = true; }
    isMinimized() { return this.minimized === true; }
    minimize() { this.minimized = true; }
    restore() { this.minimized = false; }
    isMaximized() { return false; }
    getBounds() { return { ...this.bounds }; }
    setBounds(value) { this.bounds = value; }
    getMinimumSize() { return this.minimum; }
    setMinimumSize(...value) { this.minimum = value; }
    isAlwaysOnTop() { return this.pinned; }
    setAlwaysOnTop(value) { this.pinned = value; }
  }
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  let origin = 'http://127.0.0.1:3000';
  const controller = createApolloLiveWindowController({ BrowserWindow: Window,
    screen: { getPrimaryDisplay: () => display, getDisplayMatching: () => display }, preload: '/own/preload.cjs',
    getOrigin: () => origin, getConfig: key => config[key], setConfig: (key, value) => { config[key] = value; } });
  const main = new Window({}), chat = new Window({});
  const snapshot = { session: { id: 'meeting1', status: 'waiting_for_transcript', assistant: { enabled: true } } };
  const bridge = createApolloLiveWindowBridge({ ipcMain: { handle: (key, handler) => handlers.set(key, handler) },
    getApolloWindow: controller.getWindow, ensureApolloWindow: controller.ensure,
    getMainWindow: () => main, getChatWindow: () => chat,
    isRendererReady: controller.isReady, markRendererReady: controller.markReady, setPinned: controller.setPinned,
    updateTray() {}, callTool: async (tool, args) => { calls.push([tool, args]); return snapshot; } });
  const invoke = (name, payload, sender = controller.getWindow(), frame = sender.webContents.mainFrame) =>
    handlers.get('apollo-live:' + name)({ sender: sender.webContents, senderFrame: frame }, payload);
  return { controller, bridge, config, windows, main, chat, calls, invoke, snapshot, setOrigin: value => { origin = value; } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('#8213 Live creates a separate top-level singleton with its own taskbar and protected preload', async () => {
  const f = fixture();
  assert.equal(f.controller.getWindow(), null);
  assert.equal(f.invoke('open', { sessionId: 'meeting1', focus: false }, f.main).ok, true);
  const window = f.controller.getWindow();
  assert.notEqual(window, f.main); assert.notEqual(window, f.chat);
  assert.equal(window.options.parent, undefined); assert.equal(window.options.skipTaskbar, false);
  assert.deepEqual(window.options.webPreferences, { preload: '/own/preload.cjs', contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false });
  assert.equal(window.url, 'http://127.0.0.1:3000/apollo-live.html');
  assert.equal(window.focused, undefined); assert.equal(window.sent.length, 0);
  f.invoke('ready'); await tick();
  assert.deepEqual(window.sent, [['apollo-live:open', { sessionId: 'meeting1' }]]);
  f.main.minimize(); f.chat.close();
  assert.equal(window.hidden, false); assert.equal(window.isMinimized(), false);
  f.invoke('open', { sessionId: 'meeting1', focus: true }, f.main);
  assert.equal(f.controller.getWindow(), window); assert.equal(window.focused, true);
});

test('#8213 close hides without leaving, minimize is independent, reload restores session', async () => {
  const f = fixture(); f.bridge.open({ sessionId: 'meeting1', focus: true });
  const window = f.controller.getWindow(); f.invoke('ready'); await tick();
  f.invoke('minimize'); assert.equal(window.isMinimized(), true); assert.equal(f.main.isMinimized(), false);
  f.bridge.open({ sessionId: 'meeting1', focus: true }); assert.equal(window.isMinimized(), false);
  f.invoke('close'); assert.equal(window.hidden, true); assert.equal(window.isDestroyed(), false);
  assert.ok(f.calls.every(([tool]) => tool === 'apollo_live_status'));
  window.reload(); assert.equal(f.controller.isReady(), false);
  window.sent = []; f.invoke('ready'); await tick();
  assert.deepEqual(window.sent, [['apollo-live:open', { sessionId: 'meeting1' }]]);
  assert.equal(window.hidden, true);
  f.controller.destroy(); assert.equal(window.isDestroyed(), true);
  f.bridge.open({ sessionId: 'meeting1', focus: true });
  assert.notEqual(f.controller.getWindow(), window); assert.equal(f.controller.isReady(), false);
});

test('#8213 dedicated controls reject main, Chat, subframes and invalid pin values', async () => {
  const f = fixture(); f.bridge.open({ sessionId: 'meeting1', focus: true });
  for (const name of ['ready', 'minimize', 'close', 'get-state', 'set-pinned']) {
    assert.equal((await f.invoke(name, true, f.main)).ok, false);
    assert.equal((await f.invoke(name, true, f.chat)).ok, false);
    assert.equal((await f.invoke(name, true, f.controller.getWindow(), {})).ok, false);
  }
  assert.equal(f.invoke('set-pinned', 'yes').ok, false);
  assert.deepEqual(f.invoke('set-pinned', true), { pinned: true });
  assert.equal(f.config['apolloLive.pinned'], true);
  assert.equal(f.invoke('open', { sessionId: 'meeting1', focus: true }, f.chat).ok, true);
});

test('#8213 remembers only Live geometry and clamps disconnected-screen bounds', () => {
  const f = fixture({ 'apolloLive.windowBounds': { x: 4000, y: -1000, width: 5000, height: 50 }, 'apolloLive.pinned': true });
  const window = f.controller.ensure();
  assert.deepEqual(window.bounds, { x: 0, y: 0, width: 1920, height: 460 });
  assert.equal(window.isAlwaysOnTop(), true);
  window.setBounds({ x: 150, y: 120, width: 420, height: 700 }); window.emit('move');
  assert.deepEqual(f.config['apolloLive.windowBounds'], window.bounds);
  assert.equal(f.config['apollo.windowBounds'], undefined);
  f.controller.destroy(); assert.deepEqual(f.controller.ensure().bounds, { x: 150, y: 120, width: 420, height: 700 });
});

test('#8213 blocks navigation, popups, webviews and nonlocal server origins', () => {
  const f = fixture(); const window = f.controller.ensure();
  for (const name of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
    const event = { preventDefault() { this.prevented = true; } };
    window.webContents.emit(name, event, 'https://example.com/'); assert.equal(event.prevented, true);
  }
  assert.deepEqual(window.popupHandler({ url: 'https://example.com' }), { action: 'deny' });
  f.controller.destroy(); f.setOrigin('https://example.com');
  assert.match(f.bridge.open({ sessionId: 'meeting1' }).error, /local Orbit/);
});

test('#8213 reopening retries a failed page load using the same independent window', () => {
  const f = fixture(); const window = f.controller.ensure();
  assert.equal(window.loads, 1);
  window.webContents.emit('did-fail-load', {}, -102, 'Connection refused', window.url, true);
  assert.equal(f.controller.isReady(), false);
  f.bridge.open({ sessionId: 'meeting1', focus: true });
  assert.equal(f.controller.getWindow(), window); assert.equal(window.loads, 2);
  f.invoke('ready'); assert.equal(f.controller.isReady(), true);
  f.controller.ensure(); assert.equal(window.loads, 2);
});

test('#8213 dedicated preload exposes only companion controls and strips Electron event objects', async () => {
  const ipcRenderer = new EventEmitter(), calls = []; let exposed;
  ipcRenderer.invoke = async (...args) => { calls.push(args); };
  vm.runInNewContext(readFileSync(new URL('../electron/apollo-live-preload.cjs', import.meta.url), 'utf8'), {
    require: name => { assert.equal(name, 'electron'); return { ipcRenderer, contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, 'orbit'); exposed = value; } } }; },
  });
  assert.deepEqual(Object.keys(exposed), ['apolloLive']);
  assert.deepEqual(Object.keys(exposed.apolloLive).sort(), ['close', 'getState', 'minimize', 'onOpen', 'openReview', 'ready', 'setPinned', 'updateMeetingState'].sort());
  let seen; const off = exposed.apolloLive.onOpen(payload => { seen = payload; });
  ipcRenderer.emit('apollo-live:open', { secretEvent: true }, { sessionId: 'meeting1' });
  assert.deepEqual(seen, { sessionId: 'meeting1' }); off(); assert.equal(ipcRenderer.listenerCount('apollo-live:open'), 0);
  await exposed.apolloLive.ready(); await exposed.apolloLive.minimize(); await exposed.apolloLive.close();
  assert.deepEqual(calls, [['apollo-live:ready'], ['apollo-live:minimize'], ['apollo-live:close']]);
});

test('#8213 native config flush persists Live bounds and pin without overwriting unrelated fresh settings', () => {
  const source = readFileSync(new URL('../electron/apollo-window.js', import.meta.url), 'utf8');
  const start = source.indexOf('function _mergeAndFlush()');
  const end = source.indexOf('\nfunction _sendApolloHidden', start);
  const bounds = { x: 1, y: 2, width: 420, height: 700 };
  const disk = { apollo: { windowBounds: { width: 800 } }, apolloLive: { unrelated: 'new' }, other: 'fresh' };
  let saved;
  vm.runInNewContext(source.slice(start, end) + '\n_mergeAndFlush();', {
    _configCache: { apolloLive: { windowBounds: bounds, pinned: true, unrelated: 'stale' } },
    _loadConfigSafe: () => disk, _saveConfigSafe: value => { saved = value; },
  });
  assert.deepEqual(saved.apolloLive, { unrelated: 'new', windowBounds: bounds, pinned: true });
  assert.deepEqual(saved.apollo.windowBounds, { width: 800 }); assert.equal(saved.other, 'fresh');
});
