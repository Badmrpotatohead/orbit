import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createDraft, editDraft, reviewDraft, cancelDraft, buildRecap } =
  require('../defaults/plugins/orbit-apollo-live/action-ledger.js');

const segment = { id: 'segment-1', text: 'Hey Apollo, email the report', isFinal: true,
  speakerId: 'unverified:host', speakerLabel: 'Host' };
const decision = { addressed: true, intent: 'outward', addressedConfidence: 0.95,
  intentConfidence: 0.9, referentConfidence: 0.9,
  summary: 'Email the report', target: 'recipient@example.test', body: 'Draft only' };
const makeDraft = (overrides = {}) => createDraft({ sessionId: 'meeting-1', segment,
  decision: { ...decision, ...overrides } });

test('draft binds source, intent, content and revision without an execution path', () => {
  const draft = makeDraft();
  assert.match(draft.id, /^[0-9a-f-]{36}$/i);
  assert.match(draft.digest, /^[0-9a-f]{64}$/);
  assert.equal(draft.sessionId, 'meeting-1');
  assert.equal(draft.segmentId, segment.id);
  assert.equal(draft.sourceText, segment.text);
  assert.equal(draft.intent, 'outward');
  assert.equal(draft.revision, 1);
  assert.equal(draft.status, 'pending');
  assert.equal(draft.executable, false);
  assert.equal(draft.needsApproval, true);
  assert.equal('tool' in draft, false);
  assert.equal('arguments' in draft, false);
});

test('low or missing model confidence becomes a clarification question', () => {
  for (const [field, value, question] of [
    ['addressedConfidence', 0.89, 'Was that addressed to Apollo?'],
    ['intentConfidence', 0.79, 'What would you like Apollo to do?'],
    ['referentConfidence', 0.84, 'Which person or item do you mean?'],
    ['addressedConfidence', undefined, 'Was that addressed to Apollo?'],
  ]) {
    const draft = makeDraft({ [field]: value });
    assert.equal(draft.intent, 'clarify');
    assert.equal(draft.clarification, question);
    assert.equal(draft.status, 'pending');
    assert.equal(draft.executable, false);
  }
  assert.equal(makeDraft({ addressedConfidence: 0.9, intentConfidence: 0.8,
    referentConfidence: 0.85 }).intent, 'outward');
});

test('edits change digest and invalidate prior approval, including target-only edits', () => {
  const original = makeDraft();
  const approved = reviewDraft(original, { expectedRevision: 1, expectedDigest: original.digest,
    verdict: 'approve' });
  assert.equal(approved.status, 'approved_for_rehearsal');
  assert.equal(approved.executable, false);
  assert.strictEqual(reviewDraft(approved, { expectedRevision: 1,
    expectedDigest: approved.digest, verdict: 'approve' }), approved);
  const edited = editDraft(approved, { expectedRevision: 1, target: 'other@example.test' });
  assert.equal(edited.status, 'pending');
  assert.equal(edited.revision, 2);
  assert.notEqual(edited.digest, approved.digest);
  assert.equal(approved.status, 'approved_for_rehearsal');
  assert.throws(() => reviewDraft(edited, { expectedRevision: 1,
    expectedDigest: original.digest, verdict: 'approve' }), /stale/i);
  assert.throws(() => editDraft(edited, { expectedRevision: 1, body: 'new' }), /stale/i);
  const again = reviewDraft(edited, { expectedRevision: 2, expectedDigest: edited.digest,
    verdict: 'approve' });
  assert.equal(again.status, 'approved_for_rehearsal');
});

test('tampering, cancellation, and rejection fail closed', () => {
  const draft = makeDraft();
  assert.throws(() => reviewDraft({ ...draft, body: 'changed' }, {
    expectedRevision: 1, expectedDigest: draft.digest, verdict: 'approve' }), /invalid/i);
  assert.throws(() => editDraft({ ...draft, sourceText: 'changed' }, {
    expectedRevision: 1, body: 'new' }), /invalid/i);
  const cancelled = cancelDraft(draft, 'Participant withdrew consent');
  assert.equal(cancelled.status, 'cancelled');
  assert.strictEqual(cancelDraft(cancelled, 'Repeated stop'), cancelled);
  assert.throws(() => editDraft(cancelled, { expectedRevision: 1, body: 'new' }), /terminal/i);
  assert.throws(() => reviewDraft(cancelled, { expectedRevision: 1,
    expectedDigest: cancelled.digest, verdict: 'approve' }), /terminal/i);
  const rejected = reviewDraft(draft, { expectedRevision: 1,
    expectedDigest: draft.digest, verdict: 'reject' });
  assert.equal(rejected.status, 'rejected');
  assert.strictEqual(cancelDraft(rejected, 'Later'), rejected);
  assert.throws(() => reviewDraft(rejected, { expectedRevision: 1,
    expectedDigest: rejected.digest, verdict: 'approve' }), /terminal/i);
});

