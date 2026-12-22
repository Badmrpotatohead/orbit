import test from 'node:test';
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
  const calls = []; let batches = [], queues = 0;
  const api = { getSecret: k => secrets.get(k), setSecret: (k,v) => secrets.set(k,v),
    getProjects: async () => [{ slug: 'orbit', name: 'Orbit', secret: 'omit' }],
    getMeetingAssistantStatus: async () => ({ available: true, projectContextAvailable: true }),
    askMeetingAssistant: async input => { calls.push(input); return answer; }, queuePrompt: async () => { queues++; return { queued: true }; } };
  const runtime = new ApolloLiveRuntime(api, { dataDir: dir, clock: () => 1000, schedule: () => ({ unref() {} }), unschedule() {},
    providerFactory: () => ({ status: {}, async join() {}, async poll() { const value = batches; batches = []; return value; }, async leave() {}, async checkStopped() { return true; } }) });
  await runtime.ready;
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); });
  const join = extra => runtime.join({ meetingUrl: 'https://meet.google.com/abc-defg-hij', hostSpeakerId: 'host', consentConfirmed: true,
    assistantConsentConfirmed: true, assistantProject: 'orbit', assistantGoal: 'Move release work forward', assistantProjectContextConsentConfirmed: true, ...extra });
  return { runtime, api, calls, join, queues: () => queues, poll: async value => { batches = value; await runtime.poll(); await runtime.privateAssistant.pending; } };
}
test('project consent is checked before joining and private context metadata is safe', async t => {
  const h = await harness(t);
  await assert.rejects(h.join({ assistantProjectContextConsentConfirmed: false }), /explicitly allow/);
  await assert.rejects(h.join({ assistantProject: 'other' }), /available project/);
  await assert.rejects(h.join({ assistantGoal: 'x'.repeat(1001) }), /1000/);
  await h.join(); await h.runtime.pending;
  const status = await h.runtime.status();
  assert.deepEqual(status.assistant.projects, [{ slug: 'orbit', name: 'Orbit' }]);
  assert.equal(status.capabilities.privateProjectContext, true);
  await h.poll([segment]);
  assert.equal(h.calls[0].goal, 'Move release work forward'); assert.equal(h.calls[0].project, 'orbit');
  assert.equal(h.calls[0].projectContextConsentConfirmed, true);
  assert.equal(h.runtime.record.drafts.length, 0);
});
test('private user preparation is idempotent review only and shared records stay private', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending; await h.poll([segment]);
  const message = h.runtime.record.assistant.messages[0];
  const args = { sessionId: h.runtime.record.id, messageId: message.id };
  await h.runtime.prepareAssistantAction(args); await h.runtime.prepareAssistantAction(args);
  assert.equal(h.runtime.record.drafts.length, 1);
  const draft = h.runtime.record.drafts[0];
  assert.equal(draft.segmentId, null); assert.equal(draft.sourceKind, 'private-assistant');
  assert.equal(message.preparedDraftId, draft.id);
  assert.equal(restoreAssistantState(h.runtime.record.assistant).messages[0].preparedDraftId, draft.id);
  assert.equal(draft.status, 'pending'); assert.equal(draft.executable, false);
  assert.deepEqual(draft.plan, { operation: 'queue.create' });
  assert.equal(h.queues(), 0); assert.equal(h.runtime.record.executions.length, 0);
  assert.equal((await h.runtime.exportTranscript()).session.drafts.length, 0);
  assert.equal(buildRecap(h.runtime.record).draftCount, 0);
  h.runtime.trimHistory(); assert.equal(h.runtime.record.drafts.length, 1);
  await assert.rejects(h.runtime.executeDraft({ sessionId: args.sessionId, draftId: draft.id, expectedRevision: draft.revision, expectedDigest: draft.digest, operation: 'queue.create' }), /phase/);
  await assert.rejects(h.runtime.executeDraft({ sessionId: args.sessionId, draftId: draft.id, expectedRevision: draft.revision, expectedDigest: draft.digest, operation: 'meeting.chat' }), /only queue work/);
  await assert.rejects(h.runtime.prepareReply({ sessionId: args.sessionId, draftId: draft.id, expectedRevision: draft.revision, expectedDigest: draft.digest }), /no longer available/);
  await h.poll([{ ...segment, text: 'Corrected release blocker' }]);
  assert.equal(message.retracted, true); assert.equal(draft.status, 'cancelled');
  await assert.rejects(h.runtime.prepareAssistantAction(args), /no longer current/);
});
test('private proposal provenance is bound to review digest and cannot manufacture address confidence', () => {
  const message = { id: 'assistant:1', ...answer };
  const draft = createPrivateDraft({ sessionId: 'session', message });
  assert.equal('addressedConfidence' in draft, false);
  const changed = { ...draft, assistantMessageId: 'other' };
  assert.throws(() => reviewDraft(changed, { expectedRevision: changed.revision, expectedDigest: changed.digest, verdict: 'approve' }), /invalid/);
  assert.throws(() => editDraft(draft, { expectedRevision: 1, target: 'other' }), /selected project/);
  const edited = editDraft(draft, { expectedRevision: 1, body: 'Revised exact work' });
  assert.notEqual(edited.digest, draft.digest);
  assert.deepEqual(planFromDraft(draft, { projects: [{ slug: 'orbit' }] }), { operation: 'queue.create' });
  assert.equal(planFromDraft(draft, { projects: [{ slug: 'other' }] }).operation, null);
  assert.throws(() => createPrivateDraft({ sessionId: 'session', message: { ...message, proposal: { ...proposal, title: 'bad\nname' } } }), /one line/);
  const restored = restoreAssistantState({ project: 'orbit', messages: [{ ...message, role: 'assistant', sourceFingerprints: { s1: JSON.stringify(segment) } }] });
  assert.equal(restored.enabled, false); assert.deepEqual(restored.messages[0].proposal, proposal);
});
test('stopped assistance cannot prepare a retained proposal', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending; await h.poll([segment]);
  const args = { sessionId: h.runtime.record.id, messageId: h.runtime.record.assistant.messages[0].id };
  h.runtime.privateAssistant.stop();
  await assert.rejects(h.runtime.prepareAssistantAction(args), /no longer active/);
  assert.equal(h.runtime.record.drafts.length, 0);
});

