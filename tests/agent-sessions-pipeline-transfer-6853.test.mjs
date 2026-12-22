// Agent Sessions — Pipeline transfer authority acceptance fixtures.
//
// Pins spec v0.4 section 11 and invariant I15, and closes audit-004's BLOCKER B2.
// The controlling promise: one human approval receipt can create AT MOST ONE
// Pipeline row, under double click, concurrent dispatch, lost acknowledgement,
// timeout-after-commit, and a crash at every stage.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ensureAgentSessionsSchema,
  openAgentSessionsDatabase,
} from '../src/agent-sessions/schema.js';

import {
  PROVENANCE_LABELS,
  TRANSFER_RESULTS,
  approveCandidate,
  autoDispatchSatisfiesSessionApproval,
  buildDestinationBinding,
  candidateDeletionDisposition,
  claimTransfer,
  commitTransferToPipeline,
  computeApprovalSubjectDigest,
  computeOriginKey,
  candidateExpiryLabel,
  candidateRefusalCopy,
  computeDestinationConfigRevision,
  createCandidate,
  defaultCandidateExpiry,
  destinationBindingDigest,
  discardCandidate,
  editCandidate,
  failTransferForInvalidDestination,
  listCandidates,
  DIRECT_EDITS_DISCLOSURE,
  ensurePipelineTransferClaimSchema,
  findTransferClaim,
  invalidateApprovals,
  readCandidate,
  reconcileTransfer,
} from '../src/agent-sessions/pipeline-candidate.js';

const SESSION = 'session-transfer-fixture';
const KEY = Buffer.alloc(32, 7);

function freshStores() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
    VALUES (?, 'orbit', 'claude-code', '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z')
  `).run(SESSION);

  // A stand-in for queue.db. Only the tables the transfer touches are needed; the
  // real `prompts` table is created by initQueue in production.
  const queueDb = openAgentSessionsDatabase(':memory:');
  queueDb.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, content TEXT, status TEXT);
  `);
  ensurePipelineTransferClaimSchema(queueDb);
  return { db, queueDb };
}

function makeEnqueue(queueDb, counter = { calls: 0 }) {
  return () => {
    counter.calls += 1;
    const info = queueDb.prepare(
      "INSERT INTO prompts (project, content, status) VALUES ('orbit', 'candidate body', 'pending_approval')",
    ).run();
    return { id: Number(info.lastInsertRowid) };
  };
}

const BINDING = buildDestinationBinding({
  destinationProject: 'orbit',
  destinationConfigRevision: 'cfg-1',
  executionMode: 'worktree',
  baseSelectionPolicy: 'exact_commit',
  baseCommit: 'a'.repeat(40),
});

function approvedCandidate(db, { content = 'do the thing', binding = BINDING } = {}) {
  const created = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content,
  }, KEY);
  assert.equal(created.ok, true);
  const approval = approveCandidate(db, { candidateId: created.candidateId, binding }, KEY);
  assert.equal(approval.ok, true, approval.reason);
  return { candidateId: created.candidateId, ...approval };
}

function transferAll(db, queueDb, candidateId, approval, enqueue) {
  const claim = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  if (!claim.ok) return claim;
  return commitTransferToPipeline(queueDb, {
    originKey: claim.originKey,
    sessionId: SESSION,
    candidateId,
    candidateRevision: 1,
    approvalNonce: approval.approvalNonce,
    bindingDigest: destinationBindingDigest(BINDING),
    subjectDigest: approval.subjectDigest,
    enqueue,
  });
}

// ── The headline guarantee ───────────────────────────────────

test('a double click dispatches once: the second claim is refused, no second row', () => {
  const { db, queueDb } = freshStores();
  const counter = { calls: 0 };
  const enqueue = makeEnqueue(queueDb, counter);
  const { candidateId, ...approval } = approvedCandidate(db);

  const first = transferAll(db, queueDb, candidateId, approval, enqueue);
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  // Second click, same nonce. The nonce is already consumed.
  const second = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'approval-nonce-consumed');

  assert.equal(counter.calls, 1, 'enqueue ran more than once');
  assert.equal(Number(queueDb.prepare('SELECT COUNT(*) AS n FROM prompts').get().n), 1);
  db.close?.(); queueDb.close?.();
});

