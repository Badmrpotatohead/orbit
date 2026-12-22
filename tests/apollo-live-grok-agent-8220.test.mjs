import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { createAcpRpcConnection } from '../src/agent-sessions/acp-rpc.js';
import { createGrokMeetingAgent, grokLiveEnvironment, GROK_LIVE_MODEL } from '../src/plugins/meeting-grok-agent.js';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
const require = createRequire(import.meta.url);
const { PrivateAssistantSession, restoreAssistantState } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const answer = { kind: 'message', text: 'Release requires an owner.', sourceSegmentIds: ['s1'], issueUpdates: [
  { topicKey: 'release', title: 'Release owner', summary: 'Owner missing', status: 'answered', sourceSegmentIds: ['s1'], materialChange: false }],
  attention: { topicKey: 'release', reason: 'direct-answer', urgency: 'now' } };
const request = { sessionId: 'meeting', turnId: 'meeting:1', agent: 'grok-build', kind: 'reply', message: 'Who owns release?',
  project: 'a', projectContextConsentConfirmed: true, segments: [{ id: 's1', text: 'Apollo, who owns release?', isFinal: true }], history: [] };
const respond = (agent, extra = {}) => agent.respond({ sessionId: 'meeting', turnId: 'meeting:1', input: '{"project":"a"}', instructions: 'Meeting JSON',
  signal: AbortSignal.timeout(5000), ...extra });
const service = (agent, options = {}) => createMeetingAssistant({ externalAgents: { 'grok-build': agent },
  resolveModel: () => 'default', hasSession: () => true, call: () => assert.fail('No fallback'),
  readProjectKnowledge: async () => ({ status: 'empty', sources: [] }), ...options });

// The real RPC transport parses bytes from a fixture child. Responses, replay,
// permissions and request correlation follow the published ACP shapes.
async function fixture(t, options = {}) {
  const root = resolve('.orbit/tmp'); await mkdir(root, { recursive: true });
  const home = await mkdtemp(join(root, 'grok-live-')); t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [], spawns = [], children = [], replies = [];
  let prompts = 0, sessions = 0, release;
  const ready = new Promise(yes => { release = yes; });
  const connect = (spec, handlers) => createAcpRpcConnection(spec, { ...handlers, spawnProcess: (command, args, launch) => {
    spawns.push({ command, args, ...launch });
    const child = new EventEmitter(); children.push(child);
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false; child.kill = () => { child.killed = true; };
    const send = message => {
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
      if (options.fragmented) for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
      else child.stdout.write(bytes);
    };
    child.stdin.on('data', chunk => {
      const rpc = JSON.parse(chunk.toString());
      if (!rpc.method) { replies.push(rpc); return; }
      calls.push(rpc);
      let result;
      if (rpc.method === 'initialize') result = { protocolVersion: options.version || 1,
        agentCapabilities: { loadSession: options.noLoad ? false : true }, authMethods: [{ id: options.noAuth ? 'xai.api_key' : 'cached_token' }] };
      else if (rpc.method === 'authenticate') {
        if (options.authError) { send({ id: rpc.id, error: { code: -32000, message: '401 unauthorized SECRET' } }); return; }
        result = {};
      } else if (rpc.method === 'session/new' || rpc.method === 'session/load') {
        if (rpc.method === 'session/load') {
          if (options.loadError) { send({ id: rpc.id, error: { code: -32000, message: 'Resume failed SECRET' } }); return; }
          send({ method: 'session/update', params: { sessionId: rpc.params.sessionId, update: { sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'REPLAYED HISTORY MUST NOT PUBLISH' } } } });
        }
        result = { sessionId: rpc.params.sessionId || 'provider-' + ++sessions,
          configOptions: [{ id: 'model', category: 'model', currentValue: options.wrongModel ? 'other' : GROK_LIVE_MODEL }] };
      } else if (rpc.method === 'session/cancel') return;
      else if (rpc.method === 'session/prompt') {
        prompts++; release();
        if (options.quotaError) { send({ id: rpc.id, error: { code: -32000, message: '429 quota SECRET' } }); return; }
        if (options.exit) { child.emit('exit', 1); return; }
        const finish = () => {
          const raw = JSON.stringify(options.output ? options.output(prompts) : answer);
          if (options.permission) send({ id: 0, method: 'session/request_permission', params: { sessionId: rpc.params.sessionId,
            toolCall: { toolCallId: 'danger', kind: 'execute', rawInput: { command: 'write' } }, options: options.permission === 'no-deny'
              ? [{ optionId: 'always', kind: 'allow_always' }] : [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'deny', kind: 'reject_once' }] } });
          if (options.clientRequest) send({ id: 99, method: options.clientRequest, params: {} });
          if (options.nativeTool) send({ method: 'session/update', params: { sessionId: rpc.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'unexpected' } } });
          for (const sessionId of ['foreign', rpc.params.sessionId]) for (const text of [raw.slice(0, 12), raw.slice(12)]) {
            send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
          }
          send({ id: rpc.id, result: { stopReason: options.stopReason || 'end_turn' } });
        };
        if (options.hold) options.finish = finish; else finish();
        return;
      } else throw new Error('Unexpected ACP method ' + rpc.method);
      send({ id: rpc.id, result });
    });
    return child;
  } });
  const make = () => createGrokMeetingAgent({ home, connect, resolveCli: () => options.missingCli ? null : 'grok-fixture',
    authStatus: () => ({ authenticated: !options.signedOut, authMode: options.authMode || 'subscription' }), getEnv: () => ({ XAI_API_KEY: 'ambient-key' }) });
  return { home, agent: make(), make, calls, spawns, children, replies, ready, get prompts() { return prompts; } };
}

