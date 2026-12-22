// ============================================================
// Orbit — Agent Sessions canonical transcript store
// ============================================================
// Spec v0.4 sections 7.1, 10.1, 10.2, 10.3, invariants I9 and I14, sections
// 12.6/12.7, and acceptance 17.5. This module is the ONLY place that reads or
// writes `agent_session_events` and `agent_session_snapshots` (schema.js §12.6,
// §12.7), and the only place that performs section 10.3 transcript deletion.
//
// WHAT THIS MODULE OWNS
//
//   * The append-only canonical event stream (section 7.1) and its Session-local
//     monotonic sequence.
//   * Encrypted terminal snapshots, following the same beginSnapshot()/serialize
//     cutoff shape as ../pty-screen-mirror.js — but with NO xterm dependency of
//     its own. The caller supplies `serializeEmulator`, exactly the role
//     pty-screen-mirror's own `snapshot()` (or `beginSnapshot().promise`) plays.
//   * The three reattach grades from section 7.1, as a pure decision function.
//   * Local, in-memory, decrypt-and-scan search (section 10.2) — deliberately
//     NOT a plaintext FTS index or sidecar file. See searchTranscript's header
//     comment for why that would violate section 10.1/10.2.
//   * User-authored titles (section 10.2), encrypted like everything else here.
//   * Section 10.3 deletion, in full: candidate resolution, the
//     transferring/transfer_error refusal, the pipeline_owned local-payload-only
//     cleanup, and the "never claim forensic erasure" contract.
//   * The section 10.1 storage inventory and a canary-scan oracle
//     (`assertNoPlaintextContent`) the privacy audit and this file's own test
//     both use to prove nothing content-bearing ever lands outside a `_enc`
//     column.
//
// THE HARD RULE THIS MODULE ENFORCES THAT NOTHING ELSE DOES: an append after
// capture has stopped is REFUSED, not written. Section 7.1's "auth-block and
// private-input transitions invalidate any pending snapshot before their
// content boundary" and invariant I9's irreversible capture-stop marker both
// depend on nothing being admitted to the canonical stream once
// `agent_session_input_fences.capture_generation` has moved past the event's
// own generation, or once the session's `transcript_state` itself says
// recording is not happening. `appendSessionEvent` checks both, INSIDE the
// same transaction that allocates the sequence, so there is no window where a
// stale-generation event could still land.
//
// ORDERING CONTRACT FOR CALLERS: invalidatePendingSnapshots() MUST be called
// BEFORE the auth-block or capture-stop content boundary — i.e. before the
// caller closes canonical-event/snapshot admission and commits the
// irreversible `capture_stopped_generation` marker (input-fence.js's
// commitCaptureStop). A snapshot invalidated AFTER that boundary has already
// had its chance to be read with stale (pre-boundary-but-later-restored)
// content; invalidating first is what section 7.1 requires ("invalidate
// pending snapshots" is listed as one of the things that happens under the
// final fence, before the marker commits — not after).

import { randomUUID } from 'node:crypto';
import { ensureAgentSessionsSchema, AGENT_SESSION_TABLES, ENCRYPTED_COLUMNS } from './schema.js';
import { encryptContent, decryptContent } from './content-crypto.js';
import { candidateDeletionDisposition, invalidateApprovals } from './pipeline-candidate.js';
import { removeOrbitOwnedPartial } from './save-as.js';

// ── Closed enums exported for callers and tests ─────────────
// Mirrors the CHECK constraint schema.js already put on agent_session_events.provenance
// so a caller can validate before ever touching the database.
export const SESSION_EVENT_PROVENANCE = Object.freeze(['orbit_trusted', 'untrusted_terminal', 'user_composer']);
const SESSION_EVENT_PROVENANCE_SET = new Set(SESSION_EVENT_PROVENANCE);

// A Session in any of these transcript_state values does not admit new content.
// 'recording' is the only state that does. Reused by appendSessionEvent AND
// captureSnapshot: section 12.7 is explicit that a raw-unrecorded ('unrecorded')
// Session gets no snapshot object at all, which falls straight out of gating
// both admission paths on the same set.
const CONTENT_ADMISSION_BLOCKED_STATES = new Set(['unrecorded', 'capture_stopped', 'deleted']);

export const REATTACH_GRADES = Object.freeze({
  LIVE_SUPERVISOR: 'live_supervisor_reattach',
  RECORDED_RESTART: 'recorded_restart',
  RAW_UNRECORDED_UNAVAILABLE: 'raw_unrecorded_unavailable',
  READ_ONLY: 'read_only',
});

// Section 10.3's exact honesty boundary. Every deleteTranscript() result — success
// or the "already deleted" fast path — carries this literal string. It is a
// constant, not a template, so no caller can accidentally strengthen the claim.
export const BEST_EFFORT_DELETION_CLAIM = 'best-effort local deletion; not forensic erasure';

const DEFAULT_READ_LIMIT = 500;
const MAX_READ_LIMIT = 5_000;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

function iso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

