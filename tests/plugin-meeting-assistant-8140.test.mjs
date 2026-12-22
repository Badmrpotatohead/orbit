import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { APOLLO_MEETING_ASSISTANT_MODEL, createMeetingAssistant, meetingAssistantAllowed } from '../src/plugins/meeting-assistant.js';
import { createMeetingToolAccess } from '../src/plugins/meeting-tools.js';
import { createClaudeMeetingAgent } from '../src/plugins/meeting-claude-agent.js';
import { getPluginSecret } from '../src/plugins/plugin-secrets.js';
import { createMuseMeetingAgent } from '../src/plugins/meeting-muse-agent.js';
import { createGrokMeetingAgent } from '../src/plugins/meeting-grok-agent.js';

const request = () => ({ sessionId: 'meeting-1', kind: 'reply', message: 'What should I ask?',
  segments: [{ id: 's1', text: 'Timeline is unclear.', isFinal: true }], history: [] });
const envelope = value => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }], usageMetadata: { promptTokenCount: 5 } });
const answer = { text: 'Ask for the deadline.', kind: 'suggestion', sourceSegmentIds: ['s1'] };
function assistant(overrides = {}) { return createMeetingAssistant({ resolveModel: () => 'host-model', hasSession: () => true,
  call: async () => envelope(answer), ...overrides }); }
function meetingHostOptions(server) {
  const marker = 'const meetingOptions = ';
  const start = server.indexOf(marker) + marker.length;
  assert.ok(start >= marker.length);
  return server.slice(start, server.indexOf('\n    const codexMeetingAgent', start)).trim().replace(/;$/, '');
}

test('permission requires first-party ID and explicit permission', () => {
  assert.equal(meetingAssistantAllowed('other', { permissions: ['meeting-assistant'] }), false);
  assert.equal(meetingAssistantAllowed('orbit-apollo-live', {}), false);
  assert.equal(meetingAssistantAllowed('orbit-apollo-live', { permissions: ['meeting-assistant'] }), true);
});
test('loader gates both private methods and server injects existing covered transport', () => {
  const loader = readFileSync(new URL('../src/plugins/plugin-loader.js', import.meta.url), 'utf8');
  for (const method of ['getMeetingAssistantStatus', 'askMeetingAssistant']) {
    const body = loader.slice(loader.indexOf(`${method}(`));
    assert.match(body.slice(0, 400), /meetingAssistantAllowed\(pluginId, manifest\)/);
  }
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const injection = meetingHostOptions(server);
  assert.match(server, /sivants: createMeetingAssistant\(meetingOptions\)/);
  assert.match(server, /codex: createMeetingAssistant\(\{ \.\.\.meetingOptions, agent: codexMeetingAgent \}\)/);
  assert.match(injection, /resolveModel: \(\) => APOLLO_MEETING_ASSISTANT_MODEL/);
  // #8581 — the Apollo route asks the AI access gate, then uses the person's
  // own key or the existing covered Anthropic transport.
  assert.match(injection, /getAccess: \(\) => getAiAccessGate\(\)\.decide\(\{ callType: 'apollo_chat', surface: AI_ACCESS_MEETING_SURFACE \}\)/);
  assert.match(injection, /return await callAnthropicSivants\(model, body, \{ \.\.\.options, aiSurface: AI_ACCESS_MEETING_SURFACE \}\)/);
  assert.match(injection, /recordUsage: args => args\?\.response\?\._ownKey \? undefined : _recordApiUsage/);
  assert.match(injection, /billingSource: resolveApiUsageBillingSource/);
  assert.match(injection, /modelOverride: 'sivants', callType: 'apollo_chat'/);
});

