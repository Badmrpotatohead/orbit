#!/usr/bin/env node
// ============================================================
// Orbit — a fake agent that speaks the Agent Client Protocol
// ============================================================
// The ACP counterpart of `fake-structured-agent.mjs`, and it carries the same warning:
// what it rehearses is ORBIT'S authority layer over a message channel — that the
// handshake completes, that a permission request reaches the register, that an answer
// built from Orbit's record reaches the agent as the agent's own option id, that a
// cancel settles a turn. None of that is a claim about any vendor's CLI.
//
// WHAT IT CANNOT PROVE is that the real protocol still looks like this. The frame shapes
// below are transcribed from REAL captures committed under `context/audits/acp-samples/`
// — OpenCode 1.18.18 on 2026-09-05 — and nothing here was written from a specification.
// When a vendor changes shape, this fixture keeps passing and the capture is what tells
// you. Re-capture with `scripts/agent-sessions-acp-capture.mjs` under supervision.
//
// It answers requests by id and never invents one, because the client's ability to
// match a response to its own request is exactly what the rehearsal is checking.

const emit = (frame) => { process.stdout.write(`${JSON.stringify(frame)}\n`); };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The fixture reports its own argv on the handshake so the rehearsal can assert that the
// MEASURED invocation reached the process rather than trusting it was assembled right.
const ARGV = process.argv.slice(2);
const SESSION_ID = process.env.ORBIT_FAKE_ACP_SESSION_ID || 'ses_fake_acp_0001';
const DECLARED_MODEL = process.env.ORBIT_FAKE_ACP_MODEL === ''
  ? null
  : (process.env.ORBIT_FAKE_ACP_MODEL || 'fake-acp/declared-model');

let promptCount = 0;
let cancelled = false;
let outstandingPrompt = null;
let permissionRequestId = 0;
// Set when the fixture is waiting for the client's answer to a permission request.
let awaitingPermission = null;

function update(update_) {
  emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION_ID, update: update_ } });
}

function settle(id, stopReason) {
  outstandingPrompt = null;
  emit({ jsonrpc: '2.0', id, result: { stopReason, usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } } });
}

async function runTurn(id, text) {
  outstandingPrompt = id;
  cancelled = false;

  if (/count/i.test(text)) {
    // A long turn, so a cancel has something to land in the middle of.
    for (let n = 1; n <= 40 && !cancelled; n += 1) {
      update({ sessionUpdate: 'agent_message_chunk', messageId: `msg_${id}`, content: { type: 'text', text: `${n}\n` } });
      await delay(40);
    }
    settle(id, cancelled ? 'cancelled' : 'end_turn');
    return;
  }

  // Reasoning first. Orbit does not render it, and the rehearsal asserts that.
  update({ sessionUpdate: 'agent_thought_chunk', messageId: `thought_${id}`, content: { type: 'text', text: 'thinking about it' } });

  const toolCallId = `call_${id}`;
  update({ sessionUpdate: 'tool_call', toolCallId, title: 'bash', kind: 'execute', status: 'pending', locations: [], rawInput: {} });
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: 'in_progress',
    kind: 'execute',
    title: 'echo orbit-acp-rehearsal',
    locations: [],
    rawInput: { command: 'echo orbit-acp-rehearsal' },
  });

  // The permission request, in the exact shape the capture recorded — including a
  // numeric id that starts at zero, which is the detail a truthiness check gets wrong.
  const permissionId = permissionRequestId++;
  awaitingPermission = { id: permissionId, promptId: id, toolCallId };
  emit({
    jsonrpc: '2.0',
    id: permissionId,
    method: 'session/request_permission',
    params: {
      sessionId: SESSION_ID,
      toolCall: {
        toolCallId,
        title: 'echo orbit-acp-rehearsal',
        kind: 'execute',
        status: 'pending',
        locations: [],
        rawInput: { command: 'echo orbit-acp-rehearsal' },
      },
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ],
    },
  });
}

/** The client answered a permission request. Finish the tool call the way it said. */
function resumeAfterPermission(optionId) {
  const pending = awaitingPermission;
  awaitingPermission = null;
  if (!pending) return;
  const allowed = optionId === 'once' || optionId === 'always';
  if (allowed) {
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: pending.toolCallId,
      status: 'completed',
      title: 'echo orbit-acp-rehearsal',
      content: [{ type: 'content', content: { type: 'text', text: 'orbit-acp-rehearsal\n' } }],
      rawOutput: { output: 'orbit-acp-rehearsal\n', metadata: { exit: 0 } },
    });
    update({ sessionUpdate: 'agent_message_chunk', messageId: `msg_${pending.promptId}`, content: { type: 'text', text: 'orbit-acp-rehearsal' } });
  } else {
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: pending.toolCallId,
      status: 'failed',
      title: 'echo orbit-acp-rehearsal',
      content: [{ type: 'content', content: { type: 'text', text: 'The user rejected this call.' } }],
    });
    update({ sessionUpdate: 'agent_message_chunk', messageId: `msg_${pending.promptId}`, content: { type: 'text', text: 'Understood, I will not run it.' } });
  }
  update({ sessionUpdate: 'usage_update', used: 1234, size: 200000, cost: { amount: 0, currency: 'USD' } });
  settle(pending.promptId, 'end_turn');
}

function handle(frame) {
  // A response to a request THIS process sent — today only the permission request.
  if (frame.method === undefined && frame.id !== undefined) {
    if (awaitingPermission && frame.id === awaitingPermission.id) {
      resumeAfterPermission(frame.result?.outcome?.optionId);
    }
    return;
  }
  if (frame.method === 'initialize') {
    emit({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } },
        authMethods: [],
        agentInfo: { name: 'Fake ACP Agent', version: 'fixture-1' },
        // Not part of ACP; the rehearsal reads it to assert the invocation arrived.
        _orbitArgv: ARGV,
      },
    });
    return;
  }
  if (frame.method === 'session/new') {
    emit({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        sessionId: SESSION_ID,
        // The model an agent declares, in the place the capture found it. Blank
        // ORBIT_FAKE_ACP_MODEL omits it entirely, which is how the rehearsal proves the
        // "model not reported by this agent" path is reached rather than assumed.
        configOptions: DECLARED_MODEL
          ? [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: DECLARED_MODEL, options: [] }]
          : [],
      },
    });
    return;
  }
  if (frame.method === 'session/prompt') {
    promptCount += 1;
    const text = (frame.params?.prompt || [])
      .filter(block => block?.type === 'text')
      .map(block => block.text).join('');
    void runTurn(frame.id, text);
    return;
  }
  if (frame.method === 'session/cancel') {
    cancelled = true;
    // If a permission request is outstanding, a cancel abandons it rather than
    // answering it — nobody decided, and the fixture must not pretend somebody did.
    if (awaitingPermission) { awaitingPermission = null; }
    if (outstandingPrompt !== null) settle(outstandingPrompt, 'cancelled');
    return;
  }
  if (frame.method && frame.id !== undefined) {
    emit({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'not implemented in the fixture' } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let frame = null;
    try { frame = JSON.parse(line); } catch { continue; }
    try { handle(frame); } catch { /* a fixture fault must not kill the stream */ }
  }
});
process.stdin.on('end', () => { process.exit(0); });

// Diagnostics on stderr, exactly as a real CLI would — the channel keeps a bounded tail
// of it and the rehearsal asserts none of it reaches the conversation.
process.stderr.write(`fake-acp-agent ready prompts=${promptCount}\n`);
