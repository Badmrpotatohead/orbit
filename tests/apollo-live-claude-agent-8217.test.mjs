import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { createClaudeMeetingAgent } from '../src/plugins/meeting-claude-agent.js';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
import { getPluginSecret, setPluginSecret } from '../src/plugins/plugin-secrets.js';
const require = createRequire(import.meta.url);
const { PrivateAssistantSession, restoreAssistantState } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { savePreferences, readPreferences } = require('../defaults/plugins/orbit-apollo-live/configuration.js');
const { JSDOM } = require('jsdom');
// This is the SDK's credential-source enum, not a credential value.
const consoleSource = 'ANTHROPIC_API_KEY';
const init = { type: 'system', subtype: 'init', apiKeySource: consoleSource };
const request = { agentRoute: 'claude-api', sessionId: 'meeting', turnId: 'meeting:1', kind: 'reply', message: 'Who owns release?',
  segments: [{ id: 's1', text: 'The release needs an owner.', isFinal: true }], history: [],
  meetingMemory: [], memoryComplete: true, freshSegmentIds: ['s1'] };
const answer = input => ({ kind: 'message', text: 'Ask for a release owner.', sourceSegmentIds: ['s1'],
  issueUpdates: [{ topicKey: 'release', title: 'Release', summary: 'Owner needed', status: 'answered', sourceSegmentIds: ['s1'], materialChange: false }],
  attention: { topicKey: 'release', reason: 'direct-answer', urgency: 'now' } });
const success = value => ({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(value),
  permission_denials: [], usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33 } });
const gate = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve: value => resolve(value) }; };
async function scratch(t) {
  await mkdir(resolve('.orbit/tmp'), { recursive: true });
  const dir = await mkdtemp(resolve('.orbit/tmp/claude-meeting-'));
  t.after(() => rm(dir, { recursive: true, force: true })); return dir;
}
async function adapter(t, messages, overrides = {}) {
  const calls = [], usage = [];
  const agent = createClaudeMeetingAgent({ configDir: await scratch(t), resolveApiKey: () => 'fixture-console-key',
    recordUsage: value => usage.push(value), loadSdk: async () => ({ query: args => {
      calls.push(args);
      const stream = (async function* () { yield init; yield* (typeof messages === 'function' ? messages(args) : messages); })();
      stream.close = () => { calls.at(-1).closed = true; }; return stream;
    } }), ...overrides });
  return { agent, calls, usage };
}
const host = agent => createMeetingAssistant({ externalAgents: { 'claude-api': agent },
  agent: { id: 'sivants', getStatus: () => ({ available: true, model: 'sivants' }), respond: () => assert.fail('Sivants fallback') } });

