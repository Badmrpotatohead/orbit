// ============================================================
// Orbit — Agent Sessions Pipeline candidate and single-use transfer
// ============================================================
// This module closes audit finding B2: "fresh Pipeline approval is not single-use
// or crash-safe at the ownership-transfer boundary."
//
// THE PROBLEM. A candidate lives in agent-sessions.db; a Pipeline row lives in
// queue.db. Two stores means no shared transaction, so "copy it across in one
// operation" is not an implementable recovery protocol. If the copy succeeds and
// the acknowledgement is lost, a retry either creates a second runnable item or
// requires guessing whether authority was already spent. Both are wrong.
//
// THE RESOLUTION, in the order the spec requires:
//
//   1. Approval mints a random SINGLE-USE nonce bound to the exact candidate
//      revision and an immutable destination binding.
//   2. Dispatch compare-and-sets `approved -> transferring`, which PERMANENTLY
//      consumes the nonce. No user action can dispatch again with it — not a
//      double click, not a second window, not a retry button.
//   3. The transfer carries an ORIGIN KEY derived from (session, candidate,
//      revision, nonce, destination binding). The Pipeline side enforces that key
//      UNIQUE and returns the same row on retry, so the insert is idempotent at
//      the destination rather than merely careful at the source.
//   4. Reconciliation queries that exact key. Exactly one row commits
//      `pipeline_owned`. Proved absence invalidates the consumed nonce and returns
//      the UNCHANGED candidate to `draft`, requiring a fresh preview and approval —
//      the old nonce and origin key can never dispatch again. Anything else is
//      `transfer_error`: no second row, deletion blocked, explicit resolution.
//
// WHAT THIS DELIBERATELY DOES NOT DO. It never backfills verdicts, commit
// ownership or approval receipts for work already done in the Session. Orbit's
// existing authority chain (`prompt_commit_ownership.queue_row_id NOT NULL` with a
// foreign key to `prompts(id)`, and `resolveCompletionVerdictAuthority` returning
// `missing-queue-row-identity`) already makes that structurally impossible, which
// is exactly the guarantee invariant I15 wants. Creating the row IS the only door
// into Pipeline-verified status, and it only opens forward.

import { createHash, randomUUID } from 'node:crypto';
import { ensureAgentSessionsSchema } from './schema.js';
import { encryptContent, decryptContent } from './content-crypto.js';

export const CANDIDATE_ARTIFACT_TYPES = Object.freeze(['prompt_only', 'selected_transcript']);

export const TRANSFER_RESULTS = Object.freeze({
  OWNED: 'pipeline_owned',
  ABSENT: 'proved_absent',
  ERROR: 'transfer_error',
});

/** Provenance labels the UI must show. Section 11.2's five-way distinction. */
export const PROVENANCE_LABELS = Object.freeze({
  DIRECT_SESSION: 'Worked directly in Agent Session — not Pipeline-verified',
  PREPARED: 'Prepared Pipeline candidate — local and not approved',
  APPROVED: 'Approved for dispatch — not yet proved Pipeline-owned',
  TRANSFERRED: 'Transferred to Pipeline',
  PIPELINE: 'Pipeline execution',
});

/**
 * Section 11.2 binds "the disclosure that direct Session edits may already exist
 * outside Pipeline and are not part of approval". It lives here, beside the
 * provenance labels, for the same reason they do: the approval sheet must render
 * the sentence Orbit's record actually says, never a retyped copy of it.
 */
export const DIRECT_EDITS_DISCLOSURE = 'Anything the agent already changed in the project is outside this approval. Approving sends only these bytes to the Pipeline.';

/**
 * The disclosed local retention window. Thirty days, matching the transcript
 * retention card ("Kept for 30 days, then deleted") so a user is never told two
 * different numbers about the same Session's local data.
 */
export const CANDIDATE_RETENTION_DAYS = 30;

const MONTH_NAMES = Object.freeze([
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]);