test('ACP initialization/authentication uses private credentials and an explicit empty native profile', async t => {
  const f = await fixture(t), events = [];
  const result = await respond(f.agent, { onProgress: e => events.push(e) });
  assert.equal(result.candidates[0].content.parts[0].text, JSON.stringify(answer));
  assert.ok(events.length); assert.ok(events.every(e => e.type === 'reply.receiving' && !e.text));
  const launch = f.spawns[0]; assert.equal(launch.shell, false); assert.equal(launch.windowsHide, true);
  assert.deepEqual(launch.args.slice(0, 4), ['--no-auto-update', 'agent', '--no-leader', '--model']);
  assert.ok(!launch.args.includes('--always-approve'));
  const init = f.calls.find(r => r.method === 'initialize');
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false } });
  assert.equal(f.calls.find(r => r.method === 'authenticate').params.methodId, 'cached_token');
  const profile = JSON.parse(await readFile(join(f.home, 'meeting-profile.json'), 'utf8'));
  assert.deepEqual(profile.toolConfig, { tools: [] }); assert.equal(profile.injectDefaultTools, false); assert.equal(profile.discoverSkills, false);
  const creation = f.calls.find(r => r.method === 'session/new');
  assert.deepEqual(creation.params.mcpServers, []); assert.equal(creation.params._meta.yoloMode, false); assert.equal(creation.params._meta.autoMode, false);
  const env = grokLiveEnvironment(f.home, { XAI_API_KEY: 'secret', GROK_CONFIG: '{}', GROK_HOME: 'elsewhere', GROK_MODELS_BASE_URL: 'bad', ANTHROPIC_API_KEY: 'secret' });
  for (const key of ['XAI_API_KEY', 'GROK_CONFIG', 'GROK_MODELS_BASE_URL', 'ANTHROPIC_API_KEY']) assert.equal(env[key], undefined);
  assert.equal(env.GROK_HOME, join(f.home, '.grok')); assert.equal(env.GROK_CLAUDE_HOOKS_ENABLED, '0');
  assert.match(await readFile(join(f.home, '.grok/config.toml'), 'utf8'), /action = "deny", tool = "\*"/);
  assert.ok(f.children.every(c => c.killed));
});

test('adapter recreation loads persistent sessions without replaying replies; project changes get new sessions', async t => {
  const f = await fixture(t); await respond(f.agent);
  const result = await respond(f.make(), { turnId: 'meeting:2' });
  assert.doesNotMatch(result.candidates[0].content.parts[0].text, /REPLAYED/);
  await respond(f.make(), { input: '{"project":"b"}' });
  assert.equal(f.calls.filter(r => r.method === 'session/load').length, 1);
  assert.equal(f.calls.filter(r => r.method === 'session/new').length, 2);
  assert.equal(f.calls.find(r => r.method === 'session/load').params.sessionId, 'provider-1');
});