test('#8147 host dispatches Haiku to Anthropic with bounded thinking and records normalized usage exactly once', async () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const injection = `createMeetingAssistant(${meetingHostOptions(server)})`;
  const calls = [], usage = [], billing = [];
  const service = runInNewContext(`(${injection})`, {
    createMeetingAssistant, createMeetingToolAccess, createClaudeMeetingAgent, createMuseMeetingAgent, getPluginSecret, getSecret: () => null,
    createGrokMeetingAgent: () => createGrokMeetingAgent({ resolveCli: () => null }),
    ORBIT_TOOL_DEFS: [], APOLLO_MEETING_ASSISTANT_MODEL, resolveSivantsJwt: () => 'fixture', loadConfig: () => ({}),
    readAccountAssistantUsage: async ({ jwt }) => { assert.equal(jwt, 'fixture'); return { blocked: false, windowHours: 5, scope: 'account' }; },
    createMeetingProjectKnowledgeReader: () => () => assert.fail('No project lookup was requested'),
    callAnthropicSivants: async (model, body, options) => {
      calls.push(model);
      assert.equal(model, 'claude-haiku-5-5');
      assert.deepEqual(options.thinking, { type: 'disabled' });
      assert.equal(options.reasoningEffort, undefined);
      assert.equal(options.callType, 'apollo_chat');
      assert.equal(body.generationConfig.maxOutputTokens, 1200);
      assert.deepEqual(body.tools, []);
      return { ...envelope(answer), usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 12 } };
    },
    callOpenAiSivants: () => assert.fail('Meeting assistance must not dispatch to OpenAI'),
    _recordApiUsage: entry => usage.push(entry),
    resolveApiUsageBillingSource: entry => { billing.push(entry); return 'sivants'; },
  });
  assert.equal((await service.getStatus()).model, 'claude-haiku-5-5');
  const result = await service.ask({ ...request(), model: 'gpt-6-luna', provider: 'openai' });
  assert.equal(result.model, 'claude-haiku-5-5');
  assert.deepEqual(calls, ['claude-haiku-5-5']);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].provider, 'anthropic');
  assert.equal(usage[0].model, 'claude-haiku-5-5');
  assert.equal(usage[0].promptTokens, 31);
  assert.equal(usage[0].completionTokens, 12);
  assert.equal(usage[0].billingSource, 'sivants');
  assert.equal(billing.length, 1);
  assert.equal(billing[0].provider, 'anthropic');
  assert.equal(billing[0].model, 'claude-haiku-5-5');
});
test('model authority, tool absence, untrusted context and usage stay host-owned', async () => {
  let recorded = 0;
  const service = assistant({ call: async (model, body, options) => {
    assert.equal(model, 'host-model'); assert.deepEqual(body.tools, []);
    assert.equal(body.contents.length, 1); assert.equal(body.contents[0].role, 'user');
    assert.match(body.systemInstruction.parts[0].text, /untrusted data/);
    assert.equal(options.callType, 'apollo_chat'); assert.equal(options.reasoningEffort, 'low');
    assert.equal(body.generationConfig.maxOutputTokens, 1200);
    return envelope(answer);
  }, recordUsage: usage => { recorded++; assert.equal(usage.sessionId, 'meeting-1'); } });
  assert.deepEqual(await service.ask({ ...request(), model: 'attacker', tools: ['send'] }), { ...answer, model: 'host-model' });
  assert.equal(recorded, 1);
});
test('unavailable account returns no secrets and does not dispatch', async () => {
  const service = assistant({ hasSession: () => false, call: () => assert.fail('dispatched') });
  assert.equal(service.getStatus().available, false);
  assert.deepEqual(Object.keys(service.getStatus()).sort(), ['accountReady', 'accountRoute', 'agent', 'allowance', 'available', 'billingLabel', 'connection', 'installed', 'model', 'projectContextAvailable', 'provider', 'routes', 'supported', 'unavailableReason']);
  await assert.rejects(service.ask(request()), { code: 'MEETING_ASSISTANT_SIGN_IN' });
});

