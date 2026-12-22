import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return source.slice(start, end);
}

function targetHarness(tabState) {
  const switches = [];
  const renders = [];
  const context = {
    String,
    _cliSessionTabs: new Map([['win', tabState]]),
    _pdCliTerminals: new Map(),
    _pdCliReleaseForAbsentTarget() {},
    _pdCliHandleNoProcess() {},
    _cliRenderSubTabBar(_key, entry) { renders.push(entry); },
    cliSubTabSwitch(key, sessionId, _slug, options) {
      switches.push({ key, sessionId, options });
      const state = context._cliSessionTabs.get(key);
      state.activeSessionId = sessionId;
      const entry = context._pdCliTerminals.get(key);
      if (entry) entry._currentSessionId = sessionId;
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `${sourceBetween(dashboard, 'function _pdCliApplyPendingTarget', 'function connectPdCliStream')}`,
    context,
  );
  return { context, renders, switches };
}

test('8481 card target remains pending until the session inventory loads', () => {
  const state = { sessions: [], activeSessionId: null, pendingTarget: { queueRowId: '13169', promptNumber: '8479' } };
  const h = targetHarness(state);
  assert.equal(state.pendingTarget.queueRowId, '13169', 'opening CLI does not depend on an already-loaded session list');
  assert.equal(h.switches.length, 0, 'no session switch is attempted while inventory is absent');

  state.sessions.push({ sessionId: 'session-8479', queueRowId: 13169, running: true });
  assert.equal(h.context._pdCliApplyPendingTarget('win', { _slug: 'orbit' }, state), true);
  assert.deepEqual(h.switches.map(call => call.sessionId), ['session-8479']);
  assert.equal(state.pendingTarget, null);
});

test('8481 pending card target beats the first and remembered session', () => {
  const state = {
    sessions: [
      { sessionId: 'remembered', queueRowId: 13116, running: true },
      { sessionId: 'target', queueRowId: 13169, running: true },
    ],
    activeSessionId: 'remembered',
    pendingTarget: { queueRowId: '13169', promptNumber: '8479' },
  };
  const h = targetHarness(state);
  h.context._pdCliApplyPendingTarget('win', { _slug: 'orbit' }, state);
  assert.deepEqual(h.switches.map(call => call.sessionId), ['target']);
  assert.equal(h.switches[0].options.pipelineTarget, true);
  assert.equal(state.activeSessionId, 'target');
});

test('8481 a manual sub-tab click cancels the pending card target', () => {
  const state = {
    sessions: [
      { sessionId: 'operator-choice', queueRowId: 13116, running: true },
      { sessionId: 'card-target', queueRowId: 13169, running: true },
    ],
    activeSessionId: 'remembered',
    pendingTarget: { queueRowId: '13169', promptNumber: '8479' },
  };
  const context = {
    console: { debug() {} },
    WebSocket: { OPEN: 1 },
    _cliSessionTabs: new Map([['win', state]]),
    _pdCliTerminals: new Map([['win', { _currentSessionId: 'remembered' }]]),
    _pdCliRememberLastSessionId() {},
    _pdCliApplyTerminalTheme() {},
    _pdCliResetForSessionLogReplay() {},
    _pdCliShowLogReplayLoading() {},
    _cliRenderSubTabBar() {},
    _pdCliPlaySessionRecording() {},
    connectPdCliStream() {},
  };
  vm.createContext(context);
  vm.runInContext(sourceBetween(dashboard, 'function cliSubTabSwitch', 'async function cliSubTabDismiss'), context);

  context.cliSubTabSwitch('win', 'operator-choice', 'orbit');
  assert.equal(state.pendingTarget, null);
  assert.equal(state.activeSessionId, 'operator-choice');
});

test('8481 absent target shows its prompt notice without switching to another session', () => {
  const state = {
    sessions: [{ sessionId: 'other', queueRowId: 13116, running: true }],
    activeSessionId: 'other',
    pendingTarget: { queueRowId: '13169', promptNumber: '8479' },
  };
  const h = targetHarness(state);
  assert.equal(h.context._pdCliApplyPendingTarget('win', {}, state), true);
  assert.equal(h.switches.length, 0);
  // #8629: the selection no longer stays on the previously shown run.
  assert.equal(state.activeSessionId, null);
  assert.equal(state._userForced, true);
  assert.equal(state.pendingTarget, null);
  assert.equal(state.targetNotice, '#8479');

  const render = sourceBetween(dashboard, 'function _cliRenderSubTabBar', 'function cliSubTabSwitch');
  assert.match(render, /targetNotice/);
  const noticeContext = { String, esc: value => String(value ?? '').replaceAll('<', '&lt;') };
  vm.createContext(noticeContext);
  vm.runInContext(sourceBetween(dashboard, 'function _pdCliTargetNoticeHtml', 'function _pdCliApplyPendingTarget'), noticeContext);
  const noticeHtml = noticeContext._pdCliTargetNoticeHtml(state);
  assert.match(noticeHtml, /#8479 has no live session here/);
  assert.match(noticeHtml, /pw-runtime-failure-card pw-cli-warning/);
});

test('8481 waiting hint is gated by the matching active terminal session', () => {
  const written = [];
  const context = { String };
  vm.createContext(context);
  vm.runInContext(sourceBetween(dashboard, 'function _pdCliWriteNeedsInputHint', 'function _pdCliApplyPendingTarget'), context);
  const entry = {
    _needsInputHintQueueRowId: '13169',
    _currentSessionId: 'other-session',
    term: { write(text) { written.push({ sessionId: entry._currentSessionId, text }); } },
  };
  const target = { sessionId: 'target-session', queueRowId: 13169 };
  assert.equal(context._pdCliWriteNeedsInputHint(entry, target, { activeSessionId: 'other-session' }), false);
  assert.deepEqual(written, []);

  entry._currentSessionId = 'target-session';
  assert.equal(context._pdCliWriteNeedsInputHint(entry, target, { activeSessionId: 'target-session' }), true);
  assert.equal(written.length, 1);
  assert.equal(written[0].sessionId, 'target-session');
  assert.match(written[0].text, /The agent is waiting/);
  assert.match(pipeline, /tabState\.pendingTarget = \{/);
  assert.doesNotMatch(pipeline, /entry\.term\.write\(hint\)/);
});
