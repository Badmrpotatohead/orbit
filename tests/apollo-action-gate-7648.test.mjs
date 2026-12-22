// #7648 - Apollo can use Orbit's action tools, each one approved by the operator.
//
// The four properties the gate has to hold:
//   1. a write tool call renders a card and does not run before Approve
//   2. Approve runs it once, with those exact arguments; a second Approve is a no-op
//   3. Deny returns a typed refusal and nothing runs
//   4. no secret value reaches the card, the model context or the audit log
//
// plus: exactly ONE confirmation gate exists for Apollo tool calls afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  APOLLO_BLOCKED_TOOL_NAMES,
  APOLLO_EXECUTOR_ONLY_READ_TOOL_NAMES,
  APOLLO_EXECUTOR_ONLY_WRITE_TOOL_NAMES,
  APOLLO_GATE_DECISIONS,
  APOLLO_SELF_GATED_TOOL_NAMES,
  apolloGateBlockedEnvelope,
  apolloGateDenialEnvelope,
  buildApolloActionGateCard,
  classifyApolloAction,
  redactApolloToolArguments,
  resolveApolloToolCall,
} from '../src/apollo/action-gate.js';
import { createApolloGateStore } from '../src/apollo/action-gate-store.js';
import { logApolloGateDecision } from '../src/apollo/audit.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { ORBIT_TOOL_DEFS } from '../src/tools.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverSrc = readFileSync(resolve(root, 'src/server.js'), 'utf8');
const dashboardSrc = readFileSync(resolve(root, 'src/dashboard.html'), 'utf8');

function makeGate() {
  const store = new Map();
  let seq = 0;
  const expired = [];
  const gate = createApolloGateStore({
    store,
    ttlMs: 1000,
    newApprovalId: () => `apollo:test-${++seq}`,
    // No real timers in tests: expiry is driven explicitly.
    schedule: (fn) => { expired.push(fn); return null; },
  });
  return { gate, store, expireAll: () => { for (const fn of expired.splice(0)) fn(); } };
}

// A stand-in for createToolExecutor: records every (name, args) it is asked to run.
function makeExecutor() {
  const calls = [];
  return {
    calls,
    execute(name, args) {
      calls.push({ name, args });
      return { ok: true };
    },
  };
}

test('classification: reads run, writes and destructive calls are gated, secret readers are refused', () => {
  assert.equal(classifyApolloAction('orbit_status', {}).decision, APOLLO_GATE_DECISIONS.RUN);
  assert.equal(classifyApolloAction('orbit_read_file', {}).decision, APOLLO_GATE_DECISIONS.RUN);
  assert.equal(classifyApolloAction('orbit_vault_list', {}).decision, APOLLO_GATE_DECISIONS.RUN);

  for (const name of ['orbit_write_file', 'orbit_vault_set', 'orbit_vercel_deploy', 'orbit_slack_notify', 'orbit_delete_file', 'orbit_queue_prompt']) {
    const decision = classifyApolloAction(name, {});
    assert.equal(decision.decision, APOLLO_GATE_DECISIONS.GATE, name);
    assert.equal(decision.requiresApproval, true, name);
  }

  // Deploy / send / delete / spend / vault / queue are the loud tier.
  assert.equal(classifyApolloAction('orbit_vercel_deploy', {}).tier, 'destructive');
  assert.equal(classifyApolloAction('orbit_slack_notify', {}).category, 'send');
  assert.equal(classifyApolloAction('orbit_delete_file', {}).category, 'delete');
  assert.equal(classifyApolloAction('orbit_vault_set', {}).category, 'vault');
  assert.equal(classifyApolloAction('orbit_queue_prompt', {}).category, 'queue');

  // Secret VALUE readers are never gateable: approving one would copy a
  // credential into the model context.
  for (const name of APOLLO_BLOCKED_TOOL_NAMES) {
    const decision = classifyApolloAction(name, {});
    assert.equal(decision.decision, APOLLO_GATE_DECISIONS.REJECT, name);
    assert.equal(decision.reason, 'secret_value_read_blocked', name);
  }

  // Unclassified names fail closed, not open.
  assert.equal(classifyApolloAction('orbit_some_future_tool', {}).decision, APOLLO_GATE_DECISIONS.GATE);
  assert.equal(classifyApolloAction('orbit_some_future_tool', {}).reason, 'unclassified_fail_closed');

  // A name Orbit does not define is refused before it can be staged.
  const known = new Set(ORBIT_TOOL_DEFS.map((def) => def.name));
  assert.equal(classifyApolloAction('orbit_not_a_tool', {}, { knownToolNames: known }).decision, APOLLO_GATE_DECISIONS.REJECT);
});