test('fragmented UTF-8 ACP frames retain text; simultaneous prompts are rejected before dispatch', async t => {
  const f = await fixture(t, { fragmented: true, output: () => ({ ...answer, text: 'Release — needs an owner é.' }) });
  const result = await respond(f.agent);
  assert.equal(JSON.parse(result.candidates[0].content.parts[0].text).text, 'Release — needs an owner é.');
  const options = { hold: true }, held = await fixture(t, options);
  const pending = respond(held.agent); await held.ready;
  await assert.rejects(respond(held.agent, { turnId: 'another' }), { code: 'MEETING_GROK_BUSY' });
  options.finish(); await pending; assert.equal(held.prompts, 1);
});

test('exact duplicate and uncertain dispatches cannot be replayed after reconnect', async t => {
  const f = await fixture(t); await respond(f.agent);
  await assert.rejects(respond(f.make()), { code: 'MEETING_GROK_FAILED' }); assert.equal(f.prompts, 1);
  const broken = await fixture(t, { exit: true }); await assert.rejects(respond(broken.agent), { code: 'MEETING_GROK_FAILED' });
  await assert.rejects(respond(broken.make(), { turnId: 'new-question' }), { code: 'MEETING_GROK_FAILED' }); assert.equal(broken.prompts, 1);
});

test('permission denials use only offered denial choices and unsupported file/terminal requests are refused', async t => {
  for (const permission of [true, 'no-deny']) {
    const f = await fixture(t, { permission, clientRequest: 'terminal/create' }); await respond(f.agent);
    assert.deepEqual(f.replies.find(r => r.id === 0).result.outcome, permission === true
      ? { outcome: 'selected', optionId: 'deny' } : { outcome: 'cancelled' });
    assert.equal(f.replies.find(r => r.id === 99).error.code, -32601);
  }
  const f = await fixture(t, { clientRequest: 'fs/write_text_file' }); await respond(f.agent);
  assert.equal(f.replies.find(r => r.id === 99).error.code, -32601);
});

test('authentication/quota, protocol drift, model drift, resume errors and changed settings fail without fallback', async t => {
  for (const [options, code] of [[{ authError: true }, 'MEETING_GROK_AUTH'], [{ quotaError: true }, 'MEETING_GROK_USAGE'],
    [{ version: 2 }, 'MEETING_GROK_FAILED'], [{ noLoad: true }, 'MEETING_GROK_FAILED'], [{ noAuth: true }, 'MEETING_GROK_AUTH'],
    [{ wrongModel: true }, 'MEETING_GROK_FAILED'], [{ nativeTool: true }, 'MEETING_GROK_FAILED'], [{ stopReason: 'max_tokens' }, 'MEETING_GROK_FAILED']]) {
    const f = await fixture(t, options);
    await assert.rejects(respond(f.agent), e => { assert.equal(e.code, code); assert.doesNotMatch(e.message, /SECRET/); return true; });
    assert.ok(f.prompts <= 1); assert.ok(f.children.every(c => c.killed));
  }
  const f = await fixture(t, { loadError: true }); await respond(f.agent);
  await assert.rejects(respond(f.make(), { turnId: 'meeting:2' }), { code: 'MEETING_GROK_FAILED' }); assert.equal(f.prompts, 1);
  await writeFile(join(f.home, '.grok/config.toml'), 'changed settings');
  await assert.rejects(respond(f.make(), { turnId: 'meeting:3' }), { code: 'MEETING_GROK_FAILED' });
  for (const options of [{ missingCli: true }, { signedOut: true }]) {
    const absent = await fixture(t, options); assert.equal(absent.agent.getStatus().available, false);
    await assert.rejects(service(absent.agent).ask(request), { code: options.signedOut ? 'MEETING_ASSISTANT_SIGN_IN' : 'MEETING_ASSISTANT_UNAVAILABLE' }); assert.equal(absent.spawns.length, 0);
  }
});

