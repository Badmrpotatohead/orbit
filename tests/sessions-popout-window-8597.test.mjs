import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { displayConfigurationKey } from '../electron/boards-window-layout.js';
import {
  SESSIONS_POPOUT_MIN,
  clampSessionsPopoutBounds,
  createSessionsPopoutController,
  restoreSessionsPopoutState,
  sessionsPopoutUrl,
} from '../electron/sessions-popout-window.js';

const displays = [
  { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 } },
  { id: 2, workArea: { x: 1920, y: 0, width: 2560, height: 1440 }, size: { width: 2560, height: 1440 } },
];

class FakeWindow {
  static created = [];
  constructor(options) {
    this.options = options;
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.handlers = {};
    this.sent = [];
    this.loaded = null;
    this.destroyed = false;
    this.calls = [];
    this.webContents = {
      isDestroyed: () => false,
      setWindowOpenHandler() {},
      send: (channel, payload) => this.sent.push([channel, payload]),
    };
    FakeWindow.created.push(this);
  }
  on(name, handler) { this.handlers[name] = handler; }
  setMenuBarVisibility() {}
  loadURL(url) { this.loaded = url; return Promise.resolve(); }
  isDestroyed() { return this.destroyed; }
  getBounds() { return this.bounds; }
  isMinimized() { return false; }
  show() { this.calls.push('show'); }
  focus() { this.calls.push('focus'); }
  restore() { this.calls.push('restore'); }
  close() { this.destroyed = true; this.handlers.closed?.(); }
}

function harness({ config = {}, quitting = false } = {}) {
  FakeWindow.created = [];
  const store = { settings: { ...config } };
  const mainSent = [];
  const main = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, payload) => mainSent.push([channel, payload]) } };
  const timers = [];
  const state = { quitting };
  const controller = createSessionsPopoutController({
    BrowserWindow: FakeWindow,
    screen: { getAllDisplays: () => displays },
    loadConfig: () => store,
    saveConfig: () => {},
    getMainWindow: () => main,
    getBaseUrl: () => 'http://127.0.0.1:3000/dashboard.html?_t=5#sessions/abc',
    preloadPath: 'preload.cjs',
    isQuitting: () => state.quitting,
    setTimeoutFn: (fn) => { timers.push(fn); return timers.length; },
    clearTimeoutFn: () => {},
  });
  return { controller, store, mainSent, timers, state };
}

test('the window is created with a 720x500 minimum and loads the Sessions-only boot', () => {
  const { controller } = harness();
  assert.deepEqual(SESSIONS_POPOUT_MIN, { width: 720, height: 500 });
  assert.deepEqual(controller.open({ sessionId: 'sess-1' }), { ok: true, created: true });
  const [window] = FakeWindow.created;
  assert.equal(window.options.minWidth, 720);
  assert.equal(window.options.minHeight, 500);
  assert.equal(window.options.resizable, true);
  assert.equal(window.loaded, 'http://127.0.0.1:3000/dashboard.html?sessionsPopout=1&session=sess-1');
});

test('saved bounds are restored for the matching display arrangement and clamped to the minimum', () => {
  const key = displayConfigurationKey(displays);
  const saved = { open: true, byDisplay: { [key]: { bounds: { x: 2000, y: 100, width: 900, height: 640 } } } };
  assert.deepEqual(restoreSessionsPopoutState(saved, displays), { open: true, bounds: { x: 2000, y: 100, width: 900, height: 640 } });
  const tiny = clampSessionsPopoutBounds({ x: 10, y: 10, width: 200, height: 100 }, displays);
  assert.equal(tiny.width, 720);
  assert.equal(tiny.height, 500);
  assert.deepEqual(clampSessionsPopoutBounds({ x: -9000, y: -9000, width: 5000, height: 5000 }, displays), { x: 0, y: 0, width: 1920, height: 1080 });
  // A different arrangement drops the bounds but keeps the open flag.
  const alone = restoreSessionsPopoutState(saved, [displays[0]]);
  assert.equal(alone.open, true);
  assert.equal(alone.bounds.width, 1100);

  const { controller } = harness({ config: { sessionsPopoutWindow: saved } });
  controller.open();
  const [window] = FakeWindow.created;
  assert.deepEqual({ x: window.options.x, y: window.options.y, width: window.options.width, height: window.options.height },
    { x: 2000, y: 100, width: 900, height: 640 });
});

