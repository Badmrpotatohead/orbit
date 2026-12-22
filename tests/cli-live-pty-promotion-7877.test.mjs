import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { createPromptLogWriter } from '../src/prompt-log.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const agentRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

function createHarness() {
  const order = [];
  const sockets = [];
  const context = {
    console: { log() {}, warn() {}, error() {}, debug() {} },
    Date, Object, Array, String, Number, Boolean, Math, Set, Map, JSON, URLSearchParams, encodeURIComponent,
    clearTimeout() {},
    setTimeout() { return {}; },
    requestAnimationFrame(fn) { fn(); return 1; },
    WebSocket: class FakeWebSocket {
      static OPEN = 1;
      constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); order.push('ws-construct'); }
      send(raw) { this.sent.push(JSON.parse(raw)); }
      close() { this.readyState = 3; }
    },
    buildAgentTerminalWsUrl: (sessionId) => `ws://test/${sessionId}`,
    _pdCliTerminals: new Map(),
    _cliSessionTabs: new Map(),
    _pdCliEnsureLifecycleWatchdog() {},
    _pdCliEntryVisible: () => true,
    _pdCliRenderDiagnostics() {},
    _cliRenderSubTabBar() {},
    _pdCliTeardownPtyWs() {},
    _pdCliCancelTranscriptReplay() {},
    _pdCliFailPendingWrites() {},
    _pdCliSetPtyRestoreStatus() {},
    _pdCliRefreshMessageStatus: async () => {},
    _pdCliFitAndResizeWhenReady(_entry, sendResize) { sendResize(132, 40); },
    _pdCliSchedulePtyResize() {},
    _pdCliSchedulePtyPaintCheck() {},
    _pdCliReportHarnessInputState() {},
    _pdCliReplayRetainedRaw() {},
    _pdCliWriteRawTerminal() {},
    _pdCliReconcileCompletion: async () => {},
    _pdCliProbeSessionState: async () => ({ ended: false }),
    _pdCliApplyEndedProcess() {},
    _pdCliTryReplaySessionLog: () => false,
    _cliSyncPrettyVisibility() {},
    OrbitRendererLifecycleRegistry: { release() { order.push('sse-release'); } },
  };
  vm.createContext(context);
  vm.runInContext([
    sourceBetween('function _pdCliReviveFromAuthority', 'async function _pdCliValidateTerminalTransition'),
    sourceBetween('function _pdCliResetFinishedScreenState', 'function _pdCliResetForSessionLogReplay'),
    sourceBetween('function _pdCliResetForSessionLogReplay', 'function _pdCliShowLogReplayLoading'),
    sourceBetween('function _pdCliCloseLogStream', 'function _pdCliOpenLogStream'),
    sourceBetween('function _pdCliConnectPtyWs(winId, slug, entry)', 'function _pdCliRecoverActiveEntries'),
  ].join('\n'), context);

  const classes = new Set();
  const entry = {
    _disposed: false,
    _slug: 'orbit',
    _currentSessionId: 'orbit--q7877',
    _activeProcessMeta: { sessionId: 'orbit--q7877', _ptyMode: true, running: false },
    _authoritativeLifecycle: { sessionId: 'orbit--q7877', state: 'reconnecting', terminal: false },
    _es: {
      close() { order.push('sse-close'); },
      onmessage: null,
      onerror: null,
    },
    _lifecycleEventSourceToken: 'durable-sse-token',
    _ptyWs: null,
    _ptyWsSessionId: null,
    _prettyContainer: { innerHTML: 'Info Codex stream info' },
    _transcriptContainer: { textContent: '[stdout] startup debris' },
    _agentRenderEvents: [{ type: 'info' }],
    _rawBuffer: '[stdout] startup debris',
    _termOpened: true,
    _termDisposed: false,
    _ptyRawMode: false,
    _prettyMode: true,
    container: { classList: { remove(name) { classes.delete(name); } } },
    term: {
      options: {},
      reset() { order.push('term-reset'); },
      onData() { return { dispose() {} }; },
    },
  };
  context._pdCliTerminals.set('win-orbit', entry);
  context._cliSessionTabs.set('win-orbit', {
    activeSessionId: 'orbit--q7877',
    sessions: [{ sessionId: 'orbit--q7877', running: true }],
  });
  return { context, entry, order, sockets };
}

