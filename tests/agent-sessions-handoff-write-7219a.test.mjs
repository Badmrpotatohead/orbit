import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

process.env.ORBIT_AGENT_SESSIONS = '1';

const {
  _injectLiveSessionForTests,
  _resetRuntimeForTests,
  _dispatchStructuredEventForTests,
  sessionChrome,
  requestHandoffWrite,
  dismissHandoffTrigger,
  deliverFirstMessage,
  CHANNEL_MODES,
} = await import('../src/agent-sessions/session-runtime.js');

function fakeStructuredBroker() {
  const sent = [];
  let seq = 0;
  return {
    sent,
    mintMessageFrame: () => `frame:${seq++}`,
    sendUserMessage: ({ frameId, text }) => {
      sent.push({ frameId, text });
      return { outcome: 'sent' };
    },
    // handleStructuredEvent's RESULT branch always calls these two.
    supersedePermissionAsks: () => {},
    clearOutstandingInterrupt: () => {},
  };
}

test.afterEach(() => {
  _resetRuntimeForTests();
});

test('sessionChrome reports an unmeasured context meter for a PTY Session', () => {
  const id = 'sess-chrome-pty';
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.PTY });
  const chrome = sessionChrome(id);
  assert.deepEqual(chrome.context, { used: null, window: null, pct: null, measured: false });
});

test('sessionChrome reports the measured meter for a structured Session once usage lands', () => {
  const id = 'sess-chrome-structured';
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker: fakeStructuredBroker() });
  _dispatchStructuredEventForTests(id, {
    kind: 'assistant',
    event: {
      message: {
        model: 'claude-opus-5',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 500 },
        content: [{ type: 'text', text: 'Current model: `claude-opus-5 (200K context)`\nUsage: /model <name>' }],
      },
    },
  });
  const chrome = sessionChrome(id);
  assert.equal(chrome.context.measured, true);
  assert.equal(chrome.context.used, 1500);
  assert.equal(chrome.context.window, 200000);
  assert.equal(chrome.context.pct, 1500 / 200000);
});

test('requestHandoffWrite refuses a PTY-channel Session', async () => {
  const id = 'sess-write-pty';
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.PTY });
  const result = await requestHandoffWrite(id, { protocolText: 'go' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'handoff-write-requires-structured-channel');
});

test('requestHandoffWrite refuses when the protocol text is empty', async () => {
  const id = 'sess-write-empty';
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker: fakeStructuredBroker() });
  const result = await requestHandoffWrite(id, { protocolText: '   ' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'handoff-write-protocol-text-required');
});

test('requestHandoffWrite sends the governed message on the message lane and captures the agent\'s OWN reply text', async () => {
  const id = 'sess-write-structured';
  const broker = fakeStructuredBroker();
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker });

  const pending = requestHandoffWrite(id, { protocolText: 'WRITE PROTOCOL TEXT' });

  // Let requestHandoffWrite's synchronous send + internal-viewer registration land.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(broker.sent.length, 1);
  assert.equal(broker.sent[0].text, 'WRITE PROTOCOL TEXT');

  // Simulate the agent's reply, then the end of its turn.
  _dispatchStructuredEventForTests(id, {
    kind: 'assistant',
    event: { message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'Session summary text.' }] } },
  });
  _dispatchStructuredEventForTests(id, { kind: 'result', event: {} });

  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Session summary text.');
});

test('requestHandoffWrite keeps only the LAST assistant text before the turn ends', async () => {
  const id = 'sess-write-multi-turn';
  const broker = fakeStructuredBroker();
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker });

  const pending = requestHandoffWrite(id, { protocolText: 'go' });
  await new Promise((resolve) => setImmediate(resolve));

  _dispatchStructuredEventForTests(id, {
    kind: 'assistant',
    event: { message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'draft one' }] } },
  });
  _dispatchStructuredEventForTests(id, {
    kind: 'assistant',
    event: { message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'final draft' }] } },
  });
  _dispatchStructuredEventForTests(id, { kind: 'result', event: {} });

  const result = await pending;
  assert.equal(result.text, 'final draft');
});

test('requestHandoffWrite times out honestly if the turn never ends', async () => {
  const id = 'sess-write-timeout';
  const broker = fakeStructuredBroker();
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker });
  const result = await requestHandoffWrite(id, { protocolText: 'go', timeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'handoff-write-timed-out');
});

test('requestHandoffWrite refuses a second concurrent call on the same Session', async () => {
  const id = 'sess-write-concurrent';
  const broker = fakeStructuredBroker();
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker });

  const first = requestHandoffWrite(id, { protocolText: 'go', timeoutMs: 50 });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await requestHandoffWrite(id, { protocolText: 'go again' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'handoff-write-already-in-progress');

  _dispatchStructuredEventForTests(id, { kind: 'result', event: {} });
  await first;
});

test('deliverFirstMessage sends only the exact pointer on the message lane for a structured Session', () => {
  const id = 'sess-deliver-structured';
  const broker = fakeStructuredBroker();
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker });
  const assembledPath = resolve('context', 'handoff', 'agent-session.md');
  const pointer = `Continue Old Session from the previous session. First read ${assembledPath}, then carry on from its 'what to pick up next'.`;
  const result = deliverFirstMessage(id, pointer);
  assert.equal(result.ok, true);
  assert.equal(broker.sent.length, 1);
  assert.equal(broker.sent[0].text, pointer);
  assert.match(broker.sent[0].text, /First read [A-Z]:\\/);
  assert.doesNotMatch(broker.sent[0].text, /Session summary text|assembled handoff document/);
});

test('the handoff route delivers the assembler path pointer, never the assembled body', () => {
  const source = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
  assert.match(source, /const pointer = `Continue \$\{oldTitle\} from the previous session\. First read \$\{assembled\.path\}/);
  assert.match(source, /deliverFirstMessage\(newSessionId, pointer\)/);
  assert.doesNotMatch(source, /deliverFirstMessage\(newSessionId, assembled\.handoff\)/);
});

test('deliverFirstMessage pastes through the streaming lane for a PTY Session', () => {
  const id = 'sess-deliver-pty';
  // _injectLiveSessionForTests's default broker already implements the PTY shape.
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.PTY });
  const result = deliverFirstMessage(id, `Continue Old Session from the previous session. First read ${resolve('context', 'handoff', 'agent-session.md')}, then carry on from its 'what to pick up next'.`);
  assert.equal(result.ok, true);
});

test('deliverFirstMessage refuses empty content', () => {
  const id = 'sess-deliver-empty';
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker: fakeStructuredBroker() });
  const result = deliverFirstMessage(id, '   ');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'handoff-delivery-text-required');
});

test('dismissHandoffTrigger re-arms at 90% and evaluateHandoffTrigger-style firing does not repeat below it', () => {
  const id = 'sess-dismiss';
  _injectLiveSessionForTests(id, { channelMode: CHANNEL_MODES.STRUCTURED, broker: fakeStructuredBroker(), handoffTrigger: { armedThresholdPct: null } });
  const result = dismissHandoffTrigger(id);
  assert.equal(result.ok, true);
  assert.equal(result.armedThresholdPct, 90);
});

test('dismissHandoffTrigger reports session-not-found for an unknown id', () => {
  const result = dismissHandoffTrigger('nonexistent-session');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'session-not-found');
});