test('moving and resizing save the bounds (debounced) and nothing else', () => {
  const { controller, store, timers } = harness();
  controller.open();
  const [window] = FakeWindow.created;
  window.bounds = { x: 300, y: 120, width: 1000, height: 700 };
  window.handlers.resize();
  window.handlers.move();
  assert.equal(timers.length, 2);
  timers.forEach(fn => fn());
  const key = displayConfigurationKey(displays);
  assert.deepEqual(store.settings.sessionsPopoutWindow.byDisplay[key].bounds, window.bounds);
  assert.equal(store.settings.sessionsPopoutWindow.open, true);
  // The window is only geometry: no other channel was used.
  assert.deepEqual(window.sent, []);
});

test('closing the window returns Sessions to the tab and remembers it is closed', () => {
  const { controller, store, mainSent } = harness();
  controller.open({ sessionId: 'sess-1' });
  assert.deepEqual(mainSent.at(-1), ['sessions-popout:state', { open: true, sessionId: 'sess-1' }]);
  assert.equal(controller.getState().open, true);
  controller.close();
  assert.deepEqual(mainSent.at(-1), ['sessions-popout:state', { open: false, sessionId: null }]);
  assert.equal(store.settings.sessionsPopoutWindow.open, false);
  assert.equal(controller.getState().open, false);
  assert.equal(controller.isOpen(), false);
});

test('quitting Orbit keeps the open flag so the window comes back, and does not bounce the tab', () => {
  const { controller, store, mainSent, state } = harness();
  controller.open();
  const before = mainSent.length;
  state.quitting = true;
  FakeWindow.created[0].close();
  assert.equal(store.settings.sessionsPopoutWindow.open, true);
  assert.equal(mainSent.length, before);
});

test('restore reopens an open window once and never creates a second one', () => {
  const { controller, mainSent } = harness({ config: { sessionsPopoutWindow: { open: true } } });
  assert.equal(controller.getState().open, true);
  assert.deepEqual(controller.restore(), { ok: true, restored: true });
  assert.equal(FakeWindow.created.length, 1);
  assert.deepEqual(mainSent.at(-1), ['sessions-popout:state', { open: true, sessionId: null }]);
  assert.deepEqual(controller.restore(), { ok: true, restored: false });
  controller.open({ sessionId: 'sess-2' });
  assert.equal(FakeWindow.created.length, 1);
  assert.deepEqual(FakeWindow.created[0].calls, ['show', 'focus']);
  assert.deepEqual(FakeWindow.created[0].sent.at(-1), ['sessions-popout:show-session', { sessionId: 'sess-2' }]);

  const closed = harness();
  assert.deepEqual(closed.controller.restore(), { ok: true, restored: false });
  assert.equal(FakeWindow.created.length, 0);
});

test('the URL builder strips the old query and hash and refuses an unsafe session id', () => {
  assert.equal(sessionsPopoutUrl('http://x/dashboard.html?_t=1#sessions/a'), 'http://x/dashboard.html?sessionsPopout=1');
  assert.equal(sessionsPopoutUrl('http://x/dashboard.html', 'a b&c'), 'http://x/dashboard.html?sessionsPopout=1');
});

test('the renderer, preload and main process are wired to the controller', async () => {
  const root = join(import.meta.dirname, '..');
  const [main, preload, workspace, dashboard] = await Promise.all([
    readFile(join(root, 'electron/main.js'), 'utf8'),
    readFile(join(root, 'electron/preload.cjs'), 'utf8'),
    readFile(join(root, 'src/modules/sessions-workspace.js'), 'utf8'),
    readFile(join(root, 'src/dashboard.html'), 'utf8'),
  ]);
  for (const channel of ['sessions-popout:open', 'sessions-popout:close', 'sessions-popout:get-state']) {
    assert.ok(main.includes(`'${channel}'`), `${channel} handled in main`);
    assert.ok(preload.includes(`'${channel}'`), `${channel} exposed in preload`);
  }
  assert.match(main, /_sessionsPopout\.restore\(\)/);
  assert.match(workspace, /Pop out/);
  assert.match(workspace, /_sessionsPopoutBridge\(\)\.open\(/);
  assert.match(workspace, /if \(!_sessionsIsPopoutWindow\(\)\) localStorage\.setItem\('orbit-top-mode', 'sessions'\)/);
  assert.match(dashboard, /initSessionsPopout\(\)/);
  // The controller only knows about windows: no terminal or PTY channel.
  const controller = await readFile(join(root, 'electron/sessions-popout-window.js'), 'utf8');
  assert.doesNotMatch(controller, /pty|terminal|stdin|\.write\(/i);
});
