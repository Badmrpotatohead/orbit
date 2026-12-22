import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { meetingAssistantAllowed } from '../src/plugins/meeting-assistant.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { createPrivateDraft, editDraft, reviewDraft, buildRecap } = require('../defaults/plugins/orbit-apollo-live/action-ledger.js');
const { createActionExecutor } = require('../defaults/plugins/orbit-apollo-live/execution-engine.js');
const { planFromDraft } = require('../defaults/plugins/orbit-apollo-live/action-planner.js');
const { restoreAssistantState } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const segment = { id: 's1', text: 'Investigate the release blocker', speakerId: 'guest', isFinal: true, endMs: 1000 };
const proposal = { operation: 'queue.create', project: 'orbit', title: 'Investigate release blocker', body: 'Find the blocker and propose a tested fix.' };
const answer = { kind: 'suggestion', text: 'I can prepare work for review.', sourceSegmentIds: ['s1'], proposal,
  knowledgeSources: [{ id: 'k1', path: 'project.md', excerpt: 'Private project evidence' }], lookups: [{ query: 'release blocker', status: 'found', sourceIds: ['k1'] }] };
async function harness(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-actions-8148-'));
  const secrets = new Map([['BASE_URL', 'https://vexa.example'], ['API_KEY', 'fixture']]);
  const calls = []; const events = []; let batches = [], queues = 0;
  const api = { publishMeetingAssistantState: payload => events.push(payload), getSecret: k => secrets.get(k), setSecret: (k,v) => secrets.set(k,v),
    getProjects: async () => [{ slug: 'orbit', name: 'Orbit', secret: 'omit' }],
    getMeetingAssistantStatus: async () => ({ available: true, projectContextAvailable: true }),
    askMeetingAssistant: async input => { calls.push(input); return answer; }, queuePrompt: async () => { queues++; return { queued: true }; } };
  const runtime = new ApolloLiveRuntime(api, { dataDir: dir, clock: () => 1000, schedule: () => ({ unref() {} }), unschedule() {},
    providerFactory: () => ({ status: {}, async join() {}, async poll() { const value = batches; batches = []; return value; }, async leave() {}, async checkStopped() { return true; } }) });
  await runtime.ready;
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); });
  const join = extra => runtime.join({ meetingUrl: 'https://meet.google.com/abc-defg-hij', hostSpeakerId: 'host', consentConfirmed: true,
    assistantConsentConfirmed: true, assistantProject: 'orbit', assistantGoal: 'Move release work forward', assistantProjectContextConsentConfirmed: true, ...extra });
  return { runtime, api, dir, calls, events, join, queues: () => queues, poll: async value => { batches = value; await runtime.poll(); await runtime.privateAssistant.pending; } };
}

test('goal update aborts old inference, suppresses late advice, and permits later questions', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending;
  let resolve; const wait = new Promise(r => { resolve = r; });
  h.api.askMeetingAssistant = async () => wait;
  await h.runtime.assistantMessage({ sessionId: h.runtime.record.id, text: 'Old question', clientMessageId: 'old' });
  const pending = h.runtime.privateAssistant.pending;
  const oldCalls = h.runtime.privateAssistant.calls;
  await h.runtime.assistantGoal({ sessionId: h.runtime.record.id, goal: 'New goal' });
  resolve(answer); await pending;
  assert.equal(h.runtime.record.assistant.messages.filter(m => m.role === 'assistant').length, 0);
  assert.equal(h.runtime.record.assistant.messages[0].status, 'interrupted');
  assert.equal(h.runtime.privateAssistant.calls, oldCalls);
  assert.equal(h.runtime.record.assistant.project, 'orbit');
  h.api.askMeetingAssistant = async () => answer;
  await h.runtime.assistantMessage({ sessionId: h.runtime.record.id, text: 'New question', clientMessageId: 'new' });
  await h.runtime.privateAssistant.pending;
  assert.equal(h.runtime.record.assistant.messages.at(-1).text, answer.text);
  const save = h.runtime.privateAssistant.save;
  h.runtime.privateAssistant.save = async () => { throw new Error('fixture disk failure'); };
  await assert.rejects(h.runtime.assistantGoal({ sessionId: h.runtime.record.id, goal: 'Unsaved goal' }), /disk failure/);
  assert.equal(h.runtime.record.assistant.goal, 'New goal');
  h.runtime.privateAssistant.save = save;
  await assert.rejects(h.runtime.assistantGoal({ sessionId: 'stale', goal: 'Other' }), /not enabled/);
});
test('stale stop and removal requests have no lifecycle effects; matching stop uses provider', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending;
  const sessionId = h.runtime.record.id;
  await assert.rejects(h.runtime.leave({ sessionId: 'stale' }), /changed/);
  await assert.rejects(h.runtime.confirmRemoved({ sessionId: 'stale', confirmed: true }), /changed/);
  assert.equal(h.runtime.stopping, false); assert.equal(h.runtime.record.assistant.enabled, true);
  await h.runtime.leave({ sessionId }); await h.runtime.pending;
  assert.equal(h.runtime.record.status, 'stopped'); assert.equal(h.runtime.record.stopVerifiedBy, 'provider');
});
test('minimal durable events open once, deduplicate updates and clear without private content', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending;
  assert.equal(h.events.filter(e => e.requestOpen).length, 1);
  assert.ok(h.events.every(e => Object.keys(e).sort().join(',') === 'assistantEnabled,requestOpen,sessionId,status'));
  const count = h.events.length;
  await h.runtime.persist(); await h.runtime.persist(); assert.equal(h.events.length, count);
  await h.poll([segment]);
  await h.runtime.assistantGoal({ sessionId: h.runtime.record.id, goal: 'Private secret goal' });
  assert.equal(h.events.filter(e => e.requestOpen).length, 1);
  assert.doesNotMatch(JSON.stringify(h.events), /Private secret|Investigate|orbit/);
  await h.runtime.leave(); await h.runtime.pending; await h.runtime.clear();
  assert.equal(h.events.at(-1).status, 'cleared'); assert.equal(h.events.at(-1).assistantEnabled, false);
});
test('broadcast failure cannot fail meeting saves and restoration never asks to reopen', async t => {
  const h = await harness(t); h.api.publishMeetingAssistantState = () => { throw new Error('fixture UI unavailable'); };
  await h.join(); await h.runtime.pending; assert.equal(h.runtime.record.status, 'waiting_for_transcript');
  assert.equal(h.runtime.storageError, null);
  h.runtime.record.assistant.enabled = false;
  const state = restoreAssistantState(h.runtime.record.assistant);
  assert.equal(state.enabled, false);
  h.api.publishMeetingAssistantState = payload => h.events.push(payload);
  h.runtime.record.assistant = state; await h.runtime.persist();
  assert.ok(h.events.every(e => e.requestOpen === false));
});

