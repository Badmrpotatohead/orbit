// ============================================================
// Orbit — Agent Sessions structured stream decoder (untrusted agent output)
// ============================================================
// Turns the agent CLI's newline-delimited JSON stdout into a closed vocabulary of
// events. It is the structured-mode counterpart to reading PTY bytes, and it carries
// the same trust posture: everything arriving here is AGENT-CONTROLLED and is never
// authority for anything. A `control_request` is not permission to do something; it
// is a report that the agent asked, which trusted code then decides about.
//
// WHY THIS IS ITS OWN MODULE, AND PURE. Two reasons, both learned from the byte path.
//
// First, it must be testable without a live agent. The lesson from the parity work is
// that anything only exercisable by spawning a real CLI ends up under-tested, and
// this is the one place a hostile or merely broken stream reaches Orbit.
//
// Second, `src/agent-stream-contract.js` is NOT this and must not be mistaken for it.
// That module deliberately SUPPRESSES Claude protocol JSON from the diagnostic feed
// (`isClaudeProtocolJson` -> `return null`) — correct for the queue path, where the
// structured stream is noise. Audit-017 measured all 46 captured events classifying as
// raw-only through it. This module is the opposite: it exists to keep those events.
//
// WHAT A HOSTILE STREAM CAN DO, AND WHAT IT CANNOT
//
// The agent writes this stream. A model, a tool, a repository file echoed into output,
// or a compromised CLI can therefore choose its contents. So:
//
//   - A line is bounded. An unterminated megabyte cannot grow the buffer without
//     limit; past the cap the line is DROPPED and the decoder resynchronises at the
//     next newline. It does not truncate-and-parse, because a truncated JSON object
//     that happens to parse would be a fabricated event.
//   - Malformed JSON is reported, never thrown. A decoder that throws on bad input
//     hands the agent a way to kill its own Supervisor.
//   - Classification is structural only. No field is trusted to mean anything beyond
//     "this is the shape of a permission ask" — whether one may be shown, and what
//     answering it does, belongs to permission-broker.js.
//   - Nothing here writes, decides, or has a database handle.
//
// The event kinds below are the inventory audit-017 §2.4 measured against a real
// stream, not a guess at the protocol.

/** Closed classification vocabulary. Everything lands in exactly one of these. */
export const STRUCTURED_KINDS = Object.freeze({
  INIT: 'init',
  STATUS: 'status',
  RATE_LIMIT: 'rate_limit',
  DELTA: 'delta',
  ASSISTANT: 'assistant',
  USER: 'user',
  PERMISSION_ASK: 'permission_ask',
  CONTROL: 'control',
  // The agent acknowledging a control_request ORBIT sent — today, only an interrupt.
  // Everything on this stream is agent-written, so a control_response here is always
  // an answer to us, never one of ours echoed back.
  CONTROL_ACK: 'control_ack',
  RESULT: 'result',
  UNKNOWN: 'unknown',
  MALFORMED: 'malformed',
  OVERSIZED: 'oversized',
});

// Generous for a long assistant turn, small enough that a runaway line cannot matter.
// The largest event in the real captured stream was three orders of magnitude below this.
const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;

/**
 * Classify one already-parsed event. Structural only — see the header.
 *
 * Returns `{ kind, event, permissionAsk }`. `permissionAsk` is true ONLY for the exact
 * shape permission-broker.js accepts, so a caller cannot accidentally route an
 * `interrupt` control request into the permission register by checking `type` alone.
 */
export function classifyStructuredEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { kind: STRUCTURED_KINDS.MALFORMED, event: null, permissionAsk: false, reason: 'event-not-an-object' };
  }
  const type = typeof event.type === 'string' ? event.type : '';
  const subtype = typeof event.subtype === 'string' ? event.subtype : '';

  if (type === 'control_request') {
    const isAsk = event?.request?.subtype === 'can_use_tool';
    return {
      kind: isAsk ? STRUCTURED_KINDS.PERMISSION_ASK : STRUCTURED_KINDS.CONTROL,
      event,
      permissionAsk: isAsk,
      reason: isAsk ? 'can-use-tool' : `control-request-${event?.request?.subtype || 'unknown'}`,
    };
  }
  if (type === 'system') {
    const kind = subtype === 'init' ? STRUCTURED_KINDS.INIT : STRUCTURED_KINDS.STATUS;
    return { kind, event, permissionAsk: false, reason: `system-${subtype || 'unspecified'}` };
  }
  if (type === 'rate_limit_event') {
    return { kind: STRUCTURED_KINDS.RATE_LIMIT, event, permissionAsk: false, reason: 'rate-limit' };
  }
  if (type === 'stream_event') {
    return {
      kind: STRUCTURED_KINDS.DELTA,
      event,
      permissionAsk: false,
      reason: `stream-${typeof event?.event?.type === 'string' ? event.event.type : 'unspecified'}`,
    };
  }
  if (type === 'control_response') {
    return {
      kind: STRUCTURED_KINDS.CONTROL_ACK,
      event,
      permissionAsk: false,
      // The id this acknowledges. Read structurally and used only to settle Orbit's own
      // outstanding request — never treated as authority for anything.
      acknowledgedRequestId: typeof event?.response?.request_id === 'string' ? event.response.request_id : null,
      reason: `control-response-${event?.response?.subtype || 'unspecified'}`,
    };
  }
  if (type === 'assistant') return { kind: STRUCTURED_KINDS.ASSISTANT, event, permissionAsk: false, reason: 'assistant' };
  if (type === 'user') return { kind: STRUCTURED_KINDS.USER, event, permissionAsk: false, reason: 'user' };
  if (type === 'result') {
    return { kind: STRUCTURED_KINDS.RESULT, event, permissionAsk: false, reason: `result-${subtype || 'unspecified'}` };
  }
  return { kind: STRUCTURED_KINDS.UNKNOWN, event, permissionAsk: false, reason: `type-${type || 'absent'}` };
}

