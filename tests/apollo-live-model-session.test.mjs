import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { ModelSession, emptyModelState } = require('../defaults/plugins/orbit-apollo-live/model-session.js');
const { createDraft, reviewDraft } = require('../defaults/plugins/orbit-apollo-live/action-ledger.js');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function segment(id, text = 'Hey Apollo, email the report') {
  return { id, text, isFinal: true, speakerId: 'unverified:host',
    speakerLabel: 'Host', audioSource: 'unknown', startMs: 0, endMs: 100 };
}

const localDecision = { addressed: true };
const modelResult = { decision: { intent: 'outward', summary: 'Email the report',
  target: 'recipient@example.test', body: 'Draft only', clarification: null,
  addressedConfidence: 0.96, intentConfidence: 0.91, referentConfidence: 0.9 },
usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };

test('address confidence below clarification threshold stays silent', async () => {
  const h = harness({ decide: async () => ({ ...modelResult,
    decision: { ...modelResult.decision, addressedConfidence: 0.59 } }) });
  const input = segment('low-address');
  h.record.segments.push(input);
  h.session.enqueue(input, localDecision, h.record.segments);
  await h.session.pending;
  assert.equal(h.record.drafts.length, 0);
  assert.equal(h.record.modelState.processed, 1);
  assert.equal(h.record.modelState.totalTokens, 8);
});

function harness(engine) {
  const record = { id: 'meeting-1', segments: [], drafts: [],
    modelState: emptyModelState(), historyTruncated: false };
  let saves = 0;
  const session = new ModelSession({ record, engine, active: () => true,
    save: async () => { saves++; } });
  return { record, session, get saves() { return saves; } };
}

test('queue keeps at most twenty waiting requests plus the active request', async () => {
  const gate = deferred();
  const h = harness({ decide: () => gate.promise });
  for (let i = 0; i < 22; i++) {
    const input = segment(`s${i}`);
    h.record.segments.push(input);
    h.session.enqueue(input, localDecision, h.record.segments);
  }
  assert.equal(h.record.modelState.pending, 21);
  assert.equal(h.record.modelState.skipped, 1);
  assert.equal(h.record.modelState.attempted, 1);
  h.session.stop();
  gate.resolve(modelResult);
  await h.session.pending;
  assert.equal(h.record.modelState.pending, 0);
  assert.equal(h.record.drafts.length, 0);
});

test('two-hundred attempt budget rejects the next request', async () => {
  const gate = deferred();
  const h = harness({ decide: () => gate.promise });
  h.record.modelState.attempted = 199;
  for (const id of ['last', 'over-budget']) {
    const input = segment(id);
    h.record.segments.push(input);
    h.session.enqueue(input, localDecision, h.record.segments);
  }
  assert.equal(h.record.modelState.attempted, 200);
  assert.equal(h.record.modelState.pending, 1);
  assert.equal(h.record.modelState.skipped, 1);
  gate.resolve(modelResult);
  await h.session.pending;
  assert.equal(h.record.modelState.processed, 1);
  assert.equal(h.record.drafts.length, 1);
});

test('transcript correction aborts in-flight analysis and discards late output', async () => {
  const gate = deferred();
  const started = deferred();
  let signal;
  const h = harness({ decide: (_input, options) => { signal = options.signal; started.resolve(); return gate.promise; } });
  const original = segment('same');
  h.record.segments.push(original);
  h.session.enqueue(original, localDecision, h.record.segments);
  await started.promise;
  h.session.invalidate(original.id);
  assert.equal(signal.aborted, true);
  h.record.segments[0] = segment('same', 'Hey Apollo, what happened?');
  gate.resolve(modelResult);
  await h.session.pending;
  assert.equal(h.record.modelState.pending, 0);
  assert.equal(h.record.modelState.processed, 0);
  assert.equal(h.record.drafts.length, 0);
  assert.equal(h.record.modelState.totalTokens, 8);
});

test('repeated stop aborts work and keeps terminal drafts unchanged', async () => {
  const gate = deferred();
  const started = deferred();
  let signal;
  const h = harness({ decide: (_input, options) => { signal = options.signal; started.resolve(); return gate.promise; } });
  const pending = createDraft({ sessionId: h.record.id, segment: segment('pending'),
    decision: { ...modelResult.decision, addressed: true } });
  const approvedBase = createDraft({ sessionId: h.record.id, segment: segment('approved'),
    decision: { ...modelResult.decision, addressed: true } });
  const approved = reviewDraft(approvedBase, {
    expectedRevision: 1, expectedDigest: approvedBase.digest, verdict: 'approve' });
  const rejectedBase = createDraft({ sessionId: h.record.id, segment: segment('rejected'),
    decision: { ...modelResult.decision, addressed: true } });
  const rejected = reviewDraft(rejectedBase, { expectedRevision: 1,
    expectedDigest: rejectedBase.digest, verdict: 'reject' });
  h.record.drafts.push(pending, approved, rejected);
  const input = segment('in-flight');
  h.record.segments.push(input);
  h.session.enqueue(input, localDecision, h.record.segments);
  await started.promise;
  h.session.stop('Meeting stopped');
  h.session.stop('Repeated stop');
  assert.equal(signal.aborted, true);
  assert.deepEqual(h.record.drafts.map(draft => draft.status),
    ['cancelled', 'cancelled', 'rejected']);
  gate.resolve(modelResult);
  await h.session.pending;
  assert.equal(h.record.drafts.length, 3);
  assert.equal(h.record.modelState.pending, 0);
});

test('usage is recorded and retained drafts cap at one hundred', async () => {
  const h = harness({ decide: async () => modelResult });
  for (let i = 0; i < 101; i++) {
    const input = segment(`draft-${i}`);
    h.record.segments.push(input);
    h.session.enqueue(input, localDecision, h.record.segments);
    await h.session.pending;
  }
  assert.equal(h.record.modelState.attempted, 101);
  assert.equal(h.record.modelState.processed, 101);
  assert.equal(h.record.modelState.inputTokens, 505);
  assert.equal(h.record.modelState.outputTokens, 303);
  assert.equal(h.record.modelState.totalTokens, 808);
  assert.equal(h.record.drafts.length, 100);
  assert.equal(h.record.drafts[0].segmentId, 'draft-1');
  assert.equal(h.record.historyTruncated, true);
  assert.ok(h.saves >= 101);
});
