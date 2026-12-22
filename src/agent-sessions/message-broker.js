// ============================================================
// Orbit — Agent Sessions message broker (I5 and I6, re-expressed for a message channel)
// ============================================================
// The structured-mode counterpart of `input-broker.js`. It is the ONLY holder of a
// writable handle on the agent's stdin for a Session epoch, and every message that
// reaches the agent — a user turn, a permission answer — passes through here.
//
// Audit-017 §4 left this as the open design question and guessed the message form
// would be SIMPLER than the byte form, because "a JSON message is already a frame".
// Half of that turned out to be right and half of it was the wrong thing to worry
// about. Both halves are recorded here, because the second one is a new hazard that
// does not exist on the byte path at all.
//
// ── WHAT IS GENUINELY SIMPLER ───────────────────────────────────────────────
//
// There is no streaming lane. Structured mode has no keystrokes, so the whole
// memory-only sequencing apparatus that exists to keep typing inside the latency
// budget — and to leave no durable trace of a keypress — has nothing to govern. Every
// message a human sends is a discrete, deliberate Send, which is exactly what the
// composer lane already models. So every message here gets the STRONGER guarantee:
// one durable receipt, `accepted -> write_claimed -> terminal`, reusing the same
// tested machinery in `input-fence.js` rather than a second parallel answer to the
// same question. Invariant I9 is satisfied structurally rather than carefully: there
// is no raw-input path that could persist a keystroke, because there are no keystrokes.
//
// ── WHAT IS HARDER, AND IS THE REASON THIS MODULE EXISTS ────────────────────
//
// On the byte path, "the renderer sends bytes only" is a rule about IDENTITY: the
// renderer must not mint a frame id. The bytes themselves are harmless to accept,
// because a keystroke cannot be an instruction to Orbit — the worst an untrusted
// renderer can do is type something.
//
// On a message channel that is no longer true. The channel carries BOTH user content
// and control messages, in one JSON stream, distinguished only by a `type` field. If
// this module accepted a caller-supplied envelope and forwarded it, an untrusted
// renderer could send:
//
//     {"type":"control_response","response":{"subtype":"success",
//      "request_id":"<the ask on screen>","response":{"behavior":"allow", ... }}}
//
// and self-approve a permission ask the user never saw — bypassing
// `permission-broker.js` entirely, because the approval would never have gone
// through it. The register's careful "the approved input comes from Orbit's record,
// never from the client" would be intact and irrelevant, routed around rather than
// broken.
//
// So the rule for this channel is stricter than its byte-path ancestor:
//
//   **The caller supplies content, never structure. Every protocol envelope on this
//   channel is constructed HERE.**
//
// `sendUserMessage` takes a string and builds the `user` envelope around it. A
// permission answer takes a request id and one of two enum values, and its envelope
// is built by the register from ITS record of the ask. There is deliberately no
// function on this object that writes a caller-provided object, and adding one would
// be a security regression rather than a convenience.
//
// ── PIPE WRITES ARE NOT PTY WRITES ──────────────────────────────────────────
//
// `input-broker.js` treats a `false` return from its write function as a refusal and
// permanently blocks the epoch. That convention is correct for its injected PTY
// writer and WRONG for a pipe: `stream.write()` returns false for BACKPRESSURE — the
// data was accepted and will be flushed, the caller is merely being asked to slow
// down. Reusing the byte broker's convention verbatim would fence a Session dead the
// first time an agent produced output faster than the pipe drained.
//
// The mapping this module uses instead:
//
//   not writable / destroyed  -> refused, nothing delivered, unambiguous, no block
//   write() returns anything  -> accepted into an ordered stream; delivery follows
//   write() throws            -> AMBIGUOUS; block the epoch, never retry
//   later 'error' on stdin    -> ambiguous for anything in flight; block the epoch
//
// One more consequence of NDJSON framing: a message is written in exactly one
// `write()` call including its newline. A partial or interleaved write would not lose
// a keystroke, it would corrupt the protocol for the rest of the Session.
//
// ── AT MOST ONE ATTEMPT, AND THE HONEST FAILURE ─────────────────────────────
//
// Unchanged from the byte path, and it matters more here. A duplicated keystroke is
// invisible; a duplicated permission answer authorises a destructive tool call twice.
// An ambiguous write blocks the epoch and reports itself. Nothing is ever re-sent.