test('a lost acknowledgement retried with the same origin key returns the same row', () => {
  const { db, queueDb } = freshStores();
  const counter = { calls: 0 };
  const enqueue = makeEnqueue(queueDb, counter);
  const { candidateId, ...approval } = approvedCandidate(db);

  const claim = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  const args = {
    originKey: claim.originKey,
    sessionId: SESSION,
    candidateId,
    candidateRevision: 1,
    approvalNonce: approval.approvalNonce,
    bindingDigest: destinationBindingDigest(BINDING),
    subjectDigest: approval.subjectDigest,
    enqueue,
  };
  const first = commitTransferToPipeline(queueDb, args);
  // The acknowledgement is lost here. Internal retry with the SAME origin key.
  const retry = commitTransferToPipeline(queueDb, args);

  assert.equal(first.queueRowId, retry.queueRowId);
  assert.equal(retry.replayed, true);
  assert.equal(counter.calls, 1);
  assert.equal(Number(queueDb.prepare('SELECT COUNT(*) AS n FROM prompts').get().n), 1);
  db.close?.(); queueDb.close?.();
});

test('reconciliation after a committed transfer proves ownership by exact origin key', () => {
  const { db, queueDb } = freshStores();
  const enqueue = makeEnqueue(queueDb);
  const { candidateId, ...approval } = approvedCandidate(db);
  const committed = transferAll(db, queueDb, candidateId, approval, enqueue);

  const reconciled = reconcileTransfer(db, queueDb, { candidateId });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.result, TRANSFER_RESULTS.OWNED);
  assert.equal(reconciled.queueRowId, committed.queueRowId);
  assert.equal(readCandidate(db, candidateId, KEY).row.state, 'pipeline_owned');
  db.close?.(); queueDb.close?.();
});

test('a crash before the destination insert proves absence and demands a fresh approval', () => {
  const { db, queueDb } = freshStores();
  const { candidateId, ...approval } = approvedCandidate(db);

  // Claim consumes the nonce, then the process dies before the queue insert.
  const claim = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(claim.ok, true);
  assert.equal(readCandidate(db, candidateId, KEY).row.state, 'transferring');

  const reconciled = reconcileTransfer(db, queueDb, { candidateId });
  assert.equal(reconciled.result, TRANSFER_RESULTS.ABSENT);
  assert.equal(readCandidate(db, candidateId, KEY).row.state, 'draft');

  // The consumed nonce is dead forever — it cannot dispatch even though the
  // candidate is dispatchable again.
  const reuse = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.reason, 'approval-nonce-consumed');

  // A FRESH approval mints a different nonce and a different origin key.
  const fresh = approveCandidate(db, { candidateId, binding: BINDING }, KEY);
  assert.equal(fresh.ok, true);
  assert.notEqual(fresh.approvalNonce, approval.approvalNonce);
  assert.notEqual(fresh.originKey, approval.originKey);
  db.close?.(); queueDb.close?.();
});

test('a claimed transfer with an invalid destination fails closed to transfer_error, never pipeline_owned', () => {
  const { db, queueDb } = freshStores();
  const { candidateId, ...approval } = approvedCandidate(db);

  const claim = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(claim.ok, true);
  assert.equal(readCandidate(db, candidateId, KEY).row.state, 'transferring');

  const failed = failTransferForInvalidDestination(db, {
    candidateId,
    approvalNonce: approval.approvalNonce,
    reason: 'destination-project-no-path',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.result, TRANSFER_RESULTS.ERROR);
  assert.equal(failed.reason, 'destination-project-no-path');
  assert.equal(readCandidate(db, candidateId, KEY).row.state, 'transfer_error');
  assert.notEqual(readCandidate(db, candidateId, KEY).row.state, 'pipeline_owned');

  // No queue row was ever created, and the nonce stays permanently consumed —
  // exactly like the destination-disagreement path this reuses.
  assert.equal(Number(queueDb.prepare('SELECT COUNT(*) AS n FROM prompts').get().n), 0);
  const reuse = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.reason, 'approval-nonce-consumed');
  db.close?.(); queueDb.close?.();
});

test('a consumed nonce can never be reactivated, even by direct storage write', () => {
  const { db, queueDb } = freshStores();
  const enqueue = makeEnqueue(queueDb);
  const { candidateId, ...approval } = approvedCandidate(db);
  transferAll(db, queueDb, candidateId, approval, enqueue);

  assert.throws(() => {
    db.prepare("UPDATE agent_session_candidate_transfers SET nonce_state = 'active' WHERE approval_nonce = ?")
      .run(approval.approvalNonce);
  }, /can never be reactivated/);
  db.close?.(); queueDb.close?.();
});