/** The default expiry a candidate gets when the caller does not choose one. */
export function defaultCandidateExpiry(now = new Date()) {
  const base = now instanceof Date ? now : new Date(now);
  return new Date(base.getTime() + CANDIDATE_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * "Kept until {date}", in plain words. Formatted here rather than in the renderer
 * because the disclosure is a product claim about Orbit's retention, and the
 * renderer must not be free to phrase it differently.
 */
export function candidateExpiryLabel(expiresAt) {
  if (!expiresAt) return null;
  const when = new Date(expiresAt);
  if (Number.isNaN(when.getTime())) return null;
  return `Kept until ${MONTH_NAMES[when.getUTCMonth()]} ${when.getUTCDate()}, ${when.getUTCFullYear()}`;
}

/**
 * Plain-words copy for a candidate refusal reason. A refusal is a product state,
 * so the UI shows a sentence; the machine reason travels beside it, never instead
 * of it.
 */
export function candidateRefusalCopy(reason) {
  const code = String(reason || '');
  if (code === 'candidate-expired') {
    return 'This candidate passed the date Orbit said it would keep it until, so it can no longer be approved. Prepare a new one.';
  }
  if (code === 'candidate-not-editable') return 'Only a draft can be edited. Approve it again after editing, or discard it.';
  if (code === 'candidate-transferring') return "Orbit is still waiting on the Pipeline for this one, so it can't be discarded yet.";
  if (code === 'candidate-transfer-error') return "This transfer is unresolved. Resolve it before discarding, so Orbit never drops a candidate it can't account for.";
  if (code === 'candidate-pipeline-owned') return 'The Pipeline owns this copy now. Discarding it here would not remove it there.';
  if (code === 'candidate-absent') return 'That candidate is no longer here.';
  if (code.startsWith('candidate-not-draft')) return 'This candidate is no longer a draft, so it cannot be changed.';
  return null;
}

/**
 * The destination configuration revision an approval is bound to.
 *
 * Orbit has no explicit per-project configuration revision counter — settings are
 * a plain object in config.json with no version field. Rather than mint one (which
 * would need a migration and a writer on every settings path), this derives a
 * stable digest of the project's settings object. It has the property the binding
 * actually needs: any configuration change produces a different value, which
 * changes the binding and therefore invalidates the approval. Documented in
 * audit-025.
 */
export function computeDestinationConfigRevision(projectSettings) {
  if (projectSettings == null) return '';
  return `cfg:v1:${createHash('sha256').update(JSON.stringify(stableValue(projectSettings))).digest('hex').slice(0, 16)}`;
}

function iso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

// ── Destination binding ──────────────────────────────────────

/**
 * The immutable contract an approval is bound to. Changing ANY field of this
 * produces a different binding, which invalidates the approval — that is what
 * stops a candidate approved for one project from landing in another.
 */
export function buildDestinationBinding({
  destinationProject,
  destinationConfigRevision,
  executionMode,
  baseSelectionPolicy,
  baseCommit = null,
  configuredRef = null,
} = {}) {
  if (!String(destinationProject || '')) throw new Error('destination-project-required');
  if (!['exact_commit', 'dispatch_time_policy'].includes(String(baseSelectionPolicy || ''))) {
    throw new Error('base-selection-policy-invalid');
  }
  if (baseSelectionPolicy === 'exact_commit' && !String(baseCommit || '')) {
    throw new Error('exact-commit-base-required');
  }
  return Object.freeze({
    destinationProject: String(destinationProject),
    destinationConfigRevision: String(destinationConfigRevision || ''),
    executionMode: String(executionMode || 'default'),
    baseSelectionPolicy: String(baseSelectionPolicy),
    baseCommit: baseCommit == null ? null : String(baseCommit),
    configuredRef: configuredRef == null ? null : String(configuredRef),
  });
}

export function destinationBindingDigest(binding) {
  return createHash('sha256').update(JSON.stringify(stableValue(binding))).digest('hex');
}

/**
 * The approval subject. Binds exact content bytes, destination, source ranges,
 * artifact type and revision — section 11.2's complete list.
 */
export function computeApprovalSubjectDigest({
  content, binding, sessionId, sourceRanges, artifactType, revision,
}) {
  return createHash('sha256').update(JSON.stringify(stableValue({
    artifactType: String(artifactType || ''),
    binding: stableValue(binding),
    content: String(content ?? ''),
    revision: Number(revision),
    sessionId: String(sessionId || ''),
    sourceRanges: stableValue(sourceRanges ?? null),
  }))).digest('hex');
}

/**
 * The unique transfer origin key. Deterministic, derived only from identity the
 * source already committed — never caller-supplied, so a second dispatch cannot
 * mint a fresh key for the same approval.
 */
export function computeOriginKey({ sessionId, candidateId, candidateRevision, approvalNonce, binding }) {
  return `asc:v1:${createHash('sha256').update(JSON.stringify(stableValue({
    approvalNonce: String(approvalNonce || ''),
    binding: stableValue(binding),
    candidateId: String(candidateId || ''),
    candidateRevision: Number(candidateRevision),
    sessionId: String(sessionId || ''),
  }))).digest('hex')}`;
}

// ── Destination-side schema (queue.db) ───────────────────────

/**
 * The Pipeline-side claim table. Lives in queue.db beside `prompts` so the queue
 * row and the claim can be inserted in ONE transaction, which is what makes the
 * destination idempotent rather than merely retry-tolerant.
 *
 * Additive only: a new table, no change to `prompts`.
 */
export function ensurePipelineTransferClaimSchema(queueDb) {
  queueDb.exec(`
    CREATE TABLE IF NOT EXISTS agent_session_pipeline_transfers (
      origin_key         TEXT PRIMARY KEY,
      queue_row_id       INTEGER NOT NULL,
      session_id         TEXT NOT NULL,
      candidate_id       TEXT NOT NULL,
      candidate_revision INTEGER NOT NULL,
      approval_nonce     TEXT NOT NULL,
      binding_digest     TEXT NOT NULL,
      subject_digest     TEXT NOT NULL,
      created_at         TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_session_transfer_row
      ON agent_session_pipeline_transfers(queue_row_id);
    CREATE TRIGGER IF NOT EXISTS agent_session_transfer_immutable
      BEFORE UPDATE ON agent_session_pipeline_transfers
      BEGIN SELECT RAISE(ABORT, 'a Pipeline transfer claim is immutable'); END;
  `);
  return queueDb;
}

/** Look up an existing claim by its exact origin key. The reconciliation oracle. */
export function findTransferClaim(queueDb, originKey) {
  ensurePipelineTransferClaimSchema(queueDb);
  return queueDb.prepare('SELECT * FROM agent_session_pipeline_transfers WHERE origin_key = ?')
    .get(String(originKey || '')) || null;
}

// ── Candidate lifecycle (agent-sessions.db) ──────────────────

export function createCandidate(db, {
  sessionId, artifactType, content, binding = null, sourceRanges = null, expiresAt = null, now = new Date(),
}, contentKey) {
  ensureAgentSessionsSchema(db);
  if (!CANDIDATE_ARTIFACT_TYPES.includes(String(artifactType || ''))) {
    return { ok: false, reason: 'candidate-artifact-type-invalid' };
  }
  const candidateId = randomUUID();
  db.prepare(`
    INSERT INTO agent_session_pipeline_candidates (
      candidate_id, session_id, artifact_type, revision, content_enc,
      destination_binding_enc, source_ranges_enc, state, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, 1, ?, ?, ?, 'draft', ?, ?, ?)
  `).run(
    candidateId,
    String(sessionId),
    String(artifactType),
    encryptContent(contentKey, String(content ?? '')),
    binding ? encryptContent(contentKey, binding) : null,
    sourceRanges ? encryptContent(contentKey, sourceRanges) : null,
    expiresAt ? iso(expiresAt) : defaultCandidateExpiry(now),
    iso(now),
    iso(now),
  );
  return { ok: true, candidateId, reason: 'candidate-created' };
}

export function readCandidate(db, candidateId, contentKey) {
  ensureAgentSessionsSchema(db);
  const row = db.prepare('SELECT * FROM agent_session_pipeline_candidates WHERE candidate_id = ?')
    .get(String(candidateId || ''));
  if (!row) return null;
  const content = row.content_enc ? decryptContent(contentKey, row.content_enc) : { ok: true, value: null };
  const binding = row.destination_binding_enc
    ? decryptContent(contentKey, row.destination_binding_enc) : { ok: true, value: null };
  const ranges = row.source_ranges_enc
    ? decryptContent(contentKey, row.source_ranges_enc) : { ok: true, value: null };
  return {
    row,
    content: content.ok ? content.value : null,
    binding: binding.ok ? binding.value : null,
    sourceRanges: ranges.ok ? ranges.value : null,
    readable: content.ok && binding.ok && ranges.ok,
  };
}

/**
 * Every candidate belonging to a session, newest first. This is what makes a
 * candidate reachable after a reload: without it a `transferring` or
 * `transfer_error` candidate — the two states that BLOCK transcript deletion —
 * exists only in renderer memory, and the user has no way back to it.
 */
export function listCandidates(db, sessionId, contentKey) {
  ensureAgentSessionsSchema(db);
  const rows = db.prepare(`
    SELECT candidate_id FROM agent_session_pipeline_candidates
     WHERE session_id = ?
     ORDER BY created_at DESC, rowid DESC
  `).all(String(sessionId || ''));
  return rows.map(row => readCandidate(db, row.candidate_id, contentKey)).filter(Boolean);
}

/**
 * Edit a draft. Bumps the revision, which is what invalidates any approval that
 * was bound to the previous one.
 */
export function editCandidate(db, { candidateId, content, binding = undefined, now = new Date() }, contentKey) {
  ensureAgentSessionsSchema(db);
  const info = db.prepare(`
    UPDATE agent_session_pipeline_candidates
       SET content_enc = ?,
           destination_binding_enc = COALESCE(?, destination_binding_enc),
           revision = revision + 1,
           updated_at = ?
     WHERE candidate_id = ? AND state = 'draft'
  `).run(
    encryptContent(contentKey, String(content ?? '')),
    binding === undefined ? null : (binding ? encryptContent(contentKey, binding) : null),
    iso(now),
    String(candidateId || ''),
  );
  if (info.changes !== 1) return { ok: false, reason: 'candidate-not-editable' };
  // Any still-active nonce for this candidate is now bound to a stale revision.
  invalidateApprovals(db, { candidateId, reason: 'candidate-edited', now });
  return { ok: true, reason: 'candidate-edited' };
}

/**
 * Approve a candidate for dispatch. Mints the single-use nonce and the origin key.
 * The user must already have seen a faithful preview of the exact bytes.
 */
export function approveCandidate(db, {
  candidateId, binding, previewDigest, now = new Date(),
}, contentKey) {
  ensureAgentSessionsSchema(db);
  const candidate = readCandidate(db, candidateId, contentKey);
  if (!candidate) return { ok: false, reason: 'candidate-absent' };
  if (candidate.row.state !== 'draft') return { ok: false, reason: `candidate-not-draft:${candidate.row.state}` };
  if (candidate.row.expires_at && Date.parse(candidate.row.expires_at) <= Date.parse(iso(now))) {
    return { ok: false, reason: 'candidate-expired' };
  }
  if (!candidate.readable) return { ok: false, reason: 'candidate-unreadable' };

  const subjectDigest = computeApprovalSubjectDigest({
    content: candidate.content,
    binding,
    sessionId: candidate.row.session_id,
    sourceRanges: candidate.sourceRanges,
    artifactType: candidate.row.artifact_type,
    revision: candidate.row.revision,
  });
  // The preview the human saw must be the subject being approved. A mismatch means
  // the content changed between render and click.
  if (previewDigest && previewDigest !== subjectDigest) {
    return { ok: false, reason: 'approval-preview-mismatch' };
  }

  const approvalNonce = `asn:${randomUUID()}`;
  const originKey = computeOriginKey({
    sessionId: candidate.row.session_id,
    candidateId,
    candidateRevision: candidate.row.revision,
    approvalNonce,
    binding,
  });

  const transaction = db.transaction(() => {
    db.prepare(`
      INSERT INTO agent_session_candidate_transfers (
        approval_nonce, candidate_id, candidate_revision, session_id, origin_key,
        destination_project, destination_config_rev, execution_mode,
        base_selection_policy, base_commit, configured_ref,
        nonce_state, claim_state, approved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'unclaimed', ?)
    `).run(
      approvalNonce,
      candidateId,
      candidate.row.revision,
      candidate.row.session_id,
      originKey,
      binding.destinationProject,
      binding.destinationConfigRevision,
      binding.executionMode,
      binding.baseSelectionPolicy,
      binding.baseCommit,
      binding.configuredRef,
      iso(now),
    );
    db.prepare(`
      UPDATE agent_session_pipeline_candidates
         SET state = 'approved',
             destination_binding_enc = ?,
             approval_subject_digest_enc = ?,
             updated_at = ?
       WHERE candidate_id = ? AND state = 'draft'
    `).run(
      encryptContent(contentKey, binding),
      encryptContent(contentKey, subjectDigest),
      iso(now),
      candidateId,
    );
  });
  transaction();

  return { ok: true, approvalNonce, originKey, subjectDigest, reason: 'candidate-approved' };
}

/**
 * Invalidate every active approval for a candidate. Called on edit, destination or
 * configuration change, project remapping, expiry, and source deletion.
 */
export function invalidateApprovals(db, { candidateId, reason, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const info = db.prepare(`
    UPDATE agent_session_candidate_transfers
       SET nonce_state = 'invalidated'
     WHERE candidate_id = ? AND nonce_state = 'active'
  `).run(String(candidateId || ''));
  if (info.changes > 0) {
    db.prepare(`
      UPDATE agent_session_pipeline_candidates
         SET state = 'draft', updated_at = ?
       WHERE candidate_id = ? AND state = 'approved'
    `).run(iso(now), String(candidateId || ''));
  }
  return { ok: true, invalidated: info.changes, reason: String(reason || 'approval-invalidated') };
}

/**
 * Consume the approval. Compare-and-set `active -> consumed` and
 * `approved -> transferring` in one transaction. This is the point of no return:
 * after it, the nonce can never dispatch again, whatever happens next.
 */
export function claimTransfer(db, { approvalNonce, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const nonce = String(approvalNonce || '');
  const transfer = db.prepare('SELECT * FROM agent_session_candidate_transfers WHERE approval_nonce = ?').get(nonce);
  if (!transfer) return { ok: false, reason: 'approval-nonce-unknown' };
  if (transfer.nonce_state !== 'active') return { ok: false, reason: `approval-nonce-${transfer.nonce_state}` };

  let claimed = false;
  const transaction = db.transaction(() => {
    const nonceUpdate = db.prepare(`
      UPDATE agent_session_candidate_transfers
         SET nonce_state = 'consumed', claim_state = 'claimed', consumed_at = ?
       WHERE approval_nonce = ? AND nonce_state = 'active' AND claim_state = 'unclaimed'
    `).run(iso(now), nonce);
    if (nonceUpdate.changes !== 1) return;
    const candidateUpdate = db.prepare(`
      UPDATE agent_session_pipeline_candidates
         SET state = 'transferring', updated_at = ?
       WHERE candidate_id = ? AND revision = ? AND state = 'approved'
    `).run(iso(now), transfer.candidate_id, transfer.candidate_revision);
    if (candidateUpdate.changes !== 1) {
      // The candidate moved underneath the approval. Roll the whole claim back so
      // the nonce is not consumed for a dispatch that cannot legitimately proceed.
      throw new Error('candidate-revision-drift');
    }
    claimed = true;
  });
  try {
    transaction();
  } catch (error) {
    if (String(error?.message) === 'candidate-revision-drift') {
      return { ok: false, reason: 'candidate-revision-drift' };
    }
    throw error;
  }
  if (!claimed) return { ok: false, reason: 'approval-claim-lost' };
  return { ok: true, originKey: transfer.origin_key, transfer, reason: 'transfer-claimed' };
}

/**
 * Perform the destination insert idempotently.
 *
 * `enqueue` is injected rather than imported so this module never pulls the
 * 20k-line queue module (or a native SQLite driver) into a context that does not
 * already have one. It must return `{ id }` for the created queue row.
 */
export function commitTransferToPipeline(queueDb, {
  originKey, sessionId, candidateId, candidateRevision, approvalNonce,
  bindingDigest, subjectDigest, enqueue, now = new Date(),
} = {}) {
  ensurePipelineTransferClaimSchema(queueDb);

  // Idempotent fast path: this exact origin key already produced a row.
  const existing = findTransferClaim(queueDb, originKey);
  if (existing) {
    return { ok: true, replayed: true, queueRowId: existing.queue_row_id, reason: 'transfer-already-owned' };
  }

  let queueRowId = null;
  const transaction = queueDb.transaction(() => {
    const created = enqueue();
    queueRowId = Number(created?.id);
    if (!Number.isSafeInteger(queueRowId) || queueRowId <= 0) throw new Error('enqueue-returned-no-row');
    queueDb.prepare(`
      INSERT INTO agent_session_pipeline_transfers (
        origin_key, queue_row_id, session_id, candidate_id, candidate_revision,
        approval_nonce, binding_digest, subject_digest, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(originKey), queueRowId, String(sessionId), String(candidateId),
      Number(candidateRevision), String(approvalNonce), String(bindingDigest),
      String(subjectDigest), iso(now),
    );
  });

  try {
    transaction();
  } catch (error) {
    // A UNIQUE violation here means a concurrent writer won with the same origin
    // key. That is the idempotency guarantee working, not a failure.
    const replay = findTransferClaim(queueDb, originKey);
    if (replay) {
      return { ok: true, replayed: true, queueRowId: replay.queue_row_id, reason: 'transfer-raced-to-same-row' };
    }
    return { ok: false, reason: `transfer-insert-failed:${error?.message || 'unknown'}` };
  }
  return { ok: true, replayed: false, queueRowId, reason: 'transfer-committed' };
}

/**
 * Reconcile a `transferring` candidate against the destination.
 *
 * The ONLY oracle is the exact unique origin key. Never a title, a prompt number,
 * a current branch name or an approximate project path — section 11.2 forbids
 * guessing by any of those.
 */
export function reconcileTransfer(db, queueDb, { candidateId, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  ensurePipelineTransferClaimSchema(queueDb);

  const transfer = db.prepare(`
    SELECT * FROM agent_session_candidate_transfers
     WHERE candidate_id = ? AND claim_state = 'claimed'
     ORDER BY consumed_at DESC LIMIT 1
  `).get(String(candidateId || ''));
  if (!transfer) return { ok: false, reason: 'no-claimed-transfer' };

  const matches = queueDb.prepare(
    'SELECT * FROM agent_session_pipeline_transfers WHERE origin_key = ?',
  ).all(String(transfer.origin_key));

  if (matches.length === 1) {
    const row = matches[0];
    const transaction = db.transaction(() => {
      db.prepare(`
        UPDATE agent_session_candidate_transfers
           SET claim_state = 'settled', pipeline_row_id = ?, destination_lookup = 'exact-origin-key', settled_at = ?
         WHERE approval_nonce = ?
      `).run(row.queue_row_id, iso(now), transfer.approval_nonce);
      db.prepare(`
        UPDATE agent_session_pipeline_candidates
           SET state = 'pipeline_owned', pipeline_row_id = ?, updated_at = ?
         WHERE candidate_id = ? AND state = 'transferring'
      `).run(row.queue_row_id, iso(now), transfer.candidate_id);
    });
    transaction();
    return { ok: true, result: TRANSFER_RESULTS.OWNED, queueRowId: row.queue_row_id, reason: 'transfer-owned' };
  }

  if (matches.length === 0) {
    // Proved absence. The consumed nonce stays consumed forever; the UNCHANGED
    // candidate returns to draft and needs a fresh preview, approval, nonce and
    // origin key before anything can dispatch again.
    const transaction = db.transaction(() => {
      db.prepare(`
        UPDATE agent_session_candidate_transfers
           SET claim_state = 'settled', destination_lookup = 'proved-absent', settled_at = ?
         WHERE approval_nonce = ?
      `).run(iso(now), transfer.approval_nonce);
      db.prepare(`
        UPDATE agent_session_pipeline_candidates
           SET state = 'draft', updated_at = ?
         WHERE candidate_id = ? AND state = 'transferring'
      `).run(iso(now), transfer.candidate_id);
    });
    transaction();
    return {
      ok: true,
      result: TRANSFER_RESULTS.ABSENT,
      reason: 'transfer-proved-absent-fresh-approval-required',
    };
  }

  // More than one row for one origin key should be impossible given the unique
  // index. If it happens, refuse to choose: no second row, no deletion, explicit
  // human resolution.
  db.prepare(`
    UPDATE agent_session_candidate_transfers
       SET claim_state = 'error', destination_lookup = 'multiple-matches'
     WHERE approval_nonce = ?
  `).run(transfer.approval_nonce);
  db.prepare(`
    UPDATE agent_session_pipeline_candidates
       SET state = 'transfer_error', updated_at = ?
     WHERE candidate_id = ?
  `).run(iso(now), transfer.candidate_id);
  return { ok: false, result: TRANSFER_RESULTS.ERROR, reason: 'transfer-destination-disagreement' };
}

/**
 * Fail a claimed transfer closed BEFORE it ever reaches the Pipeline, because the
 * destination is no longer a project Orbit can actually dispatch into — deregistered
 * since approval, or registered with no path configured.
 *
 * `claimTransfer` already permanently consumed the nonce and moved the candidate to
 * `transferring`; there is no way back to `draft` for this nonce, so the candidate
 * must land somewhere that blocks deletion and demands explicit resolution rather
 * than silently becoming `pipeline_owned` for a destination that was never real.
 * That is exactly the `transfer_error` state reconciliation already uses for an
 * unresolvable destination disagreement (audit-045 Finding 1) — reused here, not
 * duplicated as a new state.
 */
export function failTransferForInvalidDestination(db, { candidateId, approvalNonce, reason, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  db.prepare(`
    UPDATE agent_session_candidate_transfers
       SET claim_state = 'error', destination_lookup = ?
     WHERE approval_nonce = ?
  `).run(String(reason || 'destination-invalid-at-transfer'), String(approvalNonce || ''));
  db.prepare(`
    UPDATE agent_session_pipeline_candidates
       SET state = 'transfer_error', updated_at = ?
     WHERE candidate_id = ?
  `).run(iso(now), String(candidateId || ''));
  return { ok: false, result: TRANSFER_RESULTS.ERROR, reason: String(reason || 'destination-invalid-at-transfer') };
}

/**
 * Whether a transcript may be deleted right now, per section 10.3's per-state
 * table. `transferring` and `transfer_error` block deletion until reconciled.
 */
export function candidateDeletionDisposition(candidateRow) {
  switch (String(candidateRow?.state || '')) {
    case 'draft':
    case 'approved':
      return { deletable: true, action: 'invalidate-and-delete-local' };
    case 'pipeline_owned':
      return { deletable: true, action: 'delete-local-payload-keep-pipeline-copy' };
    case 'transferring':
    case 'transfer_error':
      return { deletable: false, action: 'block-until-transfer-reconciled' };
    case 'deleted':
      return { deletable: true, action: 'already-deleted' };
    default:
      return { deletable: false, action: 'block-unknown-candidate-state' };
  }
}

/**
 * Discard a candidate the user no longer wants.
 *
 * The refusal set is `candidateDeletionDisposition`'s, read strictly: `transferring`
 * and `transfer_error` are not deletable, so they are not discardable either — Orbit
 * will not drop a candidate whose destination it has not accounted for. `pipeline_owned`
 * is refused for a different reason: that disposition deletes the LOCAL PAYLOAD and
 * keeps the Pipeline copy, which is transcript deletion's job, not a user-facing
 * "discard" that would imply the Pipeline row went away too.
 *
 * A draft or approved candidate has its approvals invalidated first, so a consumed
 * or active nonce can never outlive the row it was bound to.
 */
export function discardCandidate(db, { candidateId, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const id = String(candidateId || '');
  const row = db.prepare('SELECT * FROM agent_session_pipeline_candidates WHERE candidate_id = ?').get(id);
  if (!row) return { ok: false, reason: 'candidate-absent' };
  const disposition = candidateDeletionDisposition(row);
  if (row.state === 'transferring') return { ok: false, reason: 'candidate-transferring', disposition };
  if (row.state === 'transfer_error') return { ok: false, reason: 'candidate-transfer-error', disposition };
  if (row.state === 'pipeline_owned') return { ok: false, reason: 'candidate-pipeline-owned', disposition };
  if (row.state !== 'draft' && row.state !== 'approved') {
    return { ok: false, reason: `candidate-not-discardable:${row.state}`, disposition };
  }
  const transaction = db.transaction(() => {
    invalidateApprovals(db, { candidateId: id, reason: 'candidate-discarded', now });
    db.prepare('DELETE FROM agent_session_pipeline_candidates WHERE candidate_id = ?').run(id);
  });
  transaction();
  return { ok: true, reason: 'candidate-discarded', disposition };
}

/**
 * Auto-dispatch can never satisfy a Session-origin approval.
 *
 * Section 11.2 is explicit: "Project auto-dispatch settings cannot satisfy or
 * bypass this Session-origin approval." This predicate exists so the dispatch path
 * has one obvious place to consult, rather than each caller remembering.
 */
export function autoDispatchSatisfiesSessionApproval() {
  return false;
}