test('draft creation requires a bounded final addressed segment and recognized intent', () => {
  assert.throws(() => createDraft({ sessionId: 's', segment: { ...segment, isFinal: false }, decision }), /final/i);
  assert.throws(() => createDraft({ sessionId: 's', segment, decision: { ...decision, addressed: false } }), /addressed/i);
  assert.throws(() => createDraft({ sessionId: 's', segment, decision: { ...decision, intent: 'execute' } }), /addressed/i);
  assert.equal(makeDraft({ body: 'x'.repeat(4000), target: 'y'.repeat(200),
    summary: 'z'.repeat(500), clarification: 'c'.repeat(500) }).body.length, 4000);
  assert.throws(() => makeDraft({ summary: 'x'.repeat(501) }), /summary/i);
  assert.throws(() => makeDraft({ body: 'x'.repeat(4001) }), /body/i);
  assert.throws(() => editDraft(makeDraft(), { expectedRevision: 1, target: 'x'.repeat(201) }), /target/i);
});

test('recap uses latest final words by speaker, escapes hostile Markdown, and disclaims actions', () => {
  const draft = makeDraft({ summary: '[send](https://evil.test) <script>' });
  const recap = buildRecap({
    segments: [
      { id: 'one', text: 'partial', isFinal: false, speakerLabel: 'Jane' },
      { id: 'one', text: 'Old final', isFinal: true, speakerLabel: 'Jane' },
      { id: 'one', text: 'New <script> [link](x)', isFinal: true, speakerLabel: 'Jane' },
      { id: 'two', text: 'Hello', isFinal: true, speakerLabel: 'Bob *admin*' },
    ],
    drafts: [draft], historyTruncated: true,
  });
  assert.equal(recap.segmentCount, 2);
  assert.equal(recap.draftCount, 1);
  assert.equal(recap.truncated, true);
  assert.equal(recap.markdown.includes('Old final'), false);
  assert.equal(recap.markdown.includes('partial'), false);
  assert.match(recap.markdown, /### Jane/);
  assert.match(recap.markdown, /- New &lt;script&gt;/);
  assert.equal(recap.markdown.includes('[link](x)'), false);
  assert.equal(recap.markdown.includes('<script>'), false);
  assert.match(recap.markdown, /Apollo Live sent no messages and completed no actions/);
  assert.match(recap.markdown, /incomplete/i);
  assert.equal(buildRecap({ segments: [], drafts: [] }).markdown,
    buildRecap({ segments: [], drafts: [] }).markdown);
});

test('live recap distinguishes confirmed receipts, queued work, denial and uncertain outcomes', () => {
  const recap = buildRecap({ phase: 'actions', hostVerified: true, segments: [], drafts: [], executions: [
    { operation: 'meeting.chat', status: 'confirmed' },
    { operation: 'queue.create', status: 'confirmed', queueStatus: 'running' },
    { operation: 'meeting.speak', status: 'unknown_outcome' },
    { operation: 'connected.write', status: 'denied' },
  ] });
  assert.match(recap.markdown, /provider verified the selected host/);
  assert.ok(recap.markdown.includes('meeting\\.chat: confirmed'));
  assert.ok(recap.markdown.includes('queue\\.create: confirmed; queue state: running'));
  assert.ok(recap.markdown.includes('meeting\\.speak: unknown\\_outcome'));
  assert.ok(recap.markdown.includes('connected\\.write: denied'));
  assert.match(recap.markdown, /1 meeting message or speech request has a confirmed provider receipt/);
  assert.match(recap.markdown, /1 action outcome is unconfirmed/);
  assert.doesNotMatch(recap.markdown, /sent no messages and completed no actions/);
});
