import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName;
    this.style = {};
    this.children = [];
    this.parentNode = null;
    this.className = '';
    this.textContent = '';
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
}

test('PTY websocket open makes raw terminal visible while an idle snapshot is pending', () => {
  class FakeWebSocket {
    static instances = [];

    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }

    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
  }

  const context = {
    WebSocket: FakeWebSocket,
    document: { createElement: tag => new FakeElement(tag) },
    console: { log() {}, warn() {} },
    buildAgentTerminalWsUrl: sessionId => `ws://test/agent/terminal?session=${sessionId}`,
    _pdCliTeardownPtyWs() {},
    _pdCliSchedulePtyResize() {},
    fitTerminalWithPinning(term, fitAddon) { fitAddon.fit(); term.wasFit = true; },
    _pdCliWriteRawTerminal() {},
    _pdCliReconcileCompletion: async () => {},
    _pdCliProbeSessionState: async () => ({ ended: false }),
    _pdCliApplyEndedProcess() {},
    _pdCliTryReplaySessionLog() {},
    connectPdCliStream() {},
    _pdCliRefreshMessageStatus: async () => {},
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    requestAnimationFrame: () => 0,
    _pdCliEntryVisible: () => true,
    _pdCliPinnedTuiCols: () => 0,
    _pdCliSyncPinnedGeometryPresentation() {},
    _cliSessionTabs: new Map(),
  };
  context._cliSyncPrettyVisibility = (entry) => {
    entry.container.style.display = entry._prettyMode ? 'none' : '';
    entry._prettyContainer.style.display = entry._prettyMode ? '' : 'none';
  };
  vm.createContext(context);
  vm.runInContext([
    sourceBetween('function _pdCliSetPtyRestoreStatus', 'function _pdCliWriteRawTerminal'),
    sourceBetween('function _pdCliAllowPanelFit', '// CodeWhale (DeepSeek) and Antigravity'),
    sourceBetween('function _pdCliFitAndResizeWhenReady', '// Tear down a PTY attach WS'),
    sourceBetween('function _pdCliCloseLogStream', 'function _pdCliOpenLogStream'),
    sourceBetween('function _pdCliConnectPtyWs', 'function _pdCliRecoverActiveEntries'),
  ].join('\n'), context);

  const container = new FakeElement();
  container.style.display = 'none';
  container.style.position = '';
  container.offsetWidth = 960;
  container.offsetHeight = 480;
  const prettyContainer = new FakeElement();
  prettyContainer.style.display = '';
  const term = {
    cols: 120,
    rows: 40,
    disposed: false,
    onData() { return { dispose() {} }; },
    dispose() { this.disposed = true; },
  };
  const fitAddon = {
    fit() { term.cols = 132; term.rows = 41; },
    proposeDimensions() { return { cols: 132, rows: 41 }; },
  };
  const entry = {
    _disposed: false,
    _currentSessionId: 'orbit--q5156',
    _prettyMode: true,
    _ptyRawMode: false,
    _prettyContainer: prettyContainer,
    container,
    term,
    fitAddon,
    _termOpened: true,
    _watchdog: null,
    _es: null,
    _slug: 'orbit',
  };

  context._pdCliConnectPtyWs('win-1', 'orbit', entry);
  const ws = FakeWebSocket.instances[0];
  assert.ok(ws);
  ws.onopen();

  assert.equal(entry._ptyRawMode, true);
  assert.equal(entry._prettyMode, false);
  assert.equal(container.style.display, '');
  assert.equal(prettyContainer.style.display, 'none');
  assert.equal(term.disposed, false);
  assert.match(entry._ptyRestoreStatus?.textContent || '', /Connected to the live terminal.*restoring the current screen/);
  assert.deepEqual(ws.sent[0], { type: 'resize', data: { cols: 132, rows: 41 } });
  assert.notDeepEqual(ws.sent[0], { type: 'resize', data: { cols: 80, rows: 24 } });
});