test('#7877 promotes a pre-live PTY from durable SSE to a single WebSocket owner', () => {
  const h = createHarness();
  h.context._pdCliReviveFromAuthority(h.entry, {
    sessionId: 'orbit--q7877', state: 'reconnecting', terminal: false,
  }, 'stream-lifecycle');
  assert.equal(h.sockets.length, 0, 'a reconnecting lifecycle keeps the provisional durable stream');

  h.context._pdCliReviveFromAuthority(h.entry, {
    sessionId: 'orbit--q7877', state: 'live', terminal: false,
  }, 'stream-lifecycle');

  assert.equal(h.order.indexOf('sse-close') < h.order.indexOf('ws-construct'), true,
    'the old EventSource must close before the PTY WebSocket is constructed');
  assert.equal(h.order.indexOf('sse-release') < h.order.indexOf('ws-construct'), true,
    'the durable EventSource registry lease must release before promotion');
  assert.ok(h.order.includes('term-reset'), 'the provisional annotated presentation must be cleared');
  assert.equal(h.entry._es, null);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.entry._ptyWs, h.sockets[0]);
  assert.equal(h.entry._rawBuffer, '', 'annotated fallback bytes cannot survive the handoff');
  assert.equal(h.entry._prettyContainer.innerHTML, '');
  assert.equal(h.entry._transcriptContainer.textContent, '');

  h.sockets[0].readyState = 1;
  h.sockets[0].onopen();
  for (let cycle = 0; cycle < 12; cycle += 1) {
    h.context._pdCliReviveFromAuthority(h.entry, {
      sessionId: 'orbit--q7877', state: cycle % 2 ? 'live' : 'degraded', terminal: false,
    }, 'stream-lifecycle');
    h.context._pdCliReviveFromAuthority(h.entry, {
      sessionId: 'orbit--q7877', state: 'live', terminal: false,
    }, 'stream-lifecycle');
  }
  assert.equal(h.sockets.length, 1, 'rapid lifecycle/visibility-style re-entry keeps one attach socket');
  assert.equal(Number(!!h.entry._es) + Number(h.entry._ptyWs?.readyState === 1), 1,
    'the pane has exactly one active paint transport after promotion');
  assert.deepEqual(h.sockets[0].sent, [{ type: 'resize', data: { cols: 132, rows: 40 } }]);
});

test('#7877 handles annotated PTY fallback before Codex parsing while retaining raw replay selection', async () => {
  const fallbackIndex = agentRoute.indexOf('if (isAnnotatedPtyFallback)');
  const codexIndex = agentRoute.indexOf('if (isCodex)');
  assert.ok(fallbackIndex >= 0 && fallbackIndex < codexIndex,
    'annotated PTY lines must bypass the Codex parser');
  const fallback = agentRoute.slice(fallbackIndex, codexIndex);
  assert.match(fallback, /channel: 'pty-fallback'/);
  assert.match(fallback, /reason: 'annotated-pty-fallback'/);
  assert.match(fallback, /\(\?:stdout\|stderr\)/);
  assert.doesNotMatch(fallback, /_extractCodexJsonEvents/);
  assert.match(agentRoute, /hasRawPtyCapture[\s\S]{0,500}statSync\(rawPtyCapturePath\)\.size > 0/,
    'completed sessions still select a nonempty byte-faithful raw sidecar');

  const dir = mkdtempSync(join(tmpdir(), 'orbit-7877-'));
  const raw = Buffer.from('\x1b[2J\x1b[Hraw PTY bytes\r\n', 'utf8');
  try {
    const writer = createPromptLogWriter({ promptNumber: '7877', queueId: 'orbit--q7877', logsRoot: dir });
    writer.append('stdout', raw);
    writer.appendRawPty(raw);
    await writer.close();
    assert.deepEqual(readFileSync(writer.rawPtyPath), raw, 'raw capture remains byte-for-byte unchanged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
