// ============================================================
// Orbit — Agent Sessions PTY input broker (runtime half of I5 and I6)
// ============================================================
// The broker is the ONLY holder of a writable PTY handle for a Session epoch.
// Desktop windows, Apollo, terminal renderers, reconnecting clients, adapters and
// tools all route through it and none of them can write independently.
//
// THE FINAL AUTHORITY FENCE
//
// Spec section 7.3 requires that lease transfer, profile revocation, auth loss,
// process end, interaction-mode change, capture stop and every PTY call serialise
// through one fence, and that a frame which loses authority before its single call
// receives zero calls.
//
// The implementation is deliberately, aggressively synchronous: `#writeUnderFence`
// re-checks every authority input and performs the PTY call with NO `await`
// anywhere between the check and the call. On a single-threaded runtime that makes
// the check-then-write pair genuinely atomic — nothing can revoke authority in
// between, because nothing else can run. An `await` in this path would silently
// reintroduce the race the fence exists to remove, so any future edit that adds one
// is a correctness regression, not a style choice.
//
// AT MOST ONE ATTEMPT
//
// Every frame gets exactly one `ptyWrite` call, ever. A short, partial, throwing or
// otherwise ambiguous result does NOT get retried — not the whole frame, not a
// suffix. It blocks the epoch. Retrying a human keystroke is worse than losing it:
// a lost keystroke is visible to the person who typed it, a duplicated one is not.
//
// LANE SEPARATION
//
// Streaming frames (keys, paste, mouse, focus, cancel) never touch the database.
// Their sequence, deduplication and one-attempt state live in bounded memory only,
// which is what keeps typing latency inside the non-waivable budget AND leaves no
// durable record of a keystroke. Composer sends get a durable receipt because their
// content is already in the encrypted canonical stream.
//
// TERMINAL REPLIES use a broker-owned generation that is NOT the human input lease.
// They are never human approvals, they never borrow the lease, and they stop
// entirely in auth-blocked, private-input, input-blocked, ownership-uncertain and
// ended states.

import {
  FRAME_LANES,
  classifyFrameId,
  forgetEpochFrames,
  mintFrameId,
  settleFrameId,
} from './frame-id.js';
import {
  blockInputEpoch,
  claimComposerWrite,
  commitCaptureStop,
  commitComposerAccepted,
  fenceAdmitsInput,
  readInputEpochFence,
  settleComposerReceipt,
} from './input-fence.js';
import {
  createReplyRateLimiter,
  replyAuthorityPermitted,
  validateTerminalReply,
} from './terminal-profile.js';

export const WRITE_OUTCOMES = Object.freeze({
  WRITTEN: 'written',
  DUPLICATE: 'duplicate',
  REVOKED: 'revoked_before_write',
  REJECTED: 'rejected',
  BLOCKED: 'blocked',
  PARTIAL_OR_UNKNOWN: 'partial_or_unknown',
});

export const INPUT_MODES = Object.freeze({
  COMPOSER_READY: 'composer_ready',
  RAW: 'raw',
  PRIVATE_INPUT: 'private_input',
  AUTH_BLOCKED: 'auth_blocked',
  INPUT_BLOCKED: 'input_blocked',
  ENDED: 'ended',
});

const WRITABLE_MODES = new Set([INPUT_MODES.COMPOSER_READY, INPUT_MODES.RAW, INPUT_MODES.PRIVATE_INPUT]);

/**
 * @param {object} options
 * @param {object} options.db            agent-sessions database handle
 * @param {function} options.ptyWrite    the ONE function that touches the PTY.
 *                                       Must be synchronous and must throw or
 *                                       return `{ok:false}` rather than retry.
 * @param {function} [options.onEpochBlocked] notified when the epoch is fenced.
 */
