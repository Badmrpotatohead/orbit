import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

// The incident: #8627 (q13343, structured, no live PTY) selected while #8625
// (q13341) is the only live PTY in the inventory.
const procs = {
  q13341: { sessionId: 'orbit--q13341', slug: 'orbit', queueRowId: 13341, running: true, lifecycle: { terminal: false } },
  q13343: { sessionId: 'orbit--q13343', slug: 'orbit', queueRowId: 13343, running: false, lifecycle: { terminal: false } },
  q13344: { sessionId: 'orbit--q13344', slug: 'orbit', queueRowId: 13344, running: true, lifecycle: { terminal: false } },
};

function resolver() {
  const context = {};
  vm.createContext(context);
  vm.runInContext(sourceBetween('function _pdCliResolveSelectedProc', 'function _pdCliReleaseForAbsentTarget'), context);
  return context._pdCliResolveSelectedProc;
}

function split(list) {
  return { slugProcs: list, runningProcs: list.filter(p => p.lifecycle?.terminal !== true && p.running) };
}

test('8629 a pinned selection resolves to the selected live run, not another live run', () => {
  const resolve = resolver();
  const { slugProcs, runningProcs } = split([procs.q13341, procs.q13344]);
  const tabState = { activeSessionId: 'orbit--q13344', _userForced: true };
  const { proc, autoPicked } = resolve(tabState, slugProcs, runningProcs, false);
  assert.equal(proc.sessionId, 'orbit--q13344');
  assert.equal(autoPicked, false);
});

test('8629 a pinned run without a live PTY is not replaced by the one live PTY', () => {
  const resolve = resolver();
  const { slugProcs, runningProcs } = split([procs.q13341, procs.q13343]);
  assert.equal(runningProcs.length, 1, 'only q13341 has a live PTY');
  const tabState = { activeSessionId: 'orbit--q13343', _userForced: true };
  const { proc, autoPicked } = resolve(tabState, slugProcs, runningProcs, false);
  assert.equal(proc.sessionId, 'orbit--q13343', 'the pane stays bound to the selected run');
  assert.equal(autoPicked, false);

  // The same inventory with no explicit selection keeps its automatic behaviour.
  const unpinned = resolve({ activeSessionId: 'orbit--q13343', _userForced: false }, slugProcs, runningProcs, false);
  assert.equal(unpinned.proc.sessionId, 'orbit--q13341');
  assert.equal(unpinned.autoPicked, true);
});

test('8629 a pinned run missing from the inventory resolves to no run at all', () => {
  const resolve = resolver();
  const { slugProcs, runningProcs } = split([procs.q13341]);
  const withId = resolve({ activeSessionId: 'orbit--q13343', _userForced: true }, slugProcs, runningProcs, false);
  assert.equal(withId.proc, null);
  assert.equal(withId.autoPicked, false);
  const withoutId = resolve({ activeSessionId: null, _userForced: true }, slugProcs, runningProcs, false);
  assert.equal(withoutId.proc, null);
  assert.equal(withoutId.autoPicked, false);
});

test('8629 a pipeline card target is an explicit, pinned selection', () => {
  assert.match(pipeline, /tabState\._userForced = true;/);
  assert.doesNotMatch(pipeline, /tabState\._userForced = false;/);
  const switcher = sourceBetween('function cliSubTabSwitch', 'async function cliSubTabDismiss');
  assert.doesNotMatch(switcher, /_userForced = false/);
  assert.match(switcher, /ts\._userForced = true;/);
});

