// ============================================================
// Orbit — the Agent Session launch must leave the agent ASKING
// ============================================================
// Orbit holds no permission policy (audit-022). The agent decides when to ask, the human
// decides the answer, and Orbit carries both. That arrangement has exactly one structural
// requirement, and this file is it: **the agent has to actually ask.**
//
// Claude Code launched with `--permission-mode bypassPermissions` never does. It decides
// for itself, no `control_request` is ever written, `permission-broker.js` is never
// consulted, and on the conversation channel — which has no terminal for the CLI to draw
// its own prompt on — the user simply never learns a permission question existed. Not a
// refusal, not a silent approval they could audit afterwards: no trace at all.
//
// That is not hypothetical. `adapterAuthority()` in `src/harness-permissions.js` returns
// exactly that flag for its `full-access` value, and it is the obvious function to reach
// for whenever someone wires per-harness settings into a launch. Doing so would remove
// the user from the loop entirely while every other test kept passing, because nothing
// else asserts the connection between "the agent asks" and "a person answers".
//
// The two paths want opposite things for good reasons. An unattended queue run has no
// human to ask, so deciding for itself is correct there. An Agent Session is a person
// sitting in front of it. One import is all that separates them.
//
// #8595 UPDATE: that decision was made. A Full Access Claude Session now adds
// `--permission-mode bypassPermissions` per launch (structuredPermissionArgsFor) and the
// header chip says so. STRUCTURED_MODE_ARGS itself stays ask-first, which is what this
// file still guards; see agent-sessions-full-access-bypass-8595.test.mjs.
//
// If a future change genuinely needs an Agent Session's agent to decide for itself, that
// is a real product decision and it means saying so in the UI — not quietly arriving at
// it by importing the wrong helper.
//
// Run: node scripts/run-electron-node-test.mjs --test-force-exit \
//        tests/agent-sessions-ask-reaches-a-human.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STRUCTURED_MODE_ARGS,
  structuredModeSupportFor,
} from '../src/agent-sessions/recorded-outcomes.js';
import { adapterAuthority } from '../src/harness-permissions.js';
import { DECISIONS, createPermissionRegister } from '../src/agent-sessions/permission-broker.js';

// Flags that take the decision away from the human, by name. Each one means "the agent
// answers its own permission questions", which on a conversation channel means the
// question is never seen.
const SILENCES_THE_ASK = Object.freeze([
  '--settings',
  '--allowedTools',
  '--disallowedTools',
  '--permission-mode',
  '--yolo',
  '--auto',
  '--always-approve',
  '--sandbox',
  'bypassPermissions',
  '--dangerously-skip-permissions',
  '--yolo',
  '--always-approve',
  '--dangerously-bypass-approvals-and-sandbox',
]);

test('the Agent Session invocation routes permission decisions to Orbit', () => {
  const at = STRUCTURED_MODE_ARGS.indexOf('--permission-prompt-tool');
  assert.ok(at >= 0, 'without this flag the agent never asks Orbit anything');
  assert.equal(STRUCTURED_MODE_ARGS[at + 1], 'stdio',
    'the asks have to arrive on the stream the broker reads');
});

test('the Agent Session invocation carries nothing that stops the agent asking', () => {
  for (const flag of SILENCES_THE_ASK) {
    assert.equal(STRUCTURED_MODE_ARGS.includes(flag), false,
      `"${flag}" would make the agent decide for itself, and on a conversation channel `
      + 'the user would never learn the question was asked');
  }
});

test('and neither does the invocation actually resolved for the launchable runner', () => {
  const support = structuredModeSupportFor('claude-code');
  assert.equal(support.supported, true);
  for (const flag of SILENCES_THE_ASK) {
    assert.equal(support.args.includes(flag), false, `resolved args must not carry ${flag}`);
  }
});

test('the queue path DOES pass such a flag — which is why this file exists', () => {
  // Not a complaint about the queue path: an unattended run has no human to ask, so
  // deciding for itself is the correct behaviour there. The point is that the two paths
  // want opposite things, and the function that serves one is one import away from
  // removing the person from the other.
  const unattended = adapterAuthority({ runner: 'claude', posture: 'full-access', interactive: true });
  assert.deepEqual(unattended.args, ['--permission-mode', 'bypassPermissions'],
    'if this ever stops being true, re-read whether this test still guards anything');

  const asking = adapterAuthority({ runner: 'claude', posture: 'ask', interactive: true });
  assert.deepEqual(asking.args, [],
    'the narrow value already leaves the agent asking, which is what Agent Sessions need');
});

test('and Orbit itself holds no policy that could answer in the human\'s place', () => {
  // The other half of the same guarantee. Even with the agent asking, a register that
  // could answer on its own behalf would put the user back out of the loop — which is
  // exactly what posture and standing grants did before they were removed.
  const register = createPermissionRegister();
  assert.deepEqual(Object.keys(DECISIONS).sort(), ['ALLOW', 'DENY'],
    'a third decision meaning "and remember this" is a policy Orbit must not hold');
  for (const name of ['setPosture', 'posture', 'listGrants', 'revokeGrant']) {
    assert.equal(typeof register[name], 'undefined',
      `${name} would let Orbit answer without a person; it must not exist`);
  }

  const registered = register.register({
    type: 'control_request',
    request_id: 'req-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      input: { file_path: 'probe.txt' },
      permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits' }],
    },
  });
  assert.equal(registered.ok, true);
  assert.equal(registered.autoApprovable, undefined,
    'nothing may report an ask as answerable without a human');
  assert.equal(register.listPending().length, 1,
    'the ask stays pending until a person answers it');
});
