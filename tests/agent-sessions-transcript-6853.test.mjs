// tests/agent-sessions-transcript-6853.test.mjs
//
// Coverage for src/agent-sessions/transcript-store.js — the canonical event
// stream, terminal snapshots, the three reattach grades, local search, titles,
// and section 10.3 deletion.
//
// Pins spec v0.4 section 7.1 (canonical stream + reattach grades), 10.1 (local
// storage), 10.2 (titles + local search), 10.3 (retention and deletion),
// invariants I9 (hidden/raw input never kills the Session, and capture-stop is
// irreversible) and I14 (transcript locality is truthful), sections 12.6/12.7,
// and acceptance 17.5.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { encryptContent } from '../src/agent-sessions/content-crypto.js';
import { openInputEpochFence, commitCaptureStop } from '../src/agent-sessions/input-fence.js';
import {
  buildDestinationBinding,
  approveCandidate,
  claimTransfer,
  commitTransferToPipeline,
  createCandidate,
  ensurePipelineTransferClaimSchema,
  reconcileTransfer,
} from '../src/agent-sessions/pipeline-candidate.js';
import { sanitizeSearchResult } from '../src/agent-sessions/hostile-text.js';

import {
  BEST_EFFORT_DELETION_CLAIM,
  REATTACH_GRADES,
  SESSION_EVENT_PROVENANCE,
  appendSessionEvent,
  assertNoPlaintextContent,
  buildSearchIndexEntries,
  captureSnapshot,
  deleteTranscript,
  invalidatePendingSnapshots,
  readSessionEvents,
  readRecordedRecovery,
  readSessionTitle,
  resolveReattachGrade,
  searchTranscript,
  setSessionTitle,
  storageInventory,
} from '../src/agent-sessions/transcript-store.js';

const KEY = Buffer.alloc(32, 9);
const SESSION = 'session-transcript-fixture';
const EPOCH = 'epoch-transcript-fixture';

// ── fixture helpers ──────────────────────────────────────────

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