export function createInputBroker({
  db,
  sessionId,
  epochId,
  supervisorInstanceId,
  ptyWrite,
  onEpochBlocked = null,
  allowCursorPositionReport = false,
  now = () => Date.now(),
} = {}) {
  if (typeof ptyWrite !== 'function') throw new Error('input-broker-requires-pty-write');

  // ── Bounded in-memory authority state. None of this is ever persisted. ──
  let inputMode = INPUT_MODES.RAW;
  let authorityGeneration = 1;
  let replyGeneration = 1;
  let captureGeneration = 0;
  let interactionGeneration = 0;
  let leaseId = null;
  let processState = 'running';
  let epochBlocked = false;
  let blockedReason = null;
  let streamingSequence = 0;
  let composerSequence = 0;
  let highWaterMark = -1;
  let writeInProgress = false;

  const replyLimiter = createReplyRateLimiter();
  const counters = { streamingWrites: 0, composerWrites: 0, replyWrites: 0, refusals: 0 };

  function fenceState() {
    const fence = readInputEpochFence(db, epochId);
    return fence?.state || 'open';
  }

  function blockEpoch(reason) {
    if (epochBlocked) return;
    epochBlocked = true;
    blockedReason = reason;
    inputMode = INPUT_MODES.INPUT_BLOCKED;
    blockInputEpoch(db, { epochId, reason });
    if (typeof onEpochBlocked === 'function') {
      try { onEpochBlocked(reason); } catch { /* notification is advisory; never let it mask the block */ }
    }
  }

  /**
   * Re-check every authority input and, if still authorised, perform the single
   * PTY call. Synchronous end to end — see the fence note at the top of the file.
   */
  function writeUnderFence(payload, { kind }) {
    if (epochBlocked) return { outcome: WRITE_OUTCOMES.BLOCKED, reason: blockedReason || 'epoch-blocked' };
    if (!WRITABLE_MODES.has(inputMode)) {
      return { outcome: WRITE_OUTCOMES.REVOKED, reason: `input-mode-${inputMode}` };
    }
    if (processState !== 'running') {
      return { outcome: WRITE_OUTCOMES.REVOKED, reason: `process-state-${processState}` };
    }
    const admission = fenceAdmitsInput(readInputEpochFence(db, epochId), { supervisorInstanceId });
    if (admission.admission !== 'admit') {
      return { outcome: WRITE_OUTCOMES.BLOCKED, reason: admission.reason };
    }
    // Reply and human frames must never interleave inside one broker frame. A
    // re-entrant call can only come from a listener invoked mid-write, which is
    // exactly the interleaving the spec forbids.
    if (writeInProgress) return { outcome: WRITE_OUTCOMES.REJECTED, reason: 'write-reentrancy-refused' };

    writeInProgress = true;
    try {
      const result = ptyWrite(payload);
      if (result === false || (result && typeof result === 'object' && result.ok === false)) {
        // A refused write is not ambiguous — nothing was delivered. Still no retry.
        blockEpoch(`pty-write-refused:${kind}`);
        return { outcome: WRITE_OUTCOMES.BLOCKED, reason: 'pty-write-refused' };
      }
      if (result && typeof result === 'object' && result.partial === true) {
        blockEpoch(`pty-write-partial:${kind}`);
        return { outcome: WRITE_OUTCOMES.PARTIAL_OR_UNKNOWN, reason: 'pty-write-partial' };
      }
      return { outcome: WRITE_OUTCOMES.WRITTEN, reason: 'pty-write-complete' };
    } catch (error) {
      // Threw after possibly delivering some or all bytes. This is the ambiguous
      // case the spec names: block the epoch, never guess, never retry a suffix.
      blockEpoch(`pty-write-ambiguous:${kind}:${error?.code || 'unknown'}`);
      return { outcome: WRITE_OUTCOMES.PARTIAL_OR_UNKNOWN, reason: 'pty-write-threw' };
    } finally {
      writeInProgress = false;
    }
  }

  return {
    /**
     * Which channel this broker governs, so a caller can discriminate without
     * duck-typing on which lane functions happen to exist. Its counterpart is
     * `message-broker.js`, which reports 'structured'.
     */
    channel: 'pty',

    // ── Frame minting. Callers never supply an id. ────────────
    mintStreamingFrame() {
      return mintFrameId({
        sessionId, epochId, lane: FRAME_LANES.STREAMING, authorityGeneration, sequence: streamingSequence++,
      });
    },
    mintComposerFrame() {
      return mintFrameId({
        sessionId, epochId, lane: FRAME_LANES.COMPOSER, authorityGeneration, sequence: composerSequence++,
      });
    },

    /**
     * Streaming lane: raw keys, paste, mouse/focus, cancellation.
     * Memory-only. One PTY attempt. No durable trace of any kind.
     */
    submitStreamingFrame({ frameId, payload, kind = 'key' } = {}) {
      const classified = classifyFrameId(frameId, {
        sessionId, epochId, lane: FRAME_LANES.STREAMING, authorityGeneration,
      });
      if (classified.disposition === 'reject') {
        counters.refusals += 1;
        return { outcome: WRITE_OUTCOMES.REJECTED, reason: classified.reason };
      }
      if (classified.disposition === 'duplicate') {
        // Content-free duplicate result. The incoming payload is not compared,
        // hashed, stored or derived from — it is simply never looked at.
        return { outcome: WRITE_OUTCOMES.DUPLICATE, reason: classified.reason };
      }
      // Ordered-sequence high-water mark: a frame older than one already handled
      // is a stale replay from a reconnecting client and gets zero PTY calls.
      if (classified.sequence <= highWaterMark) {
        settleFrameId(frameId, WRITE_OUTCOMES.DUPLICATE);
        return { outcome: WRITE_OUTCOMES.DUPLICATE, reason: 'frame-sequence-below-high-water-mark' };
      }

      const result = writeUnderFence(payload, { kind });
      highWaterMark = classified.sequence;
      settleFrameId(frameId, result.outcome);
      if (result.outcome === WRITE_OUTCOMES.WRITTEN) counters.streamingWrites += 1;
      return result;
    },

    /**
     * Composer lane: durable accepted -> write_claimed -> terminal.
     * `commitAccepted` runs BEFORE the caller acknowledges the user.
     */
    submitComposerFrame({ frameId, payload } = {}) {
      if (inputMode !== INPUT_MODES.COMPOSER_READY) {
        return { outcome: WRITE_OUTCOMES.REJECTED, reason: `composer-unavailable-in-${inputMode}` };
      }
      const classified = classifyFrameId(frameId, {
        sessionId, epochId, lane: FRAME_LANES.COMPOSER, authorityGeneration,
      });
      if (classified.disposition === 'reject') {
        counters.refusals += 1;
        return { outcome: WRITE_OUTCOMES.REJECTED, reason: classified.reason };
      }
      if (classified.disposition === 'duplicate') {
        return { outcome: WRITE_OUTCOMES.DUPLICATE, reason: classified.reason };
      }

      const accepted = commitComposerAccepted(db, {
        frameId,
        sessionId,
        epochId,
        internalSequence: classified.sequence,
        leaseId: leaseId || '',
        authorityGeneration,
        interactionGeneration,
        captureGeneration,
      });
      if (!accepted.ok) return { outcome: WRITE_OUTCOMES.REJECTED, reason: accepted.reason };
      if (accepted.replayed) return { outcome: WRITE_OUTCOMES.DUPLICATE, reason: accepted.reason };

      const claimed = claimComposerWrite(db, { frameId });
      if (!claimed.ok) {
        settleFrameId(frameId, WRITE_OUTCOMES.REVOKED);
        return { outcome: WRITE_OUTCOMES.REVOKED, reason: claimed.reason };
      }

      const result = writeUnderFence(payload, { kind: 'composer' });
      const terminal = result.outcome === WRITE_OUTCOMES.WRITTEN
        ? 'written'
        : (result.outcome === WRITE_OUTCOMES.PARTIAL_OR_UNKNOWN ? 'partial_or_unknown' : 'revoked_before_write');
      settleComposerReceipt(db, { frameId, state: terminal });
      settleFrameId(frameId, result.outcome);
      if (result.outcome === WRITE_OUTCOMES.WRITTEN) counters.composerWrites += 1;
      return result;
    },

    /**
     * Terminal-protocol reply. Broker-owned generation, never the human lease.
     */
    submitTerminalReply({ pairId, bytes } = {}) {
      const permitted = replyAuthorityPermitted({
        processState,
        inputMode,
        fenceState: fenceState(),
      });
      if (!permitted.permitted) return { outcome: WRITE_OUTCOMES.REJECTED, reason: permitted.reason };

      const admitted = replyLimiter.admit(now());
      if (!admitted.allowed) return { outcome: WRITE_OUTCOMES.REJECTED, reason: admitted.reason };

      const validated = validateTerminalReply(pairId, bytes, { allowCursorPositionReport });
      if (!validated.ok) return { outcome: WRITE_OUTCOMES.REJECTED, reason: validated.reason };

      const frameId = mintFrameId({
        sessionId, epochId, lane: FRAME_LANES.TERMINAL_REPLY, authorityGeneration: replyGeneration, sequence: 0,
      });
      const result = writeUnderFence(bytes, { kind: `reply:${pairId}` });
      settleFrameId(frameId, result.outcome);
      if (result.outcome === WRITE_OUTCOMES.WRITTEN) counters.replyWrites += 1;
      return result;
    },

    // ── Authority transitions, all through the same fence ─────

    /** Transfer the human input lease. Increments the authority generation. */
    transferLease(nextLeaseId) {
      leaseId = String(nextLeaseId || '');
      authorityGeneration += 1;
      streamingSequence = 0;
      highWaterMark = -1;
      // Frames minted under the previous generation can no longer classify as
      // accept, so an old window's in-flight frame gets zero PTY calls.
      return { ok: true, authorityGeneration, leaseId };
    },

    /**
     * Stop capture irreversibly for the rest of the epoch (invariant I9).
     * The caller must already have closed in-memory transcript/search/snapshot
     * admission. Acknowledgement to the user happens only after this returns ok.
     */
    stopCapture(reason) {
      const committed = commitCaptureStop(db, { epochId, reason });
      if (!committed.ok) return committed;
      captureGeneration = committed.captureGeneration;
      if (reason === 'private_input_signal') inputMode = INPUT_MODES.PRIVATE_INPUT;
      // Composer is unavailable once capture has stopped.
      if (inputMode === INPUT_MODES.COMPOSER_READY) inputMode = INPUT_MODES.RAW;
      return committed;
    },

    setInputMode(mode) {
      if (!Object.values(INPUT_MODES).includes(mode)) return { ok: false, reason: 'input-mode-unknown' };
      if (epochBlocked && mode !== INPUT_MODES.INPUT_BLOCKED) {
        return { ok: false, reason: 'epoch-blocked-mode-fixed' };
      }
      // An interaction-mode change revokes composer frames accepted under the old
      // certified generation before their final write (section 7.4).
      if (mode !== inputMode) interactionGeneration += 1;
      inputMode = mode;
      return { ok: true, inputMode };
    },

    setProcessState(state) {
      processState = String(state || '');
      if (processState !== 'running') replyLimiter.withdraw(`process-state-${processState}`);
      return { ok: true, processState };
    },

    /** Revoke input immediately. Never claims to undo side effects. */
    revokeInput(reason) {
      blockEpoch(reason || 'input-revoked');
      forgetEpochFrames(epochId);
      return { ok: true, reason: blockedReason };
    },

    get state() {
      return Object.freeze({
        inputMode,
        authorityGeneration,
        replyGeneration,
        captureGeneration,
        interactionGeneration,
        leaseId,
        processState,
        epochBlocked,
        blockedReason,
        highWaterMark,
        counters: { ...counters },
        replyLimiter: replyLimiter.state,
      });
    },
  };
}
