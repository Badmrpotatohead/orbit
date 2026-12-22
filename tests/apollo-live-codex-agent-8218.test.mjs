import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCodexMeetingAgent, buildCodexMeetingLaunch } from '../src/plugins/codex-meeting-agent.js';
import { createMeetingAssistant, createMeetingAssistantRouter } from '../src/plugins/meeting-assistant.js';
import privateSession from '../defaults/plugins/orbit-apollo-live/private-assistant-session.js';
import configuration from '../defaults/plugins/orbit-apollo-live/configuration.js';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const { ApolloLiveRuntime } = createRequire(import.meta.url)('../defaults/plugins/orbit-apollo-live/index.js');
const { PrivateAssistantSession, restoreAssistantState } = privateSession;
const segment = { id: 's1', isFinal: true, text: 'Migration blocks release.', speakerLabel: 'Guest', endMs: 1000 };
const request = overrides => ({ sessionId: 'meeting', kind: 'reply', message: 'What blocks release?', segments: [segment], history: [], ...overrides });
const final = input => ({ kind: 'message', text: 'Migration blocks release.', sourceSegmentIds: ['s1'], ...(input.meetingMemory ? {
  issueUpdates: [{ topicKey: 'release', title: 'Release', summary: 'Migration blocks release.', status: 'answered', sourceSegmentIds: ['s1'], materialChange: false }],
  attention: { topicKey: 'release', reason: input.kind === 'proactive' ? 'risk' : 'direct-answer', urgency: 'now' } } : {}) });
async function settle(session) { for (let i = 0; i < 30; i++) { await session.pending; if (!session.current && !session.queue.length) return; } }
function fixture(t, overrides = {}) {
  const connections = [], calls = []; let counter = 0, saved;
  const agent = createCodexMeetingAgent({ getLaunch: async () => ({ command: 'fixture', cwd: '.', env: {} }),
    channelFactory: options => {
      const connection = { options, killed: false,
        emit(method, params, id) { options.onEvent({ event: { method, params, ...(id === undefined ? {} : { id }) } }); },
        sendRpc(frame) { calls.push(frame); return { ok: true }; },
        kill() { connection.killed = true; },
        async request(method, params) {
          calls.push({ method, params });
          if (overrides.request) { const result = await overrides.request(method, params, connection); if (result !== undefined) return result; }
          if (method === 'initialize') return {};
          if (method === 'config/read') return { config: { mcp_servers: { unsafe: {} } } };
          if (method === 'account/read') return { account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'pro' } };
          if (method === 'account/rateLimits/read') return { rateLimits: { primary: { usedPercent: 20 } } };
          if (method === 'model/list') return { data: [{ model: 'fixture-model', displayName: 'Fixture' }] };
          if (method.startsWith('thread/')) return { thread: { id: params.threadId || 'fixture-thread' }, model: params.model,
            modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, runtimeWorkspaceRoots: [] };
          if (method === 'turn/start') {
            assert.ok(saved, 'thread must be durable before inference');
            const id = `turn-${++counter}`, input = JSON.parse(params.input[0].text);
            connection.emit('turn/started', { threadId: 'fixture-thread', turn: { id } });
            if (overrides.turn) overrides.turn(connection, id, input);
            else queueMicrotask(() => finish(connection, id, final(input)));
            return { turn: { id } };
          }
          return {};
        } };
      connections.push(connection); return connection;
    } });
  function finish(connection, id, output, status = 'completed', error) {
    const raw = JSON.stringify(output);
    connection.emit('item/agentMessage/delta', { threadId: 'fixture-thread', turnId: id, delta: raw.slice(0, 20) });
    connection.emit('item/completed', { threadId: 'fixture-thread', turnId: id, item: { type: 'agentMessage', text: raw } });
    connection.emit('turn/completed', { threadId: 'fixture-thread', turn: { id, status, error } });
  }
  const assistant = createMeetingAssistant({ agent });
  const router = createMeetingAssistantRouter({ codexAgent: agent, codex: assistant, sivants: { getStatus: () => ({ available: true }), ask: () => assert.fail('Silent billing fallback') } });
  t.after(() => agent.close());
  const ask = args => router.ask(request({ agentId: 'codex', model: 'fixture-model', transportState: saved, ...args,
    saveTransportState: async value => { await args?.saveTransportState?.(value); saved = value; } }));
  return { agent, assistant, router, ask, calls, connections, finish, state: () => saved };
}