test('a Pipeline transfer claim row is immutable once written', () => {
  const { db, queueDb } = freshStores();
  const enqueue = makeEnqueue(queueDb);
  const { candidateId, ...approval } = approvedCandidate(db);
  transferAll(db, queueDb, candidateId, approval, enqueue);

  assert.throws(() => {
    queueDb.prepare('UPDATE agent_session_pipeline_transfers SET queue_row_id = 999 WHERE origin_key = ?')
      .run(approval.originKey);
  }, /immutable/);
  db.close?.(); queueDb.close?.();
});

// ── Approval invalidation ────────────────────────────────────

test('editing a candidate invalidates its approval and returns it to draft', () => {
  const { db } = freshStores();
  const { candidateId, ...approval } = approvedCandidate(db);
  assert.equal(readCandidate(db, candidateId, KEY).row.state, 'approved');

  assert.equal(editCandidate(db, { candidateId, content: 'different instruction' }, KEY).ok, false,
    'an approved candidate is not directly editable');

  invalidateApprovals(db, { candidateId, reason: 'test' });
  assert.equal(readCandidate(db, candidateId, KEY).row.state, 'draft');
  assert.equal(editCandidate(db, { candidateId, content: 'different instruction' }, KEY).ok, true);
  assert.equal(readCandidate(db, candidateId, KEY).row.revision, 2);

  const reuse = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.reason, 'approval-nonce-invalidated');
  db.close?.();
});

test('a different destination binding produces a different subject and origin key', () => {
  const other = buildDestinationBinding({
    destinationProject: 'cadenze',
    destinationConfigRevision: 'cfg-1',
    executionMode: 'worktree',
    baseSelectionPolicy: 'exact_commit',
    baseCommit: 'a'.repeat(40),
  });
  const base = { content: 'x', sessionId: SESSION, sourceRanges: null, artifactType: 'prompt_only', revision: 1 };
  assert.notEqual(
    computeApprovalSubjectDigest({ ...base, binding: BINDING }),
    computeApprovalSubjectDigest({ ...base, binding: other }),
  );
  const keyArgs = { sessionId: SESSION, candidateId: 'c1', candidateRevision: 1, approvalNonce: 'n1' };
  assert.notEqual(
    computeOriginKey({ ...keyArgs, binding: BINDING }),
    computeOriginKey({ ...keyArgs, binding: other }),
  );
});

test('an approval whose preview digest does not match the subject is refused', () => {
  const { db } = freshStores();
  const created = createCandidate(db, { sessionId: SESSION, artifactType: 'prompt_only', content: 'body' }, KEY);
  const refused = approveCandidate(db, {
    candidateId: created.candidateId, binding: BINDING, previewDigest: 'deadbeef',
  }, KEY);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'approval-preview-mismatch');
  db.close?.();
});

test('an expired candidate cannot be approved', () => {
  const { db } = freshStores();
  const created = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'body',
    expiresAt: new Date('2020-01-01T00:00:00.000Z'),
  }, KEY);
  const refused = approveCandidate(db, { candidateId: created.candidateId, binding: BINDING }, KEY);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'candidate-expired');
  db.close?.();
});

test('an exact_commit binding without a base commit is rejected at construction', () => {
  assert.throws(() => buildDestinationBinding({
    destinationProject: 'orbit', destinationConfigRevision: 'c', executionMode: 'w',
    baseSelectionPolicy: 'exact_commit',
  }), /exact-commit-base-required/);
});

// ── Deletion and authority separation ────────────────────────

test('deletion is blocked exactly while a transfer is unresolved', () => {
  assert.equal(candidateDeletionDisposition({ state: 'draft' }).deletable, true);
  assert.equal(candidateDeletionDisposition({ state: 'approved' }).deletable, true);
  assert.equal(candidateDeletionDisposition({ state: 'transferring' }).deletable, false);
  assert.equal(candidateDeletionDisposition({ state: 'transfer_error' }).deletable, false);
  assert.equal(
    candidateDeletionDisposition({ state: 'pipeline_owned' }).action,
    'delete-local-payload-keep-pipeline-copy',
  );
  assert.equal(candidateDeletionDisposition({ state: 'who-knows' }).deletable, false);
});

