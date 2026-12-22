// ============================================================
// Orbit — Agent Sessions input epoch fence (durable half of invariant I6)
// ============================================================
// This module closes audit finding B1: "the durable input model cannot yet prove
// no replay or at-most-one PTY write after a crash."
//
// THE SHAPE OF THE PROBLEM
//
// A broker can die after accepting a frame, immediately before the PTY call,
// during a short write, or after the write but before recording the outcome. A
// replacement writer that cannot tell "never attempted" from "possibly delivered"
// has only two options, and both are wrong: retrying risks duplicating a human
// action, and assuming safety violates the hard invariant.
//
// THE RESOLUTION — TWO LANES, ONE FENCE
//
// The spec's answer (sections 7.1/7.3 and the final red-team remediation) is that
// the two kinds of input have genuinely different requirements, so they get
// genuinely different machinery:
//
//   STREAMING LANE — raw keys, paste, mouse/focus, cancellation, terminal replies.
//     Per-frame durability here would put a synchronous SQLite write between a
//     keystroke and the PTY, which the non-waivable latency budget forbids. So
//     these frames are sequenced and deduplicated ENTIRELY IN MEMORY, and their
//     no-replay guarantee comes from the fence below rather than from a receipt:
//     if the Supervisor that owned them is gone, the epoch is permanently closed
//     to input and no replacement writer may continue its stream. Conservative,
//     cheap, and it leaves no durable trace of a keystroke anywhere — which is
//     also what satisfies I9's "raw input never persists from the input path."
//
//   COMPOSER LANE — one durable receipt per user Send. Affordable because a
//     composer message is already admitted to the encrypted canonical event
//     stream, so its content is durable regardless; the receipt only records
//     delivery state.
//
// THE FENCE ITSELF is the single durable object binding a Supervisor instance to
// an epoch's input authority. It is what makes "no replacement writer may
// reconstruct, retry, or continue" enforceable across a crash: a fence row whose
// supervisor_instance_id is not the live Supervisor can never admit input again,
// and no code path exists to reopen it.
//
// WHAT IS DELIBERATELY ABSENT: there is no table, column, counter or log line
// anywhere recording a streaming frame's id, class, count, sequence, outcome,
// payload, length, digest or timing. Section 12.8 requires that absence, and the
// acceptance fixture asserts that persisted-row counts do not vary with keystroke
// count. Adding "just a counter" here would fail that test and leak a typing
// side channel.

import { randomUUID } from 'node:crypto';
import { ensureAgentSessionsSchema, CAPTURE_STOP_REASONS } from './schema.js';

export const FENCE_ADMISSION = Object.freeze({
  ADMIT: 'admit',
  BLOCKED: 'blocked',
});

function iso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

// ── Epoch fence ──────────────────────────────────────────────

/**
 * Open the durable input fence for a process epoch.
 *
 * Must be committed before input is enabled. The LaunchOperation's `input_enabled`
 * transition depends on this row existing.
 */
export function openInputEpochFence(db, {
  epochId,
  sessionId,
  supervisorInstanceId,
  processOwnershipGeneration = 0,
  ptyOwnershipGeneration = 0,
  inputAuthorityGeneration = 0,
  captureGeneration = 0,
  now = new Date(),
} = {}) {
  ensureAgentSessionsSchema(db);
  const id = String(epochId || '').trim();
  const supervisor = String(supervisorInstanceId || '').trim();
  if (!id || !supervisor || !String(sessionId || '').trim()) {
    return { ok: false, reason: 'input-fence-identity-incomplete' };
  }
  const existing = readInputEpochFence(db, id);
  if (existing) {
    // Re-opening an epoch's fence is never legitimate: a new epoch gets a new id.
    return { ok: false, reason: 'input-fence-already-exists', fence: existing };
  }
  db.prepare(`
    INSERT INTO agent_session_input_fences (
      epoch_id, session_id, supervisor_instance_id, process_ownership_generation,
      pty_ownership_generation, input_authority_generation, capture_generation,
      state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
  `).run(
    id,
    String(sessionId),
    supervisor,
    Number(processOwnershipGeneration) || 0,
    Number(ptyOwnershipGeneration) || 0,
    Number(inputAuthorityGeneration) || 0,
    Number(captureGeneration) || 0,
    iso(now),
    iso(now),
  );
  return { ok: true, fence: readInputEpochFence(db, id) };
}

export function readInputEpochFence(db, epochId) {
  ensureAgentSessionsSchema(db);
  return db.prepare('SELECT * FROM agent_session_input_fences WHERE epoch_id = ?')
    .get(String(epochId || '')) || null;
}

/**
 * Does this fence admit input from this caller right now?
 *
 * The Supervisor check is the crash-safety guarantee, not a nicety: a fence row
 * written by a dead Supervisor instance can never admit input again, which is
 * exactly what stops a replacement writer from continuing an interrupted stream.
 */
