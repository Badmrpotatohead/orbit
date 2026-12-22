import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { EXPECTED_SCHEMA_FINGERPRINT } from '@muse-code/sdk';
import { createMuseMeetingAgent, MUSE_LIVE_SCHEMA, MUSE_LIVE_SDK, museLiveEnvironment } from '../src/plugins/meeting-muse-agent.js';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
const require = createRequire(import.meta.url);
const { PrivateAssistantSession, restoreAssistantState } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const answer = { kind: 'message', text: 'Release needs an owner.', sourceSegmentIds: ['s1'], issueUpdates: [], attention: { topicKey: 'release', reason: 'direct-answer', urgency: 'now' } };
const request = { sessionId: 'meeting', turnId: 'meeting:1', agent: 'muse-code', kind: 'reply', message: 'Who owns release?',
  project: 'a', projectContextConsentConfirmed: true, segments: [{ id: 's1', text: 'Release needs an owner.', isFinal: true }],
  history: [] };

// Use the real pinned MuseClient / Session / turn fold. Only the host wire
// peer is a fixture; emitted items and approvals travel through SDK routing.
async function fixture(t, options = {}) {
  const root = resolve('.orbit/tmp'); await mkdir(root, { recursive: true });
  const home = await mkdtemp(join(root, 'muse-live-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [], spawns = [], completions = [], terminals = [];
  let submissions = 0, closed = 0;
  const ready = deferred();
  const spawnHost = spec => {
    spawns.push(spec);
    let notify, cursor = 0;
    const eof = deferred();
    const emit = (method, params) => notify?.({ method, params: { viewCursor: 'cursor-' + ++cursor, sourceRange: {}, ...params } });
    const connection = { closed: eof.promise, onNotification: handler => { notify = handler; }, mintCommandId: randomUUID,
      request: async method => {
        calls.push({ method });
        if (method === 'account/read') return { state: options.account || 'envKey', credentialRequired: true };
        throw new Error('Unexpected request: ' + method);
      },
      command: async (method, params) => {
        calls.push({ method, params });
        if (method === 'session/start' || method === 'session/resume') {
          if (options.resumeFailure && method === 'session/resume') throw new Error('Resume unavailable');
          return { session: { sessionId: params.sessionId || 'provider-session', activeTurnId: options.activeTurn || null,
            modelId: 'muse-spark-1.3-contributor', providerId: 'meta', workspaceRoot: spec.cwd }, pendingRequests: options.pendingRequests || [] };
        }
        if (method === 'session/setApprovalMode') return { effectiveMode: { mode: options.mode || params.mode } };
        if (method === 'turn/cancel') return {};
        if (method === 'approval/decide') return {};
        if (method !== 'turn/start') throw new Error('Unexpected command: ' + method);
        submissions++;
        if (options.requestFailure) throw new Error('Failed request with sensitive provider details');
        const turnId = params.commandId, sessionId = params.sessionId;
        const finish = () => {
          const raw = JSON.stringify(options.output ? options.output(submissions) : answer);
          const itemId = randomUUID();
          emit('turn/started', { turnId, sessionId, commandId: params.commandId });
          if (options.approval) emit('approval/requested', { approvalId: 'approval-1', sessionId, currentRequirementId: { approvalId: 'approval-1', sourceIndex: 0 },
            availableChoices: [{ choiceId: 'deny-once', decision: 'denied', scope: 'once' }, { choiceId: 'allow-always', decision: 'approvedForSession', scope: 'session' }] });
          emit('item/started', { sessionId, item: { itemId, turnId, kind: 'agentMessage', revision: 1, status: 'inProgress', text: '' } });
          emit('item/delta', { sessionId, itemId, delta: raw.slice(0, 10) });
          emit('item/completed', { sessionId, item: { itemId, turnId, kind: options.nativeTool ? 'toolCall' : 'agentMessage',
            revision: 2, status: 'completed', text: raw, ...(options.cutOff ? { cutOff: true } : {}) } });
          emit('turn/completed', { sessionId, turnId, terminal: options.terminal || 'completed' });
          completions.push(raw);
        };
        terminals.push(finish);
        ready.resolve();
        if (!options.hold) setImmediate(finish);
        return { disposition: 'started', turnId };
      },
    };
    const close = async () => { closed++; eof.resolve(); return { kind: 'cleanShutdown' }; };
    return { close, initialize: async params => {
      calls.push({ method: 'initialize', params });
      if (options.handshakeFailure) throw new Error('Host exited');
      return { connection, child: { close }, initializeResult: { schema: { version: 1, fingerprint: options.fingerprint || MUSE_LIVE_SCHEMA },
        experimentalApi: true, sessionDurability: options.durability || 'durable' } };
    } };
  };
  const make = () => createMuseMeetingAgent({ home, resolveCli: () => options.missingCli ? null : 'muse-fixture', getEnv: () => ({ META_API_KEY: 'fixture-key' }), spawnHost });
  const agent = make();
  return { home, agent, make, calls, spawns, ready, terminals, completions, get submissions() { return submissions; }, get closed() { return closed; } };
}
const respond = (agent, extras = {}) => agent.respond({ sessionId: 'meeting', input: JSON.stringify({ project: 'a' }), instructions: 'Return meeting JSON.', ...extras });
const service = agent => createMeetingAssistant({ agents: { 'muse-code': agent }, resolveModel: () => 'sivants-fixture', hasSession: () => true,
  call: () => assert.fail('No hidden fallback'), provider: 'anthropic', readProjectKnowledge: async () => ({ status: 'empty', sources: [] }) });

test('SDK version and schema are pinned; private launch excludes inherited hooks, credentials and unsafe flags', async t => {
  assert.equal(JSON.parse(await readFile(new URL('../node_modules/@muse-code/sdk/package.json', import.meta.url))).version, MUSE_LIVE_SDK);
  assert.equal(EXPECTED_SCHEMA_FINGERPRINT, MUSE_LIVE_SCHEMA);
  const f = await fixture(t); const status = await f.agent.getStatus();
  assert.equal(status.available, true); assert.match(status.route, /1\.4\.7:envKey/); assert.match(status.billingLabel, /billed separately/);
  assert.deepEqual(f.spawns[0].args, ['serve', '--disable-shell', '--disable-write']);
  assert.deepEqual(JSON.parse(await readFile(join(f.home, '.config/muse/settings.json'), 'utf8')), { schema_version: 1, run: { toolset: [] } });
  const env = museLiveEnvironment(f.home, { META_API_KEY: 'key', MUSE_BASE_URL: 'bad', ANTHROPIC_API_KEY: 'secret', MUSE_PERMISSION_PROFILE_FAIL_OPEN: '1', MUSE_TRANSPORT_TRACE: '1' });
  assert.equal(env.META_API_KEY, 'key'); assert.equal(env.HOME, f.home);
  for (const key of ['MUSE_BASE_URL', 'ANTHROPIC_API_KEY', 'MUSE_PERMISSION_PROFILE_FAIL_OPEN', 'MUSE_TRANSPORT_TRACE']) assert.equal(env[key], undefined);
  assert.equal(f.closed, 1);
});

test('missing CLI/login, preview drift, unknown durability and handshake failures remain unavailable without model calls', async t => {
  for (const options of [{ missingCli: true }, { account: 'loggedOut' }, { account: 'futureCredential' },
    { fingerprint: 'changed' }, { durability: 'ephemeral' }, { durability: 'future' }, { handshakeFailure: true }]) {
    const f = await fixture(t, options); const status = await service(f.agent).getStatus({ agent: 'muse-code' });
    assert.equal(status.available, false); assert.equal(f.submissions, 0);
    assert.ok(status.unavailableReason); await assert.rejects(service(f.agent).ask(request), { code: 'MEETING_ASSISTANT_UNAVAILABLE' });
  }
  const f = await fixture(t, { account: 'accountLogin' }); const status = await f.agent.getStatus();
  assert.match(status.billingLabel, /coverage is unverified/); assert.match(status.route, /accountLogin/);
});

test('persistent SDK session resumes after adapter recreation; project changes create separate sessions and streams expose only counts', async t => {
  const f = await fixture(t), events = [];
  assert.match((await respond(f.agent, { onProgress: e => events.push(e) })).candidates[0].content.parts[0].text, /Release needs/);
  await respond(f.make());
  await respond(f.make(), { input: JSON.stringify({ project: 'b' }) });
  assert.equal(f.calls.filter(c => c.method === 'session/start').length, 2);
  assert.equal(f.calls.filter(c => c.method === 'session/resume').length, 1);
  assert.equal(f.calls.filter(c => c.method === 'session/resume')[0].params.sessionId, 'provider-session');
  assert.ok(events.some(e => e.type === 'reply.receiving' && e.characters > 0));
  assert.ok(events.every(e => !Object.hasOwn(e, 'text')));
  assert.ok(f.calls.filter(c => c.method === 'session/setApprovalMode').every(c => c.params.mode === 'denyUnmatched'));
});

test('failed requests, rejected resume, cutoff, unknown native tools and failed terminals never retry or publish', async t => {
  for (const options of [{ requestFailure: true }, { terminal: 'failed' }, { terminal: 'cancelled' }, { nativeTool: true }, { cutOff: true }, { mode: 'allowAll' }, { activeTurn: 'uncertain-prior-turn' }]) {
    const f = await fixture(t, options);
    await assert.rejects(service(f.agent).ask(request), { code: 'MEETING_ASSISTANT_FAILED' });
    assert.ok(f.submissions <= 1); assert.ok(f.closed >= 1);
  }
  const f = await fixture(t, { resumeFailure: true }); await respond(f.agent);
  await assert.rejects(respond(f.make()), /Resume unavailable/); assert.equal(f.submissions, 1);
});

test('native approvals select only host-offered denial; Orbit tool denial and output curation remain shared', async t => {
  const f = await fixture(t, { approval: true }); await respond(f.agent);
  assert.equal(f.calls.find(c => c.method === 'approval/decide').params.choiceId, 'deny-once');
  const invalid = await fixture(t, { output: () => ({ ...answer, sourceSegmentIds: ['forged'] }) });
  await assert.rejects(service(invalid.agent).ask(request), { code: 'MEETING_ASSISTANT_FAILED' });
  const tools = await fixture(t, { output: count => count === 1 ? { kind: 'tool', name: 'orbit_read_file', args: { project: 'b', path: 'secret.txt' } } : answer });
  let reads = 0;
  const common = createMeetingAssistant({ agents: { 'muse-code': tools.agent }, createToolAccess: () => ({
    list: () => [{ name: 'orbit_read_file', schema: {} }], execute: async input => {
      assert.equal(input.project, 'a'); reads++; return { status: 'denied', sources: [] };
    } }), resolveModel: () => 'default', hasSession: () => true, call: () => assert.fail('Default transport called') });
  const result = await common.ask(request);
  assert.equal(result.lookups[0].status, 'denied'); assert.deepEqual(result.knowledgeSources, []); assert.equal(reads, 1);
  assert.equal(tools.calls.filter(c => c.method === 'session/resume').length, 1);
});

test('abort during a running SDK turn cancels it and prevents delayed text delivery', async t => {
  const f = await fixture(t, { hold: true }); const controller = new AbortController();
  const pending = respond(f.agent, { signal: controller.signal }); await f.ready.promise; await new Promise(setImmediate); controller.abort();
  await assert.rejects(pending, { code: 'MEETING_ASSISTANT_CANCELLED' });
  assert.equal(f.calls.filter(c => c.method === 'turn/cancel').length, 1); assert.equal(f.closed, 1);
  f.terminals[0](); assert.equal(f.submissions, 1);
});

test('unknown route never falls back; meeting route survives reconnect and ignores changed plugin defaults', async () => {
  assert.equal(service({}).getStatus({ agent: 'unknown' }).available, false);
  const restored = restoreAssistantState({ agent: 'muse-code', enabled: true, messages: [] });
  assert.equal(restored.agent, 'muse-code'); assert.equal(restoreAssistantState({}).agent, 'sivants');
  const record = { id: 'meeting', segments: [], assistant: { ...restored, enabled: true, project: '' } }, calls = [];
  const session = new PrivateAssistantSession({ record, active: () => true, clock: () => 1000, save: async () => {},
    ask: async input => { calls.push(input); return { kind: 'message', text: 'Ready.', sourceSegmentIds: [] }; } });
  await session.send({ text: 'Hello', clientMessageId: 'id' }); await session.pending;
  assert.equal(calls[0].agent, 'muse-code');
});

test('plugin selects the configured route before consent and pins it to the meeting across configuration changes', async t => {
  const root = resolve('.orbit/tmp'); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'muse-plugin-'));
  const selected = [], requests = [], secrets = new Map([['BASE_URL', 'https://vexa.example'], ['API_KEY', 'fixture'], ['ASSISTANT_AGENT', 'muse-code']]);
  const runtime = new ApolloLiveRuntime({ getSecret: key => secrets.get(key),
    getMeetingAssistantStatus: async options => { selected.push(options.agent); return { agent: options.agent, available: true, model: 'muse-fixture', preview: true, route: 'muse-code-sdk:fixture:envKey', billingLabel: 'Meta billed separately.' }; },
    askMeetingAssistant: async input => { requests.push(input); return { kind: 'message', text: 'Ready.', sourceSegmentIds: [] }; },
  }, { dataDir: dir, clock: () => 1000, schedule: () => ({ unref() {} }), unschedule() {},
    providerFactory: () => ({ async join() {}, async leave() { return { state: 'stopping' }; }, async checkStopped() { return true; } }) });
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); });
  await runtime.ready;
  const availability = await runtime.assistantAvailability();
  assert.equal(availability.agent, 'muse-code'); assert.equal(availability.preview, true); assert.match(availability.billingLabel, /Meta/);
  await runtime.join({ meetingUrl: 'https://meet.google.com/abc-defg-hij', hostSpeakerId: 'Dana', consentConfirmed: true, assistantConsentConfirmed: true });
  await runtime.pending;
  assert.equal(runtime.record.assistant.agent, 'muse-code');
  secrets.set('ASSISTANT_AGENT', 'sivants'); await runtime.assistantAvailability();
  await runtime.privateAssistant.send({ text: 'Hello', clientMessageId: 'message' }); await runtime.privateAssistant.pending;
  assert.equal(requests[0].agent, 'muse-code'); assert.ok(selected.every(id => id === 'muse-code'));
});