import { randomUUID } from 'node:crypto';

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
import { ANSWER_OUTCOMES, DECISIONS, createPermissionRegister } from './permission-broker.js';

export const MESSAGE_OUTCOMES = Object.freeze({
  SENT: 'sent',
  DUPLICATE: 'duplicate',
  REVOKED: 'revoked_before_write',
  REJECTED: 'rejected',
  BLOCKED: 'blocked',
  PARTIAL_OR_UNKNOWN: 'partial_or_unknown',
});

export const MESSAGE_MODES = Object.freeze({
  READY: 'ready',
  AUTH_BLOCKED: 'auth_blocked',
  INPUT_BLOCKED: 'input_blocked',
  ENDED: 'ended',
});

/**
 * Bound on one user message.
 *
 * Not a security boundary — a large message is a product problem, not an attack — but
 * an unbounded one turns a paste accident into an unrecoverable protocol stall, and
 * the agent's own limits are far below this anyway.
 */
export const MAX_USER_MESSAGE_BYTES = 1024 * 1024;

/**
 * @param {object}   options
 * @param {function} options.writeLine  the ONE function that touches the agent's
 *                                      stdin. Receives a complete NDJSON line
 *                                      (newline included) and must not retry.
 */
export function createMessageBroker({
  db,
  sessionId,
  epochId,
  supervisorInstanceId,
  writeLine,
  onEpochBlocked = null,
  now = () => Date.now(),
} = {}) {
  if (typeof writeLine !== 'function') throw new Error('message-broker-requires-write-line');

  const permissions = createPermissionRegister({ now });

  let mode = MESSAGE_MODES.READY;
  let authorityGeneration = 1;
  let captureGeneration = 0;
  let interactionGeneration = 0;
  let leaseId = null;
  let processState = 'running';
  let epochBlocked = false;
  let blockedReason = null;
  let messageSequence = 0;
  let writeInProgress = false;
  // The one interrupt Orbit may have in flight. Its id is minted HERE, by trusted code,
  // exactly like a frame id — the renderer never supplies one and could not use one.
  let outstandingInterrupt = null;

  const counters = { userMessages: 0, permissionAnswers: 0, refusals: 0, interrupts: 0 };



  function blockEpoch(reason) {
    if (epochBlocked) return;
    epochBlocked = true;
    blockedReason = reason;
    mode = MESSAGE_MODES.INPUT_BLOCKED;
    blockInputEpoch(db, { epochId, reason });
    // A blocked epoch can never deliver another answer, so no ask may stay
    // answerable. The register refuses rather than silently dropping, which is what
    // lets the UI say why a card stopped responding. Blocking also clears every standing
    // grant, and that is announced for the same reason a new one is: a surface still
    // showing "Write is allowed for this chat" after the epoch closed would be lying.
    permissions.block(reason);
    if (typeof onEpochBlocked === 'function') {
      try { onEpochBlocked(reason); } catch { /* advisory; never masks the block */ }
    }
  }

  /**
   * Re-check every authority input and, if still authorised, perform the single
   * write. Synchronous end to end — an `await` anywhere between the check and the
   * call would reintroduce exactly the race the fence removes.
   *
   * `line` is already serialised by the caller. That ordering is deliberate: a
   * serialisation failure must be a plain rejection, and must never be reachable
   * from inside the window where a write may have partly happened.
   */
  function writeUnderFence(line, { kind }) {
    if (epochBlocked) return { outcome: MESSAGE_OUTCOMES.BLOCKED, reason: blockedReason || 'epoch-blocked' };
    if (mode !== MESSAGE_MODES.READY) {
      return { outcome: MESSAGE_OUTCOMES.REVOKED, reason: `message-mode-${mode}` };
    }
    if (processState !== 'running') {
      return { outcome: MESSAGE_OUTCOMES.REVOKED, reason: `process-state-${processState}` };
    }
    const admission = fenceAdmitsInput(readInputEpochFence(db, epochId), { supervisorInstanceId });
    if (admission.admission !== 'admit') {
      return { outcome: MESSAGE_OUTCOMES.BLOCKED, reason: admission.reason };
    }
    // Two messages must never interleave inside one write. On NDJSON that is not a
    // fairness concern, it is framing corruption.
    if (writeInProgress) return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: 'write-reentrancy-refused' };

    writeInProgress = true;
    try {
      const result = writeLine(line);
      // Only an explicit `{ok:false}` means "nothing was delivered". A boolean is
      // stream backpressure and says nothing about delivery — see the header.
      if (result && typeof result === 'object' && result.ok === false) {
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: `stdin-unwritable:${result.reason || 'unknown'}` };
      }
      return { outcome: MESSAGE_OUTCOMES.SENT, reason: 'message-written' };
    } catch (error) {
      // Threw after possibly writing some bytes into a framed stream. Never guess,
      // never retry, and never write again on a channel whose framing is now unknown.
      blockEpoch(`stdin-write-ambiguous:${kind}:${error?.code || 'unknown'}`);
      return { outcome: MESSAGE_OUTCOMES.PARTIAL_OR_UNKNOWN, reason: 'stdin-write-threw' };
    } finally {
      writeInProgress = false;
    }
  }

  return {
    /** Which channel this broker governs. Callers branch on this, never on duck-typing. */
    channel: 'structured',

    mintMessageFrame() {
      return mintFrameId({
        sessionId, epochId, lane: FRAME_LANES.COMPOSER, authorityGeneration, sequence: messageSequence++,
      });
    },

    /**
     * Send one user turn.
     *
     * The caller supplies TEXT. The envelope is built here — see the header for why
     * accepting a caller-built envelope would let an untrusted renderer forge a
     * permission approval.
     */
    sendUserMessage({ frameId, text } = {}) {
      if (typeof text !== 'string' || !text.length) {
        counters.refusals += 1;
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: 'user-message-text-required' };
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_USER_MESSAGE_BYTES) {
        counters.refusals += 1;
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: 'user-message-too-large' };
      }
      const classified = classifyFrameId(frameId, {
        sessionId, epochId, lane: FRAME_LANES.COMPOSER, authorityGeneration,
      });
      if (classified.disposition === 'reject') {
        counters.refusals += 1;
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: classified.reason };
      }
      if (classified.disposition === 'duplicate') {
        // The incoming text is not compared, hashed, stored or derived from. The
        // frame was already settled; that is the whole answer.
        return { outcome: MESSAGE_OUTCOMES.DUPLICATE, reason: classified.reason };
      }

      let line;
      try {
        line = `${JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text }] },
        })}\n`;
      } catch {
        counters.refusals += 1;
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: 'user-message-not-serialisable' };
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
      if (!accepted.ok) return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: accepted.reason };
      if (accepted.replayed) return { outcome: MESSAGE_OUTCOMES.DUPLICATE, reason: accepted.reason };

      const claimed = claimComposerWrite(db, { frameId });
      if (!claimed.ok) {
        settleFrameId(frameId, MESSAGE_OUTCOMES.REVOKED);
        return { outcome: MESSAGE_OUTCOMES.REVOKED, reason: claimed.reason };
      }

      const result = writeUnderFence(line, { kind: 'user-message' });
      const terminal = result.outcome === MESSAGE_OUTCOMES.SENT
        ? 'written'
        : (result.outcome === MESSAGE_OUTCOMES.PARTIAL_OR_UNKNOWN ? 'partial_or_unknown' : 'revoked_before_write');
      settleComposerReceipt(db, { frameId, state: terminal });
      settleFrameId(frameId, result.outcome);
      if (result.outcome === MESSAGE_OUTCOMES.SENT) counters.userMessages += 1;
      return result;
    },

    /** Record an ask the agent raised. Pure bookkeeping; nothing is written. */
    registerPermissionAsk(controlRequest) {
      return permissions.register(controlRequest);
    },

    /**
     * Answer a pending ask.
     *
     * `decision` is one of `allow`, `deny`, or `allow_for_session` — the last being the
     * design's "Allow for this chat", which approves THIS call and stands a grant up for
     * the rest of the epoch. On the wire it is still exactly one allow for exactly this
     * tool call: the grant is Orbit-side bookkeeping and the agent is never told about
     * it. See permission-broker.js's STANDING GRANTS note for the four limits, the most
     * important being that a broader grant is refused outright when the agent offered no
     * `permission_suggestions` — Orbit never invents one.
     *
     * The register settles the ask BEFORE the write, which is what makes this
     * at-most-once across every failure: a crash between settle and write leaves an
     * unanswered ask that nothing will retry, rather than a possibly-twice-approved
     * tool call.
     *
     * WHY THERE IS NO DURABLE RECEIPT HERE, unlike a user message. A `request_id` is
     * minted by the live child process and is meaningless to any other. If the child
     * is gone, no successor can deliver the answer at all — so durability would buy
     * nothing that the epoch fence does not already provide, at the cost of persisting
     * a record of what a human approved. The fence is the cross-process guarantee; the
     * register is the in-process one.
     */
    answerPermissionAsk({ requestId, decision } = {}) {
      const answered = permissions.answer({ requestId, decision });
      if (answered.outcome !== ANSWER_OUTCOMES.ANSWERED) {
        counters.refusals += 1;
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: answered.outcome, detail: answered.reason };
      }

      let line;
      try {
        line = `${JSON.stringify(answered.message)}\n`;
      } catch {
        // The ask is already settled and will never be re-answerable. Say so.
        blockEpoch('permission-answer-not-serialisable');
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: 'permission-answer-not-serialisable' };
      }

      const result = writeUnderFence(line, { kind: 'permission-answer' });
      if (result.outcome === MESSAGE_OUTCOMES.SENT) {
        counters.permissionAnswers += 1;
        return { ...result, ask: answered.ask, decision: answered.decision, grant: answered.grant || null };
      }
      // Settled but not delivered. The user must be told the agent may never have
      // heard the answer; retrying it is the one thing that is not allowed.
      return {
        ...result,
        undelivered: true,
        ask: answered.ask,
        decision: answered.decision,
        reason: `${result.reason}:answer-settled-undelivered`,
      };
    },

    /**
     * Ask the agent to stop what it is doing.
     *
     * WHY THIS IS ITS OWN LANE. An interrupt is neither user content nor an approval.
     * It carries no payload the user authored, so a durable composer receipt would
     * record nothing worth recording; and unlike a permission answer it is safely
     * repeatable — interrupting an agent twice does not do anything twice. What it must
     * NOT be is floodable, so at most one may be outstanding at a time.
     *
     * [UNVERIFIED] THE PROTOCOL SIDE. audit-017 measured a `control_request` arriving
     * FROM the agent and being answered; it explicitly did not measure interruption
     * (see its section 4, "Long-running behaviour"). Orbit sending
     * `control_request:interrupt` is the documented shape of the reverse direction, but
     * no run in this repo has observed the vendor CLI honouring one. The AUTHORITY path
     * below is proved by fixture; whether the agent obeys is not, and the caller is told
     * so rather than being shown a control that silently does nothing. Prove it with
     * ORBIT_STRUCTURED_REAL=1 before claiming otherwise anywhere.
     */
    requestInterrupt() {
      if (outstandingInterrupt) {
        // Not an error, and deliberately not a second write: the agent already has one
        // and has not answered. Hammering the button must not become a message flood.
        return {
          outcome: MESSAGE_OUTCOMES.DUPLICATE,
          reason: 'interrupt-already-outstanding',
          requestId: outstandingInterrupt,
        };
      }
      const requestId = `orbit-int:${randomUUID()}`;
      let line;
      try {
        line = `${JSON.stringify({
          type: 'control_request',
          request_id: requestId,
          request: { subtype: 'interrupt' },
        })}
`;
      } catch {
        return { outcome: MESSAGE_OUTCOMES.REJECTED, reason: 'interrupt-not-serialisable' };
      }

      const result = writeUnderFence(line, { kind: 'interrupt' });
      if (result.outcome !== MESSAGE_OUTCOMES.SENT) return result;
      outstandingInterrupt = requestId;
      counters.interrupts += 1;
      return {
        ...result,
        requestId,
        // The honest part. The message left Orbit; that is all Orbit knows.
        delivered: true,
        acknowledged: false,
        note: 'Sent. Whether the agent stops is up to the agent.',
      };
    },

    /**
     * Settle an outstanding interrupt when the agent acknowledges it.
     *
     * Matched on the id Orbit minted, so an agent cannot clear an interrupt Orbit never
     * sent, or clear one by echoing a different id.
     */
    settleInterrupt(acknowledgedRequestId) {
      if (!outstandingInterrupt) return { ok: false, reason: 'no-interrupt-outstanding' };
      if (String(acknowledgedRequestId || '') !== outstandingInterrupt) {
        return { ok: false, reason: 'acknowledged-id-does-not-match' };
      }
      outstandingInterrupt = null;
      return { ok: true, reason: 'interrupt-acknowledged' };
    },

    /** What the UI may render as pending approval cards. */
    listPermissionAsks() {
      return permissions.listPending();
    },


    /**
     * Abandon pending asks — the turn ended, the process died, authority moved.
     *
     * Bumps the register's generation so an answer aimed at the old world cannot land
     * in the new one.
     */
    supersedePermissionAsks(reason = 'superseded') {
      return permissions.supersede(reason);
    },

    // ── Authority transitions, all through the same fence ─────

    /**
     * Transfer the human input lease. Frames minted under the previous generation can
     * no longer classify as accept, so a stale window's in-flight Send gets zero writes.
     *
     * PENDING ASKS DELIBERATELY SURVIVE THIS. Superseding them here was the first
     * thing written and it was wrong: the byte path's equivalent — a permission prompt
     * painted on the PTY — survives a lease transfer perfectly well, and the new lease
     * holder simply answers it. Invalidating asks instead would strand the agent
     * waiting forever for an answer no window is allowed to give, every time a user
     * closed one Orbit window and opened another. The register's guarantee does not
     * weaken: the approved input still comes from Orbit's record of the same ask, on
     * the same live child, whichever window answers.
     */
    transferLease(nextLeaseId) {
      leaseId = String(nextLeaseId || '');
      authorityGeneration += 1;
      return { ok: true, authorityGeneration, leaseId };
    },

    stopCapture(reason) {
      const committed = commitCaptureStop(db, { epochId, reason });
      if (!committed.ok) return committed;
      captureGeneration = committed.captureGeneration;
      return committed;
    },

    setMode(next) {
      if (!Object.values(MESSAGE_MODES).includes(next)) return { ok: false, reason: 'message-mode-unknown' };
      if (epochBlocked && next !== MESSAGE_MODES.INPUT_BLOCKED) {
        return { ok: false, reason: 'epoch-blocked-mode-fixed' };
      }
      if (next !== mode) interactionGeneration += 1;
      mode = next;
      return { ok: true, mode };
    },

    /** A turn ended: whatever the interrupt was aimed at is over. */
    clearOutstandingInterrupt() {
      const had = outstandingInterrupt;
      outstandingInterrupt = null;
      return { cleared: !!had };
    },

    setProcessState(state) {
      processState = String(state || '');
      if (processState !== 'running') {
        outstandingInterrupt = null;
        // Nothing can reach the agent any more. Every open ask is dead, and saying so
        // is better than leaving cards on screen that would silently do nothing.
        permissions.supersede(`process-state-${processState}`);
      }
      return { ok: true, processState };
    },

    /** Revoke immediately. Never claims to undo anything the agent already did. */
    revokeInput(reason) {
      blockEpoch(reason || 'input-revoked');
      forgetEpochFrames(epochId);
      return { ok: true, reason: blockedReason };
    },

    get state() {
      return Object.freeze({
        channel: 'structured',
        mode,
        authorityGeneration,
        captureGeneration,
        interactionGeneration,
        leaseId,
        processState,
        epochBlocked,
        blockedReason,
        interruptOutstanding: outstandingInterrupt !== null,
        counters: { ...counters },
        permissions: permissions.state(),
      });
    },
  };
}

export { DECISIONS };