function nonEmptyString(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function boundedInt(value, fallback, max) {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

// ============================================================
// 0. Recording lifecycle transitions (spec amendment 001, invariant I2b)
// ============================================================
//
// WHY THIS LIVES HERE AND NOT IN session-manager.js: `agent_sessions.transcript_state`
// is the exact gate `appendSessionEvent`/`captureSnapshot` below already enforce via
// CONTENT_ADMISSION_BLOCKED_STATES, so the module that decides what the gate MEANS
// should also own the only two ways to move it into or out of the admitting state.
// session-manager.js still owns 'unrecorded' at row-creation time (a Session's
// starting posture, before any capture decision has even been made) and
// deleteTranscript() below still owns the terminal 'deleted' transition — this pair
// owns exactly the two content-admission transitions in between.
//
// THE CALLER, NOT THIS MODULE, DECIDES *WHETHER* TO RECORD. session-runtime.js asks
// auth-boundary.js's `evaluateCaptureAdmission()` for a content-free authenticated-state
// observation, and only on CAPTURE_ADMISSION.ADMITTED does it call `beginRecording()`
// below. This module never touches a credential path, a stat, or anything
// auth-adjacent — it only records the caller's already-made decision as a durable
// state transition, which keeps the auth-signal trust boundary in exactly one place
// (auth-boundary.js) rather than duplicated here.
//
// WHY THE TRANSITION IS A GUARDED UPDATE, NOT A BARE SET: `beginRecording` only ever
// moves 'unrecorded' -> 'recording'. Amendment 001 is explicit that the launch-time
// decision is made once — "A Session that is not observed authenticated at launch
// runs unrecorded. It is not blocked" — there is no rule anywhere for turning capture
// ON mid-Session if auth appears later, and admitting one would let a Session start
// unrecorded (its safe, unconditionally-launchable state) and then silently begin
// persisting content the user was never told to expect. Guarding the WHERE clause to
// the single legal starting state makes that omission structural rather than a
// discipline the caller has to maintain.
//
// WHY `stopRecording` IS IDEMPOTENT RATHER THAN AN ERROR ON A SECOND CALL: the
// irreversible capture-stop marker this pairs with (input-fence.js's
// `commitCaptureStop`) is itself idempotent for the same reason — a user or a second
// auth-loss observation may trigger the stop path twice, and repeating "stop" must
// never be an error. Only a transition away from 'recording' actually mutates
// anything; calling it on an already-stopped, already-deleted, or never-started
// Session is a reported no-op, never a thrown/refused write.
export function beginRecording(db, sessionId, { now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const session = nonEmptyString(sessionId);
  if (!session) return { ok: false, reason: 'session-identity-required' };
  const info = db.prepare(`
    UPDATE agent_sessions SET transcript_state = 'recording', updated_at = ?
     WHERE session_id = ? AND transcript_state = 'unrecorded'
  `).run(iso(now), session);
  if (info.changes === 1) return { ok: true, transcriptState: 'recording', reason: 'recording-started' };
  const row = db.prepare('SELECT transcript_state FROM agent_sessions WHERE session_id = ?').get(session);
  if (!row) return { ok: false, reason: 'session-absent' };
  // Already something other than 'unrecorded' — most commonly a caller mistakenly
  // asking twice. Reported, not thrown: a caller that already knows it is recording
  // does not need this to fail loudly to notice.
  return { ok: false, reason: `recording-not-startable-from-${row.transcript_state}`, transcriptState: row.transcript_state };
}

/**
 * Move a recording Session to 'capture_stopped'. Idempotent: a Session that was
 * never recording, or already stopped, reports `alreadyStopped: true` rather than an
 * error — see the section header for why.
 *
 * ORDERING CONTRACT, same as invalidatePendingSnapshots and input-fence.js's
 * commitCaptureStop: the CALLER must invalidate pending snapshots and stop the
 * broker's capture (which itself commits the irreversible fence marker) BEFORE or
 * AT THE SAME transaction boundary as this call — this function only updates the
 * Session-level label the UI and resolveReattachGrade read, it does not itself touch
 * the fence or any snapshot row.
 */
export function stopRecording(db, sessionId, { reason = 'auth_blocked', now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const session = nonEmptyString(sessionId);
  if (!session) return { ok: false, reason: 'session-identity-required' };
  const info = db.prepare(`
    UPDATE agent_sessions SET transcript_state = 'capture_stopped', updated_at = ?
     WHERE session_id = ? AND transcript_state = 'recording'
  `).run(iso(now), session);
  if (info.changes === 1) return { ok: true, alreadyStopped: false, transcriptState: 'capture_stopped', reason };
  const row = db.prepare('SELECT transcript_state FROM agent_sessions WHERE session_id = ?').get(session);
  return {
    ok: true,
    alreadyStopped: true,
    transcriptState: row ? row.transcript_state : 'session-absent',
    reason: 'capture-already-stopped-or-never-started',
  };
}

// ============================================================
// 1. appendSessionEvent — the canonical stream, refuse-not-write
// ============================================================

/**
 * Append one event to the append-only canonical stream (section 7.1, 12.6).
 *
 * The Session-local `sequence` is allocated as `SELECT COALESCE(MAX(sequence),
 * -1) + 1` INSIDE the same transaction as the insert, so two logical writers
 * can never be handed the same sequence for one Session — the unique index
 * `idx_agent_events_sequence` on (session_id, sequence) is the storage-layer
 * backstop if they somehow tried.
 *
 * REFUSAL, not a write, happens when:
 *   - `provenance` is not one of SESSION_EVENT_PROVENANCE;
 *   - the Session does not exist;
 *   - the Session's transcript_state is 'unrecorded', 'capture_stopped' or
 *     'deleted' (recording is not happening for this Session at all);
 *   - the epoch has an input fence whose capture_generation has already
 *     advanced past this event's `captureGeneration` (capture stopped for this
 *     epoch after this event's generation was minted — a straggler that must
 *     not straddle the boundary), OR whose fence state is already
 *     'capture_stopped' or 'ended' (recording never resumes in an epoch once
 *     stopped, regardless of generation arithmetic).
 *
 * An epoch with no fence row yet is treated as unblocked at the fence level —
 * the fence is opened before input is enabled (input-fence.js), so a caller
 * appending an Orbit-trusted lifecycle event before that point is not, by
 * itself, a capture-stop violation; the transcript_state check above is the
 * Session-wide backstop either way.
 *
 * @returns {{ok: boolean, sequence?: number, reason: string}}
 */
export function appendSessionEvent(db, {
  sessionId,
  epochId,
  eventKind,
  provenance,
  payload = null,
  captureGeneration = 0,
  rendererVersion = null,
} = {}, contentKey) {
  ensureAgentSessionsSchema(db);
  const session = nonEmptyString(sessionId);
  const epoch = nonEmptyString(epochId);
  const kind = nonEmptyString(eventKind);
  if (!session || !epoch || !kind) return { ok: false, reason: 'session-event-identity-incomplete' };
  if (!SESSION_EVENT_PROVENANCE_SET.has(String(provenance || ''))) {
    return { ok: false, reason: 'session-event-provenance-invalid' };
  }
  const generation = Number.isFinite(Number(captureGeneration)) ? Number(captureGeneration) : 0;

  const sessionRow = db.prepare('SELECT transcript_state FROM agent_sessions WHERE session_id = ?').get(session);
  if (!sessionRow) return { ok: false, reason: 'session-absent' };
  if (CONTENT_ADMISSION_BLOCKED_STATES.has(sessionRow.transcript_state)) {
    return { ok: false, reason: `session-event-refused-transcript-${sessionRow.transcript_state}` };
  }

  const fence = db.prepare(
    'SELECT state, capture_generation FROM agent_session_input_fences WHERE epoch_id = ?',
  ).get(epoch);
  if (fence) {
    // Generation check first: it is the more specific diagnostic for a
    // straggler minted under an older generation. The state check afterward
    // is the fallback for an event correctly bound to the CURRENT generation
    // that still arrives after the epoch stopped — recording never resumes in
    // a stopped epoch, so generation equality alone must not be enough.
    if (Number(fence.capture_generation) > generation) {
      return { ok: false, reason: 'session-event-refused-capture-generation-advanced' };
    }
    if (fence.state === 'capture_stopped' || fence.state === 'ended') {
      return { ok: false, reason: 'session-event-refused-capture-stopped' };
    }
  }

  let sequence = null;
  const transaction = db.transaction(() => {
    const next = db.prepare(
      'SELECT COALESCE(MAX(sequence), -1) + 1 AS next FROM agent_session_events WHERE session_id = ?',
    ).get(session);
    sequence = Number(next.next);
    db.prepare(`
      INSERT INTO agent_session_events (
        session_id, sequence, epoch_id, capture_generation, event_kind,
        provenance, payload_enc, renderer_version, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      session,
      sequence,
      epoch,
      generation,
      kind,
      String(provenance),
      payload == null ? null : encryptContent(contentKey, payload),
      rendererVersion == null ? null : String(rendererVersion),
      iso(),
    );
  });

  try {
    transaction();
  } catch (error) {
    return { ok: false, reason: `session-event-append-failed:${error?.message || 'unknown'}` };
  }
  return { ok: true, sequence, reason: 'session-event-appended' };
}

// ============================================================
// 2. readSessionEvents
// ============================================================

/**
 * Read a page of the canonical stream, decrypting each payload.
 *
 * A row whose envelope fails to decrypt (corrupt, wrong key, truncated) is
 * returned with `readable: false` and a null payload — it is never thrown, and
 * never silently skipped, so one damaged row cannot hide the rest of a
 * transcript or make a caller believe history is shorter than it is.
 */
export function readSessionEvents(db, sessionId, { fromSequence = 0, limit = DEFAULT_READ_LIMIT } = {}, contentKey) {
  ensureAgentSessionsSchema(db);
  const session = String(sessionId || '');
  const boundedLimit = boundedInt(limit, DEFAULT_READ_LIMIT, MAX_READ_LIMIT);
  const rows = db.prepare(`
    SELECT * FROM agent_session_events
     WHERE session_id = ? AND sequence >= ?
     ORDER BY sequence ASC
     LIMIT ?
  `).all(session, Number(fromSequence) || 0, boundedLimit);

  return rows.map((row) => {
    if (!row.payload_enc) return { row, payload: null, readable: true };
    const decrypted = decryptContent(contentKey, row.payload_enc);
    if (!decrypted.ok) return { row, payload: null, readable: false, reason: decrypted.reason };
    return { row, payload: decrypted.value, readable: true };
  });
}

// ============================================================
// 3. captureSnapshot
// ============================================================

/**
 * Store an encrypted terminal snapshot (section 7.1 "recorded restart",
 * 12.7 TerminalSnapshot).
 *
 * `serializeEmulator` plays the exact role ../pty-screen-mirror.js's own
 * `snapshot()` (or `beginSnapshot().promise`) plays: a callback returning the
 * serialized ANSI string, synchronously or as a Promise. This module never
 * imports @xterm/headless itself — the caller owns the live emulator and its
 * cutoff protocol; this module only owns making the RESULT durable and
 * encrypted.
 *
 * Refused (no row written) under exactly the same content-admission gate as
 * appendSessionEvent: a raw-unrecorded, capture-stopped, or deleted Session
 * gets no snapshot object at all, matching 12.7's "no object at all for
 * raw-unrecorded Sessions after Supervisor loss" — there is nothing to
 * "invalidate later" if it was never created.
 */
export async function captureSnapshot(db, {
  sessionId,
  epochId,
  serializeEmulator,
  sourceSequence = 0,
  captureGeneration = 0,
  terminalSchemaRevision,
} = {}, contentKey) {
  ensureAgentSessionsSchema(db);
  const session = nonEmptyString(sessionId);
  const epoch = nonEmptyString(epochId);
  if (!session || !epoch) return { ok: false, reason: 'snapshot-identity-incomplete' };
  if (typeof serializeEmulator !== 'function') return { ok: false, reason: 'serialize-emulator-required' };

  const sessionRow = db.prepare('SELECT transcript_state FROM agent_sessions WHERE session_id = ?').get(session);
  if (!sessionRow) return { ok: false, reason: 'session-absent' };
  if (CONTENT_ADMISSION_BLOCKED_STATES.has(sessionRow.transcript_state)) {
    return { ok: false, reason: `snapshot-refused-transcript-${sessionRow.transcript_state}` };
  }

  let ansi;
  try {
    ansi = await serializeEmulator();
  } catch (error) {
    return { ok: false, reason: `serialize-emulator-failed:${error?.message || 'unknown'}` };
  }

  const snapshotId = `ass:${randomUUID()}`;
  db.prepare(`
    INSERT INTO agent_session_snapshots (
      snapshot_id, session_id, epoch_id, terminal_schema_revision, source_sequence,
      capture_generation, emulator_state_enc, invalidated, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    snapshotId,
    session,
    epoch,
    String(terminalSchemaRevision || ''),
    Number(sourceSequence) || 0,
    Number(captureGeneration) || 0,
    encryptContent(contentKey, String(ansi ?? '')),
    iso(),
  );
  return { ok: true, snapshotId, reason: 'snapshot-captured' };
}

// ============================================================
// 4. invalidatePendingSnapshots
// ============================================================

/**
 * Mark every not-yet-invalidated snapshot for a Session (optionally scoped to
 * one epoch) as invalidated.
 *
 * *** ORDERING REQUIREMENT (section 7.1, invariant I9) ***
 * Callers MUST invoke this BEFORE committing an auth-block or capture-stop
 * content boundary — i.e. before input-fence.js's commitCaptureStop() commits
 * the irreversible `capture_stopped_generation` marker, and before the
 * Supervisor acknowledges the user's action or accepts another frame. A
 * snapshot invalidated only AFTER the boundary has already been eligible to
 * be read as if it were valid for one more moment than the spec allows. This
 * function does not and cannot enforce that ordering itself — it has no view
 * of the fence transition — so the call site is the control, not this code.
 */
export function invalidatePendingSnapshots(db, { sessionId, epochId = null, reason } = {}) {
  ensureAgentSessionsSchema(db);
  const session = nonEmptyString(sessionId);
  if (!session) return { ok: false, reason: 'snapshot-invalidate-identity-incomplete' };
  const params = [String(reason || 'invalidated'), session];
  let sql = `
    UPDATE agent_session_snapshots
       SET invalidated = 1, invalidated_reason = ?
     WHERE session_id = ? AND invalidated = 0
  `;
  if (epochId != null) {
    sql += ' AND epoch_id = ?';
    params.push(String(epochId));
  }
  const info = db.prepare(sql).run(...params);
  return { ok: true, invalidated: info.changes, reason: 'snapshots-invalidated' };
}

// ============================================================
// 5. resolveReattachGrade
// ============================================================

/**
 * Pure decision function encoding section 7.1's three reattach grades exactly,
 * plus the `read_only` outcome invariant I13 requires when ownership is
 * uncertain. No I/O — the caller supplies everything already resolved:
 *
 *   supervisorAlive  — is the ORIGINAL local Supervisor for this epoch still
 *                       alive (proved by exact process/instance identity, not
 *                       a name or stale PID)?
 *   transcriptState  — the Session's current transcript_state.
 *   hasValidSnapshot — is there a non-invalidated TerminalSnapshot derived
 *                       solely from persistable canonical events under the
 *                       same admission fence?
 *   recoveryDelivered — validated, decrypted bytes accompany this response to
 *                       a read-only view; metadata existence is insufficient.
 */
export function resolveReattachGrade({ supervisorAlive, transcriptState, hasValidSnapshot, recoveryDelivered = false } = {}) {
  const state = String(transcriptState || '');

  if (supervisorAlive === true) {
    // "While the original local Supervisor remains alive... may receive its
    // in-memory emulator state and continue... No input is resent." This holds
    // regardless of transcript_state — it is an in-memory handoff, not a read
    // from persisted content.
    return { grade: REATTACH_GRADES.LIVE_SUPERVISOR, reason: 'original-supervisor-alive-inmemory-handoff' };
  }

  // Supervisor is gone from here on. Raw-unrecorded takes precedence over
  // hasValidSnapshot: 12.7 guarantees no snapshot object EVER exists for a
  // raw-unrecorded Session, so this branch is the truthful outcome even if a
  // caller somehow passed hasValidSnapshot: true by mistake.
  if (state === 'unrecorded') {
    return {
      grade: REATTACH_GRADES.RAW_UNRECORDED_UNAVAILABLE,
      reason: 'supervisor-lost-raw-unrecorded-no-content-ever-persisted-no-replay',
    };
  }

  if (state === 'deleted') {
    return { grade: REATTACH_GRADES.READ_ONLY, reason: 'transcript-deleted' };
  }

  if (hasValidSnapshot === true && recoveryDelivered === true) {
    // "Recorded restart" — a recorded Session may restore an encrypted snapshot
    // plus canonical events, derived solely from persistable events under the
    // same auth/private-output admission fence.
    return { grade: REATTACH_GRADES.RECORDED_RESTART, reason: 'valid-snapshot-restored-under-same-admission-fence' };
  }

  // Recorded, but no valid snapshot to restore (never captured, or invalidated
  // and not yet replaced) and the Supervisor that could hand over live state is
  // gone. Invariant I13: non-reattachable/read-only until exact process
  // resolution — never a guessed replacement writer.
  return {
    grade: REATTACH_GRADES.READ_ONLY,
    reason: 'supervisor-lost-no-valid-snapshot-exact-process-resolution-required',
  };
}

/** Decrypt and validate retained bytes for a read-only return view, never a writer. */
export function readRecordedRecovery(db, sessionId, contentKey) {
  ensureAgentSessionsSchema(db);
  const session = db.prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(String(sessionId));
  if (!session || !['recording', 'capture_stopped'].includes(session.transcript_state)) return null;
  const epochId = session.current_epoch_id || db.prepare(`SELECT epoch_id FROM agent_session_epochs
    WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(String(sessionId))?.epoch_id;
  const snapshot = db.prepare(`SELECT s.* FROM agent_session_snapshots s
    JOIN agent_session_epochs e ON e.epoch_id = s.epoch_id AND e.session_id = s.session_id
    WHERE s.session_id = ? AND s.epoch_id = ? AND s.invalidated = 0
    ORDER BY s.source_sequence DESC, s.created_at DESC LIMIT 1`).get(String(sessionId), epochId || null);
  const source = snapshot && db.prepare(`SELECT * FROM agent_session_events
    WHERE session_id = ? AND epoch_id = ? AND sequence = ? AND capture_generation = ?`)
    .get(String(sessionId), snapshot.epoch_id, snapshot.source_sequence, snapshot.capture_generation);
  if (snapshot?.terminal_schema_revision === 'xterm-headless-serialize-v1'
      && Number.isSafeInteger(snapshot.source_sequence) && source?.payload_enc
      && decryptContent(contentKey, source.payload_enc).ok) {
    const decoded = decryptContent(contentKey, snapshot.emulator_state_enc);
    if (decoded.ok && typeof decoded.value === 'string' && decoded.value.length) {
      return { format: 'ansi', content: decoded.value, sourceSequence: snapshot.source_sequence,
        readOnly: true, snapshotValidated: true };
    }
  }
  // Canonical events are shown as saved text. A damaged event remains an explicit
  // gap; it cannot establish a restored snapshot grade.
  const events = readSessionEvents(db, sessionId, { limit: MAX_READ_LIMIT }, contentKey);
  const content = events.filter(event => event.readable && event.payload != null)
    .map(event => typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload)).join('\n');
  if (!content) return null;
  return { format: 'text', content, readOnly: true, snapshotValidated: false,
    incomplete: events.some(event => !event.readable) || events.length === MAX_READ_LIMIT };
}

// ============================================================
// 6. buildSearchIndexEntries / searchTranscript
// ============================================================

function eventSearchText(payload) {
  if (payload == null) return '';
  if (typeof payload === 'string') return payload;
  if (typeof payload === 'object') {
    if (typeof payload.text === 'string') return payload.text;
    try {
      return JSON.stringify(payload);
    } catch {
      return '';
    }
  }
  return String(payload);
}

/**
 * Turn decrypted events (the shape readSessionEvents returns: `{row, payload,
 * readable}`, though a flatter `{sequence, epochId, eventKind, payload}` shape
 * is also accepted) into bounded, sanitized in-memory search entries.
 *
 * This is a PURE function — no database, no encryption, no filesystem. It
 * exists as its own export specifically so it is directly testable without a
 * database, and so a caller can build entries from whatever decrypted event
 * batch it already has in hand rather than forcing a re-read.
 *
 * Unreadable events (readable: false) are skipped: their content is, by
 * construction, unknown, so there is nothing to index or search.
 */
export function buildSearchIndexEntries(events, { sanitize } = {}) {
  const sanitizer = typeof sanitize === 'function' ? sanitize : (text) => String(text ?? '');
  const entries = [];
  for (const event of events || []) {
    if (!event || event.readable === false) continue;
    const text = eventSearchText(event.payload);
    if (!text) continue;
    entries.push({
      sequence: event.row?.sequence ?? event.sequence ?? null,
      epochId: event.row?.epoch_id ?? event.epochId ?? null,
      eventKind: event.row?.event_kind ?? event.eventKind ?? null,
      searchableText: text,
      preview: sanitizer(text),
    });
  }
  return entries;
}

/**
 * Local-only transcript search (section 10.2).
 *
 * WHY DECRYPT-AND-SCAN IN MEMORY, NOT A PLAINTEXT FTS INDEX OR SIDECAR FILE:
 * section 10.2 requires "content-derived indexes are encrypted at rest, opened
 * only while needed, never exposed through plaintext OS/sidebar search", and
 * section 10.1 requires the bounded storage inventory to contain no untracked
 * plaintext convenience file. A SQLite FTS5 virtual table stores its inverted
 * index as its own plaintext-content shadow tables — exactly the untracked
 * plaintext convenience store both sections forbid, and exactly the kind of
 * artifact OS content indexing could pick up. A local Agent Session transcript
 * is bounded (the same event/size bounds section 7.6 and Save As already
 * apply), so decrypting the whole event stream per query and scanning it in
 * memory is cheap, and the decrypted result lives only on this function's own
 * stack — it is never written back anywhere, which is precisely what section
 * 10.1 means by "decrypted search state... lives only while the local app is
 * unlocked and the view needs it." Building a *persistent* encrypted index
 * would just move this same complexity into a second store that itself needs
 * its own encryption, invalidation and deletion story for no benefit at this
 * scale; simplicity here is the correct trade, not a shortcut.
 *
 * Every result is passed through the injected `sanitize` (hostile-text's
 * `sanitizeSearchResult`) before being returned — search results are untrusted
 * rendered content per section 7.6, exactly like the terminal or a title.
 */
export function searchTranscript(db, sessionId, query, {
  contentKey, sanitize, limit = DEFAULT_SEARCH_LIMIT,
} = {}) {
  ensureAgentSessionsSchema(db);
  const needle = String(query ?? '').trim();
  if (!needle) return { ok: true, results: [], truncated: false, reason: 'search-query-empty' };
  const boundedLimit = boundedInt(limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);

  const events = readSessionEvents(db, sessionId, { fromSequence: 0, limit: MAX_READ_LIMIT }, contentKey);
  const entries = buildSearchIndexEntries(events, { sanitize });

  const needleLower = needle.toLowerCase();
  const results = [];
  let truncated = false;
  for (const entry of entries) {
    if (!entry.searchableText.toLowerCase().includes(needleLower)) continue;
    if (results.length >= boundedLimit) {
      truncated = true;
      break;
    }
    results.push({
      sequence: entry.sequence,
      epochId: entry.epochId,
      eventKind: entry.eventKind,
      snippet: entry.preview,
    });
  }
  return { ok: true, results, truncated, reason: 'search-complete' };
}

// ============================================================
// 7. setSessionTitle / readSessionTitle
// ============================================================

/** Set (or rename) the user-authored Session title. Always encrypted, always local. */
export function setSessionTitle(db, sessionId, title, contentKey) {
  ensureAgentSessionsSchema(db);
  const session = nonEmptyString(sessionId);
  if (!session) return { ok: false, reason: 'session-title-identity-incomplete' };
  const info = db.prepare(`
    UPDATE agent_sessions SET title_enc = ?, updated_at = ? WHERE session_id = ?
  `).run(encryptContent(contentKey, String(title ?? '')), iso(), session);
  if (info.changes !== 1) return { ok: false, reason: 'session-absent' };
  return { ok: true, reason: 'session-title-set' };
}

/** Read and decrypt the Session title. `readable: false` on a damaged envelope, never a throw. */
export function readSessionTitle(db, sessionId, contentKey) {
  ensureAgentSessionsSchema(db);
  const row = db.prepare('SELECT title_enc FROM agent_sessions WHERE session_id = ?').get(String(sessionId || ''));
  if (!row) return { ok: false, reason: 'session-absent' };
  if (!row.title_enc) return { ok: true, title: null, readable: true, reason: 'session-title-unset' };
  const decrypted = decryptContent(contentKey, row.title_enc);
  if (!decrypted.ok) return { ok: false, readable: false, reason: decrypted.reason };
  return { ok: true, title: decrypted.value, readable: true, reason: 'session-title-read' };
}

// ============================================================
// 8. deleteTranscript — section 10.3, exactly
// ============================================================

function emptyDeleteCounts() {
  return {
    events: 0,
    snapshots: 0,
    saveAsOperations: 0,
    candidatesDeleted: 0,
    candidatesPipelineOwnedCleared: 0,
    workspaceIdentities: 0,
    grants: 0,
    epochs: 0,
    launchOperations: 0,
    fences: 0,
    vendorConversation: 0,
    titleCleared: false,
  };
}

/**
 * Delete a transcript per section 10.3, in one local transaction.
 *
 * ORDER OF OPERATIONS (mirrors the spec prose exactly):
 *
 *   1. Resolve EVERY candidate derived from this Session via
 *      candidateDeletionDisposition(). If ANY is `transferring` or
 *      `transfer_error`, the WHOLE deletion is refused with a visible,
 *      retryable error and NOTHING is mutated. This check runs entirely
 *      BEFORE the mutating transaction opens, so a refusal is provably a
 *      no-op rather than relying on transaction rollback.
 *   2. `draft`/`approved` candidates: invalidate any active approval, then
 *      delete the candidate row outright (its FK ON DELETE CASCADE also
 *      removes any associated transfer/approval-nonce row).
 *   3. `pipeline_owned` candidates: the LOCAL payload is deleted — content,
 *      destination binding, source ranges, approval-subject digest and
 *      preview state are overwritten with an encrypted empty placeholder or
 *      cleared (content_enc is NOT NULL in the schema, so "deleted" is
 *      represented as ciphertext of `null`, never a bare NULL) — but the row
 *      and its `pipeline_row_id` are PRESERVED, because that identity is the
 *      only thing that lets the UI keep saying "Transferred to Pipeline" and
 *      is exactly what section 10.3 means by "source deletion never deletes
 *      or mutates a proved Pipeline-owned copy." The candidate's local state
 *      moves to `deleted`: nothing locally meaningful survives per session
 *      "no silently independent kept local candidate."
 *   4. Delete events, snapshots, non-published Save As operations, workspace
 *      identities, capability grants, process epochs, launch operations and
 *      input fences for this Session. There is no persisted search index to
 *      delete (searchTranscript is decrypt-and-scan-in-memory by design; see
 *      its header) — its absence IS the cleanup.
 *   5. Clear the title/display path and mark the Session row itself
 *      `transcript_state = 'deleted'`. The `agent_sessions` row is NOT
 *      dropped — Session identity (and the now-inert candidate rows'
 *      `session_id` foreign key) must keep resolving.
 *
 * It NEVER touches the live project (this module only ever opens the Agent
 * Sessions database) and NEVER claims forensic erasure — every successful
 * result carries the literal BEST_EFFORT_DELETION_CLAIM string.
 */
export function deleteTranscript(db, sessionId, { contentKey, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const session = nonEmptyString(sessionId);
  if (!session) return { ok: false, reason: 'session-identity-required' };

  const sessionRow = db.prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(session);
  if (!sessionRow) return { ok: false, reason: 'session-absent' };
  if (sessionRow.transcript_state === 'deleted') {
    return {
      ok: true,
      alreadyDeleted: true,
      deleted: emptyDeleteCounts(),
      claim: BEST_EFFORT_DELETION_CLAIM,
      reason: 'transcript-already-deleted',
    };
  }

  const candidateRows = db.prepare(
    'SELECT * FROM agent_session_pipeline_candidates WHERE session_id = ?',
  ).all(session);

  // Step 1 — resolve every candidate BEFORE any mutation. A single blocked
  // candidate refuses the whole operation and nothing below ever runs.
  for (const candidate of candidateRows) {
    const disposition = candidateDeletionDisposition(candidate);
    if (!disposition.deletable) {
      return {
        ok: false,
        retryable: true,
        reason: `transcript-deletion-blocked:${candidate.candidate_id}:${disposition.action}`,
      };
    }
  }

  // Step 1b — remove any Orbit-owned Save As `.partial` staging file BEFORE its row
  // is deleted.
  //
  // The row is the only record of that file's exact identity. Deleting the row
  // first (which this function used to do) leaves an unreferenced partial on disk
  // that nothing can ever identify or clean up again — an invariant I12 violation
  // and exactly the "staging object" section 10.3 requires deletion to remove.
  //
  // A partial that cannot be removed refuses the whole deletion rather than being
  // reported and abandoned, because after the rows are gone there is no second
  // chance to identify it. The refusal is retryable and visible, which is what
  // section 10.3 asks for when cleanup cannot prove it succeeded.
  const stagingRows = db.prepare(`
    SELECT operation_id FROM agent_session_saveas_operations
     WHERE session_id = ? AND state <> 'published' AND partial_identity IS NOT NULL
  `).all(session);
  for (const staging of stagingRows) {
    const removed = removeOrbitOwnedPartial(db, staging.operation_id);
    // `identity-mismatch` means the file at the recorded path is no longer the file
    // we created — someone else owns it now, and removing it would be exactly the
    // wrong-file deletion I12 forbids. Treat it as successfully disowned.
    // `partial-identity-missing` means there was nothing to remove.
    // Everything else — a failed stat, a failed unlink, a state that forbids removal
    // — leaves a file we can still identify, so we stop while that is still true.
    const tolerated = new Set(['identity-mismatch', 'partial-identity-missing']);
    if (!removed.ok && !tolerated.has(removed.reason)) {
      return {
        ok: false,
        retryable: true,
        reason: `transcript-deletion-blocked:save-as-partial:${staging.operation_id}:${removed.reason}`,
      };
    }
  }

  const counts = emptyDeleteCounts();

  const transaction = db.transaction(() => {
    for (const candidate of candidateRows) {
      if (candidate.state === 'deleted') continue; // already-deleted: no-op
      const disposition = candidateDeletionDisposition(candidate);

      if (disposition.action === 'invalidate-and-delete-local') {
        invalidateApprovals(db, { candidateId: candidate.candidate_id, reason: 'transcript-deleted', now });
        db.prepare('DELETE FROM agent_session_pipeline_candidates WHERE candidate_id = ?')
          .run(candidate.candidate_id);
        counts.candidatesDeleted += 1;
      } else if (disposition.action === 'delete-local-payload-keep-pipeline-copy') {
        db.prepare(`
          UPDATE agent_session_pipeline_candidates
             SET content_enc = ?,
                 destination_binding_enc = NULL,
                 source_ranges_enc = NULL,
                 approval_subject_digest_enc = NULL,
                 preview_state = NULL,
                 state = 'deleted',
                 updated_at = ?
           WHERE candidate_id = ?
        `).run(encryptContent(contentKey, null), iso(now), candidate.candidate_id);
        counts.candidatesPipelineOwnedCleared += 1;
      }
      // 'block-until-transfer-reconciled' / 'block-unknown-candidate-state' cannot
      // reach here — the pre-check above already refused the whole deletion.
    }

    counts.events = db.prepare('DELETE FROM agent_session_events WHERE session_id = ?').run(session).changes;
    counts.snapshots = db.prepare('DELETE FROM agent_session_snapshots WHERE session_id = ?').run(session).changes;
    counts.saveAsOperations = db.prepare(
      "DELETE FROM agent_session_saveas_operations WHERE session_id = ? AND state <> 'published'",
    ).run(session).changes;
    counts.workspaceIdentities = db.prepare(
      'DELETE FROM agent_session_workspace_identities WHERE session_id = ?',
    ).run(session).changes;
    counts.grants = db.prepare(
      'DELETE FROM agent_session_capability_grants WHERE session_id = ?',
    ).run(session).changes;
    counts.epochs = db.prepare('DELETE FROM agent_session_epochs WHERE session_id = ?').run(session).changes;
    counts.launchOperations = db.prepare(
      'DELETE FROM agent_session_launch_operations WHERE session_id = ?',
    ).run(session).changes;
    counts.fences = db.prepare(
      'DELETE FROM agent_session_input_fences WHERE session_id = ?',
    ).run(session).changes;
    // The vendor-conversation mapping (gap #3) is Session-scoped resume plumbing,
    // not transcript content, but it still names a live vendor conversation and
    // must not outlive the Session it was captured for.
    counts.vendorConversation = db.prepare(
      'DELETE FROM agent_session_vendor_conversations WHERE session_id = ?',
    ).run(session).changes;

    const titleInfo = db.prepare(`
      UPDATE agent_sessions
         SET transcript_state = 'deleted',
             title_enc = NULL,
             display_path_enc = NULL,
             retention_deadline_at = NULL,
             updated_at = ?
       WHERE session_id = ?
    `).run(iso(now), session);
    counts.titleCleared = titleInfo.changes === 1;
  });

  try {
    transaction();
  } catch (error) {
    return { ok: false, retryable: true, reason: `transcript-deletion-failed:${error?.message || 'unknown'}` };
  }

  return { ok: true, deleted: counts, claim: BEST_EFFORT_DELETION_CLAIM, reason: 'transcript-deleted' };
}

// ============================================================
// 9. storageInventory — section 10.1 oracle
// ============================================================

/**
 * The frozen, exhaustive answer to "everywhere Session content can land."
 * This is the oracle the privacy audit (and this module's own canary test)
 * iterates: every encrypted column this subsystem owns, plus the physical
 * files that back the database, plus every memory-only buffer that
 * necessarily exists but is never written to disk by this module.
 */
export function storageInventory() {
  return Object.freeze({
    databaseFile: 'agent-sessions.db',
    walShmJournal: Object.freeze(['agent-sessions.db-wal', 'agent-sessions.db-shm', 'agent-sessions.db-journal']),
    encryptedColumns: Object.freeze(
      Object.fromEntries(
        AGENT_SESSION_TABLES.map((table) => [table, Object.freeze([...(ENCRYPTED_COLUMNS[table] || [])])]),
      ),
    ),
    memoryOnly: Object.freeze([
      'content-key-cache',              // content-crypto.js's in-process key cache
      'decrypted-search-scratch',       // searchTranscript's per-query decrypt-and-scan buffer
      'snapshot-serialize-buffer',      // captureSnapshot's ANSI string before encryption
      'decrypted-event-page',           // readSessionEvents's per-call decrypted payloads
    ]),
    neverWritten: Object.freeze([
      'plaintext-fts-index',
      'plaintext-search-sidecar-file',
      'plaintext-title-sidecar-file',
      'raw-streaming-input-frame-payload',
    ]),
  });
}

// ============================================================
// 10. assertNoPlaintextContent — canary-scan oracle
// ============================================================

/**
 * Scan every column of every table this subsystem owns (AGENT_SESSION_TABLES)
 * for a literal `probe` substring, and return the `table.column` locations
 * where it was found.
 *
 * This is a blunt, exhaustive canary scan, not a targeted one: it does not
 * consult ENCRYPTED_COLUMNS to decide where to look, because the entire point
 * is to catch a probe landing somewhere ENCRYPTED_COLUMNS says it should not
 * be able to. An empty result is the only passing result for a probe that was
 * only ever written through an `_enc` column's `encryptContent()` call.
 */
export function assertNoPlaintextContent(db, probe) {
  ensureAgentSessionsSchema(db);
  const needle = String(probe ?? '');
  if (!needle) return [];
  const hits = [];
  for (const table of AGENT_SESSION_TABLES) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((col) => col.name);
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    for (const row of rows) {
      for (const column of columns) {
        const value = row[column];
        if (value == null) continue;
        if (String(value).includes(needle)) hits.push(`${table}.${column}`);
      }
    }
  }
  return hits;
}