export function fenceAdmitsInput(fence, { supervisorInstanceId, inputAuthorityGeneration = null } = {}) {
  if (!fence) return { admission: FENCE_ADMISSION.BLOCKED, reason: 'input-fence-absent' };
  if (fence.state !== 'open' && fence.state !== 'capture_stopped') {
    return { admission: FENCE_ADMISSION.BLOCKED, reason: `input-fence-${fence.state}` };
  }
  if (String(fence.supervisor_instance_id) !== String(supervisorInstanceId || '')) {
    return { admission: FENCE_ADMISSION.BLOCKED, reason: 'input-fence-supervisor-mismatch' };
  }
  if (inputAuthorityGeneration != null
    && Number(fence.input_authority_generation) !== Number(inputAuthorityGeneration)) {
    return { admission: FENCE_ADMISSION.BLOCKED, reason: 'input-fence-authority-generation-stale' };
  }
  return { admission: FENCE_ADMISSION.ADMIT, reason: 'input-fence-open' };
}

/**
 * Commit the single, irreversible capture-stop marker for an epoch (invariant I9).
 *
 * The caller MUST already have closed canonical-event, transcript, search and
 * snapshot admission in memory before calling this, and must not acknowledge the
 * user's action or accept another frame until this returns. Ordering is the whole
 * control: a marker committed after an acknowledgement would let a frame straddle
 * the boundary.
 *
 * Idempotent by construction — a second call returns the same generation and adds
 * no row, and the storage-layer triggers refuse a differing or cleared value.
 */