test('8629 absent card target releases the previous run and shows the no-terminal state', () => {
  const calls = [];
  const state = {
    sessions: [{ sessionId: 'orbit--q13341', queueRowId: 13341, running: true }],
    activeSessionId: 'orbit--q13341',
    pendingTarget: { queueRowId: '13343', promptNumber: '8627' },
  };
  const entry = { _slug: 'orbit', _currentSessionId: 'orbit--q13341' };
  const context = {
    String,
    _cliSessionTabs: new Map([['win', state]]),
    _pdCliReleaseForAbsentTarget(e) { calls.push('release'); e._currentSessionId = null; },
    _pdCliHandleNoProcess() { calls.push('no-process'); },
    _cliRenderSubTabBar() { calls.push('render'); },
    cliSubTabSwitch() { calls.push('switch'); },
  };
  vm.createContext(context);
  vm.runInContext(sourceBetween('function _pdCliApplyPendingTarget', 'function connectPdCliStream'), context);
  assert.equal(context._pdCliApplyPendingTarget('win', entry, state), true);
  assert.deepEqual(calls, ['release', 'render', 'no-process']);
  assert.equal(state.activeSessionId, null, 'selection no longer names the previous run');
  assert.equal(entry._currentSessionId, null);

  const noProcess = sourceBetween('function _pdCliHandleNoProcess', 'function _pdCliRenderSettledReplay');
  assert.match(noProcess, /This run has no live terminal/);
  const guards = [
    sourceBetween('function _pdCliTryReplaySessionLog', 'function _pdCliPlaySessionRecording'),
    sourceBetween('function _pdCliTryTailKnownSessionLog', 'function _pdCliWriteNeedsInputHint'),
  ];
  for (const guard of guards) assert.match(guard, /pendingTarget \|\| \(tabState\?\._userForced === true && !tabState\.activeSessionId\)/);
});

test('8629 an ended card target shows its own transcript through the sub-tab switch', () => {
  const switches = [];
  const state = {
    sessions: [
      { sessionId: 'orbit--q13341', queueRowId: 13341, running: true },
      { sessionId: 'orbit--q13343', queueRowId: 13343, running: false, lifecycle: { terminal: true } },
    ],
    activeSessionId: 'orbit--q13341',
    pendingTarget: { queueRowId: '13343', promptNumber: '8627' },
  };
  const context = {
    String,
    _cliSessionTabs: new Map([['win', state]]),
    _pdCliTerminals: new Map(),
    _cliRenderSubTabBar() {},
    cliSubTabSwitch(key, sessionId, _slug, options) { switches.push({ sessionId, options }); state.activeSessionId = sessionId; },
  };
  vm.createContext(context);
  vm.runInContext(sourceBetween('function _pdCliApplyPendingTarget', 'function connectPdCliStream'), context);
  context._pdCliApplyPendingTarget('win', { _slug: 'orbit' }, state);
  assert.deepEqual(switches.map(s => s.sessionId), ['orbit--q13343']);
  assert.equal(state._userForced, true);
  assert.equal(state.targetNotice, null);
});

class FakeSocket {
  static opened = [];
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; this.closed = false; FakeSocket.opened.push(this); }
  send(data) { this.sent.push(data); }
  close() { this.closed = true; this.readyState = 3; }
}

function attachHarness(tabState) {
  FakeSocket.opened = [];
  const logs = [];
  const context = {
    console: { log: m => logs.push(m), warn: m => logs.push(m), debug() {} },
    Date, Number, String,
    WebSocket: FakeSocket,
    _cliSessionTabs: new Map([['win', tabState]]),
    buildAgentTerminalWsUrl: id => `ws://x/agent/terminal?session=${id}`,
    _pdCliCloseLogStream() { return false; },
    _pdCliResetForSessionLogReplay() {},
    _pdCliTeardownPtyWs(entry) {
      if (entry._ptyWs) { entry._ptyWs.close(); entry._ptyWs = null; entry._ptyWsSessionId = null; }
    },
    connectPdCliStream() {},
  };
  vm.createContext(context);
  vm.runInContext(sourceBetween('function _pdCliConnectPtyWs', 'function _pdCliRecoverActiveEntries'), context);
  return { context, logs };
}