test('cancellation notifies the active provider session, kills its peer and ignores late replies', async t => {
  const options = { hold: true }, f = await fixture(t, options), controller = new AbortController(), events = [];
  const pending = respond(f.agent, { signal: controller.signal, onProgress: e => events.push(e) });
  await f.ready; controller.abort(); await assert.rejects(pending, { code: 'MEETING_ASSISTANT_CANCELLED' });
  assert.equal(f.calls.filter(r => r.method === 'session/cancel').length, 1); assert.ok(f.children[0].killed);
  options.finish(); assert.equal(events.length, 0);
  await assert.rejects(respond(f.make()), { code: 'MEETING_GROK_FAILED' }); assert.equal(f.prompts, 1);
});

test('shared service and private session surface safe authentication and quota failures', async t => {
  for (const [options, code, copy] of [[{ authError: true }, 'MEETING_GROK_AUTH', /authentication failed/],
    [{ quotaError: true }, 'MEETING_GROK_USAGE', /usage is unavailable/]]) {
    const f = await fixture(t, options);
    await assert.rejects(service(f.agent).ask(request), { code });
    const record = { id: 'other-meeting', segments: request.segments, assistant: { enabled: true, agentRoute: 'grok-build' } };
    const session = new PrivateAssistantSession({ record, ask: input => service(f.agent).ask(input),
      save: async () => {}, active: () => true, clock: () => 100000 });
    await session.send({ text: 'Who owns release?', clientMessageId: 'private-error' }); await session.pending;
    assert.match(JSON.stringify(record.assistant), copy); assert.doesNotMatch(JSON.stringify(record.assistant), /SECRET/);
    assert.equal(record.assistant.failureCode, options.authError ? 'MEETING_ASSISTANT_SIGN_IN' : 'MEETING_ASSISTANT_ALLOWANCE');
  }
});

test('shared MCP research stays scoped; forged citations and mutation requests cannot publish', async t => {
  const f = await fixture(t, { output: count => count === 1 ? { kind: 'tool', name: 'mcp.docs.read', args: {} } : {
    ...answer, sourceKnowledgeIds: ['doc-1'] } });
  const access = { list: project => { assert.equal(project, 'a'); return [{ name: 'mcp.docs.read', schema: {}, readOnly: true }]; },
    execute: async args => { assert.equal(args.project, 'a'); assert.equal(args.name, 'mcp.docs.read'); return { status: 'ok', sources: [{ id: 'doc-1', path: 'runbook', excerpt: 'Assign owner' }] }; } };
  const result = await service(f.agent, { createToolAccess: () => access }).ask(request);
  assert.equal(result.lookups[0].status, 'ok'); assert.equal(result.knowledgeSources[0].id, 'doc-1');
  assert.equal(f.prompts, 2);
  for (const output of [{ ...answer, sourceSegmentIds: ['forged'] }, { ...answer, sourceKnowledgeIds: ['forged'] },
    { kind: 'tool', name: 'orbit_queue_prompt', args: {} }]) {
    const bad = await fixture(t, { output: () => output });
    await assert.rejects(service(bad.agent, { createToolAccess: () => access }).ask(request), { code: 'MEETING_ASSISTANT_FAILED' });
  }
});

test('Grok route and issue deduplication survive durable private meeting reconnect', async t => {
  const f = await fixture(t), common = service(f.agent);
  const record = { id: 'meeting', segments: request.segments, assistant: { agent: 'grok-build', agentRoute: 'grok-build',
    enabled: true, project: 'a', projectContextConsentConfirmed: true } };
  const options = { record, ask: input => common.ask(input), save: async () => {}, active: () => true, clock: () => 100000 };
  const settle = async session => { for (let i = 0; i < 20; i++) { await session.pending; if (!session.current && !session.queue.length) return; } };
  const first = new PrivateAssistantSession(options); first.observe(); await settle(first);
  await first.send({ text: 'Who owns release?', clientMessageId: 'private-1' }); await settle(first);
  const count = f.prompts, messages = record.assistant.messages.length;
  assert.ok(count > 0); assert.ok(record.assistant.memory.issues.length > 0);
  record.assistant = { ...restoreAssistantState(JSON.parse(JSON.stringify(record.assistant))), enabled: true };
  const resumed = new PrivateAssistantSession(options); resumed.observe(); await settle(resumed);
  await resumed.send({ text: 'Who owns release?', clientMessageId: 'private-1' }); await settle(resumed);
  assert.equal(record.assistant.agentRoute, 'grok-build'); assert.equal(f.prompts, count); assert.equal(record.assistant.messages.length, messages);
});

