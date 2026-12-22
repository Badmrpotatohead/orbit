import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return dashboard.slice(start, end);
}

function createHarness() {
  const timers = [];
  const sockets = [];
  const strip = { innerHTML: '' };
  const diag = { innerHTML: '' };
  const context = {
    console: { log() {}, warn() {}, error() {}, debug() {} },
    document: { getElementById(id) { return id === 'strip' ? strip : id === 'diag' ? diag : null; } },
    localStorage: { getItem: () => '{}', setItem() {} },
    Date,
    Object,
    Array,
    String,
    Number,
    JSON,
    Math,
    Set,
    Map,
    URLSearchParams,
    encodeURIComponent,
    performance: { now: () => 1000 },
    requestAnimationFrame(fn) { fn(); return 1; },
    setTimeout(fn, delay) {
      const timer = { fn, delay, cancelled: false };
      timers.push(timer);
      fn();
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cancelled = true; },
    WebSocket: class FakeWebSocket {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        sockets.push(this);
      }
      send(payload) { this.sent.push(JSON.parse(payload)); }
      close() { this.readyState = 3; }
    },
    buildAgentTerminalWsUrl: (sessionId) => `ws://test/${sessionId}`,
    safeFetch: async () => [],
    _cliSessionTabs: new Map(),
    _pdCliTerminals: new Map(),
    _pdCliEntryVisible: () => true,
    _pdCliSetRenderPaused() {},
    _pdCliEnsureLifecycleWatchdog() {},
    _pdCliTeardownPtyWs() {},
    _pdCliCancelTranscriptReplay() {},
    _pdCliSetPtyRestoreStatus() {},
    _pdCliRefreshMessageStatus: async () => {},
    _pdCliSchedulePtyPaintCheck() {},
    _pdCliConfirmPtyFirstPaint() {},
    _pdCliReportHarnessInputState() {},
    _pdCliReconcileCompletion: async () => {},
    _pdCliProbeSessionState: async () => ({ ended: false }),
    _pdCliApplyEndedProcess() {},
    _pdCliTryReplaySessionLog() { return false; },
    _pdCliTryTailKnownSessionLog() { return false; },
    _pdCliKnownSessionIsCompleted: () => false,
    _pdCliReviveFromAuthority(entry, lifecycle) {
      entry._authoritativeLifecycle = lifecycle;
      entry._sessionComplete = false;
      entry._sessionEnded = false;
    },
    _pdCliRememberLastSessionId() {},
    _pdCliHandleNoProcess() {},
    _pdCliHandleInventoryUnavailable() {},
    _pdCliMarkSessionTerminalState() {},
    _pdCliRenderDiagnostics() {},
    _cliRenderSubTabBar() {},
    _pdCliRenderMessageDock() {},
    _pdCliRefreshMessageStatus: async () => {},
    _pdCliWriteln() {},
    _prettyAppend() {},
    _cliSyncPrettyVisibility() {},
    _pdCliSanitizeTerminalRaw: (value) => String(value ?? ''),
    _pdCliRenderReplayNotice() {},
    _pdCliWrite(entry, data, options = {}) {
      entry._written = (entry._written || '') + data;
      options.onComplete?.();
    },
    fitTerminalWithPinning(term, _fitAddon, entry) {
      term.resize(110, 40);
      entry._fitCount = (entry._fitCount || 0) + 1;
    },
    _PD_CLI_REPLAY_SOFT_RESET: '',
    _PD_CLI_REPLAY_CLEAR: '',
    _PD_CLI_RENDER_INTERVAL_MS: 0,
    // #7618 — the narrow-pane floor the pinned-geometry helpers read.
    _PD_CLI_MIN_TUI_COLS: 80,
    scheduleAutoCloseCliTab() {},
    esc: (value) => String(value ?? ''),
    _projectDisplayName: (slug) => slug,
    fmtTok: (value) => String(value),
    fmtCost: (value) => String(value),
    sseUrl: (value) => value,
    startElapsedTimerTick() {},
    _elapsedColorClass: () => '',
  };

  vm.createContext(context);
  vm.runInContext([
    sourceBetween('function _pdCliResetFinishedScreenState', 'function _pdCliResetForSessionLogReplay'),
    sourceBetween('function _pdCliApplyFinishedScreen', 'function _pdCliSetPtyRestoreStatus'),
    sourceBetween('function _pdCliAllowPanelFit', '// Tear down a PTY attach WS'),
    sourceBetween('function _pdCliCloseLogStream', 'function _pdCliOpenLogStream'),
    sourceBetween('function _pdCliConnectPtyWs(winId, slug, entry)', 'function _pdCliRecoverActiveEntries'),
    sourceBetween('function connectPdCliStream(winId, slug, entry)', '// ── CLI Session Sub-Tab Bar'),
  ].join('\n'), context);

  function makeEntry() {
    const classes = new Set();
    const term = {
      cols: 80,
      rows: 24,
      resize(cols, rows) { this.cols = cols; this.rows = rows; },
      reset() {},
      refresh() {},
      onData() { return { dispose() {} }; },
    };
    return {
      _disposed: false,
      _slug: 'orbit',
      _cKey: 'win-orbit',
      _termOpened: true,
      _termDisposed: false,
      _ptyRawMode: true,
      _prettyMode: false,
      _currentSessionId: 'orbit--q-finished',
      _streamCompletedSessionId: null,
      _sessionComplete: true,
      _sessionEnded: true,
      _hadOutput: true,
      _activeProcessMeta: null,
      _ptyWs: null,
      _ptyWsSessionId: null,
      _es: null,
      _pollTimer: null,
      _ptyNeedsInitialResize: false,
      _lastResizeKey: '',
      _resizeTrailing: false,
      _lastResizeAttemptAt: 0,
      _finishedGeometryLocked: false,
      _finishedScreen: null,
      _pendingFinishedScreen: null,
      _prettyContainer: { innerHTML: '' },
      container: { classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
      } },
      term,
      fitAddon: { proposeDimensions: () => ({ cols: 110, rows: 40 }) },
    };
  }

  return { context, sockets, timers, makeEntry, strip, diag };
}

