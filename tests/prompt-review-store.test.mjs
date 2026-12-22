import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { claimStandardReview, settleStandardReview, readStandardReview, createDeepReviewStore } from '../src/prompt-review-store.js';

const content = '[Orbit] Prompt #42 — Review task\ncomplexity: high\ndepends_on: #41\n\n## Task\nOriginal instructions.';
const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT,
    review_text TEXT, review_verdict TEXT, review_status TEXT, approval_receipt_id TEXT, approval_subject_hash TEXT);
    CREATE TABLE revisions (id INTEGER PRIMARY KEY, content TEXT);`);
  db.prepare("INSERT INTO prompts (id, project, content, status) VALUES (42, 'orbit', ?, 'pending_approval')").run(content);
  const store = createDeepReviewStore(db, { editPrompt: edit => {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(edit.id);
    assert.equal(edit.expectedContentHash, hash(row.content));
    assert.equal(edit.freshReviewScheduled, false);
    db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run(edit.content, edit.id);
    const inserted = db.prepare('INSERT INTO revisions (content) VALUES (?)').run(edit.content);
    return { ok: true, currentContentHash: hash(edit.content), currentContentRevision: Number(inserted.lastInsertRowid) };
  } });
  return { db, store };
}
function reviewed(store) {
  const { session } = store.start({ promptId: 42, runnerId: 'claude', model: 'chosen-model', authSource: 'subscription' });
  store.bindAgentSession(session.id, 'existing-agent-session');
  const { turn } = store.claimTurn(session.id, { actionKey: 'start', kind: 'review', baseHash: hash(content) });
  store.recordReview(session.id, turn.id, { reviewedContentHash: hash(content), verdict: 'NEEDS_CHANGES', findings: [{ id: 'f1', message: 'Missing verification', evidence: 'Task omits a check', correction: 'Add verification' }] });
  return session;
}

test('included review reservation survives edits and repeated settlement', t => {
  const { db } = fixture(t);
  const claimed = claimStandardReview(db, { promptId: 42, content });
  assert.equal(claimed.claimed, true);
  assert.equal(claimStandardReview(db, { promptId: 42, content }).claimed, false);
  assert.equal(settleStandardReview(db, { invocationId: claimed.invocationId, receipt: { verdict: 'READY' } }), true);
  assert.equal(settleStandardReview(db, { invocationId: claimed.invocationId, receipt: { verdict: 'CHANGED' } }), false);
  const next = content + '\nAn edit.';
  db.prepare('UPDATE prompts SET content = ? WHERE id = 42').run(next);
  assert.equal(claimStandardReview(db, { promptId: 42, content: next }).claimed, false);
  assert.equal(readStandardReview(db, 42).receipt.verdict, 'READY');
});

test('legacy review evidence cannot buy a new included review', t => {
  const { db } = fixture(t);
  db.prepare("UPDATE prompts SET review_text = 'Previous review' WHERE id = 42").run();
  assert.equal(claimStandardReview(db, { promptId: 42, content }).state, 'legacy_spent');
});

test('double start and double acceptance reuse one session and turn', t => {
  const { store } = fixture(t);
  const s = reviewed(store);
  const again = store.start({ promptId: 42, runnerId: 'other-runner', model: 'other-model', authSource: 'byok_api' });
  assert.equal(again.created, false);
  assert.equal(again.session.id, s.id);
  assert.equal(again.session.model, 'chosen-model');
  const action = { actionKey: 'accept', kind: 'integration', baseHash: hash(content) };
  const first = store.claimTurn(s.id, action);
  const second = store.claimTurn(s.id, action);
  assert.equal(second.claimed, false);
  assert.equal(second.turn.id, first.turn.id);
});

test('integration creates one revision, consumes nonce atomically, and never approves', t => {
  const { db, store } = fixture(t);
  const s = reviewed(store);
  const { turn } = store.claimTurn(s.id, { actionKey: 'accept', kind: 'integration', baseHash: hash(content) });
  const result = { integrationNonce: turn.id, baseContentHash: hash(content), finalPrompt: content + '\nAccepted improvement.', integratedFindingIds: ['f1'], unresolvedFindingIds: [], summary: 'Improved task.' };
  const receipt = store.integrate(s.id, result);
  assert.deepEqual(store.integrate(s.id, result), receipt);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n, 1);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 42').get().status, 'pending_approval');
  assert.equal(store.read(s.id).state, 'awaiting_prompt_approval');
});

test('draft edits refuse stale integration without consuming its nonce', t => {
  const { db, store } = fixture(t);
  const s = reviewed(store);
  const { turn } = store.claimTurn(s.id, { actionKey: 'accept', kind: 'integration', baseHash: hash(content) });
  db.prepare('UPDATE prompts SET content = ? WHERE id = 42').run(content + '\nHuman edit.');
  assert.throws(() => store.integrate(s.id, { integrationNonce: turn.id, baseContentHash: hash(content) }), /REVIEW_REVISION_CONFLICT/);
  assert.equal(db.prepare('SELECT state FROM prompt_deep_review_turns WHERE id = ?').get(turn.id).state, 'claimed');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n, 0);
});

test('reviewer cannot change routing or use another session nonce', t => {
  const { store } = fixture(t);
  const s = reviewed(store);
  const { turn } = store.claimTurn(s.id, { actionKey: 'accept', kind: 'integration', baseHash: hash(content) });
  const result = { integrationNonce: turn.id, baseContentHash: hash(content), finalPrompt: content.replace('complexity: high', 'complexity: low'), integratedFindingIds: [], unresolvedFindingIds: [] };
  assert.throws(() => store.integrate(s.id, result), /INTEGRATION_ROUTING_CHANGED/);
  assert.throws(() => store.integrate(s.id, { ...result, integrationNonce: 'other-nonce' }), /INTEGRATION_NONCE_INVALID/);
});

test('closing records disposition first and prevents late results from amending a prompt', t => {
  const { db, store } = fixture(t);
  const s = reviewed(store);
  const { turn } = store.claimTurn(s.id, { actionKey: 'accept', kind: 'integration', baseHash: hash(content) });
  assert.throws(() => store.close(s.id, 'approved'), /PROMPT_APPROVAL_NOT_DURABLE/);
  assert.equal(store.close(s.id, 'cancelled').state, 'closing');
  assert.equal(store.read(s.id).active, 1);
  assert.throws(() => store.integrate(s.id, { integrationNonce: turn.id }), /REVIEW_STATE_CONFLICT/);
  assert.equal(store.closed(s.id), true);
  assert.equal(db.prepare('SELECT content FROM prompts WHERE id = 42').get().content, content);
});