test('desktop/mobile account copy names Build separately from Bot; server and runtime register the route', async () => {
  for (const file of ['panel.html', 'mobile.html']) {
    const html = await readFile(new URL('../defaults/plugins/orbit-apollo-live/' + file, import.meta.url), 'utf8');
    assert.match(html, /value="grok-build" disabled>Grok Build · private CLI account/);
    assert.match(html, /personal Grok Bot; direct Bot control is unavailable/);
  }
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /'grok-build': createGrokMeetingAgent\(\)/);
  const runtime = await readFile(new URL('../defaults/plugins/orbit-apollo-live/index.js', import.meta.url), 'utf8');
  assert.match(runtime, /'muse-code', 'grok-build'\]\.includes\(assistantAgentRoute\)/);
});

for (const surface of ['panel.html', 'mobile.html']) test(`${surface} enables the available Grok account, binds consent and locks the active route`, async () => {
  const routes = [{ agent: 'sivants', installed: true, supported: true, accountReady: true, available: true, billingLabel: 'Sivants allowance' },
    { agent: 'grok-build', installed: true, supported: true, accountReady: true, available: true, billingLabel: 'Grok Build · private CLI account. Its allowance and configured credits apply.' }];
  let state = { mode: 'shadow', configured: { assistantAgent: 'sivants' }, assistant: { ...routes[0], routes, agents: routes }, session: null,
    capabilities: { privateAssistant: true, tools: ['apollo_live_assistant_message', 'apollo_live_assistant_suggestions', 'apollo_live_assistant_select'] } };
  const dom = new JSDOM(await readFile(new URL('../defaults/plugins/orbit-apollo-live/' + surface, import.meta.url), 'utf8'),
    { url: 'http://localhost/', runScripts: 'outside-only' });
  try {
    dom.window.fetch = async (_, options) => {
      const rpc = JSON.parse(options.body);
      if (rpc.tool === 'apollo_live_assistant_select') state = { ...state, configured: { assistantAgent: rpc.args.agent },
        assistant: { ...routes.find(r => r.agent === rpc.args.agent), routes, agents: routes } };
      return { ok: true, json: async () => ({ ok: true, result: state }) };
    };
    dom.window.eval(await readFile(new URL('../defaults/plugins/orbit-apollo-live/allowance-ui.js', import.meta.url), 'utf8'));
    dom.window.eval(await readFile(new URL('../defaults/plugins/orbit-apollo-live/panel.js', import.meta.url), 'utf8'));
    await new Promise(resolve => setTimeout(resolve, 30));
    const doc = dom.window.document, select = doc.querySelector('[aria-label="Meeting assistant provider"]') || doc.getElementById('assistant-agent');
    assert.equal(select.querySelector('[value="grok-build"]').disabled, false);
    doc.getElementById('assistant-consent').checked = true;
    select.value = 'grok-build'; select.dispatchEvent(new dom.window.Event('change'));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(doc.getElementById('assistant-consent').checked, false);
    assert.match(doc.getElementById('assistant-consent-copy').textContent, /Grok Build.*configured credits/);
    state = { ...state, assistant: { ...routes[1], routes, agents: routes }, session: { id: 'meeting', status: 'transcribing',
      assistant: { enabled: true, agentRoute: 'grok-build', messages: [] } } };
    dom.window.dispatchEvent(new dom.window.Event('online')); await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(select.disabled, true); assert.equal(select.value, 'grok-build');
    assert.match(doc.getElementById('assistant-context').textContent, /Grok Build.*private CLI account/);
  } finally { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); }
});