/**
 * Rate-limit facts a Session has to be able to explain.
 *
 * audit-017 §2.2: `overageStatus: "rejected"` means a hit limit REFUSES rather than
 * silently spending money. A Session that stops for that reason must say so, so the
 * fact is lifted out here rather than left for a renderer to dig for.
 */
export function readRateLimitFacts(event) {
  const info = event?.rate_limit_info;
  if (!info || typeof info !== 'object') return null;
  return Object.freeze({
    rateLimitType: info.rateLimitType ?? null,
    status: info.status ?? null,
    overageStatus: info.overageStatus ?? null,
    // Whatever the agent said it is. Displayed, never relied on.
    resetsAt: info.resetsAt ?? null,
    refusesRatherThanSpends: info.overageStatus === 'rejected',
  });
}

/**
 * Billing posture from the session's own `system:init`, per audit-017 §2.2.
 *
 * Two independent signals, and BOTH must hold: no API key in play, and a five-hour
 * window, which is the subscription's window rather than API metering. One signal
 * alone would be a guess, and this is a claim the product makes to the user.
 */
export function readBillingPosture(initEvent, rateLimitEvent) {
  const apiKeySource = initEvent?.apiKeySource ?? null;
  const rateLimitType = rateLimitEvent?.rate_limit_info?.rateLimitType ?? null;
  return Object.freeze({
    apiKeySource,
    rateLimitType,
    readsAsSubscription: apiKeySource === 'none' && rateLimitType === 'five_hour',
  });
}

/**
 * A bounded NDJSON decoder.
 *
 * `push(chunk)` returns every event the chunk completed. It never throws, and it
 * never retains more than one partial line.
 *
 * `classify` EXISTS SO A SECOND PROTOCOL CAN REUSE THE HOSTILE-INPUT RULES RATHER THAN
 * COPY THEM. Everything above this line — the byte cap, the resynchronise-at-newline
 * behaviour, the refusal to parse a truncated object, the dropped trailing partial —
 * is about an untrusted stream, not about Claude Code's vocabulary. `acp-channel.js`
 * decodes JSON-RPC rather than Claude envelopes, and a second decoder for it would be
 * a second place for those rules to drift. So the FRAMING stays here and only the
 * classifier is injected; the default is unchanged and no existing caller passes one.
 */
