import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

test('#7613 session selection clears, loads, and connects the selected stream', () => {
  const switcher = sourceBetween('function cliSubTabSwitch', 'async function cliSubTabDismiss');
  assert.match(switcher, /_pdCliResetForSessionLogReplay\(entry\)/);
  assert.match(switcher, /_pdCliShowLogReplayLoading\(entry\)/);
  assert.match(switcher, /_pdCliPlaySessionRecording\(entry\._domId\)/);
  assert.match(switcher, /connectPdCliStream\(cKey, slug, entry\)/);
  assert.ok(
    switcher.indexOf('_pdCliResetForSessionLogReplay(entry)')
      < switcher.indexOf('connectPdCliStream(cKey, slug, entry)'),
    'the stale pane must be cleared before the replacement stream can paint',
  );
});

test('#7613 late chunks from the previous session are fenced from the selected pane', () => {
  const guard = sourceBetween('function _pdCliSessionIsSelected', 'function _pdCliOpenLogStream');
  assert.match(guard, /activeSessionId/);
  assert.match(guard, /streamSessionId/);
  assert.match(guard, /eventSessionId/);

  const openStream = sourceBetween('function _pdCliOpenLogStream', 'function _pdCliReadLastSessionId');
  assert.match(openStream, /_pdCliSessionIsSelected\(entry, winId, replaySessionId \|\| proc\?\.sessionId \|\| null, evt\)/);
  assert.ok(
    openStream.indexOf('_pdCliSessionIsSelected(entry, winId, replaySessionId || proc?.sessionId || null, evt)')
      < openStream.indexOf('entry._lastLiveDataAt = Date.now()'),
    'session ownership must be checked before any stream state or renderer work',
  );

  const rendered = [];
  const streams = [];
  class FakeEventSource {
    constructor() { streams.push(this); }
    close() { this.closed = true; }
    emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }); }
  }
  const context = {
    console: { log() {}, warn() {}, error() {} },
    Date,
    JSON,
    Math,
    Number,
    String,
    Set,
    Map,
    WebSocket: { OPEN: 1 },
    EventSource: FakeEventSource,
    _cliSessionTabs: new Map([['win', { activeSessionId: 'first' }]]),
    _pdCliSetPtyRestoreStatus() {},
    _pdCliRenderDiagnostics() {},
    _pdCliWriteln() {},
    _pdCliMarkCompleted() {},
    _pdCliValidateTerminalTransition() {},
    renderPdCliEvent(_entry, _slug, raw) { rendered.push(JSON.parse(raw).line); },
    sseUrl: value => value,
  };
  vm.createContext(context);
  vm.runInContext(`${sourceBetween('function _pdCliSessionIsSelected', 'function _pdCliOpenLogStream')}
${sourceBetween('function _pdCliCloseLogStream', 'function _pdCliOpenLogStream')}
${openStream}`, context);

  const entry = { _disposed: false, _cKey: 'win', _es: null };
  context._pdCliOpenLogStream('win', 'orbit', entry, {
    streamUrl: '/first',
    sessionId: 'first',
  });
  streams[0].emit({ type: 'stdout', sessionId: 'first', line: 'FIRST' });
  assert.deepEqual(rendered, ['FIRST']);
  context._cliSessionTabs.get('win').activeSessionId = 'second';
  rendered.length = 0;
  streams[0].emit({ type: 'stdout', sessionId: 'first', line: 'STALE-FIRST' });

  context._pdCliOpenLogStream('win', 'orbit', entry, {
    streamUrl: '/second',
    sessionId: 'second',
  });
  streams[1].emit({ type: 'stdout', sessionId: 'second', line: 'SECOND' });

  assert.deepEqual(rendered, ['SECOND']);
  assert.equal(rendered.includes('STALE-FIRST'), false);
});

test('#7613 selection with no output exposes loading instead of the previous pane', () => {
  const switcher = sourceBetween('function cliSubTabSwitch', 'async function cliSubTabDismiss');
  const context = {
    console: { debug() {} },
    _cliSessionTabs: new Map([['win', {
      activeSessionId: 'first',
      sessions: [
        { sessionId: 'first', running: true },
        { sessionId: 'second', running: true },
      ],
    }]]),
    _pdCliTerminals: new Map(),
    _pdCliRememberLastSessionId() {},
    _cliRenderSubTabBar() {},
    _pdCliResetForSessionLogReplay(entry) {
      entry.pane = '';
      entry.resetBeforeConnect = true;
    },
    _pdCliShowLogReplayLoading(entry) { entry.pane = 'loading'; },
    connectPdCliStream(_cKey, _slug, entry) {
      entry.connectSawPane = entry.pane;
      entry.connectAfterReset = entry.resetBeforeConnect === true;
    },
  };
  const entry = { _disposed: false, pane: 'FIRST SESSION OUTPUT' };
  context._pdCliTerminals.set('win', entry);
  vm.createContext(context);
  vm.runInContext(switcher, context);

  context.cliSubTabSwitch('win', 'second', 'orbit');
  assert.equal(entry.connectAfterReset, true);
  assert.equal(entry.connectSawPane, 'loading');
  assert.equal(entry.pane, 'loading');
});