test('switching from a finished CLI screen to a live PTY unlocks panel fit and resize', async () => {
  const h = createHarness();
  const entry = h.makeEntry();
  const winId = 'win-orbit';
  h.context._pdCliTerminals.set(winId, entry);
  h.context._cliSessionTabs.set(winId, { sessions: [], activeSessionId: null });

  h.context._pdCliApplyFinishedScreen(entry, {
    data: '\x1b[?1049h\x1b[2Jfinished',
    cols: 118,
    rows: 31,
  });
  assert.equal(entry._finishedGeometryLocked, true);
  assert.equal(entry.term.cols, 118);
  assert.equal(entry.term.rows, 31);
  assert.equal(entry.container.classList.contains('is-recorded-geometry'), true);

  h.context.safeFetch = async () => [{
    sessionId: 'orbit--q-live',
    slug: 'orbit',
    running: true,
    pid: 4242,
    runner: 'codex',
    _ptyMode: true,
    lifecycle: { terminal: false, state: 'live', sessionId: 'orbit--q-live' },
  }];

  h.context.connectPdCliStream(winId, 'orbit', entry);
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const ws = h.sockets[0];
  assert.ok(ws, 'live session should create an attach socket');
  ws.readyState = 1;
  ws.onopen();

  assert.equal(entry._currentSessionId, 'orbit--q-live');
  assert.equal(h.context._pdCliAllowPanelFit(entry), true);
  assert.equal(entry.container.classList.contains('is-recorded-geometry'), false);
  assert.deepEqual(ws.sent, [{ type: 'resize', data: { cols: 110, rows: 40 } }]);
});

test('finished-screen reset is shared by replay reset and fresh-session connect', () => {
  const helper = sourceBetween('function _pdCliResetFinishedScreenState', 'function _pdCliResetForSessionLogReplay');
  const replayReset = sourceBetween('function _pdCliResetForSessionLogReplay', 'function _pdCliShowLogReplayLoading');
  const connect = sourceBetween('function connectPdCliStream(winId, slug, entry)', '// ── CLI Session Sub-Tab Bar');

  assert.match(helper, /entry\._finishedGeometryLocked = false/);
  assert.match(helper, /entry\._finishedScreen = null/);
  assert.match(helper, /entry\._pendingFinishedScreen = null/);
  assert.match(helper, /is-recorded-geometry/);
  assert.match(replayReset, /_pdCliResetFinishedScreenState\(entry\)/);
  assert.match(connect, /_pdCliResetFinishedScreenState\(entry\)/);
  assert.equal((dashboard.match(/entry\._finishedGeometryLocked = false/g) || []).length, 1);
});