export function createStructuredStreamDecoder({
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  classify = classifyStructuredEvent,
} = {}) {
  let buffer = '';
  // Set after a line exceeds the cap: everything up to the next newline belongs to
  // that abandoned line and must be discarded rather than parsed as a new one.
  let resynchronising = false;
  const counters = { lines: 0, parsed: 0, malformed: 0, oversized: 0 };

  function decodeLine(line) {
    const text = line.trim();
    if (!text) return null;
    counters.lines += 1;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      counters.malformed += 1;
      // No payload is carried out with a malformed line. A caller that logged it
      // would be logging agent-chosen bytes into Orbit's own diagnostics.
      return { kind: STRUCTURED_KINDS.MALFORMED, event: null, permissionAsk: false, reason: 'json-parse-failed' };
    }
    counters.parsed += 1;
    // An injected classifier is trusted code, but a THROW from one must not become a
    // stream that stops: the agent chose the bytes that reached it, so a shape it did
    // not expect is an agent-controlled input, not a bug worth killing a Session over.
    try {
      return classify(parsed);
    } catch {
      counters.malformed += 1;
      return { kind: STRUCTURED_KINDS.MALFORMED, event: null, permissionAsk: false, reason: 'classifier-threw' };
    }
  }

  return {
    push(chunk) {
      const events = [];
      buffer += String(chunk ?? '');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (resynchronising) {
          // The newline that ends an abandoned oversized line. Resume normally after it.
          resynchronising = false;
          continue;
        }
        const decoded = decodeLine(line);
        // An injected classifier may answer with none, one, or several events for one
        // line: an ACP `tool_call_update` that both names a tool and carries its output
        // is genuinely two things a conversation renders. The default classifier always
        // answers with exactly one, so its behaviour is unchanged.
        if (Array.isArray(decoded)) { for (const one of decoded) { if (one) events.push(one); } }
        else if (decoded) events.push(decoded);
      }
      if (Buffer.byteLength(buffer) > maxLineBytes) {
        counters.oversized += 1;
        buffer = '';
        resynchronising = true;
        events.push({
          kind: STRUCTURED_KINDS.OVERSIZED,
          event: null,
          permissionAsk: false,
          reason: `line-exceeded-${maxLineBytes}-bytes`,
        });
      }
      return events;
    },

    /**
     * Flush at end of stream.
     *
     * A trailing partial line is DROPPED, not parsed. The process died mid-line, so
     * whatever it was is incomplete by definition — and an incomplete object that
     * happens to parse is exactly the fabricated event this decoder must not emit.
     */
    end() {
      const pending = buffer;
      buffer = '';
      if (!pending.trim() || resynchronising) return [];
      return [{
        kind: STRUCTURED_KINDS.MALFORMED,
        event: null,
        permissionAsk: false,
        reason: 'stream-ended-mid-line',
      }];
    },

    get state() {
      return Object.freeze({ buffered: buffer.length, resynchronising, counters: { ...counters } });
    },
  };
}

/**
 * Pull the content blocks out of an `assistant` or `user` event.
 *
 * WHY THIS EXISTS. The stream classifies at message-envelope granularity: one `assistant`
 * event, one `user` event. The design's conversation surface needs finer structure than
 * that — prose separately from tool calls, and each tool call matched to its result — so
 * that a tool card can exist at all. Without this the renderer would have to reach into
 * raw agent JSON itself, which is exactly the "parse it in the UI" pattern the whole
 * structured mode exists to avoid.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not name anything. The design's tool-card
 * labels ("Read 2 files", "Changed 2 files +8 -15", "Ran the visual tests — 1 failed")
 * are RENDERING, and composing them here would put product copy in a decoder — the same
 * mistake as inventing rate-limit prose in the runtime. This returns structure; the
 * surface decides what to call it.
 *
 * It also interprets nothing. `input` and `content` are handed back as the agent wrote
 * them, unread. A decoder that started summarising a tool's arguments would be one step
 * from a decoder that got a summary wrong.
 *
 * `toolUseId` is the correlation key: a `tool_use` block's `id`, a `tool_result` block's
 * `tool_use_id`, and a permission ask's `toolUseId` are all the same value, which is how
 * an approval card, a tool card and its output line up without anything guessing.
 */
export function readMessageBlocks(event) {
  const message = event?.message;
  const content = Array.isArray(message?.content) ? message.content : [];
  const text = [];
  const toolUses = [];
  const toolResults = [];

  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      text.push(block.text);
      continue;
    }
    if (block.type === 'tool_use') {
      toolUses.push(Object.freeze({
        toolUseId: typeof block.id === 'string' ? block.id : null,
        name: typeof block.name === 'string' ? block.name : null,
        // The literal arguments, unread. See the header.
        input: block.input ?? null,
      }));
      continue;
    }
    if (block.type === 'tool_result') {
      toolResults.push(Object.freeze({
        toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : null,
        // The agent's own flag. Orbit does not decide whether a tool failed.
        isError: block.is_error === true,
        content: block.content ?? null,
      }));
    }
  }

  return Object.freeze({
    role: typeof message?.role === 'string' ? message.role : null,
    text: Object.freeze(text),
    toolUses: Object.freeze(toolUses),
    toolResults: Object.freeze(toolResults),
  });
}

/**
 * True when an event carries anything a conversation surface would render.
 *
 * A turn produces plenty of envelopes that are pure protocol bookkeeping. Answering
 * "is there anything here for a person" once, here, keeps that judgement out of the
 * renderer and out of the runtime.
 */
export function carriesRenderableContent(decoded) {
  if (!decoded) return false;
  if (decoded.kind === STRUCTURED_KINDS.PERMISSION_ASK) return true;
  if (decoded.kind !== STRUCTURED_KINDS.ASSISTANT && decoded.kind !== STRUCTURED_KINDS.USER) return false;
  const blocks = readMessageBlocks(decoded.event);
  return blocks.text.length > 0 || blocks.toolUses.length > 0 || blocks.toolResults.length > 0;
}