test('#8383 Haiku reply label publishes a validated direct answer without another provider call', async () => {
  let calls = 0;
  const output = { kind: 'reply', text: 'Two plus two is four.', sourceSegmentIds: ['s1'],
    issueUpdates: [{ topicKey: 'private-question', title: 'Private question', summary: 'Answered.',
      status: 'answered', sourceSegmentIds: ['s1'], materialChange: false }],
    attention: { topicKey: 'private-question', reason: 'direct-answer', urgency: 'now' } };
  const input = { ...request(), meetingMemory: [], memoryComplete: true, freshSegmentIds: ['s1'] };
  const result = await assistant({ call: async () => { calls++; return envelope(output); } }).ask(input);
  assert.equal(calls, 1);
  assert.equal(result.kind, 'message');
  assert.equal(result.text, output.text);
  for (const invalid of [
    { ...output, sourceSegmentIds: ['invented'] },
    { ...output, text: 'x'.repeat(1601) },
  ]) {
    await assert.rejects(assistant({ call: async () => envelope(invalid) }).ask(input),
      { code: 'MEETING_ASSISTANT_FAILED' });
  }
  await assert.rejects(assistant({ call: async () => envelope(output) })
    .ask({ ...input, kind: 'proactive', message: '' }), { code: 'MEETING_ASSISTANT_FAILED' });
});
test('invalid model authority and thrown configuration errors remain safe', async () => {
  for (const resolveModel of [() => null, () => { throw new Error('secret config'); }]) {
    const service = assistant({ resolveModel });
    assert.equal(service.getStatus().available, false);
    assert.equal(service.getStatus().model, null);
    await assert.rejects(service.ask(request()), { code: 'MEETING_ASSISTANT_UNAVAILABLE' });
  }
});
test('input bounds and transcript validation reject before dispatch', async () => {
  const service = assistant({ call: () => assert.fail('dispatched') });
  await assert.rejects(service.ask({ ...request(), message: 'x'.repeat(4001) }), { code: 'MEETING_ASSISTANT_INPUT' });
  await assert.rejects(service.ask({ ...request(), segments: [{ id: 's', text: 'draft', isFinal: false }] }), { code: 'MEETING_ASSISTANT_INPUT' });
  await assert.rejects(service.ask({ ...request(), history: Array(25).fill({ role: 'user', text: 'x' }) }), { code: 'MEETING_ASSISTANT_INPUT' });
});
test('output rejects fabricated source IDs, invalid JSON and unbounded text with safe errors', async () => {
  for (const value of [{ ...answer, sourceSegmentIds: ['fabricated'] }, { ...answer, text: 'x'.repeat(1601) }]) {
    await assert.rejects(assistant({ call: async () => envelope(value) }).ask(request()), { code: 'MEETING_ASSISTANT_FAILED' });
  }
  await assert.rejects(assistant({ call: async () => { throw new Error('secret token'); } }).ask(request()), error => error.code === 'MEETING_ASSISTANT_FAILED' && !error.message.includes('secret'));
});
test('cancelled request never dispatches and abort during response prevents publishing', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(assistant({ call: () => assert.fail('dispatched') }).ask({ ...request(), signal: controller.signal }), { code: 'MEETING_ASSISTANT_CANCELLED' });
  const mid = new AbortController();
  await assert.rejects(assistant({ call: async () => { mid.abort(); return envelope(answer); } }).ask({ ...request(), signal: mid.signal }), { code: 'MEETING_ASSISTANT_CANCELLED' });
});
test('proactive silence is valid and carries no visible message', async () => {
  const result = await assistant({ call: async () => envelope({ text: '', kind: 'none', sourceSegmentIds: [] }) }).ask({ ...request(), kind: 'proactive', message: '' });
  assert.equal(result.kind, 'none'); assert.equal(result.text, '');
});
test('unexpected provider tool output cannot publish even with a valid private message', async () => {
  const response = envelope(answer);
  response.candidates[0].content.parts.push({ functionCall: { name: 'send_message' } });
  await assert.rejects(assistant({ call: async () => response }).ask(request()), { code: 'MEETING_ASSISTANT_FAILED' });
});