test('first-party event API denies other plugins and strips all private content', () => {
  const loader = readFileSync(new URL('../src/plugins/plugin-loader.js', import.meta.url), 'utf8');
  const start = loader.indexOf('    publishMeetingAssistantState(payload)');
  const method = loader.slice(start, loader.indexOf('    async listConnectedTools', start)).trim().replace(/,$/, '');
  const events = [];
  const apiFor = pluginId => runInNewContext(`({${method}})`, { pluginId, manifest: { permissions: ['meeting-assistant'] },
    meetingAssistantAllowed, host: { broadcastEvent: event => events.push(event) } });
  const payload = { sessionId: 'meeting-1', status: 'transcribing', assistantEnabled: true, requestOpen: false,
    goal: 'secret', project: 'private', text: 'secret words', evidence: ['secret'] };
  assert.throws(() => apiFor('other').publishMeetingAssistantState(payload), /unavailable/);
  const api = apiFor('orbit-apollo-live'); api.publishMeetingAssistantState(payload);
  assert.deepEqual(JSON.parse(JSON.stringify(events[0])), { type: 'apollo:live-state', pluginId: 'orbit-apollo-live', sessionId: 'meeting-1', status: 'transcribing', assistantEnabled: true, requestOpen: false });
  for (const override of [{ sessionId: '../bad' }, { status: 'private text' }, { assistantEnabled: 'true' }, { requestOpen: 1 }]) assert.throws(() => api.publishMeetingAssistantState({ ...payload, ...override }), /Invalid/);
  assert.equal(events.length, 1);
});
test('saved meeting restoration stays closed and publishes no reopen request', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending;
  await h.runtime.leave(); await h.runtime.pending;
  await h.runtime.endSummaryPending;
  h.events.length = 0;
  const restored = new ApolloLiveRuntime(h.api, { dataDir: h.dir, clock: () => 1000, schedule: () => ({ unref() {} }), unschedule() {} });
  await restored.ready;
  assert.equal(restored.record.assistant.enabled, false);
  assert.ok(h.events.every(e => e.requestOpen === false));
  await restored.dispose();
});

test('overlapping goal writes serialize rollback and never overwrite a newer saved goal', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending;
  const session = h.runtime.privateAssistant, originalSave = session.save;
  let reject; let attempts = 0;
  const blocked = new Promise((_, no) => { reject = no; });
  session.save = async () => { attempts++; if (attempts === 1) await blocked; };
  const first = h.runtime.assistantGoal({ sessionId: h.runtime.record.id, goal: 'First' });
  const firstRejected = assert.rejects(first, /fixture failure/);
  const second = h.runtime.assistantGoal({ sessionId: h.runtime.record.id, goal: 'Second' });
  for (let i = 0; i < 10 && !attempts; i++) await Promise.resolve();
  assert.equal(attempts, 1);
  reject(new Error('fixture failure')); await firstRejected; await second;
  assert.equal(h.runtime.record.assistant.goal, 'Second');
  session.save = originalSave;
});