test('every ORBIT_TOOL_DEFS tool is classified by one inventory, never by fail-closed default', () => {
  const unclassified = ORBIT_TOOL_DEFS
    .map((def) => def.name)
    .filter((name) => classifyApolloAction(name, {}).reason === 'unclassified_fail_closed');
  assert.deepEqual(
    unclassified,
    [],
    'add the tool to MCP_READ_TOOL_NAMES / MCP_WRITE_TOOL_NAMES, or to the APOLLO_EXECUTOR_ONLY_* list in action-gate.js',
  );

  // The two supplementary lists exist only for executor-registry tools with no
  // MCP inventory entry. Anything already inventoried must not be duplicated.
  for (const name of [...APOLLO_EXECUTOR_ONLY_READ_TOOL_NAMES, ...APOLLO_EXECUTOR_ONLY_WRITE_TOOL_NAMES]) {
    assert.ok(!MCP_READ_TOOL_NAMES.has(name) && !MCP_WRITE_TOOL_NAMES.has(name), `${name} is already inventoried`);
  }
});

test('orbit_call_tool is unwrapped so the TARGET is gated, not the delegator', () => {
  const resolved = resolveApolloToolCall('orbit_call_tool', { name: 'orbit_vercel_deploy', args: { project: 'orbit' } });
  assert.equal(resolved.name, 'orbit_vercel_deploy');
  assert.deepEqual(resolved.args, { project: 'orbit' });
  assert.equal(resolved.delegatedFrom, 'orbit_call_tool');
  assert.equal(classifyApolloAction(resolved.name, resolved.args).decision, APOLLO_GATE_DECISIONS.GATE);

  // A read target still runs.
  const readTarget = resolveApolloToolCall('orbit_call_tool', { name: 'orbit_status', args: {} });
  assert.equal(classifyApolloAction(readTarget.name, readTarget.args).decision, APOLLO_GATE_DECISIONS.RUN);

  // Self-reference is left for the executor's own typed error.
  assert.equal(resolveApolloToolCall('orbit_call_tool', { name: 'orbit_call_tool' }).name, 'orbit_call_tool');
});

test('a mixed-mode tool is gated on its write branch and runs on its read branch', () => {
  assert.equal(classifyApolloAction('orbit_stash_resolve', { action: 'show' }).decision, APOLLO_GATE_DECISIONS.RUN);
  assert.equal(classifyApolloAction('orbit_stash_resolve', { action: 'pop' }).decision, APOLLO_GATE_DECISIONS.GATE);
  assert.equal(classifyApolloAction('orbit_stash_resolve', { action: 'drop' }).tier, 'destructive');
  assert.equal(classifyApolloAction('orbit_handoff', { mode: 'read' }).decision, APOLLO_GATE_DECISIONS.RUN);
  assert.equal(classifyApolloAction('orbit_handoff', { mode: 'write' }).decision, APOLLO_GATE_DECISIONS.GATE);
});

test('a write tool call renders a card with the tool name and exact arguments, and does not run', () => {
  const { gate, store } = makeGate();
  const executor = makeExecutor();
  const args = { project: 'orbit', path: 'src/x.js', content: 'hello' };
  const decision = classifyApolloAction('orbit_write_file', args);
  assert.equal(decision.decision, APOLLO_GATE_DECISIONS.GATE);

  const card = buildApolloActionGateCard({ name: 'orbit_write_file', args, projectSlug: 'orbit', classification: decision });
  assert.equal(card.params.tool, 'orbit_write_file');
  assert.deepEqual(card.arguments, args);
  assert.equal(card.action, 'Approve');
  assert.equal(card.cancel, 'Deny');
  assert.match(card.description, /Nothing runs until you approve/);

  const approvalId = gate.stage({
    binding: 'nativeToolCall',
    projectSlug: 'orbit',
    params: { name: 'orbit_write_file', params: args },
    confirmationCard: card,
    meta: { tool: 'orbit_write_file', tier: decision.tier, category: decision.category },
  });

  // Staged, not run.
  assert.equal(store.size, 1);
  assert.deepEqual(executor.calls, []);
  assert.ok(approvalId.startsWith('apollo:'));
});

test('Approve runs it once with identical arguments; a second Approve is a no-op', () => {
  const { gate } = makeGate();
  const executor = makeExecutor();
  const args = { project: 'orbit', target: 'production' };
  const approvalId = gate.stage({
    binding: 'nativeToolCall',
    projectSlug: 'orbit',
    params: { name: 'orbit_vercel_deploy', params: args },
    confirmationCard: buildApolloActionGateCard({ name: 'orbit_vercel_deploy', args, projectSlug: 'orbit' }),
    meta: { tool: 'orbit_vercel_deploy' },
  });

  const first = gate.take(approvalId);
  assert.ok(first);
  executor.execute(first.params.name, first.params.params);

  // Identical arguments: the server-held copy, not anything the renderer echoed.
  assert.deepEqual(executor.calls, [{ name: 'orbit_vercel_deploy', args }]);
  assert.equal(executor.calls[0].args, args);

  // Second Approve: nothing to take, nothing runs.
  const second = gate.take(approvalId);
  assert.equal(second, null);
  assert.equal(executor.calls.length, 1);
});

