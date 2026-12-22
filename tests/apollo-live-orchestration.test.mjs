import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { createDraft, reviewDraft } = require('../defaults/plugins/orbit-apollo-live/action-ledger.js');

function source(overrides = {}) {
  return { id: 'spoken-1', text: 'List projects', isFinal: true,
    speakerId: 'host-1', speakerLabel: 'Host', audioSource: 'microphone',
    startMs: 0, endMs: 100, ...overrides };
}

function draft(segment = source(), intent = 'research', overrides = {}) {
  return createDraft({ sessionId: 'meeting-1', segment,
    decision: { addressed: true, intent, summary: 'List projects', target: null,
      body: null, addressedConfidence: 0.99, intentConfidence: 0.99,
      referentConfidence: 0.99, ...overrides } });
}

function runtimeFixture() {
  const runtime = Object.create(ApolloLiveRuntime.prototype);
  const record = { id: 'meeting-1', phase: 'read_only', hostSpeakerId: 'host-1',
    hostVerified: true, expiresAt: 10_000, status: 'transcribing',
    segments: [source()], decisions: [], drafts: [], executions: [],
    modelState: { pending: 0, processed: 0, failed: 0, skipped: 0, attempted: 0 } };
  runtime.record = record;
  runtime.clock = () => 1_000;
  runtime.ready = Promise.resolve();
  runtime.persist = async () => {};
  runtime.expire = async () => {};
  runtime.preferences = () => ({ voiceEnabled: true });
  runtime.release = () => ({ allowedPhases: ['shadow', 'read_only', 'actions'] });
  runtime.auxiliary = new Set();
  runtime.stopping = false;
  runtime.disposed = false;
  runtime.storageError = null;
  return { runtime, record };
}

test('automatic reads require verified host, known microphone provenance, and non-shadow phase', async () => {
  const { runtime, record } = runtimeFixture();
  const executed = [];
  runtime.executeDraft = async args => { executed.push(args); };
  const context = { projects: [], tools: [] };
  for (const [speakerId, audioSource, verified, phase, allowed] of [
    ['host-1', 'microphone', true, 'read_only', true],
    ['host-1', 'live_microphone', true, 'read_only', true],
    ['host-1', 'unknown', true, 'read_only', false],
    ['guest-1', 'microphone', true, 'read_only', false],
    ['host-1', 'shared_media', true, 'read_only', false],
    ['host-1', 'microphone', false, 'read_only', false],
    ['host-1', 'microphone', true, 'shadow', false],
  ]) {
    const spoken = source({ id: `spoken-${executed.length}-${audioSource}-${speakerId}-${phase}-${verified}`,
      speakerId, audioSource });
    record.segments = [spoken];
    record.hostVerified = verified;
    record.phase = phase;
    const item = draft(spoken);
    await runtime.createModelSession(record, { decide() {} }).onDraft(item, context);
    assert.equal(executed.at(-1)?.draftId === item.id, allowed);
    assert.equal(item.plan.operation, 'project.list');
  }
  assert.equal(executed.length, 2);
});

test('acknowledgment requires live phase, verified host, known microphone, and voice capability', async () => {
  const { runtime, record } = runtimeFixture();
  let spoken = 0;
  runtime.provider = { capabilities: { speak: true },
    speak: async () => { spoken++; return { confirmed: true }; } };
  for (const [segment, phase, verified, enabled, capability] of [
    [source({ id: 'shadow' }), 'shadow', true, true, true],
    [source({ id: 'guest', speakerId: 'guest-1' }), 'actions', true, true, true],
    [source({ id: 'unknown', audioSource: 'unknown' }), 'actions', true, true, true],
    [source({ id: 'media', audioSource: 'shared_media' }), 'actions', true, true, true],
    [source({ id: 'unverified' }), 'actions', false, true, true],
    [source({ id: 'no-voice' }), 'actions', true, false, true],
    [source({ id: 'no-capability' }), 'actions', true, true, false],
  ]) {
    record.segments = [segment]; record.phase = phase; record.hostVerified = verified;
    runtime.preferences = () => ({ voiceEnabled: enabled });
    runtime.provider.capabilities.speak = capability;
    runtime.acknowledge(segment);
  }
  assert.equal(record.acknowledgments?.length || 0, 0);
  assert.equal(spoken, 0);

  const eligible = source({ id: 'eligible' });
  record.segments = [eligible]; record.phase = 'actions'; record.hostVerified = true;
  runtime.preferences = () => ({ voiceEnabled: true });
  runtime.provider.capabilities.speak = true;
  runtime.acknowledge(eligible);
  runtime.acknowledge(eligible);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spoken, 1);
  assert.equal(record.acknowledgments.length, 1);
  assert.equal(record.acknowledgments[0].status, 'played');
  assert.equal(record.acknowledgments[0].playbackCompletedMs, 0);
});

test('queue status creates one outward review draft and never sends a report', async () => {
  const { runtime, record } = runtimeFixture();
  const original = draft(source(), 'outward', { summary: 'Queue the fix',
    target: 'orbit', body: 'Fix the issue' });
  record.drafts = [original];
  let sends = 0;
  runtime.provider = { sendChat: async () => { sends++; } };
  const execution = { id: 'execution-1', draftId: original.id, queueStatus: 'completed',
    result: { id: 123, promptNumber: 8091 } };
  await runtime.queueReports([execution], record);
  assert.equal(record.drafts.length, 2);
  assert.equal(record.drafts[1].intent, 'outward');
  assert.equal(record.drafts[1].status, 'pending');
  assert.equal(record.drafts[1].reportFor, execution.id);
  assert.match(record.drafts[1].body, /#8091.*completed/);
  await runtime.queueReports([execution], record);
  assert.equal(record.drafts.length, 2);
  assert.equal(sends, 0);
});

test('a rejected answer cannot be turned into an outward reply', async () => {
  const { runtime, record } = runtimeFixture();
  const pending = draft(source(), 'answer', { body: 'Here is the answer' });
  const rejected = reviewDraft(pending, { expectedRevision: pending.revision,
    expectedDigest: pending.digest, verdict: 'reject' });
  record.drafts = [rejected];
  await assert.rejects(runtime.prepareReply({ sessionId: record.id, draftId: rejected.id,
    expectedRevision: rejected.revision, expectedDigest: rejected.digest }), /no longer available/i);
  assert.equal(record.drafts.length, 1);
});

test('provider host demotion stops model, auxiliary voice, and execution work', async () => {
  const { runtime, record } = runtimeFixture();
  let modelStops = 0;
  let kills = 0;
  let coreStops = 0;
  let aborted = false;
  const controller = new AbortController();
  controller.signal.addEventListener('abort', () => { aborted = true; });
  runtime.auxiliary.add(controller);
  runtime.modelSession = { stopped: false, stop() { this.stopped = true; modelStops++; } };
  runtime.executor = { async kill() { kills++; } };
  runtime.core = { ingest: () => ({ addressed: true }), stop() { coreStops++; } };
  runtime.provider = { status: { participants: [] }, poll: async () => [] };
  runtime.positionMs = 0;
  runtime.positionObservedAt = 1_000;
  runtime.armPoll = () => {};
  await runtime.poll();
  assert.equal(record.hostVerified, false);
  assert.equal(record.identityUnverified, true);
  assert.equal(modelStops, 1);
  assert.equal(kills, 1);
  assert.equal(coreStops, 1);
  assert.equal(aborted, true);
});