test('project auto-dispatch can never satisfy a Session-origin approval', () => {
  assert.equal(autoDispatchSatisfiesSessionApproval(), false);
});

test('the provenance labels never call direct Session work Pipeline-verified', () => {
  assert.match(PROVENANCE_LABELS.DIRECT_SESSION, /not Pipeline-verified/);
  for (const label of Object.values(PROVENANCE_LABELS)) {
    assert.equal(typeof label, 'string');
    assert.ok(label.length > 0);
  }
});

test('a candidate creates no queue row until an approved transfer commits', () => {
  const { db, queueDb } = freshStores();
  const created = createCandidate(db, { sessionId: SESSION, artifactType: 'prompt_only', content: 'body' }, KEY);
  assert.equal(created.ok, true);
  assert.equal(Number(queueDb.prepare('SELECT COUNT(*) AS n FROM prompts').get().n), 0);
  assert.equal(findTransferClaim(queueDb, 'anything'), null);
  db.close?.(); queueDb.close?.();
});

test('candidate content is encrypted at rest', () => {
  const { db } = freshStores();
  const secret = 'SECRET-CANDIDATE-BODY-8f3a';
  const created = createCandidate(db, { sessionId: SESSION, artifactType: 'prompt_only', content: secret }, KEY);
  const raw = db.prepare('SELECT content_enc FROM agent_session_pipeline_candidates WHERE candidate_id = ?')
    .get(created.candidateId).content_enc;
  assert.equal(raw.includes(secret), false, 'plaintext candidate body found in storage');
  assert.equal(readCandidate(db, created.candidateId, KEY).content, secret);
  db.close?.();
});


// ── #6988: rediscovery, discard, expiry, config revision, disclosure ──

test('candidates are rediscoverable from the store, newest first', () => {
  const { db } = freshStores();
  const first = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'first', now: new Date('2026-01-01T00:00:00.000Z'),
  }, KEY);
  const second = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'second', now: new Date('2026-01-02T00:00:00.000Z'),
  }, KEY);
  const listed = listCandidates(db, SESSION, KEY);
  assert.equal(listed.length, 2);
  assert.equal(listed[0].row.candidate_id, second.candidateId);
  assert.equal(listed[1].row.candidate_id, first.candidateId);
  assert.equal(listed[0].content, 'second');
  assert.deepEqual(listCandidates(db, 'some-other-session', KEY), []);
  db.close?.();
});

test('a transferring candidate is still rediscoverable, because it blocks deletion', () => {
  const { db, queueDb } = freshStores();
  const binding = buildDestinationBinding({
    destinationProject: 'orbit', baseSelectionPolicy: 'dispatch_time_policy',
  });
  const created = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'body', binding,
  }, KEY);
  const approved = approveCandidate(db, { candidateId: created.candidateId, binding }, KEY);
  claimTransfer(db, { approvalNonce: approved.approvalNonce });
  const found = listCandidates(db, SESSION, KEY)[0];
  assert.equal(found.row.state, 'transferring');
  assert.equal(candidateDeletionDisposition(found.row).deletable, false);
  db.close?.(); queueDb.close?.();
});

