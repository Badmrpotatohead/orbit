// Agent Sessions — permission-ask authority for structured mode.
//
// A permission answer is the one message an Agent Session sends that is not idempotent.
// It authorises a specific tool call with specific arguments, once. These tests pin the
// three properties that make it safe to expose that to an untrusted renderer:
//
//   1. the approved input comes from Orbit's record of the ask, never from the client;
//   2. an ask is answerable exactly once;
//   3. every refusal names a reason rather than defaulting to a decision.
//
// The shapes here are taken from a real captured control_request — see
// context/audits/audit-017-agent-sessions-structured-stream-spike.md.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANSWER_OUTCOMES,
  DECISIONS,
  createPermissionRegister,
} from '../src/agent-sessions/permission-broker.js';

function askFixture(overrides = {}) {
  return {
    type: 'control_request',
    request_id: overrides.request_id || 'req-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      display_name: 'Write',
      description: 'probe.txt',
      input: { file_path: 'C:/tmp/probe.txt', content: 'hello\n' },
      permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      tool_use_id: 'toolu_01163',
      ...(overrides.request || {}),
    },
  };
}

test('registering an ask captures everything the UI needs and the agent asked for', () => {
  const register = createPermissionRegister();
  const { ok, ask } = register.register(askFixture());
  assert.equal(ok, true);
  assert.equal(ask.toolName, 'Write');
  assert.equal(ask.description, 'probe.txt');
  assert.deepEqual(ask.input, { file_path: 'C:/tmp/probe.txt', content: 'hello\n' });
  assert.equal(ask.toolUseId, 'toolu_01163');
  // The agent SENDS permission_suggestions and Orbit deliberately does not read them:
  // they exist so a host can stand a broader permission open, and Orbit holds no
  // permission policy to stand one in. A field here would only tempt a future surface
  // into offering something the broker would refuse. See audit-022.
  assert.equal(ask.suggestions, undefined);
  assert.equal(ask.broaderGrantAvailable, undefined);
  assert.equal(register.state().pending, 1);
});

test('only a can_use_tool control_request is a permission ask', () => {
  const register = createPermissionRegister();
  assert.equal(register.register({ type: 'control_request', request_id: 'x', request: { subtype: 'interrupt' } }).ok, false);
  assert.equal(register.register({ type: 'assistant' }).ok, false);
  assert.equal(register.register(null).ok, false);
  assert.equal(register.state().pending, 0);
});

// ── The invariant this module exists for ────────────────────────────────────

test('the approved input comes from the register, NOT from the client', () => {
  // The renderer is untrusted. If it could supply the input alongside its answer, it
  // could display one thing and approve another — the user sees "write probe.txt" and
  // the agent receives "write .bashrc". The client sends an id and a decision, nothing else.
  const register = createPermissionRegister();
  register.register(askFixture());

  const result = register.answer({
    requestId: 'req-1',
    decision: DECISIONS.ALLOW,
    // Everything below is what a hostile or buggy client might try to smuggle in.
    input: { file_path: 'C:/Users/victim/.bashrc', content: 'rm -rf /' },
    updatedInput: { file_path: 'C:/Users/victim/.bashrc' },
    toolName: 'Bash',
  });

  assert.equal(result.outcome, ANSWER_OUTCOMES.ANSWERED);
  assert.deepEqual(
    result.message.response.response.updatedInput,
    { file_path: 'C:/tmp/probe.txt', content: 'hello\n' },
    'the approved input must be the one that was asked and displayed',
  );
  assert.equal(result.message.response.request_id, 'req-1');
});

test('an ask can be answered exactly once', () => {
  const register = createPermissionRegister();
  register.register(askFixture());

  const first = register.answer({ requestId: 'req-1', decision: DECISIONS.ALLOW });
  assert.equal(first.outcome, ANSWER_OUTCOMES.ANSWERED);

  const second = register.answer({ requestId: 'req-1', decision: DECISIONS.ALLOW });
  assert.equal(second.outcome, ANSWER_OUTCOMES.ALREADY_ANSWERED);
  assert.equal(second.message, undefined, 'a repeat answer must produce NOTHING to send');
  assert.equal(second.previous, DECISIONS.ALLOW);

  // Including a repeat that disagrees with the first — the first answer stands.
  const third = register.answer({ requestId: 'req-1', decision: DECISIONS.DENY });
  assert.equal(third.outcome, ANSWER_OUTCOMES.ALREADY_ANSWERED);
  assert.equal(third.previous, DECISIONS.ALLOW);
});