test('official SDK route streams progress, bills BYOK and denies ambient credentials/native authority', async t => {
  const h = await adapter(t, args => [{ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"kind":' } } }, success(answer(JSON.parse(args.prompt)))]);
  const events = [], result = await host(h.agent).ask({ ...request, onEvent: e => events.push(e) });
  assert.equal(result.text, 'Ask for a release owner.'); assert.equal(events[0].type, 'reply.receiving');
  assert.equal(events[0].text, undefined); assert.equal(h.calls[0].closed, true);
  const options = h.calls[0].options;
  assert.deepEqual(options.tools, []); assert.deepEqual(options.mcpServers, {});
  assert.deepEqual(options.settingSources, []); assert.equal(options.strictMcpConfig, true);
  assert.equal(options.permissionMode, 'dontAsk'); assert.equal(options.persistSession, false);
  assert.equal(options.settings.disableAllHooks, true);
  assert.equal((await options.canUseTool('Bash', {})).behavior, 'deny');
  assert.deepEqual(Object.keys(options.env).filter(k => /ANTHROPIC|CLAUDE/.test(k)).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_AGENT_SDK_CLIENT_APP', 'CLAUDE_CONFIG_DIR']);
  assert.equal(options.env.HOME, options.cwd); assert.equal(options.env.USERPROFILE, options.cwd);
  assert.equal(h.usage[0].billingSource, 'byok'); assert.equal(h.usage[0].promptTokens, 11);
  assert.equal(h.usage[0].cacheReadInputTokens, 33); assert.equal(h.usage[0].sessionId, 'meeting');
  const status = host(h.agent).getStatus('claude-api'); assert.match(status.billingLabel, /key.*owner.*Anthropic/);
  assert.equal(status.accountRoute, 'console-api-key');
});

test('missing, revoked or unsupported route cannot dispatch or fall back', async t => {
  let key = ''; const h = await adapter(t, [], { resolveApiKey: () => key });
  const service = host(h.agent);
  assert.equal(service.getStatus('claude-api').available, false);
  await assert.rejects(service.ask(request), { code: 'MEETING_ASSISTANT_UNAVAILABLE' });
  key = 'fixture'; assert.equal(service.getStatus('claude-api').available, true);
  key = ''; await assert.rejects(service.ask(request), { code: 'MEETING_ASSISTANT_UNAVAILABLE' });
  for (const agentRoute of ['claude-subscription', 'unregistered', 'toString']) await assert.rejects(service.ask({ ...request, agentRoute }), { code: 'MEETING_ASSISTANT_UNAVAILABLE' });
  assert.equal(h.calls.length, 0);
});

test('shared routing preserves asynchronous SDK agents without probing them during Claude/Sivants availability', async t => {
  let probes = 0;
  const h = await adapter(t, [success(answer())]);
  const service = createMeetingAssistant({ agent: { id: 'sivants', getStatus: () => ({ available: true, model: 'default' }) },
    externalAgents: { 'claude-api': h.agent }, agents: { 'muse-code': { id: 'muse-code',
      getStatus: async () => { probes++; return { available: true, model: 'preview', route: 'sdk-preview', preview: true }; },
      respond: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer()) }] } }] }),
    } } });
  assert.equal(service.getStatus().available, true); assert.equal(service.getStatus('claude-api').available, true);
  assert.equal(probes, 0);
  const status = await service.getStatus({ agent: 'muse-code' });
  assert.equal(status.preview, true); assert.equal(status.route, 'sdk-preview'); assert.equal(probes, 1);
  assert.ok(status.routes.some(route => route.agent === 'claude-api'));
  assert.equal((await service.ask({ ...request, agentRoute: 'muse-code', agent: 'muse-code' })).model, 'preview');
  await assert.rejects(service.ask({ ...request, agent: 'muse-code' }), { code: 'MEETING_ASSISTANT_INPUT' });
  assert.equal(h.calls.length, 0, 'conflicting identities never dispatch Claude');
});

test('Claude research uses shared scoped tools and final source validation', async t => {
  let count = 0; const executions = [];
  const h = await adapter(t, args => {
    const input = JSON.parse(args.prompt);
    return [success(++count === 1 ? { kind: 'tool', name: 'orbit_read_file', args: { path: 'docs/release.md' } } :
      { ...answer(input), sourceKnowledgeIds: ['k1'] })];
  });
  const service = createMeetingAssistant({ agent: h.agent, createToolAccess: () => ({
    list: () => [{ name: 'orbit_read_file', parameters: { type: 'object' } }],
    execute: async input => { executions.push(input); return { status: 'ok', sources: [{ id: 'k1', path: 'docs/release.md', excerpt: 'Owner needed' }] }; },
  }) });
  const result = await service.ask({ ...request, project: 'orbit', projectContextConsentConfirmed: true });
  assert.equal(executions[0].project, 'orbit'); assert.equal(result.knowledgeSources[0].id, 'k1');
  assert.equal(h.calls.length, 2); assert.equal(h.usage.length, 2);
  assert.ok(h.calls.every(c => c.options.tools.length === 0));
  const forged = await adapter(t, [success({ ...answer(), sourceKnowledgeIds: ['invented'] })]);
  await assert.rejects(host(forged.agent).ask(request), { code: 'MEETING_ASSISTANT_FAILED' });
});

test('authentication and allowance failures surface safe specific errors without leaking diagnostics', async t => {
  for (const [failure, code] of [['authentication_failed secret-token', 'MEETING_CLAUDE_AUTH'], ['billing_error secret-token', 'MEETING_CLAUDE_USAGE']]) {
    const h = await adapter(t, [{ type: 'assistant', error: failure }]);
    await assert.rejects(host(h.agent).ask(request), e => e.code === code && !e.message.includes('secret-token'));
    assert.equal(h.calls.length, 1);
  }
  const h = await adapter(t, [{ ...success(answer()), subtype: 'error_during_execution', is_error: true, errors: ['429'] }]);
  await assert.rejects(host(h.agent).ask(request), { code: 'MEETING_CLAUDE_USAGE' });
  assert.equal(h.usage.length, 1, 'reported billed usage survives failed result');
});