test('discard removes a draft or approved candidate and refuses the rest', () => {
  const { db, queueDb } = freshStores();
  const binding = buildDestinationBinding({
    destinationProject: 'orbit', baseSelectionPolicy: 'dispatch_time_policy',
  });

  const draft = createCandidate(db, { sessionId: SESSION, artifactType: 'prompt_only', content: 'draft body' }, KEY);
  assert.equal(discardCandidate(db, { candidateId: draft.candidateId }).ok, true);
  assert.equal(readCandidate(db, draft.candidateId, KEY), null);
  assert.equal(discardCandidate(db, { candidateId: draft.candidateId }).reason, 'candidate-absent');

  const approvedCandidate = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'approved body', binding,
  }, KEY);
  const approval = approveCandidate(db, { candidateId: approvedCandidate.candidateId, binding }, KEY);
  const discardedApproved = discardCandidate(db, { candidateId: approvedCandidate.candidateId });
  assert.equal(discardedApproved.ok, true);
  // The nonce cannot outlive the row it was bound to: it is invalidated first, and
  // the cascade then takes the transfer row with the candidate.
  const survivingNonce = db.prepare(
    'SELECT nonce_state FROM agent_session_candidate_transfers WHERE approval_nonce = ?',
  ).get(approval.approvalNonce);
  assert.ok(!survivingNonce || survivingNonce.nonce_state === 'invalidated', 'a discarded approval must not stay active');

  const transferring = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'in flight', binding,
  }, KEY);
  const inFlight = approveCandidate(db, { candidateId: transferring.candidateId, binding }, KEY);
  claimTransfer(db, { approvalNonce: inFlight.approvalNonce });
  const refused = discardCandidate(db, { candidateId: transferring.candidateId });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'candidate-transferring');
  assert.equal(refused.disposition.deletable, false);
  assert.ok(readCandidate(db, transferring.candidateId, KEY), 'a refused discard must not delete');

  db.prepare("UPDATE agent_session_pipeline_candidates SET state = 'transfer_error' WHERE candidate_id = ?")
    .run(transferring.candidateId);
  assert.equal(discardCandidate(db, { candidateId: transferring.candidateId }).reason, 'candidate-transfer-error');
  db.prepare("UPDATE agent_session_pipeline_candidates SET state = 'pipeline_owned' WHERE candidate_id = ?")
    .run(transferring.candidateId);
  assert.equal(discardCandidate(db, { candidateId: transferring.candidateId }).reason, 'candidate-pipeline-owned');
  db.close?.(); queueDb.close?.();
});

test('creation discloses a 30-day local expiry and approval refuses an expired candidate in words', () => {
  const { db } = freshStores();
  const now = new Date('2026-03-01T00:00:00.000Z');
  const created = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'body', now,
  }, KEY);
  const row = readCandidate(db, created.candidateId, KEY).row;
  assert.equal(row.expires_at, defaultCandidateExpiry(now));
  assert.equal(row.expires_at, '2026-03-31T00:00:00.000Z');
  assert.equal(candidateExpiryLabel(row.expires_at), 'Kept until March 31, 2026');

  const binding = buildDestinationBinding({
    destinationProject: 'orbit', baseSelectionPolicy: 'dispatch_time_policy',
  });
  const refused = approveCandidate(db, {
    candidateId: created.candidateId, binding, now: new Date('2026-04-05T00:00:00.000Z'),
  }, KEY);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'candidate-expired');
  assert.match(candidateRefusalCopy('candidate-expired'), /passed the date Orbit said it would keep it until/);
  assert.equal(candidateRefusalCopy('something-unmapped'), null);

  // A caller-supplied expiry still wins.
  const explicit = createCandidate(db, {
    sessionId: SESSION, artifactType: 'prompt_only', content: 'body', expiresAt: '2026-05-05T00:00:00.000Z', now,
  }, KEY);
  assert.equal(readCandidate(db, explicit.candidateId, KEY).row.expires_at, '2026-05-05T00:00:00.000Z');
  db.close?.();
});

test('the destination configuration revision is a stable digest of the project settings', () => {
  const a = computeDestinationConfigRevision({ path: 'C:/p', auto_dispatch: false });
  const b = computeDestinationConfigRevision({ auto_dispatch: false, path: 'C:/p' });
  assert.equal(a, b, 'key order must not change the revision');
  assert.match(a, /^cfg:v1:[a-f0-9]{16}$/);
  assert.notEqual(a, computeDestinationConfigRevision({ path: 'C:/p', auto_dispatch: true }));
  assert.equal(computeDestinationConfigRevision(null), '');

  // A configuration change changes the binding, which is what invalidates approval.
  const before = buildDestinationBinding({
    destinationProject: 'orbit', destinationConfigRevision: a, baseSelectionPolicy: 'dispatch_time_policy',
  });
  const after = buildDestinationBinding({
    destinationProject: 'orbit',
    destinationConfigRevision: computeDestinationConfigRevision({ path: 'C:/p', auto_dispatch: true }),
    baseSelectionPolicy: 'dispatch_time_policy',
  });
  assert.notEqual(destinationBindingDigest(before), destinationBindingDigest(after));
});

test('the direct-edits disclosure is exactly the sentence section 11.2 binds', () => {
  assert.equal(
    DIRECT_EDITS_DISCLOSURE,
    'Anything the agent already changed in the project is outside this approval. Approving sends only these bytes to the Pipeline.',
  );
});