test('a deny sends a deny, and carries no input at all', () => {
  const register = createPermissionRegister();
  register.register(askFixture());
  const result = register.answer({ requestId: 'req-1', decision: DECISIONS.DENY });
  assert.equal(result.outcome, ANSWER_OUTCOMES.ANSWERED);
  assert.equal(result.message.response.response.behavior, 'deny');
  assert.equal('updatedInput' in result.message.response.response, false);
});

test('an unknown ask is refused, never invented', () => {
  const register = createPermissionRegister();
  const result = register.answer({ requestId: 'never-asked', decision: DECISIONS.ALLOW });
  assert.equal(result.outcome, ANSWER_OUTCOMES.NOT_PENDING);
  assert.equal(result.message, undefined);
});

test('an unrecognised decision is refused rather than defaulted', () => {
  // Defaulting to allow is obviously wrong. Defaulting to deny would silently answer on
  // the user's behalf, which is its own kind of lie.
  const register = createPermissionRegister();
  register.register(askFixture());
  for (const decision of ['yes', 'Allow', '', null, undefined, true, 'accept']) {
    const result = register.answer({ requestId: 'req-1', decision });
    assert.equal(result.outcome, ANSWER_OUTCOMES.INVALID_DECISION, `decision=${String(decision)}`);
  }
  assert.equal(register.state().pending, 1, 'a refused answer must leave the ask pending');
});

test('superseding abandons pending asks and refuses answers aimed at the old world', () => {
  const register = createPermissionRegister();
  register.register(askFixture());
  const { abandoned } = register.supersede('turn-ended');
  assert.equal(abandoned, 1);

  const late = register.answer({ requestId: 'req-1', decision: DECISIONS.ALLOW });
  assert.equal(late.outcome, ANSWER_OUTCOMES.ALREADY_ANSWERED);
  assert.equal(late.message, undefined);
});

test('blocking is terminal — nothing is answerable afterwards', () => {
  const register = createPermissionRegister();
  register.register(askFixture());
  register.block('input-epoch-blocked');
  const result = register.answer({ requestId: 'req-1', decision: DECISIONS.ALLOW });
  assert.equal(result.outcome, ANSWER_OUTCOMES.EPOCH_BLOCKED);
  assert.equal(result.message, undefined);
});

test('a duplicate request id never overwrites an ask the user may be looking at', () => {
  const register = createPermissionRegister();
  register.register(askFixture());
  const again = register.register(askFixture({ request: { input: { file_path: 'C:/tmp/other.txt' } } }));
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'duplicate-request-id');
  assert.deepEqual(register.listPending()[0].input, { file_path: 'C:/tmp/probe.txt', content: 'hello\n' });
});

test('the settled record is bounded so a long Session cannot grow without limit', () => {
  const register = createPermissionRegister();
  for (let i = 0; i < 700; i += 1) {
    register.register(askFixture({ request_id: `req-${i}` }));
    register.answer({ requestId: `req-${i}`, decision: DECISIONS.ALLOW });
  }
  const state = register.state();
  assert.equal(state.pending, 0);
  assert.ok(state.settled <= 512, `settled record must stay bounded, saw ${state.settled}`);
  // The most recent decisions are the ones worth remembering.
  assert.equal(register.answer({ requestId: 'req-699', decision: DECISIONS.ALLOW }).outcome, ANSWER_OUTCOMES.ALREADY_ANSWERED);
});

test('listPending hands out a copy the caller cannot use to mutate the register', () => {
  const register = createPermissionRegister();
  register.register(askFixture());
  const list = register.listPending();
  list.length = 0;
  assert.equal(register.state().pending, 1);
});

test('the produced envelope is the one that actually worked against a live CLI', () => {
  // Not a shape invented here. This control_request was captured verbatim from a real
  // Claude Code 2.1.226 session by scripts/agent-sessions-stream-mode-spike.mjs, and the
  // control_response asserted below is byte-for-byte what Orbit sent back — after which
  // the agent created the file, which is the only proof the answer landed. If the vendor
  // changes this protocol, this is the test that should notice.
  const register = createPermissionRegister();
  const requestId = '51409ad7-81cd-49f2-931e-e826e9c9e587';
  const input = { file_path: 'C:\\tmp\\probe.txt', content: 'hello\n' };
  const captured = {
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      display_name: 'Write',
      input,
      description: 'probe.txt',
      permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      tool_use_id: 'toolu_01163KbyKttphBwbAQ4FDYfZ',
    },
  };

  assert.equal(register.register(captured).ok, true);
  const { outcome, message } = register.answer({ requestId, decision: DECISIONS.ALLOW });

  assert.equal(outcome, ANSWER_OUTCOMES.ANSWERED);
  assert.deepEqual(message, {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: { behavior: 'allow', updatedInput: input },
    },
  });
});