test('Deny returns a typed refusal and nothing runs', () => {
  const { gate } = makeGate();
  const executor = makeExecutor();
  const approvalId = gate.stage({
    binding: 'nativeToolCall',
    projectSlug: 'orbit',
    params: { name: 'orbit_slack_notify', params: { message: 'ship it' } },
    confirmationCard: buildApolloActionGateCard({ name: 'orbit_slack_notify', args: { message: 'ship it' }, projectSlug: 'orbit' }),
    meta: { tool: 'orbit_slack_notify' },
  });

  const denied = gate.deny(approvalId);
  assert.equal(denied.existed, true);
  assert.equal(denied.refusal.declined, true);
  assert.equal(denied.refusal.status, 'failed_terminal');
  assert.equal(denied.refusal.reason, 'user_denied');
  assert.equal(denied.refusal.code, 'APOLLO_ACTION_DENIED');
  assert.equal(denied.refusal.tool, 'orbit_slack_notify');
  assert.match(denied.refusal.summary, /did not run/);

  // Approving after a Deny is impossible, and nothing ever executed.
  assert.equal(gate.take(approvalId), null);
  assert.deepEqual(executor.calls, []);

  // Denying an id that was never staged still yields a typed refusal, not a throw.
  const unknown = gate.deny('apollo:never-existed');
  assert.equal(unknown.existed, false);
  assert.equal(unknown.refusal.declined, true);
});

test('an expired approval is audited and cannot be approved afterwards', () => {
  const { gate, expireAll } = makeGate();
  const approvalId = gate.stage({
    binding: 'nativeToolCall',
    params: { name: 'orbit_write_file', params: {} },
    confirmationCard: buildApolloActionGateCard({ name: 'orbit_write_file', args: {} }),
    meta: { tool: 'orbit_write_file' },
  });
  expireAll();
  assert.equal(gate.take(approvalId), null);
});

test('vault values never reach the card, the model context or the audit log', () => {
  const secret = 'sk-livesecretvalue0123456789abcdef';
  const args = { service: 'vercel', label: 'deploy token', value: secret };

  const card = buildApolloActionGateCard({ name: 'orbit_vault_set', args, projectSlug: 'orbit' });
  const cardJson = JSON.stringify(card);
  assert.ok(!cardJson.includes(secret), 'the secret must not appear in the card');
  assert.equal(card.arguments.value, '[REDACTED]');
  assert.equal(card.arguments.service, 'vercel');
  assert.match(card.impact, /never shown here and never sent to the model/);

  // The redactor covers secret-named keys, per-tool value arguments, and
  // credential-shaped strings hidden in an innocuous key.
  const redacted = redactApolloToolArguments({
    api_key: secret,
    token: secret,
    note: `Authorization: Bearer ${secret}`,
    nested: { password: secret, harmless: 'fine' },
  }, 'orbit_write_file');
  const redactedJson = JSON.stringify(redacted);
  assert.ok(!redactedJson.includes(secret), redactedJson);
  assert.equal(redacted.nested.harmless, 'fine');

  // Audit log: the same redacted arguments, and a second key-name pass on top.
  const lines = [];
  logApolloGateDecision({
    tool: 'orbit_vault_set',
    decision: 'approved',
    tier: 'destructive',
    category: 'vault',
    projectSlug: 'orbit',
    approvalId: 'apollo:test-1',
    parameters: card.arguments,
  }, (line) => lines.push(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[apollo-action-gate\] /);
  assert.ok(!lines[0].includes(secret), lines[0]);
  const logged = JSON.parse(lines[0].replace('[apollo-action-gate] ', ''));
  assert.equal(logged.decision, 'approved');
  assert.equal(logged.tool, 'orbit_vault_set');
  assert.equal(logged.parameters.value, '[REDACTED]');

  // And the model is told why, without being given the value.
  const blocked = apolloGateBlockedEnvelope('orbit_vault_get');
  assert.equal(blocked.declined, true);
  assert.match(blocked.summary, /secret values/);
  assert.ok(!JSON.stringify(blocked).includes(secret));
});

test('every approved and denied call is logged through the existing Apollo audit sink', () => {
  const lines = [];
  const base = {
    tool: 'orbit_vercel_deploy',
    tier: 'destructive',
    category: 'deploy',
    projectSlug: 'orbit',
    approvalId: 'apollo:test-9',
    parameters: { project: 'orbit', target: 'production' },
    conversationId: 'conv-1',
    turnId: 'turn-1',
  };
  for (const decision of ['staged', 'approved', 'denied', 'expired', 'blocked']) {
    logApolloGateDecision({ ...base, decision }, (line) => lines.push(line));
  }
  assert.equal(lines.length, 5);
  const decisions = lines.map((line) => JSON.parse(line.replace('[apollo-action-gate] ', '')).decision);
  assert.deepEqual(decisions, ['staged', 'approved', 'denied', 'expired', 'blocked']);
  for (const line of lines) {
    const entry = JSON.parse(line.replace('[apollo-action-gate] ', ''));
    assert.equal(entry.conversationId, 'conv-1');
    assert.equal(entry.turnId, 'turn-1');
    assert.ok(entry.at, 'every audit entry carries a timestamp');
  }

  // A malformed entry is reported, not silently dropped.
  const bad = [];
  logApolloGateDecision({ decision: 'approved' }, (line) => bad.push(line));
  assert.match(bad[0], /^\[apollo-action-error\] /);
});