test('SDK initialization cannot claim OAuth, native tools, incomplete output or absent usage', async t => {
  for (const messages of [[{ ...init, apiKeySource: 'none' }], [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }],
    [], [{ ...success(answer()), usage: undefined }], [{ ...success(answer()), result: 'x'.repeat(8001) }]]) {
    const h = await adapter(t, messages);
    await assert.rejects(host(h.agent).ask(request), e => /^MEETING_CLAUDE_/.test(e.code));
    assert.equal(h.calls[0].closed, true);
  }
  const missing = await adapter(t, [], { loadSdk: async () => { throw new Error('SDK unavailable'); } });
  await assert.rejects(host(missing.agent).ask(request), { code: 'MEETING_CLAUDE_FAILED' });
});

test('cancellation finishes promptly even when a stream ignores abort; late text cannot publish', async t => {
  const ready = gate(), release = gate(), controller = new AbortController(), events = [];
  const h = await adapter(t, async function* () { ready.resolve(); await release.promise; yield success(answer()); });
  const pending = host(h.agent).ask({ ...request, signal: controller.signal, onEvent: e => events.push(e) });
  await ready.promise; controller.abort();
  await assert.rejects(pending, { code: 'MEETING_ASSISTANT_CANCELLED' });
  assert.equal(h.calls[0].options.abortController.signal.aborted, true); assert.equal(h.calls[0].closed, true);
  release.resolve(); await new Promise(r => setImmediate(r)); assert.deepEqual(events, []); assert.deepEqual(h.usage, []);
});

test('usage-recording failure is visible and no response is published', async t => {
  const h = await adapter(t, [success(answer())], { recordUsage: () => { throw new Error('private database details'); } });
  await assert.rejects(host(h.agent).ask(request), { code: 'MEETING_CLAUDE_USAGE_RECORDING' });
});

test('durable meeting reconnect retains route, ledger and history, and cannot replay a paid question', async t => {
  const h = await adapter(t, args => [success(answer(JSON.parse(args.prompt)))]), service = host(h.agent);
  let record = { id: 'meeting', segments: request.segments, assistant: { agentRoute: 'claude-api' } };
  const make = () => new PrivateAssistantSession({ record, ask: input => service.ask(input), save: async () => {}, active: () => true });
  let session = make(); await session.send({ text: request.message, clientMessageId: 'first' }); await session.pending;
  assert.equal(record.assistant.memory.issues[0].topicKey, 'release');
  const saved = JSON.parse(JSON.stringify(record)); session.stop();
  const restart = restoreAssistantState(saved.assistant);
  assert.equal(restart.enabled, false, 'process restart retains read-only context without resuming inference');
  assert.equal(restart.agentRoute, 'claude-api'); assert.equal(restart.memory.issues[0].topicKey, 'release');
  // A client reconnect to a still-consented meeting retains the active ledger.
  record = saved; session = make();
  await session.send({ text: request.message, clientMessageId: 'first' }); assert.equal(h.calls.length, 1);
  await session.send({ text: 'Which issue remains?', clientMessageId: 'second' }); await session.pending;
  const input = JSON.parse(h.calls[1].prompt);
  assert.equal(record.assistant.agentRoute, 'claude-api'); assert.equal(input.meetingMemory[0].topicKey, 'release');
  assert.ok(input.history.some(item => item.role === 'assistant')); assert.deepEqual(input.freshSegmentIds, []); assert.equal(input.transcriptDelta, undefined);
  assert.equal(h.usage.length, 2);
});

test('plugin refuses Claude selection on an older host before joining a bot', async t => {
  const secrets = new Map([['BASE_URL', 'https://vexa.example'], ['API_KEY', 'fixture']]); let joins = 0;
  const runtime = new ApolloLiveRuntime({ getSecret: key => secrets.get(key), getMeetingAssistantStatus: () => ({ available: true, model: 'sivants' }), askMeetingAssistant: () => assert.fail('dispatch') },
    { dataDir: await scratch(t), schedule: () => ({ unref() {} }), unschedule() {}, providerFactory: () => { joins++; return {}; } });
  await runtime.ready; t.after(() => runtime.dispose());
  await assert.rejects(runtime.join({ meetingUrl: 'https://meet.google.com/abc-defg-hij', hostSpeakerId: 'Dana', consentConfirmed: true,
    assistantConsentConfirmed: true, assistantAgentRoute: 'claude-api' }), /does not support/);
  assert.equal(joins, 0);
});

