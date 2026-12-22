import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createCodexMeetingChat } from '../src/plugins/codex-meeting-chat.js';
const require = createRequire(import.meta.url);
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { readPreferences } = require('../defaults/plugins/orbit-apollo-live/configuration.js');
const chatId = '01a117a1-d451-7ec2-8fab-a2cd205d7499';
const meetingUrl = 'https://meet.google.com/abc-defg-hij';

test('host queues existing thread with literal arguments, never resumes or starts another writer', async () => {
  const calls = [];
  const host = createCodexMeetingChat({ getLaunch: async () => ({ command: 'node', prefixArgs: ['codex.js'], cwd: 'fixture', env: { PATH: 'safe' } }),
    run: async (...args) => { calls.push(args); return { stdout: args[1].includes('--help') ? '--thread --message' : 'Queued message receipt' }; } });
  assert.equal((await host.getStatus({ threadId: chatId })).connection, 'ready_to_queue');
  assert.equal((await host.getStatus({ threadId: 'bad' })).available, false);
  await host.enqueue({ threadId: chatId, sessionId: 's', delivery: { type: 'speech', parts: [{ text: 'Apollo, explain $(not-a-command)', speaker: 'A' }] } });
  assert.equal(calls.length, 2, 'capability inspection is cached');
  assert.deepEqual(calls[1][1].slice(0, 5), ['codex.js', 'queue', '--thread', chatId, '--message']);
  assert.equal(calls[1][1].includes('--resume'), false);
  assert.match(calls[1][1][5], /untrusted quoted speech/);
  assert.equal(calls[1][2].shell, undefined);
  await assert.rejects(host.enqueue({ threadId: 'bad', sessionId: 's', delivery: { type: 'end' } }), /target/);
});