test('8629 attach names the selected card and refuses a stale pane session', () => {
  const tabState = { activeSessionId: 'orbit--q13343', _userForced: true };
  const { context, logs } = attachHarness(tabState);

  // Stale pane state (q13341) while q13343 is selected: nothing may attach.
  const stale = { _slug: 'orbit', _currentSessionId: 'orbit--q13341', _ptyWs: null };
  context._pdCliConnectPtyWs('win', 'orbit', stale);
  assert.equal(FakeSocket.opened.length, 0, 'no socket reaches the other run PTY');
  assert.ok(logs.some(l => /refusing attach/.test(l)));

  // Consistent pane state: the socket names exactly the selected session.
  const entry = { _slug: 'orbit', _currentSessionId: 'orbit--q13343', _ptyWs: null };
  context._pdCliConnectPtyWs('win', 'orbit', entry);
  assert.equal(FakeSocket.opened.length, 1);
  assert.match(FakeSocket.opened[0].url, /session=orbit--q13343$/);
  assert.equal(FakeSocket.opened[0].sent.length, 0, 'attach itself writes no bytes to the agent');
});

test('8629 switching between two cards detaches the first viewer without writing to either agent', () => {
  const tabState = {
    sessions: [
      { sessionId: 'orbit--q13341', queueRowId: 13341, running: true },
      { sessionId: 'orbit--q13344', queueRowId: 13344, running: true },
    ],
    activeSessionId: 'orbit--q13341',
    _userForced: true,
  };
  const order = [];
  const old = new FakeSocket('ws://x/agent/terminal?session=orbit--q13341');
  old.readyState = 1;
  const entry = { _slug: 'orbit', _disposed: false, _currentSessionId: 'orbit--q13341', _ptyWs: old, _ptyWsSessionId: 'orbit--q13341' };
  const context = {
    console: { debug() {} },
    WebSocket: { OPEN: 1 },
    _cliSessionTabs: new Map([['win', tabState]]),
    _pdCliTerminals: new Map([['win', entry]]),
    _pdCliRememberLastSessionId() {},
    _pdCliApplyTerminalTheme() {},
    _pdCliTeardownPtyWs(e) {
      order.push('teardown');
      e._ptyWs.close();
      e._ptyWs = null;
      e._ptyWsSessionId = null;
    },
    _pdCliResetForSessionLogReplay() { order.push('reset'); },
    _pdCliShowLogReplayLoading() {},
    _cliRenderSubTabBar() {},
    _pdCliPlaySessionRecording() {},
    connectPdCliStream() { order.push('connect'); },
  };
  vm.createContext(context);
  vm.runInContext(sourceBetween('function cliSubTabSwitch', 'async function cliSubTabDismiss'), context);

  const before = old.sent.length;
  context.cliSubTabSwitch('win', 'orbit--q13344', 'orbit');
  assert.deepEqual(order, ['teardown', 'reset', 'connect'], 'old viewer is detached before the new run can attach');
  assert.equal(old.closed, true);
  assert.equal(old.sent.length, before, 'no bytes written to the previous agent during the switch');
  assert.equal(tabState.activeSessionId, 'orbit--q13344');
});

test('8629 diagnostics and state selectors prefer the selected card over the pane session', () => {
  const selectState = sourceBetween('function pw_selectCliState', 'function pw_selectServerDetectCache');
  assert.match(selectState, /find\(s => s\.isActive\)\?\.sessionId \|\| entry\?\._currentSessionId/);
  const diagnostics = sourceBetween('function _pdCliRenderDiagnostics', 'function _cliRenderSubTabBar');
  assert.match(diagnostics, /ts\?\.activeSessionId \|\| selected\?\.activeSessionId \|\| entry\._currentSessionId/);
});

test('8629 lifecycle authority cannot retarget the pane onto an unselected run', () => {
  const winEntries = [];
  const entry = { _disposed: false, _currentSessionId: 'orbit--q13343', _slug: 'orbit' };
  winEntries.push(['win', entry]);
  const context = {
    _pdCliTerminals: new Map(winEntries),
    _cliSessionTabs: new Map([['win', { activeSessionId: 'orbit--q13343', sessions: [] }]]),
  };
  vm.createContext(context);
  vm.runInContext(sourceBetween('function _pdCliReviveFromAuthority', 'async function _pdCliValidateTerminalTransition'), context);
  const revived = context._pdCliReviveFromAuthority(entry, { sessionId: 'orbit--q13341', state: 'live', terminal: false });
  assert.equal(revived, false);
  assert.equal(entry._currentSessionId, 'orbit--q13343');
});
