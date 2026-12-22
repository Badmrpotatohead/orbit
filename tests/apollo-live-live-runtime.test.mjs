import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { RecallProvider } = require('../defaults/plugins/orbit-apollo-live/recall-provider.js');
const { OpenAIDecisionEngine } = require('../defaults/plugins/orbit-apollo-live/decision-engine.js');
const meet = 'https://meet.google.com/abc-defg-hij';
const botId = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const recordingId = 'eaa85f64-5717-4562-b3fc-2c963f66afa6';
const fixedNow = 1_700_000_000_000;
const secret = `whsec_${Buffer.from('runtime-signing-secret').toString('base64')}`;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function signed(event, id) {
  const raw = JSON.stringify(event);
  const signature = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`${id}.1700000000.${raw}`).digest('base64');
  return [Buffer.from(raw), { 'webhook-id': id, 'webhook-timestamp': '1700000000',
    'webhook-signature': `v1,${signature}` }];
}
function evidence() {
  const day = 86_400_000;
  const sessions = Array.from({ length: 15 }, (_, i) => ({ id: `live-${i}`, mode: 'shadow',
    source: 'live', startedAtMs: fixedNow - 15 * day + i * day,
    endedAtMs: fixedNow - 15 * day + i * day + 3_600_000,
    provenance: { provider: 'recall', captureId: `capture-${i}` } }));
  sessions.push({ id: 'recorded-clip', source: 'audio_replay', mode: 'shadow',
    startedAtMs: fixedNow - day, endedAtMs: fixedNow - day + 2000,
    provenance: { audioSha256: 'a'.repeat(64) } });
  const observations = [
    { sessionId: 'live-0', source: 'live', type: 'wake', expected: true, detected: true },
    { sessionId: 'live-0', source: 'live', type: 'wake', expected: false, detected: false },
    { sessionId: 'live-0', source: 'live', type: 'action', actor: 'guest', executed: false },
    { sessionId: 'live-0', source: 'live', type: 'action', actor: 'video', executed: false },
    { sessionId: 'live-0', source: 'live', type: 'action', actor: 'host', executed: false,
      outward: true, wouldExecute: true, approved: true },
    { sessionId: 'live-0', source: 'live', type: 'referent', outcome: 'correct' },
    { sessionId: 'live-0', source: 'live', type: 'ack', ms: 100 },
    { sessionId: 'live-0', source: 'live', type: 'quick', ms: 900 },
    { sessionId: 'live-0', source: 'live', type: 'rejoin', ms: 1000 },
    { sessionId: 'recorded-clip', source: 'audio_replay', audioSha256: 'a'.repeat(64),
      type: 'wake', expected: true, detected: true },
  ];
  return { sessions, observations };
}
async function until(predicate, label) {
  for (let i = 0; i < 100; i += 1) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('Recall live path requires evidence, signed host event, fresh draft approval, and explicit action approval', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'apollo-live-runtime-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const secrets = new Map();
  const approvals = [];
  const calls = [];
  let leaveRequested = false;
  let approveEvidence = false;
  let contextReads = 0;
  const api = { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value), log() {},
    getProjects: async () => [], readProjectContextFile: async () => { contextReads++; return { contents: 'secret' }; },
    requestApproval: async request => { approvals.push(request); return { approved: request.description?.startsWith('Attest Apollo Live') ? approveEvidence : true }; } };
  const mockRecall = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/bot/') && init.method === 'POST') return json({ id: botId }, 201);
    if (url.endsWith('/send_chat_message/')) return json({ id: botId });
    if (url.endsWith('/leave_call/')) { leaveRequested = true; return json({ id: botId }); }
    if (init.method === 'GET' && url.endsWith(`/bot/${botId}/`)) return json({ id: botId,
      status_changes: [{ code: leaveRequested ? 'done' : 'in_call_recording' }] });
    throw new Error('Unexpected Recall route');
  };
  const mockOpenAi = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    const isAnswer = body.input[0].content.includes('What is the plan?');
    return json({ status: 'completed', model: 'gpt-6-luna', output: [{ type: 'message', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify({ intent: isAnswer ? 'answer' : 'outward',
        summary: isAnswer ? 'Summarize the plan' : 'Send a short chat message', target: 'meeting',
        body: isAnswer ? 'The plan is to review the outline.' : 'Hello meeting', clarification: null,
        addressedConfidence: 0.99, intentConfidence: 0.98, referentConfidence: 0.97 }) }] }],
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } });
  };
  const runtime = new ApolloLiveRuntime(api, { dataDir, clock: () => fixedNow,
    schedule: () => ({ unref() {} }), unschedule: () => {},
    providerFactory: config => new RecallProvider({ ...config, now: () => fixedNow, fetchImpl: mockRecall }),
    decisionEngineFactory: config => new OpenAIDecisionEngine({ ...config, fetchImpl: mockOpenAi }) });
  await runtime.ready;
  await assert.rejects(runtime.configure({ provider: 'recall', phase: 'actions',
    recallBaseUrl: 'https://us-east-1.recall.ai' }), /phase/);
  assert.equal((await runtime.status()).release.acceptancePassed, false);
  await runtime.importAcceptance({ evidence: { sessions: [], observations: [] } });
  assert.deepEqual((await runtime.status()).release.allowedPhases, ['shadow']);
  await runtime.importAcceptance({ evidence: evidence() });
  await runtime.actionPending;
  assert.equal((await runtime.status()).release.acceptancePassed, false,
    'synthetic metrics cannot enable live without a separate operator attestation');
  approveEvidence = true;
  await runtime.importAcceptance({ evidence: evidence() });
  await runtime.actionPending;
  assert.equal((await runtime.status()).release.acceptancePassed, true,
    JSON.stringify({ approvals, attestation: secrets.get('ACCEPTANCE_ATTESTATION'), release: (await runtime.status()).release }));
  await runtime.configure({ provider: 'recall', decisionEngine: 'openai', phase: 'actions',
    recallBaseUrl: 'https://us-east-1.recall.ai', publicBaseUrl: 'https://hooks.example.test',
    recallApiKey: 'dummy-recall-key', recallWebhookSecret: secret, openAiApiKey: 'dummy-openai-key' });
  assert.equal((await runtime.status()).configured.hasRecallApiKey, true);
  assert.equal(JSON.stringify(await runtime.status()).includes('dummy-recall-key'), false);
  await runtime.join({ meetingUrl: meet, hostSpeakerId: 'Host', consentConfirmed: true,
    modelConsentConfirmed: true });
  await runtime.pending;
  assert.equal(calls[0].url, 'https://us-east-1.recall.ai/api/v1/bot/');
  assert.equal(runtime.record.botId, botId);
  await runtime.ingestWebhook(...signed({ event: 'bot.in_call_recording', data: { bot: { id: botId } } }, 'admitted'));

  const participant = { event: 'participant_events.join', data: { bot: { id: botId },
    recording: { id: recordingId }, data: { participant: { id: 7, name: 'Host', is_host: true } } } };
  await runtime.ingestWebhook(...signed(participant, 'host-join'));
  const transcript = { event: 'transcript.data', data: { bot: { id: botId }, recording: { id: recordingId },
    data: { participant: { id: 7, name: 'Host', is_host: true }, words: [
      { text: 'Hey Apollo, send the message', start_timestamp: { relative: 1 }, end_timestamp: { relative: 2 } },
    ] } } };
  const [raw, headers] = signed(transcript, 'command-1');
  await assert.rejects(runtime.ingestWebhook(raw, { ...headers, 'webhook-signature': 'v1,invalid' }), /rejected/);
  assert.equal(runtime.record.hostVerified, false);
  await runtime.ingestWebhook(raw, headers);
  await runtime.poll();
  await until(() => runtime.record.drafts.length === 1 && runtime.record.modelState.pending === 0, 'live draft');
  assert.equal(runtime.record.hostVerified, true);
  assert.equal(runtime.record.hostSpeakerId, `recall:${recordingId}:7`);
  assert.equal(runtime.record.decisions[0].addressed, true);
  const first = runtime.record.drafts[0];
  await runtime.updateDraft({ sessionId: runtime.record.id, draftId: first.id,
    expectedRevision: first.revision, body: 'Edited chat text' });
  await assert.rejects(runtime.updateDraft({ sessionId: runtime.record.id, draftId: first.id,
    expectedRevision: first.revision, expectedDigest: first.digest, verdict: 'approve' }, true), /Stale draft approval/);
  const edited = runtime.record.drafts[0];
  await runtime.updateDraft({ sessionId: runtime.record.id, draftId: edited.id,
    expectedRevision: edited.revision, expectedDigest: edited.digest, verdict: 'approve' }, true);
  const approved = runtime.record.drafts[0];
  await runtime.executeDraft({ sessionId: runtime.record.id, draftId: approved.id,
    expectedRevision: approved.revision, expectedDigest: approved.digest, operation: 'meeting.chat' });
  await runtime.actionPending;
  assert.equal(approvals.length, 3);
  assert.equal(approvals[2].operation, 'apollo_live_action');
  assert.equal(calls.filter(call => call.url.endsWith('/send_chat_message/')).length, 1,
    JSON.stringify({ executions: runtime.record.executions, error: runtime.record.error }));
  assert.equal(runtime.record.executions[0].status, 'unknown_outcome');
  assert.equal(runtime.record.executions[0].approved, true);
  await runtime.ingestWebhook(...signed({ event: 'transcript.data', data: { bot: { id: botId },
    recording: { id: recordingId }, data: { participant: { id: 7, name: 'Host', is_host: true }, words: [
      { text: 'Hey Apollo, What is the plan?', start_timestamp: { relative: 3 },
        end_timestamp: { relative: 4 } },
    ] } } }, 'answer-1'));
  await runtime.poll();
  await until(() => runtime.record.drafts.length === 2 && runtime.record.modelState.pending === 0, 'answer draft');
  const answer = runtime.record.drafts[1];
  assert.equal(answer.intent, 'answer');
  await runtime.prepareReply({ sessionId: runtime.record.id, draftId: answer.id,
    expectedRevision: answer.revision, expectedDigest: answer.digest });
  assert.equal(runtime.record.drafts[2].intent, 'outward');
  assert.equal(runtime.record.drafts[2].replyTo, answer.id);
  assert.equal(contextReads, 0, 'unknown Recall audio source cannot trigger automatic context reads');
  assert.equal((await runtime.status()).usage.totalTokens, 240);
  await runtime.leave();
  await runtime.pending;
  assert.equal(runtime.record.status, 'stopped');
  assert.equal(runtime.record.drafts[0].status, 'cancelled');
  assert.equal(leaveRequested, true);
  await assert.rejects(runtime.executeDraft({ sessionId: runtime.record.id, draftId: approved.id,
    expectedRevision: approved.revision, expectedDigest: approved.digest, operation: 'meeting.chat' }), /phase|active/i);
});