test('PTY websocket open sends no initial resize when its terminal cannot be measured', () => {
  class FakeWebSocket {
    static instances = [];
    constructor() { this.readyState = 1; this.sent = []; FakeWebSocket.instances.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  }
  const context = {
    WebSocket: FakeWebSocket, document: { createElement: tag => new FakeElement(tag) }, console: { log() {}, warn() {} },
    buildAgentTerminalWsUrl: () => 'ws://test', _pdCliTeardownPtyWs() {}, _pdCliSchedulePtyResize() {},
    _pdCliWriteRawTerminal() {}, _pdCliReconcileCompletion: async () => {}, _pdCliProbeSessionState: async () => ({ ended: false }),
    _pdCliApplyEndedProcess() {}, _pdCliTryReplaySessionLog() {}, connectPdCliStream() {}, setTimeout, clearTimeout,
    _pdCliRefreshMessageStatus: async () => {},
    fitTerminalWithPinning() { throw new Error('must not fit an unopened terminal'); },
    requestAnimationFrame: () => 0,
    _pdCliEntryVisible: () => true,
    _pdCliPinnedTuiCols: () => 0,
    _pdCliSyncPinnedGeometryPresentation() {},
    _cliSessionTabs: new Map(),
  };
  context._cliSyncPrettyVisibility = () => {};
  vm.createContext(context);
  vm.runInContext([
    sourceBetween('function _pdCliSetPtyRestoreStatus', 'function _pdCliWriteRawTerminal'),
    sourceBetween('function _pdCliAllowPanelFit', '// CodeWhale (DeepSeek) and Antigravity'),
    sourceBetween('function _pdCliFitAndResizeWhenReady', '// Tear down a PTY attach WS'),
    sourceBetween('function _pdCliCloseLogStream', 'function _pdCliOpenLogStream'),
    sourceBetween('function _pdCliConnectPtyWs', 'function _pdCliRecoverActiveEntries'),
  ].join('\n'), context);
  const entry = {
    _disposed: false, _currentSessionId: 'orbit--q5160', _prettyMode: true, _ptyRawMode: false,
    _prettyContainer: new FakeElement(), container: new FakeElement(), term: { cols: 80, rows: 24, onData() { return { dispose() {} }; } },
    fitAddon: { proposeDimensions: () => null }, _termOpened: false, _watchdog: null, _es: null, _slug: 'orbit',
  };
  context._pdCliConnectPtyWs('win-1', 'orbit', entry);
  FakeWebSocket.instances[0].onopen();
  assert.deepEqual(FakeWebSocket.instances[0].sent, []);
});

test('the restoring status clears only after xterm confirms the first paint', () => {
  const writeSource = sourceBetween('function _pdCliWriteRawTerminal', 'function _pdCliSchedulePtyResize');
  assert.match(writeSource, /if \(!awaitingFirstPaint\) _pdCliSetPtyRestoreStatus\(entry, ''\);/);
  assert.match(writeSource, /onComplete: awaitingFirstPaint \? \(\) => _pdCliConfirmPtyFirstPaint\(entry\) : null/);
});

test('live PTY resizes use the attach websocket and reserve HTTP for fallback viewers', () => {
  const resizeSource = sourceBetween('function _pdCliSchedulePtyResize', '// A terminal opened while its container was 0x0');
  const wsSend = resizeSource.indexOf("ptyWs.send(JSON.stringify({ type: 'resize'");
  const branchReturn = resizeSource.indexOf('return;', wsSend);
  const httpPost = resizeSource.indexOf('fetch(`/agent/sessions/', branchReturn);
  assert.ok(wsSend > 0);
  assert.ok(branchReturn > wsSend);
  assert.ok(httpPost > branchReturn);
  assert.match(resizeSource, /if \(ptyWs && ptyWs\.readyState === 1\)/);
  assert.match(resizeSource, /if \(entry\._ptyNeedsInitialResize\) entry\._lastResizeKey = '';/);
  assert.doesNotMatch(resizeSource, /entry\.term\.cols/,
    'an unmeasured fit must never fall back to xterm construction columns');
  assert.doesNotMatch(resizeSource, /entry\.term\.rows/,
    'an unmeasured fit must never fall back to xterm construction rows');
  assert.match(resizeSource, /requestAnimationFrame\(\(\) => _pdCliFitAndResizeWhenReady\(entry\)\)/,
    'an unmeasured fit must retry through the ready gate');
});