export function commitCaptureStop(db, { epochId, reason, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const id = String(epochId || '');
  const stopReason = String(reason || '');
  if (!CAPTURE_STOP_REASONS.includes(stopReason)) {
    return { ok: false, reason: 'capture-stop-reason-unknown' };
  }
  const fence = readInputEpochFence(db, id);
  if (!fence) return { ok: false, reason: 'input-fence-absent' };
  if (fence.capture_stopped_generation != null) {
    // Already stopped. Same generation, no new row, no error — repeating the
    // action is a no-op the user may safely trigger twice.
    return {
      ok: true,
      alreadyStopped: true,
      captureGeneration: Number(fence.capture_stopped_generation),
      reason: 'capture-already-stopped',
    };
  }
  const nextGeneration = Number(fence.capture_generation) + 1;
  const info = db.prepare(`
    UPDATE agent_session_input_fences
       SET state = 'capture_stopped',
           capture_generation = ?,
           capture_stopped_generation = ?,
           capture_stopped_reason = ?,
           capture_stopped_at = ?,
           updated_at = ?
     WHERE epoch_id = ?
       AND capture_stopped_generation IS NULL
       AND state IN ('open', 'capture_stopped')
  `).run(nextGeneration, nextGeneration, stopReason, iso(now), iso(now), id);
  if (info.changes !== 1) {
    return { ok: false, reason: 'capture-stop-race', fence: readInputEpochFence(db, id) };
  }
  return { ok: true, alreadyStopped: false, captureGeneration: nextGeneration, reason: 'capture-stopped' };
}

/**
 * Permanently block input for an epoch. Used after a short/partial/unknown PTY
 * write, on Supervisor loss, and on ownership uncertainty. There is no unblock.
 */
export function blockInputEpoch(db, { epochId, reason, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const info = db.prepare(`
    UPDATE agent_session_input_fences
       SET state = 'input_blocked', blocked_reason = ?, updated_at = ?
     WHERE epoch_id = ? AND state IN ('open', 'capture_stopped')
  `).run(String(reason || 'input-blocked'), iso(now), String(epochId || ''));
  return { ok: info.changes === 1, reason: info.changes === 1 ? 'input-blocked' : 'input-fence-not-blockable' };
}

export function endInputEpoch(db, { epochId, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const info = db.prepare(`
    UPDATE agent_session_input_fences
       SET state = 'ended', updated_at = ?
     WHERE epoch_id = ? AND state <> 'ended'
  `).run(iso(now), String(epochId || ''));
  return { ok: info.changes === 1, reason: info.changes === 1 ? 'input-fence-ended' : 'input-fence-already-ended' };
}

/**
 * Startup reconciliation for fences.
 *
 * Every fence still `open`/`capture_stopped` that belongs to a Supervisor instance
 * other than the live one is permanently blocked. This runs BEFORE any writer,
 * lease or terminal-reply authority starts, which is what makes the no-replay
 * promise survive a crash rather than depend on the crashed process's cooperation.
 */
export function reconcileInputFences(db, { liveSupervisorInstanceId = null, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const live = liveSupervisorInstanceId == null ? null : String(liveSupervisorInstanceId);
  const open = db.prepare(`
    SELECT * FROM agent_session_input_fences WHERE state IN ('open', 'capture_stopped')
  `).all();
  const blocked = [];
  for (const fence of open) {
    if (live != null && String(fence.supervisor_instance_id) === live) continue;
    const result = blockInputEpoch(db, {
      epochId: fence.epoch_id,
      reason: 'supervisor-lost-epoch-non-reattachable',
      now,
    });
    if (result.ok) blocked.push(fence.epoch_id);
  }
  return { ok: true, blocked, inspected: open.length };
}

// ── Composer receipts (the one durable per-frame lane) ───────

/**
 * Durably record that a composer Send was accepted, BEFORE acknowledging the user.
 * A crash after this point is resolvable; a crash before it means the frame never
 * existed, which is also resolvable. There is no window in between.
 */
export function commitComposerAccepted(db, {
  frameId,
  sessionId,
  epochId,
  internalSequence,
  leaseId,
  authorityGeneration,
  interactionGeneration = 0,
  captureGeneration = 0,
  idempotencyMaterialEnc = null,
  now = new Date(),
} = {}) {
  ensureAgentSessionsSchema(db);
  const id = String(frameId || '');
  if (!id) return { ok: false, reason: 'composer-frame-id-required' };
  try {
    db.prepare(`
      INSERT INTO agent_session_composer_receipts (
        frame_id, session_id, epoch_id, internal_sequence, lease_id,
        authority_generation, interaction_generation, capture_generation,
        state, idempotency_material_enc, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?)
    `).run(
      id,
      String(sessionId || ''),
      String(epochId || ''),
      Number(internalSequence),
      String(leaseId || ''),
      Number(authorityGeneration) || 0,
      Number(interactionGeneration) || 0,
      Number(captureGeneration) || 0,
      idempotencyMaterialEnc,
      iso(now),
    );
  } catch (error) {
    // A duplicate frame id or a duplicate (epoch, sequence) is a replay, not a new
    // frame. Return the recorded receipt; the caller performs zero PTY calls.
    const existing = readComposerReceipt(db, id);
    if (existing) return { ok: true, replayed: true, receipt: existing, reason: 'composer-receipt-replayed' };
    return { ok: false, reason: `composer-accept-failed:${error?.code || 'unknown'}` };
  }
  return { ok: true, replayed: false, receipt: readComposerReceipt(db, id), reason: 'composer-accepted' };
}

export function readComposerReceipt(db, frameId) {
  ensureAgentSessionsSchema(db);
  return db.prepare('SELECT * FROM agent_session_composer_receipts WHERE frame_id = ?')
    .get(String(frameId || '')) || null;
}

/**
 * Compare-and-set `accepted -> write_claimed`. This must be the LAST durable act
 * before the single PTY call. Returns false when another writer already claimed it
 * or the receipt was revoked, and the caller must then make no PTY call at all.
 */
export function claimComposerWrite(db, { frameId, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const info = db.prepare(`
    UPDATE agent_session_composer_receipts
       SET state = 'write_claimed'
     WHERE frame_id = ? AND state = 'accepted'
  `).run(String(frameId || ''));
  if (info.changes !== 1) {
    return { ok: false, reason: 'composer-claim-lost', receipt: readComposerReceipt(db, frameId) };
  }
  void now;
  return { ok: true, reason: 'composer-write-claimed' };
}

/**
 * Settle a claimed receipt. `written`, `revoked_before_write` and
 * `partial_or_unknown` are all terminal; none of them is ever retried.
 */
export function settleComposerReceipt(db, { frameId, state, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const terminal = String(state || '');
  if (!['written', 'revoked_before_write', 'partial_or_unknown'].includes(terminal)) {
    return { ok: false, reason: 'composer-terminal-state-invalid' };
  }
  const info = db.prepare(`
    UPDATE agent_session_composer_receipts
       SET state = ?, settled_at = ?
     WHERE frame_id = ? AND state IN ('accepted', 'write_claimed')
  `).run(terminal, iso(now), String(frameId || ''));
  return {
    ok: info.changes === 1,
    reason: info.changes === 1 ? `composer-${terminal}` : 'composer-already-settled',
    receipt: readComposerReceipt(db, frameId),
  };
}

/**
 * Startup reconciliation for composer receipts.
 *
 * Every unresolved `accepted`/`write_claimed` receipt becomes `partial_or_unknown`.
 * It is NEVER retried: an ambiguous human action is reported to the user, not
 * guessed at. An epoch holding such a receipt is also input-blocked, because the
 * spec requires that state to present "End Exact Process" rather than continue.
 */
export function reconcileComposerReceipts(db, { now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const unresolved = db.prepare(`
    SELECT frame_id, epoch_id FROM agent_session_composer_receipts
     WHERE state IN ('accepted', 'write_claimed')
  `).all();
  const converted = [];
  const blockedEpochs = new Set();
  for (const row of unresolved) {
    const settled = settleComposerReceipt(db, { frameId: row.frame_id, state: 'partial_or_unknown', now });
    if (settled.ok) {
      converted.push(row.frame_id);
      if (!blockedEpochs.has(row.epoch_id)) {
        blockInputEpoch(db, {
          epochId: row.epoch_id,
          reason: 'composer-delivery-partial-or-unknown',
          now,
        });
        blockedEpochs.add(row.epoch_id);
      }
    }
  }
  return { ok: true, converted, blockedEpochs: [...blockedEpochs] };
}

/** A fresh Supervisor instance identifier. One per Supervisor process lifetime. */
export function mintSupervisorInstanceId() {
  return `sup:${randomUUID()}`;
}
