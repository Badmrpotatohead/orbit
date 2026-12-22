// ============================================================
// Orbit — Agent Sessions permission-ask relay (structured mode)
// ============================================================
// The authority object for the ONE message an Agent Session sends that is not
// idempotent: an answer to a permission ask.
//
// WHAT THIS IS, AND DELIBERATELY IS NOT.
//
// Orbit has no permission policy. It does not decide what an agent may do, it does not
// remember a decision to reuse later, and it never answers an ask on the human's behalf.
// The AGENT decides when to ask; the HUMAN decides the answer; this module carries the
// question one way and the answer the other, exactly once.
//
// That is a deliberate product decision (2026-09-01, Chris Rupp), and it replaced a
// per-Session posture setting and a standing "Allow for this chat" grant register that
// both lived here. Both worked. Both were removed for the same reason: they made Orbit a
// second permission authority sitting above the one the CLI already has, and two
// authorities over the same decision is how a surface ends up describing a state that
// isn't the real one. The agent's own configuration is the only permission policy in
// play, and it is not Orbit's to mirror, cache, widen or narrow. See audit-022.
//
// WHY A RELAY IS STILL NEEDED, AND IS NOT A POLICY. On the PTY channel the CLI draws its
// own permission prompt and this module is not involved at all. On the structured channel
// there is no terminal for it to draw on, so the ask arrives as a `control_request` and
// something has to put it in front of a person. Being the screen is not being the
// decider.
//
// WHY THIS IS NOT THE INPUT BROKER. `input-broker.js` governs bytes going into a PTY,
// and its invariants are shaped by that: a keystroke is small, ordered, and largely
// harmless if the user has to press it again. A permission answer is none of those
// things. It authorises a specific tool call with specific arguments, once. Delivering
// one twice can run a destructive action twice; delivering one for the wrong ask
// authorises something the user never saw. So the ask needs its own register with its
// own outcome vocabulary, rather than being smuggled through a byte lane.
//
// THE INVARIANT THAT MATTERS MOST, and the reason this module exists at all:
//
//   **The approved input is read from Orbit's record of the ask, never from the
//   client's message.**
//
// The renderer is untrusted (invariant I6). If it could supply the tool input alongside
// its answer, a buggy or hostile renderer could display one thing and approve another —
// the user sees "write probe.txt" and the agent receives "write .bashrc". The client
// therefore sends only a request id and a decision. Everything else is looked up here.
// This is the structured-mode form of the same rule that stops the renderer minting a
// frame id, and it is more load-bearing than that one, because the consequence is not a
// lost keystroke but an unseen authorisation.
//
// EXACTLY ONCE, AND THE HONEST FAILURE. A second answer to the same ask is refused, not
// re-sent. If Orbit cannot prove an answer was delivered, it says so rather than retrying
// — the same reasoning input-fence.js gives for keystrokes ("a lost keystroke is
// something you can see, a duplicated one isn't"), and it applies with more force here.
//
// PURE. No I/O, no timers, no database. The caller owns delivery and persistence; this
// module owns the record and the exactly-once guarantee. That is what makes the rules
// testable without a live agent.

/** What can happen when a client tries to answer an ask. Closed set. */
export const ANSWER_OUTCOMES = Object.freeze({
  ANSWERED: 'answered',
  NOT_PENDING: 'not_pending',
  ALREADY_ANSWERED: 'already_answered',
  EPOCH_BLOCKED: 'epoch_blocked',
  INVALID_DECISION: 'invalid_decision',
  SUPERSEDED: 'superseded',
});

/**
 * The only decisions a client may express. Anything else is refused, never coerced.
 *
 * Two, and only two. A third — "and remember this for next time" — would be Orbit
 * holding a policy, which is the thing this module no longer does. If a user wants to be
 * asked less, that belongs in the agent's own configuration, where the agent will honour
 * it and Orbit will simply receive fewer asks.
 */
export const DECISIONS = Object.freeze({
  ALLOW: 'allow',
  DENY: 'deny',
});

// A long Session can accumulate many settled asks. Keep enough to answer "was this
// already decided?" honestly, and bound it so a day-long Session cannot grow without
// limit. Mirrors the settled-frame retention in frame-id.js.
const SETTLED_RETENTION = 512;

