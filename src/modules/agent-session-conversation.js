(function installOrbitAgentSessionConversation(root) {
  'use strict';

  // ════════════════════════════════════════════════════════════════════════════
  // Agent Sessions — the conversation model
  //
  // The renderer half of structured mode. `session-runtime.js` classifies the agent's
  // NDJSON and puts governed frames on the viewer socket (audit-018 §8); this module
  // turns that frame sequence into an ordered list of render items, and nothing else.
  // It touches no DOM, so the whole of the hard part is testable without a browser.
  //
  // WHY IT IS A MODULE AND NOT MORE OF dashboard.html. The two rules below are the
  // kind that pass every visual inspection while being wrong, and a 90k-line classic
  // script is not where you want them to live unwitnessed.
  //
  // ── RULE 1: an approval card is built ONLY from the `permission-ask` frame ──
  // That object is the same one `permission-broker.js` builds the ANSWER from. Building
  // the card from anything else — a tool_use block, a remembered earlier ask, an
  // amalgamation — would let preview and subject diverge, which is the entire failure
  // this design exists to prevent. So `ask` is stored by reference, whole, and the
  // renderer reads it and nothing else. It is never merged with a tool card.
  //
  // ── RULE 2: the agent can never author the USER's words ──
  // A `user`-typed agent-event is agent-written data like everything else on that
  // stream. Its TEXT blocks are deliberately dropped: rendering them as a user bubble
  // would let the agent put sentences in the user's mouth inside Orbit's own chrome,
  // which is the impersonation failure §2.2 names. Only `tool_result` blocks are read
  // from those events, and they attach to the tool card they correlate with. The user's
  // own turns come from the composer, locally, because that is the only place Orbit
  // knows a person actually typed something.
  //
  // ── ORBIT HOLDS NO PERMISSION POLICY ──
  // There is no posture, no standing grant, and no auto-approval anywhere in this file,
  // because there is none in the backend either. Every ask stops and waits for a person.
  // A conversation surface that remembered a decision would be a second permission
  // authority sitting above the agent's own, and two authorities over one decision is how
  // a surface ends up describing a state that is not the real one. See audit-022.
  //
  // Two smaller properties worth keeping:
  //   - `rateLimit: null` means NOT KNOWN, never "fine". `describeRateLimit(null)`
  //     returns null and the surface renders nothing rather than a reassurance.
  //   - Nothing here composes a sentence about when a limit lifts, and nothing implies
  //     the user caused it (audit-018 §11).
  // ════════════════════════════════════════════════════════════════════════════

  const ITEM_KINDS = Object.freeze({
    USER: 'user',
    PROSE: 'prose',
    TOOL: 'tool',
    ASK: 'ask',
    NOTICE: 'notice',
    SEPARATOR: 'separator',
  });

  // Exactly the two the wire accepts. Orbit holds no permission policy, so there is no
  // third decision that means "and remember this" — that belongs in the agent's own
  // configuration, not in a register here.
  const DECISIONS = Object.freeze(['allow', 'deny']);

  const NOTICE_TONES = Object.freeze({
    QUIET: 'quiet',
    WARN: 'warn',
    DANGER: 'danger',
  });

  let nextItemId = 1;
  let nextTurnId = 1;
  function mintItemId(prefix) {
    nextItemId += 1;
    return prefix + '-' + nextItemId;
  }

  function mintTurnId() {
    nextTurnId += 1;
    return 'turn-' + nextTurnId;
  }

  function createConversation() {
    return {
      items: [],
      // Turns exist only on the structured stream: an assistant event opens one and an
      // agent `result` closes it. Raw terminal bytes never reach this model, so they
      // cannot be mistaken for turns.
      turns: [],
      activeTurn: null,
      // toolUseId -> the tool item, so a tool_result can find the call it answers.
      toolsByUseId: Object.create(null),
      // requestId -> the ask item, so an answer settles the card the user looked at.
      asksByRequestId: Object.create(null),
      // null means NOT KNOWN. See the header.
      rateLimit: null,
      context: null,
      continuation: null,
      handoffPointerKeys: Object.create(null),
      billing: null,
      channelMode: null,
      // Every assistant agent-event already folded in, keyed by the agent's OWN message
      // id plus a fingerprint of that event's blocks. See `assistantReplayKey`.
      seenAssistantEvents: Object.create(null),
      // Set once the epoch is fenced. Irreversible, exactly as the backend treats it.
      inputBlocked: null,
      linkState: 'connected',
      interruptOutstanding: false,
      ended: false,
      exit: null,
      // The prose item currently being filled by content_block_delta, if any.
      liveProse: null,
      // The ask this window last clicked, kept only until the wire says what became of
      // it. See `revertLastAnswerAttempt`.
      lastAnswerAttempt: null,
    };
  }

  function appendItem(state, item) {
    const withId = Object.assign({ id: mintItemId(item.kind) }, item);
    if (state.activeTurn) {
      withId.turnId = state.activeTurn.id;
      if (!state.activeTurn.startItemId) {
        state.activeTurn.startItemId = withId.id;
        withId.turnStart = true;
      }
    }
    state.items.push(withId);
    return withId;
  }

  function openTurn(state) {
    if (state.activeTurn && !state.activeTurn.complete) return state.activeTurn;
    const turn = {
      id: mintTurnId(), startItemId: null, context: null, contextLimit: null, complete: false,
    };
    state.turns.push(turn);
    state.activeTurn = turn;
    return turn;
  }

  function closeTurn(state) {
    if (state.activeTurn) state.activeTurn.complete = true;
    state.activeTurn = null;
  }

  /**
   * Context colours are deliberately ratio-based, never turn-count-based.
   * At 70% the known window has enough room to plan a handoff; at 90% it has little
   * room left, so a handoff is recommended. Without both measured values, no colour.
   */
  const CONTEXT_NAVIGATOR_THRESHOLDS = Object.freeze({
    HANDOFF: 0.70,
    URGENT: 0.90,
  });

  function contextNavigatorTone(context, contextLimit) {
    const consumed = Number(context?.consumedTokens);
    const limit = Number(contextLimit);
    if (!Number.isFinite(consumed) || consumed < 0 || !Number.isFinite(limit) || limit <= 0) {
      return Object.freeze({ name: 'unknown', ratio: null, advice: 'Context limit not established; no colour is shown.' });
    }
    const ratio = consumed / limit;
    if (ratio >= CONTEXT_NAVIGATOR_THRESHOLDS.URGENT) {
      return Object.freeze({ name: 'urgent', ratio, advice: 'Measured context is nearly full; handoff recommended.' });
    }
    if (ratio >= CONTEXT_NAVIGATOR_THRESHOLDS.HANDOFF) {
      return Object.freeze({ name: 'handoff', ratio, advice: 'Measured context is getting full; consider a handoff.' });
    }
    return Object.freeze({ name: 'low', ratio, advice: 'Measured context is below the handoff threshold.' });
  }

  function recordTurnContext(state, frame) {
    const context = frame?.context;
    if (!context || typeof context !== 'object') return;
    const turn = openTurn(state);
    turn.context = context;
    turn.contextLimit = frame.contextLimit == null ? null : frame.contextLimit;
  }

  function turnsForNavigator(state) {
    return Array.isArray(state?.turns) ? state.turns.filter(turn => turn.startItemId) : [];
  }

  function appendNotice(state, tone, text, extra) {
    return appendItem(state, Object.assign({ kind: ITEM_KINDS.NOTICE, tone, text }, extra || {}));
  }

  /**
   * A user turn the PERSON typed, recorded at the moment the composer sent it.
   *
   * Marked `refusedReason: null` — "sent, not confirmed". The wire has no positive ack
   * for a message; the only thing that ever comes back is a refusal. So this stays
   * unclaimed until `message-refused` either arrives (and marks it refused) or does
   * not. Rendering it as delivered would be a claim Orbit cannot make.
   */
  function appendUserTurn(state, text) {
    // A composer send is displayed immediately, but it is not a navigator boundary.
    // Only the structured agent stream establishes those boundaries.
    dropLiveProse(state);
    return appendItem(state, { kind: ITEM_KINDS.USER, text: String(text), refusedReason: null });
  }

  function handoffKey(handoff) {
    if (!handoff || typeof handoff !== 'object') return null;
    const previous = String(handoff.previousSessionId || handoff.oldSessionId || '');
    const next = String(handoff.newSessionId || '');
    const path = String(handoff.handoffPath || '');
    return previous || next || path ? JSON.stringify([previous, next, path]) : null;
  }

  function appendHandoffPointer(state, handoff) {
    if (!handoff || typeof handoff !== 'object') return null;
    const key = handoffKey(handoff);
    if (!key || state.handoffPointerKeys[key]) return null;
    const text = String(handoff.pointer || '').trim();
    if (!text) return null;
    state.handoffPointerKeys[key] = true;
    return appendItem(state, {
      kind: ITEM_KINDS.USER,
      text,
      refusedReason: null,
      handoffMarker: String(handoff.marker || 'Sent by Orbit from the previous session'),
      linkSessionId: handoff.previousSessionId || handoff.oldSessionId || null,
      linkLabel: handoff.previousTitle || handoff.oldTitle || 'the previous session',
    });
  }

  function markLastUserTurnRefused(state, reason) {
    for (let index = state.items.length - 1; index >= 0; index -= 1) {
      const item = state.items[index];
      if (item.kind === ITEM_KINDS.USER && !item.refusedReason) {
        item.refusedReason = String(reason || 'unknown');
        return item;
      }
    }
    return null;
  }

  // ── Content blocks ──────────────────────────────────────────────────────────

  /**
   * The identity of one assistant agent-event, for replay suppression ONLY.
   *
   * WHY. A viewer that reattaches is sent the session's recent content again, and a
   * fold with no memory appends the same reply a second time — so an answer the CLI
   * emitted once was painted once per attach. That is a renderer defect and it is fixed
   * here, in the fold, rather than by asking the agent to emit differently.
   *
   * WHAT IT IS NOT. It is NOT de-duplication of similar-looking content. The key is the
   * agent's own `message.id` PLUS a fingerprint of this event's blocks, so:
   *   - two different events that share a message id (a turn split into prose and then
   *     a tool_use is exactly that shape) are two events and both are kept;
   *   - the same words said again in a later turn carry a different message id and are
   *     kept;
   *   - only the byte-identical re-delivery of an event already folded in is dropped.
   *
   * It applies to `assistant` events and to nothing else. A `tool_result` arrives on a
   * `user`-typed event and is the agent's INPUT, not a reply — a rule that collapsed
   * those two would start dropping real content, which is worse than the defect.
   *
   * `null` means the event carries no id of its own. Then nothing is suppressed: an
   * invented identity would be a guess, and a guess here silently deletes output.
   */
  function assistantReplayKey(frame) {
    const id = frame && frame.event && frame.event.message && frame.event.message.id;
    if (typeof id !== 'string' || !id) return null;
    let fingerprint = '';
    try { fingerprint = JSON.stringify(frame.blocks || null); } catch { return null; }
    // A JSON pair, so neither half can be spoofed into the other by its own bytes.
    return JSON.stringify([id, fingerprint]);
  }

  function frameTimestamp(frame) {
    const raw = frame?.timestamp ?? frame?.ts ?? frame?.receivedAt
      ?? frame?.event?.timestamp ?? frame?.event?.ts;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }

  function absorbAssistantBlocks(state, blocks, timestamp = null) {
    openTurn(state);
    // The authoritative message has arrived, so any partially streamed prose is
    // superseded by it rather than sitting above it as a near-duplicate.
    dropLiveProse(state);
    const texts = (blocks && blocks.text) || [];
    for (const text of texts) {
      if (typeof text === 'string' && text.trim()) {
        appendItem(state, { kind: ITEM_KINDS.PROSE, text, streaming: false });
      }
    }
    const uses = (blocks && blocks.toolUses) || [];
    for (const use of uses) {
      // RECONCILE, DO NOT DUPLICATE. `absorbToolAnnouncement` may already have put a
      // running card up for this toolUseId from a `content_block_start` seen earlier
      // in the same turn. This is the authoritative message, so it fills in whatever
      // the early announcement could not know (definitely the name, usually the full
      // input) on that SAME item — never a second card for the same toolUseId.
      const existing = use.toolUseId ? state.toolsByUseId[use.toolUseId] : null;
      if (existing) {
        if (use.name) existing.name = use.name;
        if (use.input !== undefined && use.input !== null) existing.input = use.input;
        if (existing.startedAt == null && timestamp != null) existing.startedAt = timestamp;
        continue;
      }
      const item = appendItem(state, {
        kind: ITEM_KINDS.TOOL,
        toolUseId: use.toolUseId || null,
        name: use.name || null,
        input: use.input === undefined ? null : use.input,
        result: null,
        streamAnnounced: false,
        startedAt: timestamp,
        endedAt: null,
        expanded: false,
      });
      if (item.toolUseId) state.toolsByUseId[item.toolUseId] = item;
    }
  }

  /**
   * A tool_use block ANNOUNCED mid-turn, before the authoritative `assistant` agent-event
   * arrives — a `content_block_start` whose `content_block.type` is `tool_use`, seen on
   * the `delta` agent-event (audit-017 §2.4: `content_block_start` is a measured member
   * of the `stream_event` inner-type inventory; the CLI runs with `--include-partial-messages`
   * for exactly this streaming, per audit-017 §2.1).
   *
   * A running card is NOT an approval card — RULE 1 in the header still holds: nothing
   * here is interactive, and an ask is built only from a `permission-ask` frame, whole.
   * This is the opposite direction: a non-interactive, informational tool card, built
   * from the one thing the wire has told us so far (the tool's id and name, and
   * whatever partial input the block already carries — often `{}` at the moment it is
   * announced). `absorbAssistantBlocks` reconciles it onto this SAME item by toolUseId
   * once the authoritative message arrives, so the person never sees two cards for one
   * call.
   */
  function absorbToolAnnouncement(state, contentBlock, timestamp = null) {
    if (!contentBlock || typeof contentBlock !== 'object') return;
    if (contentBlock.type !== 'tool_use') return;
    const toolUseId = typeof contentBlock.id === 'string' ? contentBlock.id : null;
    if (toolUseId && state.toolsByUseId[toolUseId]) return; // already announced or arrived
    dropLiveProse(state);
    const item = appendItem(state, {
      kind: ITEM_KINDS.TOOL,
      toolUseId,
      name: typeof contentBlock.name === 'string' ? contentBlock.name : null,
      input: contentBlock.input === undefined ? null : contentBlock.input,
      result: null,
      // Marks this card as having started life from a mid-turn announcement, so
      // `toolCardStatus` can say "running" instead of the pre-streaming "pending" —
      // see its own comment for why the two must stay distinguishable.
      streamAnnounced: true,
      startedAt: timestamp,
      endedAt: null,
      expanded: false,
    });
    if (toolUseId) state.toolsByUseId[toolUseId] = item;
  }

  /**
   * A `user`-typed agent event. See RULE 2 in the header: only tool results are read.
   */
  function absorbUserBlocks(state, blocks, timestamp = null) {
    const results = (blocks && blocks.toolResults) || [];
    for (const result of results) {
      const target = result.toolUseId ? state.toolsByUseId[result.toolUseId] : null;
      const payload = {
        // The agent's own flag. Orbit never decides that a tool failed.
        isError: result.isError === true,
        content: result.content === undefined ? null : result.content,
      };
      if (target) {
        target.result = payload;
        if (timestamp != null) target.endedAt = timestamp;
      } else {
        // A result for a call this viewer never saw — it attached mid-turn, or the
        // agent correlated nothing. Shown as an orphan rather than dropped, because a
        // silently discarded tool result is output the user never learns existed.
        const orphan = appendItem(state, {
          kind: ITEM_KINDS.TOOL,
          toolUseId: result.toolUseId || null,
          name: null,
          input: null,
          result: payload,
          startedAt: null,
          endedAt: timestamp,
          orphanResult: true,
          expanded: false,
        });
        if (orphan.toolUseId) state.toolsByUseId[orphan.toolUseId] = orphan;
      }
    }
  }

  function dropLiveProse(state) {
    if (!state.liveProse) return;
    const at = state.items.indexOf(state.liveProse);
    if (at >= 0) state.items.splice(at, 1);
    state.liveProse = null;
  }

  function absorbDelta(state, event, timestamp = null) {
    const inner = event && event.event;
    if (!inner || typeof inner !== 'object') return;
    if (inner.type === 'message_start') { openTurn(state); dropLiveProse(state); return; }
    if (inner.type === 'message_stop') return;
    if (inner.type === 'content_block_start') {
      openTurn(state);
      absorbToolAnnouncement(state, inner.content_block, timestamp);
      return;
    }
    if (inner.type !== 'content_block_delta') return;
    const delta = inner.delta;
    const text = (delta && delta.type === 'text_delta' && typeof delta.text === 'string')
      ? delta.text
      : '';
    if (!text) return;
    openTurn(state);
    if (!state.liveProse) {
      state.liveProse = appendItem(state, { kind: ITEM_KINDS.PROSE, text: '', streaming: true });
    }
    state.liveProse.text += text;
  }

  // ── Refusals ────────────────────────────────────────────────────────────────
  //
  // `session-runtime.js#refuseViewerAction` answers a rejected viewer action with
  // `{ type: '<action>-refused', reason }` and nothing else. Until #7062 the desktop
  // renderer had no handler for any of them, so a refused Allow and a refused message
  // both looked exactly like a hang: the button did nothing, the composer emptied, and
  // the reason the server had already stated reached no surface at all.
  //
  // A refusal that reaches no surface is indistinguishable from a hang. So every action
  // the runtime can refuse and every reason it can carry is named here, and anything
  // unrecognised still renders — naming the action and repeating the raw reason
  // verbatim rather than swallowing it. Orbit never invents a reason it was not given.

  const REFUSABLE_ACTIONS = Object.freeze({
    'frame': 'that request',
    'lease': 'taking control',
    'input': 'that keystroke',
    'message': 'your message',
    'permission-answer': 'your answer to the permission ask',
    'interrupt': 'the stop',
    'stop-recording': 'stopping the recording',
  });

  // Every reason `refuseViewerAction` can carry, plus the two the runtime sends
  // directly on the same `<action>-refused` frame shape, plus the one this renderer
  // raises for itself when its own socket is gone.
  const REFUSAL_REASONS = Object.freeze([
    'input-lease-required',
    'session-not-live',
    'client-structure-forbidden',
    'raw-input-unavailable-on-structured-channel',
    'messages-unavailable-on-terminal-channel',
    'socket-not-open',
  ]);

  function actionPhrase(action) {
    return REFUSABLE_ACTIONS[String(action)] || 'that action';
  }

  /**
   * One refusal as display copy.
   *
   * `canTakeControl` marks the only reason that has a way out, and it is the reason
   * the operator actually hit: this window is read-only because another viewer holds
   * the input lease, and the fix is the banner's own "Take control".
   */
  function describeRefusal(action, rawReason) {
    const reason = String(rawReason == null ? 'unknown' : rawReason);
    const phrase = actionPhrase(action);

    if (reason === 'input-lease-required') {
      return {
        action: String(action),
        reason,
        tone: NOTICE_TONES.WARN,
        headline: 'Orbit did not send ' + phrase + '. This window is read-only.',
        detail: 'Another viewer has control of this Session. Take control to act here.',
        canTakeControl: true,
      };
    }

    if (reason === 'session-not-live') {
      return {
        action: String(action),
        reason,
        tone: NOTICE_TONES.WARN,
        headline: 'Orbit did not send ' + phrase + '. This Session is no longer running.',
        detail: 'Control cannot be taken on a Session whose process has already gone.',
        canTakeControl: false,
      };
    }

    if (reason.indexOf('client-structure-forbidden') === 0) {
      const field = reason.slice('client-structure-forbidden:'.length);
      return {
        action: String(action),
        reason,
        tone: NOTICE_TONES.DANGER,
        headline: 'Orbit refused ' + phrase + ' because this window tried to supply protocol structure.',
        detail: field
          ? 'The field "' + field + '" is Orbit to set, never the renderer.'
          : 'Frame structure is Orbit to set, never the renderer.',
        canTakeControl: false,
      };
    }

    if (reason === 'raw-input-unavailable-on-structured-channel') {
      return {
        action: String(action),
        reason,
        tone: NOTICE_TONES.WARN,
        headline: 'Orbit refused ' + phrase + ' — this Session has no terminal to type into.',
        detail: 'It is a conversation Session. Use the composer instead.',
        canTakeControl: false,
      };
    }

    if (reason === 'messages-unavailable-on-terminal-channel') {
      return {
        action: String(action),
        reason,
        tone: NOTICE_TONES.WARN,
        headline: 'Orbit did not send ' + phrase + ' — this Session has no message channel.',
        detail: 'It is a terminal Session. Type into the terminal instead.',
        canTakeControl: false,
      };
    }

    if (reason === 'socket-not-open') {
      return {
        action: String(action),
        reason,
        tone: NOTICE_TONES.WARN,
        headline: 'Orbit did not send ' + phrase + ' — this window is not connected to the Session.',
        detail: 'Nothing left this machine. Reopen the Session and try again.',
        canTakeControl: false,
      };
    }

    // Unknown, and still rendered. The server stated a reason; repeating it verbatim
    // is worth more than a tidy sentence that hides it.
    return {
      action: String(action),
      reason,
      tone: NOTICE_TONES.WARN,
      headline: 'Orbit did not send ' + phrase + '.',
      detail: reason,
      canTakeControl: false,
    };
  }

  /**
   * Render a refusal as a notice WITHOUT folding a wire frame.
   *
   * The renderer refuses some actions before they ever reach the socket — a read-only
   * window knows it holds no lease, and a closed socket cannot carry anything. Those
   * must be SAID, but they must not be replayed through `reduceFrame` as if the server
   * had answered: `message-refused` marks the most recent unrefused user turn, and
   * there is no such turn for a message that was never sent. Doing it that way would
   * put "Orbit did not send this" on a message Orbit DID send earlier.
   *
   * Nothing here decides anything. It is the same copy, from the same table, appended
   * as a notice and nothing more.
   */
  function noteRefusal(state, action, reason) {
    const described = describeRefusal(action, reason);
    appendNotice(state, described.tone, described.headline,
      { detail: described.detail, refusal: described });
    return described;
  }

  /** `message-refused` -> `message`. The wire names the action in the frame type. */
  function refusedActionOf(frameType) {
    const type = String(frameType || '');
    return type.slice(0, -'-refused'.length);
  }

  // ── The frame reducer ───────────────────────────────────────────────────────

  /**
   * Fold one server→viewer frame into the conversation.
   *
   * Returns `{ handled }`. An unhandled frame is NOT an error — the byte-path frames
   * (`data`, `lease`) still arrive on shared code and belong to the caller — but a
   * frame this module claims to handle must never be silently ignored.
   */
  function reduceFrame(state, frame) {
    if (!frame || typeof frame !== 'object') return { handled: false };

    switch (frame.type) {
      case 'attached': {
        state.linkState = 'connected';
        if (frame.stale || frame.liveness?.alive === false) {
          state.ended = true;
          supersedeOpenAsks(state, 'session-ended');
          appendNotice(state, NOTICE_TONES.WARN, 'The agent process is gone. Start a new Session to continue.');
        }
        applyChrome(state, frame.chrome);
        appendHandoffPointer(state, frame.handoff);
        return { handled: true };
      }

      case 'chrome': {
        applyChrome(state, frame.chrome);
        return { handled: true };
      }

      case 'handoff-pointer': {
        appendHandoffPointer(state, frame.handoff);
        return { handled: true };
      }

      case 'handoff-notice': {
        appendNotice(state, NOTICE_TONES.QUIET, String(frame.text || 'Handed off to a new session.'), {
          linkSessionId: frame.newSessionId || null,
          linkLabel: frame.newTitle || 'the new session',
          handoffNotice: true,
        });
        return { handled: true };
      }

      case 'agent-event': {
        if (frame.kind === 'assistant') {
          // Replay suppression, and only that. See `assistantReplayKey`.
          const key = assistantReplayKey(frame);
          if (key !== null) {
            if (state.seenAssistantEvents[key]) return { handled: true };
            state.seenAssistantEvents[key] = true;
          }
          recordTurnContext(state, frame);
          absorbAssistantBlocks(state, frame.blocks, frameTimestamp(frame));
        } else if (frame.kind === 'user') absorbUserBlocks(state, frame.blocks, frameTimestamp(frame));
        else if (frame.kind === 'delta') absorbDelta(state, frame.event, frameTimestamp(frame));
        else if (frame.kind === 'result') {
          dropLiveProse(state);
          // Any ask still open belongs to a turn that has ended; the broker has already
          // superseded it, so the card must stop offering buttons that would be refused.
          supersedeOpenAsks(state, 'turn-ended');
          state.interruptOutstanding = false;
          closeTurn(state);
        }
        // init / status / control / unknown carry nothing a person reads. They are
        // deliberately not rendered rather than rendered as mystery rows.
        return { handled: true };
      }

      case 'permission-ask': {
        registerAsk(state, frame.ask);
        return { handled: true };
      }

      case 'permission-answered': {
        // The broker took the answer, so there is nothing left to revert.
        state.lastAnswerAttempt = null;
        const answered = frame.requestId ? state.asksByRequestId[frame.requestId] : null;
        if (answered) {
          answered.outcome = frame.outcome || null;
          answered.reason = frame.reason || null;
          answered.undelivered = frame.undelivered === true;
          // The broker settled it but could not deliver it, or would not accept it at
          // all. Either way the user must not be shown a clean "you allowed this".
          if (frame.outcome && frame.outcome !== 'sent') answered.status = 'unsettled';
        }
        return { handled: true };
      }

      case 'permission-ask-refused': {
        // The agent is now waiting on an answer nobody can give. That is worth saying
        // out loud — a silent drop looks like the agent hanging for no reason.
        appendNotice(state, NOTICE_TONES.WARN,
          'The agent asked for permission in a way Orbit would not register, so there is nothing to approve. It is waiting for an answer that cannot be given.',
          { detail: String(frame.reason || 'unknown') });
        return { handled: true };
      }

      case 'rate-limit': {
        state.rateLimit = frame.rateLimit || null;
        const described = describeRateLimit(state.rateLimit);
        if (described && described.tone !== NOTICE_TONES.QUIET) {
          appendNotice(state, described.tone, described.headline, { detail: described.detail });
        }
        return { handled: true };
      }

      case 'interrupt-acknowledged': {
        state.interruptOutstanding = false;
        appendNotice(state, NOTICE_TONES.QUIET, 'The agent acknowledged the stop.');
        return { handled: true };
      }

      case 'interrupt-result': {
        // Two separate facts, kept separate. Orbit knows the message left; it does not
        // know the agent stopped, and a control that conflated them would be a
        // confident lie in Orbit's own chrome.
        if (frame.delivered === true) {
          state.interruptOutstanding = true;
          appendNotice(state, NOTICE_TONES.QUIET,
            'Orbit sent a stop to the agent. It has not confirmed it stopped yet.');
        } else {
          state.interruptOutstanding = false;
          appendNotice(state, NOTICE_TONES.WARN, 'Orbit could not send the stop.',
            { detail: String(frame.reason || frame.outcome || 'unknown') });
        }
        return { handled: true };
      }

      case 'agent-stream-fault': {
        // The frame deliberately carries no payload — the bytes were agent-chosen and
        // did not parse, and putting them in Orbit's chrome is exactly what structured
        // mode exists to avoid. So the notice describes the fault and shows nothing.
        appendNotice(state, NOTICE_TONES.WARN,
          frame.kind === 'oversized'
            ? 'The agent sent a line too large for Orbit to read. It was dropped, not shown.'
            : 'The agent sent something Orbit could not read. It was dropped, not shown.',
          { detail: String(frame.reason || frame.kind || 'unknown') });
        return { handled: true };
      }

      case 'node-unreachable': {
        if (state.ended || state.linkState === 'runtime-gone' || state.linkState === 'unreachable') return { handled: true };
        state.linkState = 'unreachable';
        for (const item of state.items) {
          if (item.kind === ITEM_KINDS.USER && !item.refusedReason) item.delivery = 'uncertain';
          if (item.kind === ITEM_KINDS.ASK) item.undelivered = true;
        }
        appendNotice(state, NOTICE_TONES.WARN,
          'Owner unreachable — the agent may still be running. Input delivery is unconfirmed. Orbit will reattach when the owner returns and will not resend input.');
        return { handled: true };
      }

      case 'owner-runtime-gone': {
        state.linkState = 'runtime-gone';
        state.inputBlocked = 'owner-runtime-gone';
        supersedeOpenAsks(state, 'owner-runtime-gone');
        appendNotice(state, NOTICE_TONES.DANGER, 'The owner no longer has this Session runtime. Start a new Session to continue.');
        return { handled: true };
      }

      case 'input-blocked': {
        // Irreversible, and the backend treats it that way. So does this.
        state.inputBlocked = String(frame.reason || 'unknown');
        supersedeOpenAsks(state, 'input-blocked');
        appendNotice(state, NOTICE_TONES.DANGER,
          'This session stopped accepting input. One of your messages could not be confirmed as delivered, and Orbit will not send it again — a lost message is something you can see, a duplicated one is not.',
          { detail: state.inputBlocked });
        return { handled: true };
      }

      case 'message-refused': {
        // The turn keeps the RAW reason — the renderer turns it into a sentence with
        // `describeRefusal` at paint time, so the code the server actually stated
        // survives in the model rather than being replaced by prose.
        const refused = markLastUserTurnRefused(state, frame.reason);
        const describedMessage = describeRefusal('message', frame.reason);
        if (!refused) {
          appendNotice(state, describedMessage.tone, describedMessage.headline,
            { detail: describedMessage.detail, refusal: describedMessage });
        }
        // The text is handed BACK to the caller so the composer can be refilled with
        // it. A send that was refused must never cost the operator what they typed.
        return { handled: true, refusal: describedMessage, restoreText: refused ? refused.text : null };
      }

      // Every other `<action>-refused` the runtime can send. Before #7062 not one of
      // these reached a surface: `refuseViewerAction` wrote a server log line and the
      // renderer dropped the frame, which is why a read-only window's Allow button
      // "did nothing" with no explanation anywhere.
      case 'frame-refused':
      case 'lease-refused':
      case 'interrupt-refused':
      case 'stop-recording-refused': {
        const describedAction = describeRefusal(refusedActionOf(frame.type), frame.reason);
        appendNotice(state, describedAction.tone, describedAction.headline,
          { detail: describedAction.detail, refusal: describedAction });
        return { handled: true, refusal: describedAction };
      }

      case 'permission-answer-refused': {
        const describedAnswer = describeRefusal('permission-answer', frame.reason);
        // The card was settled optimistically the moment the person clicked, so a
        // refusal has to put it back: an ask Orbit never delivered is still pending for
        // the agent, and a card reading "You allowed this" would be a lie in Orbit's
        // own chrome. The frame carries no requestId, so this window's own record of
        // the click is what identifies the card.
        const reverted = revertLastAnswerAttempt(state);
        appendNotice(state, describedAnswer.tone, describedAnswer.headline,
          { detail: describedAnswer.detail, refusal: describedAnswer });
        return {
          handled: true,
          refusal: describedAnswer,
          revertedRequestId: reverted ? reverted.ask.ask.requestId : null,
        };
      }

      case 'input-refused': {
        // Raw keystrokes on a conversation channel. A renderer that sends these has a
        // bug, and the backend refuses loudly rather than degrading; so does this. The
        // `detail` stays the raw reason the server stated — the tested contract — and
        // the named description rides alongside it for surfaces that want the sentence.
        const describedInput = describeRefusal('input', frame.reason);
        appendNotice(state, NOTICE_TONES.WARN, 'Orbit refused a keystroke on this session.',
          { detail: String(frame.reason || 'unknown'), refusal: describedInput });
        return { handled: true, refusal: describedInput };
      }

      case 'exit': {
        state.ended = true;
        state.exit = {
          exitCode: frame.exitCode === undefined ? null : frame.exitCode,
          signal: frame.signal === undefined ? null : frame.signal,
        };
        supersedeOpenAsks(state, 'session-ended');
        appendItem(state, { kind: ITEM_KINDS.SEPARATOR, text: 'ended' });
        return { handled: true };
      }

      case 'ended': {
        state.ended = true;
        supersedeOpenAsks(state, 'session-ended');
        return { handled: true };
      }

      default:
        return { handled: false };
    }
  }

  function applyChrome(state, chrome) {
    if (!chrome || typeof chrome !== 'object') return;
    if (chrome.channelMode) state.channelMode = chrome.channelMode;
    if (chrome.billing) state.billing = chrome.billing;
    // `null` on the chrome means not known. It must not overwrite a limit we were
    // told about, and it must never be read as healthy.
    if (chrome.rateLimit) state.rateLimit = chrome.rateLimit;
    if (chrome.context && typeof chrome.context === 'object') state.context = chrome.context;
    if (chrome.continuation && typeof chrome.continuation === 'object') state.continuation = chrome.continuation;
  }

  function registerAsk(state, ask) {
    if (!ask || typeof ask !== 'object' || typeof ask.requestId !== 'string') return null;
    if (state.asksByRequestId[ask.requestId]) return state.asksByRequestId[ask.requestId];
    dropLiveProse(state);
    const item = appendItem(state, {
      kind: ITEM_KINDS.ASK,
      // Stored WHOLE and by reference. See RULE 1.
      ask,
      status: 'pending',
      outcome: null,
      reason: null,
      undelivered: false,
      // Settled asks start compact. The renderer can expand this same broker record
      // on demand, preserving the exact approved arguments without re-rendering them.
      expanded: false,
    });
    state.asksByRequestId[ask.requestId] = item;
    return item;
  }

  function supersedeOpenAsks(state, reason) {
    for (const item of state.items) {
      if (item.kind === ITEM_KINDS.ASK && item.status === 'pending') {
        item.status = 'superseded';
        item.reason = reason;
      }
    }
  }

  /**
   * Record the user's decision locally, so the card stops offering buttons the broker
   * would now refuse. The wire message itself is built by the caller and carries
   * `requestId` and `decision` and nothing else — there is no field for the subject
   * because no code path would read one.
   *
   */
  function settleAsk(state, requestId, decision) {
    const item = state.asksByRequestId[requestId];
    if (!item || item.status !== 'pending') return null;
    if (DECISIONS.indexOf(decision) < 0) return null;
    item.status = decision;
    // Remembered so a `permission-answer-refused` can put this exact card back to
    // pending. That frame carries only a reason, so without this the surface would go
    // on showing a decision the broker never accepted.
    state.lastAnswerAttempt = { ask: item, decision };
    return item;
  }

  /**
   * Undo the optimistic settle after the broker refused the answer.
   *
   * Only ever un-settles the card THIS window last clicked, and only while it still
   * carries that click. It never touches a card the broker actually answered, because
   * `permission-answered` clears the attempt before this can run.
   */
  function revertLastAnswerAttempt(state) {
    const attempt = state.lastAnswerAttempt;
    state.lastAnswerAttempt = null;
    if (!attempt || !attempt.ask) return null;
    if (attempt.ask.status !== attempt.decision) return null;
    attempt.ask.status = 'pending';
    attempt.ask.outcome = null;
    attempt.ask.reason = null;
    return attempt;
  }

  function pendingAsks(state) {
    return state.items.filter(item => item.kind === ITEM_KINDS.ASK && item.status === 'pending');
  }

  /**
   * Rate-limit facts as display facts. NOT prose about the future.
   *
   * `null` in, `null` out: an absent rate limit is NOT KNOWN, and a surface that
   * rendered it as healthy would be inventing a fact. `resetsAt` is carried exactly
   * as the AGENT said it, never interpreted, and nothing here says when a block will
   * lift or suggests the user caused it (audit-018 §11).
   */
  function describeRateLimit(facts) {
    if (!facts || typeof facts !== 'object') return null;
    const status = facts.status === undefined ? null : facts.status;
    const refuses = facts.refusesRatherThanSpends === true;
    const resetsAt = facts.resetsAt === undefined ? null : facts.resetsAt;
    if (status === 'allowed') {
      return {
        tone: NOTICE_TONES.QUIET,
        headline: 'Plan limit in normal range.',
        detail: null,
        resetsAt,
        refusesRatherThanSpends: refuses,
      };
    }
    return {
      tone: NOTICE_TONES.WARN,
      headline: status
        ? 'Your plan window is ' + String(status) + '.'
        : 'The agent reported a plan-limit state.',
      // The reassuring half of an otherwise alarming state, and it must not be lost.
      detail: refuses
        ? 'The agent refuses further work rather than spending beyond your plan.'
        : null,
      resetsAt,
      refusesRatherThanSpends: refuses,
    };
  }

  /**
   * A tool card's label.
   *
   * The DECODER is forbidden from naming anything (audit-018 §12) — this is the
   * renderer, where naming belongs. It still names only what the agent itself said:
   * the tool's own name, and the value of one input field echoed verbatim. It never
   * counts, summarises or interprets, because a label that said "Read 2 files" when
   * the agent read three would be a confident lie in Orbit's chrome.
   */
  const PRIMARY_INPUT_FIELDS = Object.freeze([
    'file_path', 'path', 'command', 'pattern', 'url', 'query', 'notebook_path',
  ]);

  function toolCardLabel(item) {
    const name = item && item.name ? String(item.name) : null;
    return name || 'Tool call';
  }

  function toolCardMeta(item) {
    const input = item && item.input;
    if (!input || typeof input !== 'object') return null;
    for (const field of PRIMARY_INPUT_FIELDS) {
      const value = input[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  }

  function toolCardArgs(item, maxLength = 180) {
    if (!item || item.input == null) return null;
    const text = stringifyUnread(item.input).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return text.length > maxLength ? text.slice(0, Math.max(0, maxLength - 1)) + '…' : text;
  }

  function toolCardElapsedMs(item) {
    if (!item || !Number.isFinite(item.startedAt) || !Number.isFinite(item.endedAt)) return null;
    return Math.max(0, item.endedAt - item.startedAt);
  }

  /**
   * A tool card's status.
   *
   * `pending` is unchanged: a tool card built straight from the authoritative
   * `assistant` message, with no result yet, has not started as far as the surface
   * can prove — that is the existing, tested meaning and it must not shift.
   *
   * `running` is new and narrower: it names only a card that started life from a
   * mid-turn `content_block_start` announcement (`streamAnnounced`) and has not yet
   * received its `tool_result`. The distinction is real, not cosmetic — a person
   * watching a card announced mid-turn is watching something happen; a person seeing
   * a card that simply has not been described as finished yet is in the older,
   * end-of-turn state this file always had.
   */
  function toolCardStatus(item) {
    if (!item || !item.result) return item && item.streamAnnounced ? 'running' : 'pending';
    return item.result.isError === true ? 'failed' : 'ok';
  }

  /**
   * The unedited text a tool card expands to.
   *
   * Both halves are the agent's own bytes, rendered as text and never interpreted.
   * `content` can be a string or the block array the protocol also permits; anything
   * else is stringified rather than guessed at.
   */
  function toolRawText(item) {
    const lines = [];
    if (item && item.input != null) {
      lines.push('input:');
      lines.push(stringifyUnread(item.input));
    }
    if (item && item.result) {
      lines.push(item.result.isError ? 'output (the agent marked this an error):' : 'output:');
      lines.push(readToolResultContent(item.result.content));
    }
    return lines.join('\n');
  }

  /**
   * An agent reply as plain text for the clipboard.
   *
   * The surface renders exactly two inline forms (`**bold**` and `code`), so those are
   * the only markup there is to take off. Line breaks are kept as the agent wrote them,
   * the text inside a code span or a fenced block is copied exactly (a `**` inside code
   * stays a `**`), and the fence lines themselves are dropped.
   */
  function proseCopyText(text) {
    const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let fenced = false;
    for (const line of lines) {
      if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
      if (fenced) { out.push(line); continue; }
      out.push(line.split(/(`[^`]+`)/).map((part) => {
        if (/^`[^`]+`$/.test(part)) return part.slice(1, -1);
        return part.replace(/\*\*([^*]+)\*\*/g, '$1');
      }).join(''));
    }
    return out.join('\n');
  }

  /**
   * What the Copy button puts on the clipboard for one item. A person's own message is
   * copied as typed; an agent reply goes through `proseCopyText`. Anything else has no
   * Copy button and yields null.
   */
  function copyTextForItem(item) {
    if (!item) return null;
    if (item.kind === ITEM_KINDS.USER) return String(item.text == null ? '' : item.text);
    if (item.kind === ITEM_KINDS.PROSE) return proseCopyText(item.text);
    return null;
  }

  function readToolResultContent(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((block) => {
        if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
        return stringifyUnread(block);
      }).join('\n');
    }
    return stringifyUnread(content);
  }

  function stringifyUnread(value) {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
  }

  root.OrbitAgentSessionConversation = Object.freeze({
    ITEM_KINDS,
    DECISIONS,
    NOTICE_TONES,
    createConversation,
    reduceFrame,
    appendUserTurn,
    markLastUserTurnRefused,
    settleAsk,
    revertLastAnswerAttempt,
    pendingAsks,
    REFUSABLE_ACTIONS,
    REFUSAL_REASONS,
    describeRefusal,
    refusedActionOf,
    noteRefusal,
    describeRateLimit,
    assistantReplayKey,
    toolCardLabel,
    toolCardMeta,
    toolCardArgs,
    toolCardElapsedMs,
    toolCardStatus,
    toolRawText,
    proseCopyText,
    copyTextForItem,
    appendHandoffPointer,
    readToolResultContent,
    CONTEXT_NAVIGATOR_THRESHOLDS,
    contextNavigatorTone,
    turnsForNavigator,
  });
}(typeof globalThis !== 'undefined' ? globalThis : window));