test('failed durable preparation leaves no usable draft or dispatched work', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending; await h.poll([segment]);
  const args = { sessionId: h.runtime.record.id, messageId: h.runtime.record.assistant.messages[0].id };
  const persist = h.runtime.persist;
  h.runtime.persist = async () => { h.runtime.storageError = 'fixture disk error'; };
  await assert.rejects(h.runtime.prepareAssistantAction(args), /could not be saved/);
  assert.equal(h.runtime.record.drafts.length, 0); assert.equal(h.queues(), 0);
  h.runtime.persist = persist; h.runtime.storageError = null;
});
test('proposals without real transcript grounding or for another project cannot prepare actions', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending;
  h.api.askMeetingAssistant = async () => ({ ...answer, proposal: { ...proposal, project: 'other' } });
  await h.poll([segment]);
  assert.equal(h.runtime.record.assistant.messages[0].proposal, undefined);
  h.api.askMeetingAssistant = async () => ({ ...answer, sourceSegmentIds: ['fabricated'] });
  await h.runtime.assistantMessage({ sessionId: h.runtime.record.id, text: 'Prepare work', clientMessageId: 'manual' });
  await h.runtime.privateAssistant.pending;
  assert.equal(h.runtime.record.assistant.messages.at(-1).proposal, undefined);
  assert.equal(h.runtime.record.drafts.length, 0);
});

test('private queue execution remains private after original draft is pruned and never produces public reports', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending; await h.poll([segment]);
  const message = h.runtime.record.assistant.messages[0];
  const pending = createPrivateDraft({ sessionId: h.runtime.record.id, message });
  const draft = reviewDraft(pending, { expectedRevision: 1, expectedDigest: pending.digest, verdict: 'approve' });
  h.runtime.record.drafts.push(draft);
  const executor = createActionExecutor({ api: { ...h.api, requestApproval: async () => ({ approved: true }) }, getSession: () => h.runtime.record, save: async () => {}, active: () => true });
  await executor.execute({ sessionId: h.runtime.record.id, draftId: draft.id, expectedRevision: 1, expectedDigest: draft.digest, operation: 'queue.create' });
  const execution = h.runtime.record.executions[0];
  assert.equal(execution.sourceKind, 'private-assistant'); assert.equal(execution.status, 'confirmed');
  execution.queueStatus = 'completed';
  await h.runtime.queueReports([execution], h.runtime.record);
  assert.equal(h.runtime.record.drafts.length, 1);
  h.runtime.record.drafts = [];
  assert.equal((await h.runtime.exportTranscript()).session.executions.length, 0);
  assert.doesNotMatch(buildRecap(h.runtime.record).markdown, /queue.create/);
});

test('late cited proof survives private storage and restoration within the total evidence budget', async t => {
  const h = await harness(t); await h.join(); await h.runtime.pending;
  const proof = 'x'.repeat(2300) + 'Critical release evidence';
  h.api.askMeetingAssistant = async () => ({ ...answer, knowledgeSources: [{ id: 'late', path: 'project.md', excerpt: proof },
    ...Array.from({ length: 3 }, (_, i) => ({ id: String(i), path: 'decisions.md', excerpt: 'y'.repeat(2600) }))] });
  await h.poll([segment]);
  const message = h.runtime.record.assistant.messages[0];
  assert.equal(message.knowledgeSources[0].excerpt, proof);
  assert.ok(message.knowledgeSources.reduce((sum, source) => sum + source.excerpt.length, 0) <= 8000);
  const restored = restoreAssistantState(h.runtime.record.assistant);
  assert.equal(restored.messages[0].knowledgeSources[0].excerpt, proof);
  assert.ok(restored.messages[0].knowledgeSources.reduce((sum, source) => sum + source.excerpt.length, 0) <= 8000);
});