export function createPermissionRegister({ now = () => Date.now() } = {}) {
  /** requestId -> { requestId, toolName, displayName, description, input, toolUseId, askedAt, generation } */
  const pending = new Map();
  /** requestId -> { decision, decidedAt, outcome } */
  const settled = new Map();
  const settledOrder = [];
  let generation = 0;
  let blocked = false;
  let blockedReason = null;

  function rememberSettled(requestId, record) {
    settled.set(requestId, record);
    settledOrder.push(requestId);
    while (settledOrder.length > SETTLED_RETENTION) {
      const evicted = settledOrder.shift();
      settled.delete(evicted);
    }
  }

  return {
    /**
     * Record an ask the agent has raised.
     *
     * Everything the UI will later display, and everything Orbit will later send back,
     * is captured HERE, from the agent's own message. Nothing about the ask is ever
     * taken from a client afterwards.
     *
     * `permission_suggestions` is deliberately NOT read. The agent offers it so a host
     * can stand a broader permission open; Orbit does not hold permissions, so reading
     * it would only create a field that exists to tempt a future surface into offering
     * something Orbit cannot honour.
     */
    register(controlRequest) {
      const requestId = String(controlRequest?.request_id || '').trim();
      const request = controlRequest?.request;
      if (!requestId || !request || request.subtype !== 'can_use_tool') {
        return { ok: false, reason: 'not-a-permission-ask' };
      }
      if (pending.has(requestId) || settled.has(requestId)) {
        // A repeated ask id is not a normal condition; treat it as a duplicate rather
        // than overwriting a record the user may already be looking at.
        return { ok: false, reason: 'duplicate-request-id' };
      }
      const record = Object.freeze({
        requestId,
        toolName: request.tool_name ?? null,
        displayName: request.display_name ?? request.tool_name ?? null,
        description: request.description ?? null,
        // The literal object the agent asked to run with. This is the approval SUBJECT,
        // and it is what gets echoed back on allow.
        input: request.input ?? null,
        toolUseId: request.tool_use_id ?? null,
        askedAt: now(),
        generation,
      });
      pending.set(requestId, record);
      return { ok: true, ask: record };
    },

    /**
     * Answer an ask.
     *
     * The client supplies a request id and a decision. It does NOT supply the tool input:
     * that is read from the register, so what is approved is always what was asked and
     * displayed. See the header.
     */
    answer({ requestId, decision } = {}) {
      const id = String(requestId || '').trim();

      if (blocked) {
        return { outcome: ANSWER_OUTCOMES.EPOCH_BLOCKED, reason: blockedReason || 'epoch-blocked' };
      }
      if (decision !== DECISIONS.ALLOW && decision !== DECISIONS.DENY) {
        // Never coerce an unrecognised decision into a default. Defaulting to allow is
        // obviously wrong; defaulting to deny would silently answer on the user's behalf.
        return { outcome: ANSWER_OUTCOMES.INVALID_DECISION, reason: `decision-${String(decision)}` };
      }
      if (settled.has(id)) {
        return {
          outcome: ANSWER_OUTCOMES.ALREADY_ANSWERED,
          reason: 'answer-already-delivered',
          previous: settled.get(id).decision,
        };
      }
      const ask = pending.get(id);
      if (!ask) {
        return { outcome: ANSWER_OUTCOMES.NOT_PENDING, reason: 'no-such-pending-ask' };
      }
      if (ask.generation !== generation) {
        // The Session moved on — a new turn, a reconnect, a process change. An answer
        // aimed at the old world must not land in the new one.
        return { outcome: ANSWER_OUTCOMES.SUPERSEDED, reason: 'ask-from-an-earlier-generation' };
      }

      pending.delete(id);
      rememberSettled(id, { decision, decidedAt: now(), outcome: ANSWER_OUTCOMES.ANSWERED });

      // The message the caller should deliver. Built here so no caller has to assemble
      // an approval by hand, and so `updatedInput` can only ever be the recorded input.
      const message = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: decision === DECISIONS.DENY
            ? { behavior: 'deny', message: 'Denied in Orbit.' }
            : { behavior: 'allow', updatedInput: ask.input },
        },
      };
      return { outcome: ANSWER_OUTCOMES.ANSWERED, ask, decision, message };
    },

    /**
     * Abandon every pending ask, e.g. because the turn ended or the process died.
     *
     * Bumping the generation matters: an in-flight answer for an abandoned ask must be
     * refused rather than applied to whatever comes next.
     */
    supersede(reason = 'superseded') {
      const abandoned = [...pending.values()];
      for (const ask of abandoned) {
        rememberSettled(ask.requestId, { decision: null, decidedAt: now(), outcome: ANSWER_OUTCOMES.SUPERSEDED, reason });
      }
      pending.clear();
      generation += 1;
      return { abandoned: abandoned.length, generation };
    },

    /** Refuse every future answer. Terminal, like the input epoch fence. */
    block(reason) {
      blocked = true;
      blockedReason = reason || 'blocked';
      return { blocked: true, reason: blockedReason };
    },

    /** What the UI may render. A copy, so a caller cannot mutate the register. */
    listPending() {
      return [...pending.values()];
    },

    state() {
      return {
        pending: pending.size,
        settled: settled.size,
        generation,
        blocked,
        blockedReason,
      };
    },
  };
}