test('dedicated Console key is saved, redacted, preserved on blanks and explicitly removed', async () => {
  const secrets = new Map(), api = { getSecret: k => secrets.get(k), setSecret: (k, v) => secrets.set(k, v) };
  const saved = await savePreferences(api, { claudeApiKey: 'fixture-private-console-key' });
  assert.equal(saved.hasClaudeApiKey, true); assert.ok(!JSON.stringify(saved).includes('fixture-private'));
  await savePreferences(api, { claudeApiKey: '' }); assert.equal(secrets.get('CLAUDE_API_KEY'), 'fixture-private-console-key');
  await savePreferences(api, { clearClaudeKey: true }); assert.equal(readPreferences(api).hasClaudeApiKey, false);
  await assert.rejects(savePreferences({ getSecret: () => null, setSecret: () => {} }, { claudeApiKey: 'own-key' }), /could not save/);
});

test('host resolves the plugin key at its save scope and honors explicit removal over ambient keys', async t => {
  const values = new Map([['global:ANTHROPIC_API_KEY', 'unrelated-console-key']]);
  const read = (service, scope) => values.get(`${scope || 'global'}:${service}`) ?? null;
  const write = (service, value, label, scope) => values.set(`${scope || 'global'}:${service}`, value);
  const h = await adapter(t, [success(answer())], { resolveApiKey: () => getPluginSecret(read, 'orbit-apollo-live', 'CLAUDE_API_KEY') });
  assert.equal(h.agent.getStatus().available, false);
  await setPluginSecret(write, 'orbit-apollo-live', 'CLAUDE_API_KEY', 'own-plugin-console-key');
  assert.equal(h.agent.getStatus().available, true);
  await host(h.agent).ask(request); assert.equal(h.calls[0].options.env.ANTHROPIC_API_KEY, 'own-plugin-console-key');
  values.set('global:orbit-apollo-live.CLAUDE_API_KEY', 'older-key');
  await setPluginSecret(write, 'orbit-apollo-live', 'CLAUDE_API_KEY', '');
  assert.equal(h.agent.getStatus().available, false);
});

for (const surface of ['panel.html', 'mobile.html']) test(`${surface} shows account billing, disables subscription and pins active route`, async () => {
  const routes = [{ agent: 'sivants', available: true, billingLabel: 'Sivants allowance' },
    { agent: 'claude-api', available: true, billingLabel: 'Console key owner pays · no Sivants fallback' }];
  let state = { mode: 'shadow', configured: {}, assistant: { ...routes[0], routes }, session: null,
    capabilities: { privateAssistant: true, tools: ['apollo_live_assistant_message', 'apollo_live_assistant_suggestions'] } };
  const dom = new JSDOM(await readFile(new URL('../defaults/plugins/orbit-apollo-live/' + surface, import.meta.url), 'utf8'), { url: 'http://localhost/', runScripts: 'outside-only' });
  try {
    const calls = [];
    dom.window.fetch = async (_, options) => { calls.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ ok: true, result: state }) }; };
    dom.window.eval(await readFile(new URL('../defaults/plugins/orbit-apollo-live/panel.js', import.meta.url), 'utf8'));
    await new Promise(r => setTimeout(r, 30));
    const doc = dom.window.document, select = doc.getElementById('assistant-agent');
    assert.equal(select.querySelector('[value="claude-subscription"]').disabled, true);
    select.value = 'claude-api'; select.dispatchEvent(new dom.window.Event('change'));
    assert.match(doc.getElementById('assistant-consent-copy').textContent, /Console key owner pays/);
    doc.getElementById('claude-key').value = 'own-console-key'; doc.getElementById('openai-key').value = 'independent-draft-key';
    doc.getElementById('configure-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await new Promise(r => setTimeout(r, 30));
    const saved = calls.find(call => call.tool === 'apollo_live_configure');
    assert.equal(saved.args.claudeApiKey, 'own-console-key'); assert.equal(saved.args.openAiApiKey, 'independent-draft-key');
    assert.equal(doc.getElementById('claude-key').value, '');
    state = { ...state, assistant: { ...routes[1], routes }, session: { id: 'meeting', status: 'transcribing', assistant: { enabled: true, agentRoute: 'claude-api', messages: [] } } };
    dom.window.dispatchEvent(new dom.window.Event('online')); await new Promise(r => setTimeout(r, 30));
    assert.equal(select.disabled, true); assert.equal(select.value, 'claude-api');
    assert.match(doc.getElementById('assistant-context').textContent, /Console key owner pays/);
    assert.equal(doc.getElementById('claude-key').type, 'password');
  } finally { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); }
});