test('existing stdio channel streams a completed private reply and resumes its durable thread', async t => {
  const agent = createCodexMeetingAgent({ getLaunch: async () => ({ command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/codex-meeting-server-8218.mjs', import.meta.url))], cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }) });
  t.after(() => agent.close());
  let state; const progress = [];
  const assistant = createMeetingAssistant({ agent });
  const status = await agent.inspect('fixture-model'); assert.equal(status.available, true); assert.equal(status.modelAccess, 'unverified');
  const input = request({ saveTransportState: async value => { state = value; }, onEvent: event => progress.push(event) });
  assert.equal((await assistant.ask(input)).text, 'Private fixture answer.');
  assert.ok(progress.filter(e => e.type === 'reply.receiving').length > 2);
  agent.close(); await agent.inspect('fixture-model');
  assert.equal((await assistant.ask({ ...input, transportState: state })).text, 'Private fixture answer.');
  await assert.rejects(assistant.ask({ ...input, transportState: state, message: 'quota' }), { code: 'CODEX_QUOTA_EXHAUSTED' });
});
test('start/resume keep one identity, forbid model/account changes and never replay completed output', async t => {
  const f = fixture(t); const progress = [];
  await f.ask({ onEvent: event => progress.push(event) }); const state = f.state();
  assert.ok(state.threadId); assert.ok(/^[a-f0-9]{64}$/.test(state.accountKey));
  f.agent.close(); await f.ask();
  assert.equal(f.state().threadId, state.threadId);
  assert.equal(f.calls.filter(c => c.method === 'thread/start').length, 1);
  assert.equal(f.calls.filter(c => c.method === 'thread/resume').length, 1);
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 2);
  assert.equal(f.calls.find(c => c.method === 'thread/start').params.config.mcp_servers.unsafe.enabled, false);
  assert.ok(progress.some(e => e.type === 'reply.receiving'));
  f.agent.close(); await assert.rejects(f.ask({ transportState: { ...state, accountKey: 'b'.repeat(64) } }), { code: 'CODEX_AUTH_REQUIRED' });
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 2);
});
test('private direct question interrupts analysis, resumes the same thread and ignores late suggestions', async t => {
  let running;
  const f = fixture(t, { turn: (connection, id, input) => {
    if (input.kind === 'proactive' && !running) running = { connection, id, input };
    else queueMicrotask(() => f.finish(connection, id, input.kind === 'proactive' ? { ...final(input), kind: 'none', text: '' } : final(input)));
  } });
  const record = { id: 'meeting', segments: [segment], assistant: { agentId: 'codex', model: 'fixture-model' } };
  const s = new PrivateAssistantSession({ record, model: 'fixture-model', active: () => true, save: async () => {}, ask: f.ask });
  s.observe(); while (!running) await new Promise(resolve => setImmediate(resolve));
  await s.send({ text: 'What blocks release?', clientMessageId: 'direct' }); await settle(s);
  f.finish(running.connection, running.id, { ...final(running.input), text: 'Late suggestion' });
  assert.ok(f.calls.some(c => c.method === 'turn/interrupt'));
  assert.ok(f.calls.some(c => c.method === 'thread/resume'));
  assert.equal(record.assistant.messages.filter(m => m.role === 'assistant').length, 1);
  assert.equal(record.assistant.messages.at(-1).text, 'Migration blocks release.');
  await s.send({ text: 'What blocks release?', clientMessageId: 'direct' }); await settle(s);
  const count = f.calls.filter(c => c.method === 'turn/start').length;
  record.assistant = { ...restoreAssistantState(JSON.parse(JSON.stringify(record.assistant))), enabled: true };
  const reconnect = new PrivateAssistantSession({ record, active: () => true, save: async () => {}, ask: f.ask });
  reconnect.observe(); await reconnect.send({ text: 'What blocks release?', clientMessageId: 'direct' }); await settle(reconnect);
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, count);
});
test('auth expiry, managed renewal, quota and model rejection stay on ChatGPT with safe errors', async t => {
  const f = fixture(t, { request: (method, p, c) => {
    if (method === 'account/read' && c.expired) throw Object.assign(new Error('credential must not surface'), { code: 'CODEX_AUTH_REQUIRED' });
    if (method === 'account/rateLimits/read' && c.exhausted) return { rateLimits: { primary: { usedPercent: 100 } } };
  } });
  await f.ask(); const connection = f.connections.at(-1);
  connection.expired = true;
  await assert.rejects(f.ask(), e => e.code === 'CODEX_AUTH_REQUIRED' && e.preDispatch && !e.message.includes('credential'));
  // Codex-managed auth owns refreshToken:true. A repaired login opens a new
  // connection and resumes, without reading or copying tokens into Orbit.
  await f.ask(); assert.ok(f.calls.filter(c => c.method === 'account/read').every(c => c.params.refreshToken === true));
  f.connections.at(-1).exhausted = true;
  await assert.rejects(f.ask(), { code: 'CODEX_QUOTA_EXHAUSTED' });
  await assert.rejects(f.ask({ model: 'unlisted-model' }), { code: 'CODEX_MODEL_UNAVAILABLE' });
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 2);
});
test('unexpected native tool and external token renewal requests fail closed', async t => {
  for (const method of ['item/commandExecution/requestApproval', 'account/chatgptAuthTokens/refresh']) {
    const f = fixture(t, { turn: (connection, id) => queueMicrotask(() => connection.emit(method,
      { threadId: 'fixture-thread', turnId: id, accessToken: 'never disclose this' }, 100)) });
    await assert.rejects(f.ask(), { code: method.includes('refresh') ? 'CODEX_AUTH_REQUIRED' : 'CODEX_TOOLS_DENIED' });
    assert.ok(f.connections.at(-1).killed);
    assert.ok(f.calls.some(c => c.id === 100 && c.error));
    assert.ok(!JSON.stringify(f.agent.getStatus()).includes('never disclose'));
  }
});
test('failed/interrupted turns publish nothing, and persistence failure sends no content', async t => {
  for (const status of ['failed', 'interrupted']) {
    const f = fixture(t, { turn: (c, id, input) => queueMicrotask(() => f.finish(c, id, final(input), status, { message: 'unauthorized token is confidential' })) });
    await assert.rejects(f.ask(), { code: status === 'failed' ? 'CODEX_AUTH_REQUIRED' : 'CODEX_CANCELLED' });
  }
  const f = fixture(t);
  await assert.rejects(f.ask({ saveTransportState: async () => { throw new Error('disk'); } }), { code: 'CODEX_RPC_FAILED' });
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 0);
});
test('launch strips billing credentials and preferences never accept tokens or silently change sources', async () => {
  const launch = buildCodexMeetingLaunch({ command: 'codex', cwd: '.', baseEnv: { PATH: 'fixture', OPENAI_API_KEY: 'api secret', ACCESS_TOKEN: 'token secret', CODEX_ACCESS_TOKEN: 'secret', SIVANTS_JWT: 'secret' } });
  assert.deepEqual(launch.env, { PATH: 'fixture' }); assert.match(launch.args.join(' '), /forced_login_method="chatgpt"/);
  const secrets = new Map(), api = { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value) };
  await configuration.savePreferences(api, { assistantAgent: 'codex', assistantModel: 'fixture-model' });
  assert.equal(configuration.readPreferences(api).assistantAgent, 'codex');
  await assert.rejects(configuration.savePreferences(api, { accessToken: 'secret' }), /Unknown preference/);
  await assert.rejects(configuration.savePreferences(api, { assistantModel: 'invalid model' }), /Invalid meeting/);
  assert.equal(configuration.readPreferences(api).assistantAgent, 'codex');
  assert.equal(restoreAssistantState({ agentId: 'unknown' }).agentId, 'unavailable');
  assert.deepEqual(restoreAssistantState({ agentId: 'codex', model: 'fixture-model', transportState: { threadId: 'broken' } }).transportState, { invalid: true });
});
test('Codex research and forged evidence pass through the common scope and output gates', async t => {
  let toolResult, dispatch = 0, forged = false;
  const f = fixture(t, { turn: (c, id, input) => queueMicrotask(() => f.finish(c, id,
    ++dispatch === 1 ? { kind: 'tool', name: 'orbit_read_file', args: { project: 'other-project', path: 'secret.txt' } }
      : { ...final(input), sourceKnowledgeIds: forged ? ['invented'] : [] })) });
  const host = createMeetingAssistant({ agent: f.agent, createToolAccess: () => ({
    list: () => [{ name: 'orbit_read_file', schema: { type: 'object' }, readOnly: true }],
    execute: args => { toolResult = args; return { status: 'denied', sources: [] }; },
  }) });
  await f.agent.inspect('fixture-model');
  let saved;
  const input = request({ project: 'selected', projectContextConsentConfirmed: true, saveTransportState: async state => { saved = state; } });
  // Fixture's persistence assertion is independent of the host's actual save.
  await assert.rejects(f.ask(), { code: 'MEETING_ASSISTANT_FAILED' }); dispatch = 0;
  const result = await host.ask({ ...input, transportState: f.state() });
  assert.equal(toolResult.project, 'selected'); assert.equal(result.lookups[0].status, 'denied');
  assert.deepEqual(result.knowledgeSources, []);
  forged = true;
  await assert.rejects(host.ask(input), { code: 'MEETING_ASSISTANT_FAILED' });
  dispatch = 0;
  const noAccess = createMeetingAssistant({ agent: f.agent });
  await assert.rejects(noAccess.ask({ ...input, project: '', projectContextConsentConfirmed: false, transportState: saved }), { code: 'MEETING_ASSISTANT_FAILED' });
});
test('Live runtime stores selected Codex identity before inference and Stop closes it', async t => {
  const f = fixture(t), directory = join(process.cwd(), '.orbit', 'tmp'); await mkdir(directory, { recursive: true });
  const dataDir = await mkdtemp(join(directory, 'codex-live-runtime-'));
  const secrets = new Map([['BASE_URL', 'https://vexa.test'], ['API_KEY', 'fixture']]);
  let runtime;
  const api = { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value),
    getMeetingAssistantStatus: selection => f.router.getStatus(selection),
    closeMeetingAssistant: id => f.router.close(id),
    askMeetingAssistant: async input => {
      const save = input.saveTransportState;
      return f.ask({ ...input, saveTransportState: async state => {
        await save(state);
        const disk = JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8'));
        assert.deepEqual(input.sessionId.endsWith('.summary') ? disk.session.endSummary.transportState : disk.session.assistant.transportState, state);
        assert.equal(disk.session.assistant.agentId, 'codex');
        assert.equal(input.model, 'fixture-model');
      } });
    } };
  runtime = new ApolloLiveRuntime(api, { dataDir, schedule: () => ({ unref() {} }), unschedule() {},
    providerFactory: () => ({ status: {}, join: async () => {}, leave: async () => ({}), checkStopped: async () => true, poll: async () => [] }) });
  t.after(async () => { await runtime.dispose(); assert.ok(resolve(dataDir).startsWith(resolve(directory))); await rm(dataDir, { recursive: true, force: true }); });
  await runtime.ready;
  await runtime.configure({ assistantAgent: 'codex', assistantModel: 'fixture-model' });
  await runtime.join({ meetingUrl: 'https://meet.google.com/abc-defg-hij', hostSpeakerId: 'Fixture', consentConfirmed: true, assistantConsentConfirmed: true });
  await runtime.pending;
  runtime.record.segments = [segment];
  await runtime.assistantMessage({ sessionId: runtime.record.id, text: 'What blocks release?', clientMessageId: 'runtime' });
  await settle(runtime.privateAssistant);
  assert.equal(runtime.record.assistant.messages.at(-1).text, 'Migration blocks release.');
  assert.equal(runtime.record.assistant.transportState.threadId, 'fixture-thread');
  await runtime.leave(); await runtime.pending; await runtime.endSummaryPending; assert.ok(f.connections.every(c => c.killed));
});
test('integration retains Muse routing and legacy selection while explicit Codex selection wins', async t => {
  const f = fixture(t); let museCalls = 0;
  const common = createMeetingAssistant({ resolveModel: () => 'sivants', hasSession: () => true, call: () => assert.fail('Billing fallback'),
    agents: { 'muse-code': { id: 'muse-code', getStatus: async () => ({ available: true, model: 'muse-fixture', preview: true }),
      respond: async () => { museCalls++; return { candidates: [{ content: { parts: [{ text: JSON.stringify(final({})) }] } }] }; } } } });
  const router = createMeetingAssistantRouter({ sivants: common, codex: f.assistant, codexAgent: f.agent });
  assert.equal((await router.getStatus({ agent: 'muse-code' })).agent, 'muse-code');
  assert.equal((await router.ask(request({ agent: 'muse-code' }))).model, 'muse-fixture');
  assert.equal(museCalls, 1);
  await assert.rejects(router.ask(request({ agent: 'muse-code', agentId: 'codex' })), { code: 'MEETING_ASSISTANT_INPUT' });
  const secrets = new Map([['ASSISTANT_AGENT', 'muse-code']]);
  const api = { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value) };
  assert.equal(configuration.readPreferences(api).assistantAgent, 'muse-code');
  await configuration.savePreferences(api, { assistantAgent: 'codex', assistantModel: 'fixture-model' });
  assert.equal(configuration.readPreferences(api).assistantAgent, 'codex');
  assert.equal(secrets.get('ASSISTANT_AGENT'), 'codex');
});