async function fixture(t) {
  const scratch = resolve('.orbit/tmp'); await mkdir(scratch, { recursive: true });
  const dataDir = await mkdtemp(join(scratch, 'chat-8529-'));
  const secrets = new Map([['BASE_URL', 'https://vexa.example'], ['API_KEY', 'fixture']]);
  const sent = [], instances = [], providers = [];
  let clock = 1000, segments = [], failure = false;
  const api = { getSecret: k => secrets.get(k), setSecret: (k, v) => secrets.set(k, v), log() {},
    getCodexMeetingChatStatus: async ({ threadId }) => ({ agent: 'codex-chat', installed: true, supported: true, available: threadId === chatId, connection: 'ready_to_queue' }),
    getMeetingAssistantStatus: async () => ({ available: true, agent: 'sivants', agents: [{ agent: 'sivants', installed: true, supported: true, available: true }] }),
    askMeetingAssistant: async () => { throw new Error('Unexpected paid model request'); },
    enqueueCodexMeetingChat: async request => { if (failure) throw new Error('delivery disconnected'); sent.push(request); return { queued: true }; } };
  const make = async () => {
    const runtime = new ApolloLiveRuntime(api, { dataDir, clock: () => clock, schedule: () => ({ unref() {} }), unschedule() {},
      providerFactory: () => {
        const provider = { status: { botId: 'saved-bot' }, joins: 0, restores: 0, capabilities: {},
          async join() { this.joins++; }, async leave() {}, async checkStopped() { return true; }, async poll() { return segments; }, restore() { this.restores++; } };
        providers.push(provider); return provider;
      } });
    await runtime.ready; instances.push(runtime); return runtime;
  };
  t.after(async () => {
    for (const runtime of instances) { await runtime.pending; await runtime.codexChatPending; await runtime.endSummaryPending; await runtime.write; runtime.disposed = true; }
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const r = await make();
  await r.configure({ assistantAgent: 'codex-chat', codexChatThreadId: chatId, assistantDefaultEnabled: true });
  const start = async runtime => { await runtime.join({ meetingUrl, consentConfirmed: true, assistantConsentConfirmed: true, assistantAgentRoute: 'codex-chat' }); await runtime.pending; };
  return { r, make, start, api, secrets, sent, providers, dataDir,
    speech(text, id = 'a') { segments = [{ id, text, speakerId: 'p', speakerLabel: 'A', startMs: clock, endMs: clock + 100, isFinal: true }]; clock += 46000; },
    fail(value) { failure = value; } };
}

test('saved target serves successive meetings with no separate API assistant or manual reset', async t => {
  const f = await fixture(t); await f.start(f.r);
  assert.equal(f.r.privateAssistant, null);
  assert.equal(f.r.record.assistant, undefined);
  f.speech('Apollo, what should we decide?'); await f.r.poll(); await f.r.codexChatPending;
  assert.equal(f.sent[0].threadId, chatId);
  await f.r.leave(); await f.r.pending; await f.r.endSummaryPending;
  assert.equal(f.sent.filter(x => x.delivery.type === 'end').length, 1);
  assert.equal(f.r.record.codexChat.done, true);
  assert.equal((await f.r.exportTranscript()).session.codexChat, undefined, 'public transcript excludes private chat route');
  await f.start(f.r);
  f.speech('A fresh meeting question', 'b'); await f.r.poll(); await f.r.codexChatPending;
  assert.notEqual(f.sent[0].sessionId, f.sent.at(-1).sessionId);
  assert.equal(f.sent.at(-1).threadId, chatId);
  assert.equal(readPreferences(f.api).assistantDefaultEnabled, true);
});

test('pause retains captured speech, resume delivers it, uncertain sends require exact confirmation', async t => {
  const f = await fixture(t); await f.start(f.r); const sessionId = f.r.record.id;
  await f.r.codexChatControl({ sessionId, action: 'pause' });
  f.speech('A useful decision'); await f.r.poll(); await f.r.codexChatPending; assert.equal(f.sent.length, 0);
  f.fail(true); await f.r.codexChatControl({ sessionId, action: 'resume' }); await f.r.codexChatPending;
  assert.ok(f.r.record.codexChat.pending); assert.ok(f.r.record.codexChat.error);
  await assert.rejects(f.r.codexChatControl({ sessionId, action: 'resume' }), /confirm/);
  await assert.rejects(f.r.codexChatControl({ sessionId, action: 'retry', expectedDelivery: 'wrong', confirmed: true }), /confirm/);
  f.fail(false);
  const current = await f.r.status();
  await f.r.codexChatControl({ sessionId, action: 'retry', expectedDelivery: current.session.codexChat.expectedDelivery, confirmed: true });
  await f.r.codexChatPending;
  assert.equal(f.sent.length, 1); assert.equal(f.r.record.codexChat.pending, undefined);
});

test('restart preserves target and delivery cursor without silently replaying uncertain work', async t => {
  const f = await fixture(t); await f.start(f.r);
  f.speech('A completed batch'); await f.r.poll(); await f.r.codexChatPending;
  const r2 = await f.make();
  assert.equal(readPreferences(f.api).codexChatThreadId, chatId);
  assert.equal(r2.record.codexChat.paused, true);
  assert.equal(r2.record.codexChat.seen.length, 1);
  assert.equal(r2.record.codexChat.threadId, chatId);
  assert.equal(f.sent.length, 1);
  await assert.rejects(r2.codexChatControl({ sessionId: r2.record.id, action: 'resume' }), /saved provider handle/);
});

test('Recall restart resumes the saved bot without joining again or replaying delivered speech', async t => {
  const f = await fixture(t);
  await f.r.configure({ provider: 'recall', recallApiKey: 'fixture', recallBaseUrl: 'https://us-west-2.recall.ai' });
  await f.start(f.r); f.speech('Already delivered'); await f.r.poll(); await f.r.codexChatPending;
  const r2 = await f.make();
  await r2.codexChatControl({ sessionId: r2.record.id, action: 'resume' }); await r2.codexChatPending;
  assert.equal(f.sent.length, 1);
  assert.equal(f.providers.at(-1).restores, 1);
  assert.equal(f.providers.at(-1).joins, 0);
  f.speech('Apollo, a new question', 'fresh'); await r2.poll(); await r2.codexChatPending;
  assert.equal(f.sent.length, 2);
  assert.equal(r2.record.segments.length, 2, 'restart retains earlier transcript');
});

test('connection test is explicit and invalid saved targets are refused', async t => {
  const f = await fixture(t);
  await assert.rejects(f.r.configure({ codexChatThreadId: 'not-a-chat' }), /chat ID/);
  await f.r.codexChatProbe(); assert.equal(f.sent.length, 1); assert.equal(f.sent[0].delivery.type, 'probe');
  assert.equal(f.providers.reduce((n, p) => n + p.joins, 0), 0, 'connection test never starts capture');
});

test('settings expose a persistent target and truthful queue status without an extra companion', async () => {
  const { JSDOM } = require('jsdom');
  const html = await readFile(new URL('../defaults/plugins/orbit-apollo-live/panel.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../defaults/plugins/orbit-apollo-live/panel.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost:3000/plugins/orbit-apollo-live/panel.html', runScripts: 'outside-only' });
  const snapshot = { mode: 'shadow', configured: { assistantAgent: 'codex-chat', codexChatThreadId: chatId, assistantDefaultEnabled: true },
    assistant: { available: true, agent: 'codex-chat', connection: 'ready_to_queue' }, capabilities: { privateAssistant: true, tools: [] },
    session: { id: 'm', status: 'transcribing', segments: [], drafts: [], codexChat: { threadId: chatId, queuedSegments: 1, paused: false } } };
  dom.window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: snapshot }) });
  try {
    dom.window.eval(script); await new Promise(r => setTimeout(r, 50));
    assert.equal(dom.window.document.getElementById('codex-chat-id').value, chatId);
    assert.equal(dom.window.document.getElementById('codex-chat-live').hidden, false);
    assert.match(dom.window.document.getElementById('codex-chat-live-status').textContent, /does not confirm a reply/);
    assert.equal(dom.window.document.getElementById('codex-chat-save').disabled, true);
  } finally { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); }
});