function insertSession(db, {
  sessionId = SESSION, transcriptState = 'recording', now = '2026-08-31T00:00:00.000Z',
} = {}) {
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, transcript_state, created_at, updated_at)
    VALUES (?, 'orbit', 'claude-code', ?, ?, ?)
  `).run(sessionId, transcriptState, now, now);
  return sessionId;
}

function openFence(db, { epochId = EPOCH, sessionId = SESSION, supervisorInstanceId = 'sup-fixture' } = {}) {
  const opened = openInputEpochFence(db, { epochId, sessionId, supervisorInstanceId, captureGeneration: 0 });
  assert.equal(opened.ok, true, opened.reason);
  return opened.fence;
}

function insertWorkspaceIdentity(db, { sessionId = SESSION, identityId = 'ws-fixture' } = {}) {
  db.prepare(`
    INSERT INTO agent_session_workspace_identities (
      identity_id, revision, session_id, canonical_root_enc, volume_id, root_object_id, created_at
    ) VALUES (?, 1, ?, ?, 'vol-1', 'root-1', '2026-08-31T00:00:00.000Z')
  `).run(identityId, sessionId, encryptContent(KEY, 'C:/fixture'));
  return identityId;
}

function insertGrant(db, { sessionId = SESSION, grantId = 'grant-fixture', workspaceIdentityId = 'ws-fixture' } = {}) {
  db.prepare(`
    INSERT INTO agent_session_capability_grants (
      grant_id, revision, session_id, project_id, profile_kind, workspace_identity_id,
      workspace_identity_rev, displayed_scope_enc, cli_identity, cli_version_range,
      enforcement_mechanism, capability_revision, confirmation_receipt_id, confirmed_at, created_at
    ) VALUES (?, 1, ?, 'orbit', 'project_access', ?, 1, ?, 'claude-code', '>=1.0.0', 'os-process', 'cap-1', 'confirm-1', ?, ?)
  `).run(grantId, sessionId, workspaceIdentityId, encryptContent(KEY, { scope: 'fixture' }),
    '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z');
  return grantId;
}

function insertEpochRow(db, { epochId = EPOCH, sessionId = SESSION, grantId = 'grant-fixture' } = {}) {
  db.prepare(`
    INSERT INTO agent_session_epochs (epoch_id, session_id, grant_id, grant_revision)
    VALUES (?, ?, ?, 1)
  `).run(epochId, sessionId, grantId);
  return epochId;
}

function insertLaunchOperation(db, {
  launchId = 'launch-fixture', sessionId = SESSION, epochId = EPOCH,
  grantId = 'grant-fixture', workspaceIdentityId = 'ws-fixture',
} = {}) {
  db.prepare(`
    INSERT INTO agent_session_launch_operations (
      launch_id, launch_token, session_id, epoch_id, grant_id, grant_revision,
      workspace_identity_id, workspace_identity_rev, state, created_at, updated_at
    ) VALUES (?, 'token-1', ?, ?, ?, 1, ?, 1, 'reserved', ?, ?)
  `).run(launchId, sessionId, epochId, grantId, workspaceIdentityId,
    '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z');
  return launchId;
}

function insertSaveAsOperation(db, { operationId = 'saveas-fixture', sessionId = SESSION, state = 'destination_selected' } = {}) {
  db.prepare(`
    INSERT INTO agent_session_saveas_operations (
      operation_id, session_id, source_revision, format, state, created_at, updated_at
    ) VALUES (?, ?, 1, 'rendered_text_utf8', ?, ?, ?)
  `).run(operationId, sessionId, state, '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z');
  return operationId;
}

function countAll(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

// ── 1/2. append + read: monotonic sequence, append-only enforcement ────────

test('sequence is monotonic per Session and allocated inside the append transaction', () => {
  const db = freshDb();
  insertSession(db);

  const first = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal', payload: 'hello',
  }, KEY);
  const second = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal', payload: 'world',
  }, KEY);
  const third = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'composer_send', provenance: 'user_composer', payload: 'do it',
  }, KEY);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(third.ok, true);
  assert.deepEqual([first.sequence, second.sequence, third.sequence], [0, 1, 2]);

  const events = readSessionEvents(db, SESSION, {}, KEY);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((e) => e.payload), ['hello', 'world', 'do it']);
  assert.ok(events.every((e) => e.readable === true));

  db.close?.();
});

test('an unknown provenance value is refused, not written', () => {
  const db = freshDb();
  insertSession(db);
  assert.ok(SESSION_EVENT_PROVENANCE.includes('orbit_trusted'));

  const result = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'x', provenance: 'model_hallucinated', payload: 'nope',
  }, KEY);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'session-event-provenance-invalid');
  assert.equal(countAll(db, 'agent_session_events'), 0);
  db.close?.();
});

test('the append-only trigger refuses an UPDATE on agent_session_events', () => {
  const db = freshDb();
  insertSession(db);
  const appended = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal', payload: 'immutable',
  }, KEY);
  assert.equal(appended.ok, true);

  assert.throws(() => {
    db.prepare("UPDATE agent_session_events SET event_kind = 'tampered' WHERE sequence = ?").run(appended.sequence);
  }, /append-only/);

  db.close?.();
});

// ── headline I9 fixture: append after capture stop is refused ──────────────

test('I9 headline: an append after capture stop is refused, not written', () => {
  const db = freshDb();
  insertSession(db);
  openFence(db);

  const before = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal',
    payload: 'ordered-before-stop', captureGeneration: 0,
  }, KEY);
  assert.equal(before.ok, true, before.reason);

  const stop = commitCaptureStop(db, { epochId: EPOCH, reason: 'manual_stop_recording' });
  assert.equal(stop.ok, true, stop.reason);
  assert.equal(stop.captureGeneration, 1);

  // A straggler bound to the OLD (pre-stop) generation must be refused: the
  // fence's capture_generation (1) has advanced past this event's (0).
  const stale = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal',
    payload: 'straggler', captureGeneration: 0,
  }, KEY);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'session-event-refused-capture-generation-advanced');

  // Even an event correctly bound to the NEW generation is refused: recording
  // never resumes in a stopped epoch, regardless of generation arithmetic.
  const sameGeneration = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal',
    payload: 'post-stop-same-generation', captureGeneration: 1,
  }, KEY);
  assert.equal(sameGeneration.ok, false);
  assert.equal(sameGeneration.reason, 'session-event-refused-capture-stopped');

  // Exactly one event persisted (the one ordered before the boundary).
  assert.equal(countAll(db, 'agent_session_events'), 1);

  db.close?.();
});

test('a Session whose transcript_state does not admit content refuses every append', () => {
  for (const transcriptState of ['unrecorded', 'capture_stopped', 'deleted']) {
    const db = freshDb();
    insertSession(db, { transcriptState });
    const result = appendSessionEvent(db, {
      sessionId: SESSION, epochId: EPOCH, eventKind: 'x', provenance: 'orbit_trusted', payload: 'nope',
    }, KEY);
    assert.equal(result.ok, false, `expected refusal for transcript_state=${transcriptState}`);
    assert.equal(result.reason, `session-event-refused-transcript-${transcriptState}`);
    db.close?.();
  }
});

// ── canary: nothing content-bearing ever lands in a plaintext column ───────

test('a canary written through appendSessionEvent appears in zero plaintext columns', () => {
  const db = freshDb();
  insertSession(db);
  const canary = 'CANARY-6853-c1a3f9e2-do-not-leak';

  const appended = appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal',
    payload: { text: `output containing ${canary} inline` },
  }, KEY);
  assert.equal(appended.ok, true);

  // Sanity: the ciphertext column itself does contain SOME value for this row
  // (otherwise the "zero hits" assertion below would be vacuous).
  const raw = db.prepare('SELECT payload_enc FROM agent_session_events WHERE sequence = ?').get(appended.sequence);
  assert.ok(raw.payload_enc, 'payload_enc must be populated');
  assert.ok(!String(raw.payload_enc).includes(canary), 'the envelope itself must not contain the canary in the clear');

  const hits = assertNoPlaintextContent(db, canary);
  assert.deepEqual(hits, []);

  db.close?.();
});

// ── 5. resolveReattachGrade — the three reattach grades ────────────────────

test('reattach grade: live Supervisor always wins, regardless of transcript_state', () => {
  for (const transcriptState of ['recording', 'capture_stopped', 'unrecorded']) {
    const result = resolveReattachGrade({ supervisorAlive: true, transcriptState, hasValidSnapshot: false });
    assert.equal(result.grade, REATTACH_GRADES.LIVE_SUPERVISOR);
  }
});

test('reattach grade: recorded restart requires readable snapshot delivery after Supervisor loss', () => {
  const withSnapshot = resolveReattachGrade({
    supervisorAlive: false, transcriptState: 'recording', hasValidSnapshot: true, recoveryDelivered: true,
  });
  assert.equal(withSnapshot.grade, REATTACH_GRADES.RECORDED_RESTART);
  assert.equal(resolveReattachGrade({ supervisorAlive: false, transcriptState: 'recording',
    hasValidSnapshot: true }).grade, REATTACH_GRADES.READ_ONLY, 'metadata alone is not restored content');

  const withoutSnapshot = resolveReattachGrade({
    supervisorAlive: false, transcriptState: 'recording', hasValidSnapshot: false,
  });
  assert.equal(withoutSnapshot.grade, REATTACH_GRADES.READ_ONLY);
});

test('recorded return validates encrypted bytes, epoch, schema and canonical source', async () => {
  const db = freshDb();
  try {
    insertSession(db); insertEpochRow(db);
    db.prepare('UPDATE agent_sessions SET current_epoch_id = ? WHERE session_id = ?').run(EPOCH, SESSION);
    openFence(db);
    const event = appendSessionEvent(db, { sessionId: SESSION, epochId: EPOCH,
      eventKind: 'pty_output', provenance: 'untrusted_terminal', payload: 'saved output', captureGeneration: 0 }, KEY);
    assert.equal(event.ok, true);
    const snapshot = await captureSnapshot(db, { sessionId: SESSION, epochId: EPOCH,
      serializeEmulator: () => 'saved screen', sourceSequence: event.sequence,
      terminalSchemaRevision: 'xterm-headless-serialize-v1' }, KEY);
    assert.equal(snapshot.ok, true);
    assert.deepEqual(readRecordedRecovery(db, SESSION, KEY), { format: 'ansi', content: 'saved screen',
      sourceSequence: event.sequence, readOnly: true, snapshotValidated: true });
    assert.equal(readRecordedRecovery(db, SESSION, Buffer.alloc(32, 1)), null, 'wrong key cannot restore content');
    db.prepare('UPDATE agent_session_snapshots SET emulator_state_enc = ? WHERE snapshot_id = ?').run('corrupt', snapshot.snapshotId);
    const fallback = readRecordedRecovery(db, SESSION, KEY);
    assert.equal(fallback.snapshotValidated, false);
    assert.equal(fallback.content, 'saved output');
    for (const state of ['unrecorded', 'deleted']) {
      db.prepare('UPDATE agent_sessions SET transcript_state = ? WHERE session_id = ?').run(state, SESSION);
      assert.equal(readRecordedRecovery(db, SESSION, KEY), null);
    }
  } finally { db.close(); }
});

test('reattach grade: raw-unrecorded becomes unavailable after Supervisor loss, never a snapshot restore', () => {
  const result = resolveReattachGrade({
    supervisorAlive: false, transcriptState: 'unrecorded', hasValidSnapshot: false,
  });
  assert.equal(result.grade, REATTACH_GRADES.RAW_UNRECORDED_UNAVAILABLE);

  // Even a caller mistakenly claiming hasValidSnapshot:true cannot buy a
  // raw-unrecorded Session a snapshot restore — section 12.7 guarantees none
  // was ever persisted.
  const misclaimed = resolveReattachGrade({
    supervisorAlive: false, transcriptState: 'unrecorded', hasValidSnapshot: true,
  });
  assert.equal(misclaimed.grade, REATTACH_GRADES.RAW_UNRECORDED_UNAVAILABLE);
});

// ── 3/4. snapshots and invalidation ─────────────────────────────────────────

test('captureSnapshot stores an encrypted snapshot; invalidatePendingSnapshots marks it before a boundary', async () => {
  const db = freshDb();
  insertSession(db);

  const captured = await captureSnapshot(db, {
    sessionId: SESSION, epochId: EPOCH, serializeEmulator: async () => '\x1b[2J\x1b[Hhello screen',
    sourceSequence: 3, captureGeneration: 0, terminalSchemaRevision: 'xterm-1',
  }, KEY);
  assert.equal(captured.ok, true, captured.reason);

  const before = db.prepare('SELECT invalidated FROM agent_session_snapshots WHERE snapshot_id = ?')
    .get(captured.snapshotId);
  assert.equal(before.invalidated, 0);

  // This is the section-7.1 ordering requirement in action: invalidate BEFORE
  // the caller would go on to commit an auth-block/capture-stop boundary.
  const invalidated = invalidatePendingSnapshots(db, { sessionId: SESSION, epochId: EPOCH, reason: 'auth_blocked' });
  assert.equal(invalidated.ok, true);
  assert.equal(invalidated.invalidated, 1);

  const after = db.prepare('SELECT invalidated, invalidated_reason FROM agent_session_snapshots WHERE snapshot_id = ?')
    .get(captured.snapshotId);
  assert.equal(after.invalidated, 1);
  assert.equal(after.invalidated_reason, 'auth_blocked');

  // Idempotent: nothing left to invalidate a second time.
  const again = invalidatePendingSnapshots(db, { sessionId: SESSION, epochId: EPOCH, reason: 'auth_blocked' });
  assert.equal(again.invalidated, 0);

  db.close?.();
});

test('captureSnapshot refuses for a raw-unrecorded Session: no object at all', async () => {
  const db = freshDb();
  insertSession(db, { transcriptState: 'unrecorded' });
  const result = await captureSnapshot(db, {
    sessionId: SESSION, epochId: EPOCH, serializeEmulator: () => 'should never be stored', sourceSequence: 0,
  }, KEY);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'snapshot-refused-transcript-unrecorded');
  assert.equal(countAll(db, 'agent_session_snapshots'), 0);
  db.close?.();
});

// ── 6. search: sanitized, bounded, and only via the decrypting path ────────

test('searchTranscript finds the canary only via the decrypting path, sanitized and bounded', () => {
  const db = freshDb();
  insertSession(db);
  const canary = 'CANARY-SEARCH-9f12-findme';

  for (let i = 0; i < 5; i += 1) {
    appendSessionEvent(db, {
      sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal',
      payload: { text: `line ${i} carries ${canary} in the middle` },
    }, KEY);
  }
  appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal',
    payload: { text: 'an unrelated line with no match' },
  }, KEY);

  // Nothing plaintext exists for the canary regardless of search having run yet.
  assert.deepEqual(assertNoPlaintextContent(db, canary), []);

  const found = searchTranscript(db, SESSION, canary, { contentKey: KEY, sanitize: sanitizeSearchResult, limit: 50 });
  assert.equal(found.ok, true);
  assert.equal(found.results.length, 5);
  assert.ok(found.results.every((r) => r.snippet.includes(canary)));
  assert.equal(found.truncated, false);

  // Bounding: a limit of 2 returns exactly 2 and reports truncation.
  const bounded = searchTranscript(db, SESSION, canary, { contentKey: KEY, sanitize: sanitizeSearchResult, limit: 2 });
  assert.equal(bounded.results.length, 2);
  assert.equal(bounded.truncated, true);

  // A query that matches nothing returns an empty, non-truncated result.
  const miss = searchTranscript(db, SESSION, 'no-such-string-anywhere', { contentKey: KEY, sanitize: sanitizeSearchResult });
  assert.deepEqual(miss.results, []);

  // Search results are still zero in any plaintext column — the search itself
  // never wrote anything back.
  assert.deepEqual(assertNoPlaintextContent(db, canary), []);

  db.close?.();
});

test('searchTranscript passes results through the injected sanitize and buildSearchIndexEntries stays pure', () => {
  const hostile = 'hostile\x07bell and <script>steal()</script>';
  const entries = buildSearchIndexEntries([
    { payload: hostile, readable: true, sequence: 0, epochId: EPOCH, eventKind: 'pty_output' },
    { payload: 'unreadable row should be skipped', readable: false, sequence: 1 },
  ], { sanitize: sanitizeSearchResult });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].searchableText, hostile);
  // The BEL control byte must never reach a caller unescaped outside the terminal canvas.
  assert.ok(!entries[0].preview.includes('\x07'));
  assert.ok(entries[0].preview.includes('<BEL>'));
});

// ── 7. titles ────────────────────────────────────────────────────────────

test('setSessionTitle / readSessionTitle round-trip and store only ciphertext', () => {
  const db = freshDb();
  insertSession(db);
  const title = 'CANARY-TITLE-a91d — refactor the broker';

  const set = setSessionTitle(db, SESSION, title, KEY);
  assert.equal(set.ok, true);

  const read = readSessionTitle(db, SESSION, KEY);
  assert.equal(read.ok, true);
  assert.equal(read.readable, true);
  assert.equal(read.title, title);

  assert.deepEqual(assertNoPlaintextContent(db, title), []);
  assert.deepEqual(assertNoPlaintextContent(db, 'CANARY-TITLE-a91d'), []);

  db.close?.();
});

test('readSessionTitle reports readable:false for a damaged envelope instead of throwing', () => {
  const db = freshDb();
  insertSession(db);
  db.prepare('UPDATE agent_sessions SET title_enc = ? WHERE session_id = ?').run('not-a-real-envelope', SESSION);
  const read = readSessionTitle(db, SESSION, KEY);
  assert.equal(read.ok, false);
  assert.equal(read.readable, false);
  db.close?.();
});

// ── 8. deleteTranscript — section 10.3 ──────────────────────────────────────

function fakeQueueDb() {
  const queueDb = openAgentSessionsDatabase(':memory:');
  queueDb.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, content TEXT, status TEXT);');
  ensurePipelineTransferClaimSchema(queueDb);
  return queueDb;
}

const BINDING = buildDestinationBinding({
  destinationProject: 'orbit',
  destinationConfigRevision: 'cfg-1',
  executionMode: 'worktree',
  baseSelectionPolicy: 'exact_commit',
  baseCommit: 'b'.repeat(40),
});

test('deleteTranscript refuses the whole deletion while a candidate is transferring, and mutates nothing', () => {
  const db = freshDb();
  insertSession(db);
  appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal', payload: 'kept',
  }, KEY);

  const created = createCandidate(db, { sessionId: SESSION, artifactType: 'prompt_only', content: 'do the thing' }, KEY);
  assert.equal(created.ok, true);
  const approval = approveCandidate(db, { candidateId: created.candidateId, binding: BINDING }, KEY);
  assert.equal(approval.ok, true, approval.reason);
  const claim = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(claim.ok, true, claim.reason);

  const candidateBefore = db.prepare('SELECT * FROM agent_session_pipeline_candidates WHERE candidate_id = ?')
    .get(created.candidateId);
  assert.equal(candidateBefore.state, 'transferring');

  const eventsBefore = countAll(db, 'agent_session_events');
  const candidatesBefore = countAll(db, 'agent_session_pipeline_candidates');
  const sessionBefore = db.prepare('SELECT transcript_state, updated_at FROM agent_sessions WHERE session_id = ?').get(SESSION);

  const result = deleteTranscript(db, SESSION, { contentKey: KEY });
  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  assert.match(result.reason, /transcript-deletion-blocked/);
  assert.match(result.reason, /block-until-transfer-reconciled/);

  // Nothing mutated: exact same row counts and the same session snapshot.
  assert.equal(countAll(db, 'agent_session_events'), eventsBefore);
  assert.equal(countAll(db, 'agent_session_pipeline_candidates'), candidatesBefore);
  const candidateAfter = db.prepare('SELECT * FROM agent_session_pipeline_candidates WHERE candidate_id = ?')
    .get(created.candidateId);
  assert.deepEqual(candidateAfter, candidateBefore);
  const sessionAfter = db.prepare('SELECT transcript_state, updated_at FROM agent_sessions WHERE session_id = ?').get(SESSION);
  assert.deepEqual(sessionAfter, sessionBefore);

  db.close?.();
});

test('deleteTranscript with a pipeline_owned candidate preserves pipeline_row_id and drops local payload', () => {
  const db = freshDb();
  const queueDb = fakeQueueDb();
  insertSession(db);

  const created = createCandidate(db, { sessionId: SESSION, artifactType: 'prompt_only', content: 'ship it' }, KEY);
  const approval = approveCandidate(db, { candidateId: created.candidateId, binding: BINDING }, KEY);
  const claim = claimTransfer(db, { approvalNonce: approval.approvalNonce });
  assert.equal(claim.ok, true, claim.reason);

  const enqueue = () => {
    const info = queueDb.prepare("INSERT INTO prompts (project, content, status) VALUES ('orbit', 'x', 'pending')").run();
    return { id: Number(info.lastInsertRowid) };
  };
  const committed = commitTransferToPipeline(queueDb, {
    originKey: claim.originKey, sessionId: SESSION, candidateId: created.candidateId, candidateRevision: 1,
    approvalNonce: approval.approvalNonce, bindingDigest: 'digest', subjectDigest: approval.subjectDigest, enqueue,
  });
  assert.equal(committed.ok, true, committed.reason);

  const reconciled = reconcileTransfer(db, queueDb, { candidateId: created.candidateId });
  assert.equal(reconciled.ok, true, reconciled.reason);
  assert.equal(reconciled.result, 'pipeline_owned');

  const beforeDelete = db.prepare('SELECT * FROM agent_session_pipeline_candidates WHERE candidate_id = ?')
    .get(created.candidateId);
  assert.equal(beforeDelete.state, 'pipeline_owned');
  assert.equal(Number(beforeDelete.pipeline_row_id), committed.queueRowId);

  const result = deleteTranscript(db, SESSION, { contentKey: KEY });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.deleted.candidatesPipelineOwnedCleared, 1);
  assert.equal(result.deleted.candidatesDeleted, 0);

  const afterDelete = db.prepare('SELECT * FROM agent_session_pipeline_candidates WHERE candidate_id = ?')
    .get(created.candidateId);
  assert.ok(afterDelete, 'the candidate row itself must survive so pipeline_row_id keeps resolving');
  assert.equal(Number(afterDelete.pipeline_row_id), committed.queueRowId, 'pipeline_row_id must be preserved exactly');
  assert.equal(afterDelete.state, 'deleted');
  assert.equal(afterDelete.destination_binding_enc, null);
  assert.equal(afterDelete.source_ranges_enc, null);
  assert.equal(afterDelete.approval_subject_digest_enc, null);
  assert.notEqual(afterDelete.content_enc, beforeDelete.content_enc, 'the local payload ciphertext must change (be cleared)');

  // The Pipeline-side row itself was never touched.
  assert.equal(countAll(queueDb, 'prompts'), 1);

  db.close?.();
  queueDb.close?.();
});

test('deleteTranscript removes everything else in one transaction and never claims forensic erasure', async () => {
  const db = freshDb();
  insertSession(db);
  insertWorkspaceIdentity(db);
  insertGrant(db);
  insertEpochRow(db);
  insertLaunchOperation(db);
  openFence(db);
  insertSaveAsOperation(db, { operationId: 'saveas-not-published', state: 'destination_selected' });
  const publishedId = insertSaveAsOperation(db, { operationId: 'saveas-published', state: 'published' });

  appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'pty_output', provenance: 'untrusted_terminal', payload: 'gone soon',
  }, KEY);
  const snapshot = await captureSnapshot(db, {
    sessionId: SESSION, epochId: EPOCH, serializeEmulator: () => 'ansi-state', sourceSequence: 0,
  }, KEY);
  assert.equal(snapshot.ok, true, snapshot.reason);
  setSessionTitle(db, SESSION, 'a title to forget', KEY);

  const draft = createCandidate(db, { sessionId: SESSION, artifactType: 'prompt_only', content: 'draft body' }, KEY);
  assert.equal(draft.ok, true);

  const result = deleteTranscript(db, SESSION, { contentKey: KEY });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.claim, BEST_EFFORT_DELETION_CLAIM);
  assert.match(result.claim, /not forensic erasure/);

  assert.equal(result.deleted.events, 1);
  assert.equal(result.deleted.snapshots, 1);
  assert.equal(result.deleted.saveAsOperations, 1, 'only the non-published Save As row is removed');
  assert.equal(result.deleted.candidatesDeleted, 1);
  assert.equal(result.deleted.workspaceIdentities, 1);
  assert.equal(result.deleted.grants, 1);
  assert.equal(result.deleted.epochs, 1);
  assert.equal(result.deleted.launchOperations, 1);
  assert.equal(result.deleted.fences, 1);
  assert.equal(result.deleted.titleCleared, true);

  assert.equal(countAll(db, 'agent_session_events'), 0);
  assert.equal(countAll(db, 'agent_session_snapshots'), 0);
  assert.equal(countAll(db, 'agent_session_pipeline_candidates'), 0);
  assert.equal(countAll(db, 'agent_session_workspace_identities'), 0);
  assert.equal(countAll(db, 'agent_session_capability_grants'), 0);
  assert.equal(countAll(db, 'agent_session_epochs'), 0);
  assert.equal(countAll(db, 'agent_session_launch_operations'), 0);
  assert.equal(countAll(db, 'agent_session_input_fences'), 0);

  // The published Save As row survives — Session deletion never removes it.
  const remainingSaveAs = db.prepare('SELECT operation_id FROM agent_session_saveas_operations').all();
  assert.deepEqual(remainingSaveAs.map((r) => r.operation_id), [publishedId]);

  const sessionRow = db.prepare('SELECT transcript_state, title_enc FROM agent_sessions WHERE session_id = ?').get(SESSION);
  assert.equal(sessionRow.transcript_state, 'deleted');
  assert.equal(sessionRow.title_enc, null);

  // Calling it again is a safe, content-free no-op — never a second mutation.
  const again = deleteTranscript(db, SESSION, { contentKey: KEY });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyDeleted, true);
  assert.equal(again.claim, BEST_EFFORT_DELETION_CLAIM);

  db.close?.();
});

// ── 9/10. storage inventory + canary oracle sanity ─────────────────────────

test('storageInventory lists every encrypted column this subsystem owns', () => {
  const inventory = storageInventory();
  assert.ok(inventory.encryptedColumns.agent_session_events.includes('payload_enc'));
  assert.ok(inventory.encryptedColumns.agent_session_snapshots.includes('emulator_state_enc'));
  assert.ok(inventory.encryptedColumns.agent_sessions.includes('title_enc'));
  assert.ok(inventory.memoryOnly.includes('decrypted-search-scratch'));
  assert.ok(Array.isArray(inventory.walShmJournal) && inventory.walShmJournal.length === 3);
});

test('assertNoPlaintextContent returns [] for an empty probe and real hits for a deliberately mis-stored value', () => {
  const db = freshDb();
  insertSession(db);
  assert.deepEqual(assertNoPlaintextContent(db, ''), []);

  // Deliberately store a canary in a NON-`_enc` column (event_kind is plain by
  // schema design) to prove the scanner actually finds a real plaintext hit
  // rather than always returning [] by construction.
  appendSessionEvent(db, {
    sessionId: SESSION, epochId: EPOCH, eventKind: 'PLAINTEXT-CANARY-KIND', provenance: 'orbit_trusted', payload: null,
  }, KEY);
  const hits = assertNoPlaintextContent(db, 'PLAINTEXT-CANARY-KIND');
  assert.deepEqual(hits, ['agent_session_events.event_kind']);

  db.close?.();
});

// ── Save As staging must not be orphaned by deletion (invariant I12) ──
//
// audit-009 finding: deleteTranscript removed non-published SaveAsOperation rows
// without first removing their on-disk `.partial` staging file. The row is the only
// record of that file's exact identity, so deleting it first left an unreferenced
// partial that nothing could ever identify or clean up again.

test('deleting a transcript removes its Save As partial before dropping the row', async () => {
  const { mkdtempSync, rmSync, existsSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createSaveAsOperation, advanceSaveAsOperation, writePartial } =
    await import('../src/agent-sessions/save-as.js');

  const dir = mkdtempSync(join(tmpdir(), 'orbit-saveas-delete-'));
  try {
    const db = freshDb();
    insertSession(db);
    const parentStat = statSync(dir, { bigint: true });
    const parentIdentity = { path: dir, dev: parentStat.dev.toString(), ino: parentStat.ino.toString() };

    const operation = createSaveAsOperation(db, {
      sessionId: SESSION,
      sourceRevision: 1,
      selectedRanges: null,
      format: 'rendered_text_utf8',
      parentIdentity,
      finalName: 'transcript.txt',
    }, KEY);

    const partial = writePartial(dir, { bytes: Buffer.from('transcript body\n', 'utf8') });
    assert.equal(partial.ok, true);
    assert.equal(existsSync(partial.path), true, 'fixture must create a real partial');

    advanceSaveAsOperation(db, operation.operationId, 'planned', { expected_digest: 'd' });
    advanceSaveAsOperation(db, operation.operationId, 'partial_created', {
      partial_identity: JSON.stringify({ path: partial.path, dev: partial.identity.dev, ino: partial.identity.ino }),
    });

    const deleted = deleteTranscript(db, SESSION, { contentKey: KEY });
    assert.equal(deleted.ok, true, `deletion refused: ${deleted.reason}`);

    // The headline assertion: the staging file is gone from disk, not merely
    // unreferenced in the database.
    assert.equal(existsSync(partial.path), false, 'Save As partial was orphaned on disk');
    db.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
