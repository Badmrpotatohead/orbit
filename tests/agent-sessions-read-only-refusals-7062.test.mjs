// ============================================================
// Orbit — Agent Sessions: a read-only viewer never swallows a click (#7062)
// ============================================================
// Observed 2026-09-03 on a live Claude Agent Session. Two viewers were attached; the
// operator's window was the SECOND one and therefore read-only, exactly as
// `attachViewer` documents. It rendered the read-only banner correctly, and then let
// him click Allow on a permission ask and type a message into the composer. The server
// refused both with `input-lease-required`, and the renderer had no handler for either
// refusal — so the button did nothing with no explanation, and the typed message
// disappeared because the composer cleared while the send was being refused.
//
// The server behaviour was correct and is not what these fixtures pin. What they pin:
//
//   1. A refused send NEVER costs the operator what they typed. Every path that does
//      not put a frame on the wire leaves the composer alone, and a refusal that comes
//      back off the wire puts the text in front of whatever is there now.
//   2. Every `refuseViewerAction` call site in session-runtime.js — every action and
//      every reason — has a rendering. That is checked against the runtime SOURCE, not
//      against a list retyped here, so a new refusal added there fails this file.
//   3. Write controls are unavailable, not live-but-doomed, without the lease; read
//      access is untouched; and taking the lease restores both with no reload.
//
// The lease model itself is out of scope and unchanged: at most one viewer holds
// input, first attach takes it, and the renderer still supplies no frame structure.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const runtimeSource = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');
const modelSource = readFileSync(new URL('../src/modules/agent-session-conversation.js', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

/** The DOM-free conversation model, loaded the way a browser loads it. */
function loadModel() {
  const root = {};
  vm.runInNewContext(modelSource, { globalThis: root, window: root });
  return root.OrbitAgentSessionConversation;
}
const C = loadModel();

function functionSource(name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(dashboardSource);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const bodyStart = dashboardSource.indexOf('{', dashboardSource.indexOf(')', match.index));
  let depth = 0;
  for (let i = bodyStart; i < dashboardSource.length; i += 1) {
    if (dashboardSource[i] === '{') depth += 1;
    if (dashboardSource[i] === '}' && --depth === 0) return dashboardSource.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

/** A composer, an ask card host and nothing else — the DOM these functions touch. */
function makeSurface({ hasLease = false, text = '', channelMode = 'structured' } = {}) {
  const model = loadModel();
  const input = { value: text, readOnly: false, disabled: false, placeholder: '', style: {}, scrollHeight: 20,
    setAttribute() {}, focus() {} };
  const send = { disabled: false };
  const stop = { disabled: false };
  const hint = { textContent: '' };
  const state = {
    hasLease, leaseHolder: hasLease ? 'desktop' : 'mobile', channelMode,
    conv: model.createConversation(), ws: { readyState: 1, sent: [], send(raw) { this.sent.push(JSON.parse(raw)); } },
    inputMode: 'composer_ready', chrome: null, pendingSendText: null, ended: false,
  };
  const elements = {
    'apollo-as-composer-input': input,
    'apollo-as-send': send,
    'apollo-as-interrupt': stop,
    'apollo-as-composer-hint': hint,
    'apollo-as-composer': { hidden: false },
    'apollo-as-conv-state': { innerHTML: '' },
    'apollo-as-conv-stream': { innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0 },
    'apollo-as-conv-band': { innerHTML: '' },
    'apollo-as-mode-notices': { innerHTML: '' },
  };
  const painted = { count: 0 };
  const context = vm.createContext({
    window: { OrbitAgentSessionConversation: model },
    document: { getElementById: id => elements[id] || null, querySelector: () => null },
    _apolloAgentSessionState: state,
    _apolloAgentSessionPaintConversation: () => { painted.count += 1; },
    _apolloAgentSessionEscape: value => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;'),
    showToast: () => {},
    console,
  });
  for (const name of [
    '_apolloAgentSessionConvModel',
    '_apolloAgentSessionConvSend',
    '_apolloAgentSessionDescribeRefusal',
    '_apolloAgentSessionNoteLocalRefusal',
    '_apolloAgentSessionRestoreRefusedText',
    '_apolloAgentSessionComposerGrow',
    '_apolloAgentSessionSendMessage',
    '_apolloAgentSessionInterrupt',
    '_apolloAgentSessionTakeLease',
    '_apolloAgentSessionAnswerAsk',
    '_apolloAgentSessionAskCardHtml',
  ]) vm.runInContext(functionSource(name), context);
  return { context, state, input, send, stop, hint, model, painted };
}

function notices(conv) {
  return conv.items.filter(item => item.kind === C.ITEM_KINDS.NOTICE);
}

// ── 1. FIRST, AND MOST LIKELY TO BE SKIPPED: never lose typed text ────────────

test('a send refused for want of the lease leaves every character in the composer', () => {
  const surface = makeSurface({ hasLease: false, text: 'deploy the staging build please' });
  surface.context._apolloAgentSessionSendMessage();
  assert.equal(surface.input.value, 'deploy the staging build please',
    'the composer must not be cleared by a send that was never made');
  assert.equal(surface.state.ws.sent.length, 0, 'nothing may go on the wire without the lease');
  const notice = notices(surface.state.conv).pop();
  assert.ok(notice, 'the refusal must reach a surface');
  assert.match(notice.text, /read-only/i);
  assert.equal(notice.refusal.reason, 'input-lease-required');
  assert.equal(notice.refusal.canTakeControl, true, 'this refusal names its own way out');
});

test('a send refused because the socket is gone also keeps the text', () => {
  const surface = makeSurface({ hasLease: true, text: 'stop after this file' });
  surface.state.ws.readyState = 3;
  surface.context._apolloAgentSessionSendMessage();
  assert.equal(surface.input.value, 'stop after this file');
  assert.equal(notices(surface.state.conv).pop().refusal.reason, 'socket-not-open');
});

test('a send the wire accepts clears the composer and holds the text pending a verdict', () => {
  const surface = makeSurface({ hasLease: true, text: 'run the suite' });
  surface.context._apolloAgentSessionSendMessage();
  assert.deepEqual(surface.state.ws.sent, [{ type: 'message', text: 'run the suite' }]);
  assert.equal(surface.input.value, '', 'an accepted send clears');
  assert.equal(surface.state.pendingSendText, 'run the suite',
    'held, because the wire has no positive acknowledgement for a message');
});

test('the refusal frame puts the refused text back, in front of anything typed since', () => {
  const surface = makeSurface({ hasLease: true, text: 'run the suite' });
  surface.context._apolloAgentSessionSendMessage();
  surface.input.value = 'and then push';
  const outcome = surface.model.reduceFrame(surface.state.conv,
    { type: 'message-refused', reason: 'input-lease-required' });
  assert.equal(outcome.restoreText, 'run the suite', 'the model hands the text back up');
  surface.context._apolloAgentSessionRestoreRefusedText(outcome.restoreText);
  assert.equal(surface.input.value, 'run the suite\n\nand then push',
    'nothing typed since is overwritten, and nothing refused is lost');
});

test('the refused turn is still marked refused in the stream, not silently re-queued', () => {
  const state = C.createConversation();
  C.appendUserTurn(state, 'the message');
  const outcome = C.reduceFrame(state, { type: 'message-refused', reason: 'input-lease-required' });
  const turn = state.items.filter(item => item.kind === C.ITEM_KINDS.USER).pop();
  assert.equal(turn.refusedReason, 'input-lease-required', 'the RAW reason survives in the model');
  assert.equal(outcome.restoreText, 'the message');
});

test('a locally refused send never marks an EARLIER message as refused', () => {
  const surface = makeSurface({ hasLease: true, text: 'the first message' });
  surface.context._apolloAgentSessionSendMessage();
  surface.state.hasLease = false; // another viewer took control
  surface.input.value = 'the second message';
  surface.context._apolloAgentSessionSendMessage();

  const turns = surface.state.conv.items.filter(item => item.kind === C.ITEM_KINDS.USER);
  assert.equal(turns.length, 1, 'a message that was never sent is not a turn');
  assert.equal(turns[0].refusedReason, null,
    'the turn that WAS sent must not be marked refused by a later local refusal');
  assert.equal(surface.input.value, 'the second message', 'and the second one is still there');
  assert.match(notices(surface.state.conv).pop().text, /read-only/i);
});

// ── 2. SECOND: every refusal the runtime can send has a rendering ─────────────

/** Every `refuseViewerAction(socket, viewer, '<action>', '<reason>')` in the runtime. */
function runtimeRefusals() {
  const found = [];
  const call = /refuseViewerAction\(\s*socket,\s*viewer,\s*'([^']+)',\s*(?:'([^']+)'|`([^`$]*)\$)/g;
  let match = call.exec(runtimeSource);
  while (match) {
    found.push({ action: match[1], reason: match[2] || match[3] });
    match = call.exec(runtimeSource);
  }
  return found;
}

test('the runtime still refuses through exactly one helper, so this inventory is complete', () => {
  const refusals = runtimeRefusals();
  assert.ok(refusals.length >= 7, `expected the known refusal sites, found ${refusals.length}`);
  const actions = new Set(refusals.map(entry => entry.action));
  for (const action of ['frame', 'lease', 'input', 'message', 'permission-answer', 'interrupt', 'stop-recording']) {
    assert.ok(actions.has(action), `${action} must still be refused by the runtime`);
  }
});

test('every action the runtime refuses is named, never called "that action"', () => {
  for (const { action } of runtimeRefusals()) {
    assert.ok(Object.prototype.hasOwnProperty.call(C.REFUSABLE_ACTIONS, action),
      `${action} has no phrase, so its refusal would render as a generic sentence`);
    const described = C.describeRefusal(action, 'input-lease-required');
    assert.ok(described.headline.includes(C.REFUSABLE_ACTIONS[action]),
      `${action} must be named in its own refusal copy`);
  }
});

test('every reason the runtime can send renders as something a person can act on', () => {
  for (const { action, reason } of runtimeRefusals()) {
    const described = C.describeRefusal(action, reason);
    assert.equal(described.reason, reason, 'the server-stated code is never replaced');
    assert.ok(described.headline.length > 20, `${reason} must render a sentence`);
    assert.ok(described.detail, `${reason} must say what to do about it`);
  }
});

test('an unrecognised reason still renders, repeating the code verbatim', () => {
  const described = C.describeRefusal('message', 'some-reason-added-later');
  assert.equal(described.detail, 'some-reason-added-later');
  assert.equal(described.canTakeControl, false);
});

test('input-lease-required is the only reason that offers Take control', () => {
  const offering = [...C.REFUSAL_REASONS]
    .filter(reason => C.describeRefusal('message', reason).canTakeControl);
  assert.equal(offering.join(','), 'input-lease-required');
});

test('every refusal frame the runtime can put on the wire is handled by the model', () => {
  for (const { action, reason } of runtimeRefusals()) {
    const state = C.createConversation();
    const outcome = C.reduceFrame(state, { type: `${action}-refused`, reason });
    assert.equal(outcome.handled, true, `${action}-refused reaches no surface`);
    if (action === 'message' || action === 'permission-answer') continue; // asserted on their own below
    const notice = notices(state).pop();
    assert.ok(notice, `${action}-refused rendered nothing`);
    // `input-refused` keeps the RAW server reason as its detail — the contract the
    // byte path was already tested on — and carries the named description alongside.
    assert.equal(notice.refusal.reason, reason);
    assert.ok(notice.detail, `${action}-refused rendered no detail`);
    if (action !== 'input') assert.equal(notice.detail, C.describeRefusal(action, reason).detail);
  }
});

test('a refused permission answer puts the card back to pending', () => {
  const state = C.createConversation();
  C.reduceFrame(state, { type: 'permission-ask', ask: { requestId: 'req-1', toolName: 'Bash', input: 'ls' } });
  assert.ok(C.settleAsk(state, 'req-1', 'allow'), 'the click settles optimistically');
  assert.equal(state.asksByRequestId['req-1'].status, 'allow');
  const outcome = C.reduceFrame(state, { type: 'permission-answer-refused', reason: 'input-lease-required' });
  assert.equal(state.asksByRequestId['req-1'].status, 'pending',
    'an answer the broker refused must not be shown as given');
  assert.equal(outcome.revertedRequestId, 'req-1');
  assert.match(notices(state).pop().text, /read-only/i);
});

test('a delivered answer is never reverted by a later refusal of something else', () => {
  const state = C.createConversation();
  C.reduceFrame(state, { type: 'permission-ask', ask: { requestId: 'req-1', toolName: 'Bash', input: 'ls' } });
  C.settleAsk(state, 'req-1', 'allow');
  C.reduceFrame(state, { type: 'permission-answered', requestId: 'req-1', outcome: 'sent' });
  C.reduceFrame(state, { type: 'permission-answer-refused', reason: 'input-lease-required' });
  assert.equal(state.asksByRequestId['req-1'].status, 'allow', 'the settled answer stands');
});

// ── 3. THIRD: no controls this window cannot use ──────────────────────────────

test('without the lease the approval card offers no live buttons, and names the way out', () => {
  const surface = makeSurface({ hasLease: false });
  const html = surface.context._apolloAgentSessionAskCardHtml({
    status: 'pending', ask: { requestId: 'req-1', toolName: 'Bash', input: 'rm -rf build' },
  });
  assert.match(html, /<button[^>]*class="btn-approve"[^>]*disabled/);
  assert.match(html, /<button[^>]*class="btn-cancel"[^>]*disabled/);
  assert.ok(!/_apolloAgentSessionAnswerAsk\('req-1','allow'\)/.test(html),
    'a doomed Allow must not be wired to the answer path at all');
  assert.match(html, /_apolloAgentSessionTakeLease\(\)/, 'the way out is offered where the click happens');
  assert.match(html, /read-only/i);
});

test('with the lease the same card is live again, with no reload', () => {
  const surface = makeSurface({ hasLease: false });
  const item = { status: 'pending', ask: { requestId: 'req-1', toolName: 'Bash', input: 'ls' } };
  assert.match(surface.context._apolloAgentSessionAskCardHtml(item), /disabled/);
  surface.state.hasLease = true; // exactly what the `lease` frame sets
  const live = surface.context._apolloAgentSessionAskCardHtml(item);
  assert.match(live, /_apolloAgentSessionAnswerAsk\('req-1','allow'\)/);
  assert.ok(!/disabled/.test(live), 'taking control re-enables the buttons in place');
});

test('clicking Allow in a read-only window answers nothing locally and says why', () => {
  const surface = makeSurface({ hasLease: false });
  surface.model.reduceFrame(surface.state.conv,
    { type: 'permission-ask', ask: { requestId: 'req-1', toolName: 'Bash', input: 'ls' } });
  surface.context._apolloAgentSessionAnswerAsk('req-1', 'allow');
  assert.equal(surface.state.ws.sent.length, 0, 'the answer must go through the broker or not at all');
  assert.equal(surface.state.conv.asksByRequestId['req-1'].status, 'pending',
    'the renderer never answers an ask on the user behalf');
  assert.match(notices(surface.state.conv).pop().text, /read-only/i);
});

test('Stop in a read-only window is refused by name rather than silently dropped', () => {
  const surface = makeSurface({ hasLease: false });
  surface.context._apolloAgentSessionInterrupt();
  assert.equal(surface.state.ws.sent.length, 0);
  const notice = notices(surface.state.conv).pop();
  assert.equal(notice.refusal.action, 'interrupt');
  assert.equal(notice.refusal.reason, 'input-lease-required');
});

test('read access survives: the composer is readable, keeps its text, and only writing is withdrawn', () => {
  const paint = functionSource('_apolloAgentSessionPaintConvState');
  const surface = makeSurface({ hasLease: false, text: 'half a thought' });
  vm.runInContext(`function _apolloAgentSessionEffectiveInputMode() { return 'composer_ready'; }`, surface.context);
  vm.runInContext(`function _apolloAgentSessionDegradedInputHtml() { return ''; }`, surface.context);
  vm.runInContext(paint, surface.context);
  surface.context._apolloAgentSessionPaintConvState(surface.model, surface.state.conv);

  assert.equal(surface.input.disabled, false, 'a read-only viewer can still read and select the composer');
  assert.equal(surface.input.readOnly, true, 'but cannot type into it');
  assert.equal(surface.input.value, 'half a thought', 'and never loses what is already there');
  assert.equal(surface.send.disabled, true);
  assert.equal(surface.stop.disabled, true);
  assert.match(surface.hint.textContent, /read-only/i);

  surface.state.hasLease = true;
  surface.context._apolloAgentSessionPaintConvState(surface.model, surface.state.conv);
  assert.equal(surface.input.readOnly, false, 'taking control restores writing with no reload');
  assert.equal(surface.send.disabled, false);
  assert.equal(surface.input.value, 'half a thought');
  assert.match(surface.hint.textContent, /Enter sends/);
});

test('an unavailable write control LOOKS unavailable — the disabled state is styled', () => {
  assert.match(dashboardCss, /\.apollo-confirm-card \.btn-approve:disabled/,
    'a disabled Allow that renders identically to a live one is the same defect in a new place');
  assert.match(dashboardCss, /\.apollo-confirm-card \.btn-cancel:disabled/);
  assert.match(dashboardCss, /\.apollo-as-composer textarea\[readonly\]/,
    'the read-only composer must read as read-only');
});

// ── 4. FOURTH: one window must not attach twice ───────────────────────────────

test('opening a Session closes the socket already attached, so one window is one viewer', () => {
  const source = functionSource('_apolloAgentSessionConnect');
  assert.match(source, /previous\.close\(\)/,
    'a second attach from one window strands the lease on an invisible viewer');
  const closeAt = source.indexOf('previous.close()');
  const openAt = source.indexOf('new WebSocket');
  assert.ok(closeAt >= 0 && openAt > closeAt, 'the predecessor must be closed BEFORE the replacement opens');
  assert.ok(source.indexOf('previous.onclose = null') < closeAt,
    'the old handlers must be detached first, or its close would clear the new lease');
});

test('the renderer still supplies no frame structure on any of these paths', () => {
  const forbidden = /frameId|sequence|epoch|leaseId|authorityGeneration/;
  for (const name of ['_apolloAgentSessionSendMessage', '_apolloAgentSessionAnswerAsk',
    '_apolloAgentSessionInterrupt', '_apolloAgentSessionTakeLease', '_apolloAgentSessionNoteLocalRefusal']) {
    assert.ok(!forbidden.test(functionSource(name)), `${name} must stay an untrusted surface`);
  }
});

test('the phone keeps its own copy: "Your phone has control." still renders', () => {
  assert.ok(dashboardSource.includes('Your phone has control.'),
    'the mobile lease holder copy must not be collateral damage');
});
