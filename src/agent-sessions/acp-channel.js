// ============================================================
// Orbit — Agent Sessions ACP channel (the conversation surface for ACP runners)
// ============================================================
// An Agent Client Protocol client over a runner's stdio, normalised into the SAME wire
// vocabulary `structured-channel.js` produces. It exists so the conversation view is
// the Agent Session surface for every runner that speaks a bidirectional protocol, not
// only for the one whose protocol happens to be Claude Code's stream-json.
//
// EVERY SHAPE BELOW WAS MEASURED, NOT READ FROM A SPECIFICATION. The samples are
// committed under `context/audits/acp-samples/` and the frame table is
// `context/audits/audit-043-acp-client-agent-sessions.md`. A shape this file decodes
// that is not in a sample is a defect: the whole reason the audit exists is that a
// decoder written from documentation looks exactly like a decoder written from
// evidence right up until the first real turn.
//
// ── WHY THE FOLD DOES NOT CHANGE ────────────────────────────────────────────────
//
// `src/modules/agent-session-conversation.js` renders one vocabulary: `delta`,
// `assistant`, `user`, `permission-ask`, `result`. ACP has a different one:
// `session/update` notifications with a `sessionUpdate` discriminator, a
// `session/request_permission` JSON-RPC request, a `session/prompt` response carrying
// `stopReason`. Translating HERE rather than in the renderer is the whole design: the
// fold stays pure, DOM-free and runner-agnostic, and there is exactly one place per
// protocol where an agent's own words are given a shape Orbit understands.
//
// ── WHY THE BROKERS DO NOT CHANGE EITHER ────────────────────────────────────────
//
// `message-broker.js` builds every protocol envelope itself, because a channel that
// accepted a caller-supplied envelope would let an untrusted renderer forge a
// permission approval. That rule is not weakened here. This module is a CODEC placed
// UNDER the broker: the broker writes its canonical Orbit envelope, and `writeLine`
// re-encodes it as JSON-RPC. Three envelope kinds are encodable and everything else is
// refused, so the renderer still cannot reach the wire with a structure of its own —
// it can only hand the broker text, a request id, and one of two decisions.
//
// ── THE PERMISSION RULE, RESTATED FOR THIS PROTOCOL ─────────────────────────────
//
// An ACP permission request is a JSON-RPC request whose `params.toolCall` describes the
// call and whose `params.options` are the answers the AGENT offered. Orbit registers
// an ask built ONLY from that message, and answers by choosing from the agent's OWN
// options list. Two consequences that are decisions, not details:
//
//   - `allow` selects the option the agent marked `allow_once`. It NEVER selects
//     `allow_always`. Orbit holds no permission policy and does not stand grants open;
//     selecting the broader option would make Orbit a second permission authority over
//     a decision the agent already owns.
//   - If the agent offered no option of the kind the human's answer needs, the answer
//     is REFUSED rather than approximated. The broker then reports it undelivered,
//     which is the honest outcome; picking "the nearest option" would authorise
//     something nobody looked at.
//
// ── WHAT THIS CLIENT REFUSES TO DO FOR THE AGENT ────────────────────────────────
//
// ACP lets an agent ask its client to read files, write files and run terminals on its
// behalf. Orbit declares none of those capabilities and answers any such request with a
// JSON-RPC error. A Session's filesystem authority is the child process's own, governed
// by the workspace it was launched in; a client-side file writer would be a second,
// ungoverned path to the disk that no Orbit invariant covers.

import { spawn } from '../managed-child-process.js';

import { createStructuredStreamDecoder, STRUCTURED_KINDS } from './structured-stream.js';

// Diagnostics only, matching structured-channel.js. Agent-controlled text, never authority.
const STDERR_RETAIN_BYTES = 16 * 1024;

/** The one JSON-RPC error code this client sends: it declares no client capabilities. */
const RPC_METHOD_NOT_FOUND = -32601;

/**
 * What Orbit tells the agent it can do for it.
 *
 * Every capability is FALSE, and that is the security posture rather than an
 * unfinished feature: see the header. `terminal` is absent for the same reason.
 */
export const ACP_CLIENT_CAPABILITIES = Object.freeze({
  fs: Object.freeze({ readTextFile: false, writeTextFile: false }),
});

/** The protocol version Orbit's samples were taken against. */
export const ACP_PROTOCOL_VERSION = 1;

/** The prefix on every Orbit request id for an ACP permission ask. */
const ASK_ID_PREFIX = 'acp-perm:';

/**
 * Normalise one ACP JSON-RPC frame into decoded events in `structured-stream.js`'s
 * vocabulary.
 *
 * PURE, and separated from the transport for the same reason the NDJSON decoder is:
 * this is where a hostile or merely changed agent stream reaches Orbit, and it must be
 * testable against a saved sample without spawning anything.
 *
 * `context` is the mutable correlation state the transport owns — the outstanding
 * request ids Orbit minted. Nothing is read from it that the agent could have written.
 */
export function createAcpNormaliser({ onClientRequest = null, onSessionCreated = null } = {}) {
  // jsonrpc id of a `session/prompt` Orbit sent -> the turn it belongs to. Needed so a
  // response can be told apart from a response to `initialize` or `session/new`, which
  // are not turns and must not close one.
  const promptRequests = new Map();
  // Orbit ask id -> the agent's own jsonrpc request id and the options IT offered.
  const asks = new Map();
  let handshakeIds = { initialize: null, sessionNew: null };
  // The agent's streamed prose for the message currently being built, and the id it
  // arrived under. See `flushAgentText` for why this has to exist.
  let pendingText = '';
  let pendingTextMessageId = null;
  // The Orbit-minted interrupt id awaiting the agent's answer, if any. Set by the
  // transport when it encodes a cancel; read once when the cancelled turn settles.
  let pendingInterruptId = null;

  function textChunkEvent(text, messageId) {
    return {
      kind: STRUCTURED_KINDS.DELTA,
      // Not part of the fold's vocabulary; read only by the flush above, which needs to
      // give the finished message the identity the agent used for its chunks.
      acpMessageId: typeof messageId === 'string' && messageId ? messageId : null,
      event: {
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      },
      permissionAsk: false,
      reason: 'acp-agent-message-chunk',
    };
  }

  /** An assistant envelope carrying one tool_use block, in the shape the fold reads. */
  function toolUseEvent(toolCallId, name, input, reason) {
    return {
      kind: STRUCTURED_KINDS.ASSISTANT,
      event: {
        type: 'assistant',
        // No `message.id`: replay suppression keys on it, and ACP re-sends the same
        // tool call under updates that legitimately carry more of it each time.
        // Deliberately no `message.model` either — a per-message model claim is a fact
        // ACP does not report here, and the one it DOES report is read from the
        // handshake instead. See `readDeclaredModel`.
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: toolCallId, name, input }],
        },
      },
      permissionAsk: false,
      reason,
    };
  }

  /** A user envelope carrying one tool_result block. RULE 2 in the fold: no text. */
  function toolResultEvent(toolCallId, isError, content) {
    return {
      kind: STRUCTURED_KINDS.USER,
      event: {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolCallId, is_error: isError, content }],
        },
      },
      permissionAsk: false,
      reason: 'acp-tool-call-completed',
    };
  }

  function statusEvent(reason, event = null) {
    return { kind: STRUCTURED_KINDS.STATUS, event, permissionAsk: false, reason };
  }

  /**
   * The tool name a card should carry.
   *
   * `kind` is ACP's own closed classification ("read", "execute", "edit"); `title` is
   * free text the agent composed and often becomes the command itself once the call is
   * underway. Prefer the title when there is one, because that is what a person reads,
   * and fall back to the kind. Nothing is invented when both are absent.
   */
  function toolName(update) {
    const title = typeof update?.title === 'string' && update.title.trim() ? update.title.trim() : null;
    const kind = typeof update?.kind === 'string' && update.kind.trim() ? update.kind.trim() : null;
    return title || kind || null;
  }

  /**
   * `session/update` — the one notification that carries everything a person reads.
   *
   * Measured members, from the samples: `agent_message_chunk`, `agent_thought_chunk`,
   * `tool_call`, `tool_call_update`, `usage_update`, `available_commands_update`.
   * The rest of the closed set is handled by name where the meaning is unambiguous and
   * left as STATUS otherwise — an unnamed member renders as nothing rather than as a
   * mystery row.
   */
  function normaliseSessionUpdate(update) {
    const kind = typeof update?.sessionUpdate === 'string' ? update.sessionUpdate : '';

    if (kind === 'agent_message_chunk') {
      const text = update?.content?.type === 'text' && typeof update.content.text === 'string'
        ? update.content.text : '';
      return text ? textChunkEvent(text, update?.messageId) : statusEvent('acp-agent-message-chunk-empty');
    }

    // REASONING IS NOT THE ANSWER, and the fold has no item for it. Rendering a thought
    // chunk through the prose path would put the agent's private working-out on screen
    // as if it were what the agent said. Measured, named, and deliberately not shown.
    if (kind === 'agent_thought_chunk') return statusEvent('acp-agent-thought-chunk-not-rendered');

    // RULE 2 of the fold, arriving over a different protocol: the agent may not author
    // the user's words. ACP lets an agent echo a user message back; it is dropped here
    // for exactly the reason a `user`-typed text block is dropped there.
    if (kind === 'user_message_chunk') return statusEvent('acp-user-message-chunk-not-rendered');

    if (kind === 'tool_call') {
      const id = typeof update?.toolCallId === 'string' ? update.toolCallId : null;
      if (!id) return statusEvent('acp-tool-call-without-id');
      return toolUseEvent(id, toolName(update), update?.rawInput ?? null, 'acp-tool-call');
    }

    if (kind === 'tool_call_update') {
      const id = typeof update?.toolCallId === 'string' ? update.toolCallId : null;
      if (!id) return statusEvent('acp-tool-call-update-without-id');
      const status = typeof update?.status === 'string' ? update.status : '';
      const events = [];
      // An update carries the fuller title and arguments the announcement could not
      // know yet. `absorbAssistantBlocks` reconciles them onto the SAME card by id,
      // so this is a fill-in, never a second card.
      const name = toolName(update);
      if (name || update?.rawInput != null) {
        events.push(toolUseEvent(id, name, update?.rawInput ?? null, `acp-tool-call-${status || 'update'}`));
      }
      if (status === 'completed' || status === 'failed') {
        // The agent's own flag. Orbit does not decide whether a tool failed.
        events.push(toolResultEvent(id, status === 'failed', update?.content ?? null));
      }
      return events.length ? events : statusEvent(`acp-tool-call-${status || 'update'}`);
    }

    if (kind === 'usage_update' || kind === 'available_commands_update'
      || kind === 'plan' || kind === 'current_mode_update') {
      return statusEvent(`acp-${kind}`);
    }
    return statusEvent(`acp-session-update-${kind || 'unnamed'}`);
  }

  /**
   * A permission request from the agent, turned into the ONE shape
   * `permission-broker.js` registers.
   *
   * Every field is copied from the agent's own message and nothing is composed. The
   * register then owns the record, and the answer is built from that record — which is
   * the invariant this translation must not quietly break by inventing a field.
   */
  function normalisePermissionRequest(frame) {
    const params = frame?.params;
    const toolCall = params?.toolCall;
    const options = Array.isArray(params?.options) ? params.options : [];
    // The agent's jsonrpc id may legitimately be 0 — the first sample used exactly
    // that. A truthiness check here would drop the first ask of every Session.
    const rpcId = frame?.id;
    if (rpcId === undefined || rpcId === null || !toolCall || typeof toolCall !== 'object') {
      return { kind: STRUCTURED_KINDS.UNKNOWN, event: null, permissionAsk: false, reason: 'acp-permission-request-malformed' };
    }
    const askId = `${ASK_ID_PREFIX}${String(rpcId)}`;
    asks.set(askId, { rpcId, options });
    return {
      kind: STRUCTURED_KINDS.PERMISSION_ASK,
      event: {
        type: 'control_request',
        request_id: askId,
        request: {
          subtype: 'can_use_tool',
          tool_name: typeof toolCall.kind === 'string' ? toolCall.kind : null,
          display_name: typeof toolCall.title === 'string' ? toolCall.title : null,
          // THE APPROVAL SUBJECT, verbatim. This is what the card shows and what the
          // register echoes back; it is never re-read from the client.
          input: toolCall.rawInput ?? null,
          tool_use_id: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : null,
        },
      },
      permissionAsk: true,
      reason: 'acp-session-request-permission',
    };
  }

  /**
   * Turn the prose streamed so far into the AUTHORITATIVE assistant message.
   *
   * THIS IS NOT AN OPTIMISATION AND SKIPPING IT LOSES THE AGENT'S REPLY. The fold keeps
   * one live, partial prose item while deltas arrive, and DROPS it the moment something
   * authoritative supersedes it — a finished assistant message, a tool card, an approval
   * card, or the end of the turn. Claude Code always sends that finished message before
   * any of those, so the live item is always replaced rather than deleted.
   *
   * ACP sends no such message: chunks are all there is. Without this flush, every reply
   * that ended a turn or was followed by a tool call would be silently removed from the
   * conversation at the moment it finished — a failure that looks like the agent going
   * quiet, with nothing anywhere saying so.
   *
   * So the chunks are accumulated and emitted as the finished message at exactly the
   * points the fold expects one. Nothing is composed: the text is the agent's own,
   * concatenated in arrival order and otherwise untouched.
   */
  function flushAgentText() {
    if (!pendingText) return null;
    const text = pendingText;
    const messageId = pendingTextMessageId;
    pendingText = '';
    pendingTextMessageId = null;
    return {
      kind: STRUCTURED_KINDS.ASSISTANT,
      event: {
        type: 'assistant',
        message: {
          // The agent's own message id when it gave one, so the fold's replay
          // suppression keys on a real identity rather than on nothing.
          ...(messageId ? { id: messageId } : {}),
          role: 'assistant',
          content: [{ type: 'text', text }],
        },
      },
      permissionAsk: false,
      reason: 'acp-agent-message-complete',
    };
  }

  return {
    /** Record the ids of the handshake requests so their responses can be recognised. */
    expectHandshake({ initializeId, sessionNewId }) {
      handshakeIds = { initialize: initializeId, sessionNew: sessionNewId };
    },
    /** Record that a `session/prompt` with this id is a turn. */
    expectPrompt(id) { promptRequests.set(id, true); },
    /** Record the Orbit-minted interrupt awaiting an answer. */
    expectInterrupt(requestId) { pendingInterruptId = requestId; },
    /** The agent's own request id and offered options for one registered ask. */
    askTransport(askId) { return asks.get(askId) || null; },
    forgetAsk(askId) { asks.delete(askId); },

    /**
     * Classify one parsed JSON-RPC frame. Returns one decoded event, an array of them,
     * or null when the frame carries nothing a Session needs.
     *
     * The wrapper is where streamed prose is accumulated and flushed. It is here rather
     * than inside each branch so that a future protocol member cannot be added without
     * the flush applying to it.
     */
    classify(frame) {
      const answer = classifyFrame(frame);
      const list = Array.isArray(answer) ? answer.filter(Boolean) : (answer ? [answer] : []);
      const out = [];
      for (const entry of list) {
        if (entry.kind === STRUCTURED_KINDS.DELTA) {
          const chunk = entry.event?.event?.delta?.text;
          if (typeof chunk === 'string') pendingText += chunk;
          if (entry.acpMessageId) pendingTextMessageId = entry.acpMessageId;
          out.push(entry);
          continue;
        }
        // Anything that is not a delta and not pure bookkeeping supersedes the live
        // prose item in the fold, so the finished message has to go in front of it.
        if (entry.kind !== STRUCTURED_KINDS.STATUS) {
          const flushed = flushAgentText();
          if (flushed) out.push(flushed);
        }
        out.push(entry);
      }
      return out.length === 1 ? out[0] : out;
    },
  };

  function classifyFrame(frame) {
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
        return { kind: STRUCTURED_KINDS.MALFORMED, event: null, permissionAsk: false, reason: 'acp-frame-not-an-object' };
      }
      const method = typeof frame.method === 'string' ? frame.method : '';

      // ── Agent -> client REQUESTS (they carry an id and expect an answer) ──
      if (method && frame.id !== undefined && frame.id !== null) {
        if (method === 'session/request_permission') return normalisePermissionRequest(frame);
        // Everything else the agent may ask Orbit to do for it is refused, by a client
        // that declared it cannot. See the header.
        if (typeof onClientRequest === 'function') onClientRequest(frame);
        return statusEvent(`acp-client-request-refused-${method}`);
      }

      // ── Agent -> client NOTIFICATIONS ──
      if (method === 'session/update') return normaliseSessionUpdate(frame?.params?.update);
      if (method) return statusEvent(`acp-notification-${method}`);

      // ── Responses to requests ORBIT sent ──
      if (frame.id === undefined) {
        return { kind: STRUCTURED_KINDS.UNKNOWN, event: null, permissionAsk: false, reason: 'acp-frame-without-method-or-id' };
      }
      if (frame.error) {
        // A refused handshake is fatal and the transport turns it into a fault; a
        // refused turn is the agent declining, which the person must be told about.
        return {
          kind: STRUCTURED_KINDS.STATUS,
          event: null,
          permissionAsk: false,
          reason: `acp-error-${frame.error?.code ?? 'unknown'}`,
          // The id and code only. The agent wrote the message text, and putting it in
          // Orbit's own chrome is what structured mode exists to avoid.
          acpError: { id: frame.id, code: frame.error?.code ?? null },
        };
      }
      if (frame.id === handshakeIds.initialize) {
        // The agent's own account of what it is: protocol version, capabilities, and
        // the name and version it calls itself. Read to decide what Orbit may CLAIM,
        // never to grant anything. `apiKeySource` is deliberately absent — ACP does not
        // report one, so the billing source stays UNKNOWN rather than being asserted.
        return {
          kind: STRUCTURED_KINDS.INIT,
          event: {
            type: 'system',
            subtype: 'init',
            acp: true,
            protocolVersion: frame.result?.protocolVersion ?? null,
            agentInfo: frame.result?.agentInfo ?? null,
            agentCapabilities: frame.result?.agentCapabilities ?? null,
            authMethods: frame.result?.authMethods ?? null,
          },
          permissionAsk: false,
          reason: 'acp-initialize-result',
        };
      }
      if (frame.id === handshakeIds.sessionNew) {
        const sessionId = typeof frame.result?.sessionId === 'string' ? frame.result.sessionId : null;
        if (sessionId && typeof onSessionCreated === 'function') onSessionCreated(sessionId, frame.result);
        const model = readDeclaredModel(frame.result);
        return {
          kind: STRUCTURED_KINDS.INIT,
          event: {
            type: 'system',
            subtype: 'init',
            acp: true,
            acpSessionId: sessionId,
            // Present ONLY when the agent declared one. Absent means "this agent did
            // not report a model", which the chrome states in those words rather than
            // calling it unavailable.
            ...(model ? { model } : {}),
          },
          permissionAsk: false,
          reason: 'acp-session-new-result',
        };
      }
      if (promptRequests.has(frame.id)) {
        promptRequests.delete(frame.id);
        const stopReason = typeof frame.result?.stopReason === 'string' ? frame.result.stopReason : null;
        const events = [];
        // A cancelled turn is how ACP answers a stop. If Orbit had one outstanding,
        // that — and only that — settles it, matched on the id ORBIT minted so an agent
        // cannot clear an interrupt Orbit never sent.
        if (pendingInterruptId && stopReason === 'cancelled') {
          events.push({
            kind: STRUCTURED_KINDS.CONTROL_ACK,
            event: { type: 'control_response', response: { request_id: pendingInterruptId, subtype: 'success' } },
            permissionAsk: false,
            acknowledgedRequestId: pendingInterruptId,
            reason: 'acp-turn-cancelled',
          });
          pendingInterruptId = null;
        }
        events.push({
          kind: STRUCTURED_KINDS.RESULT,
          event: { type: 'result', subtype: stopReason || 'unspecified', usage: frame.result?.usage ?? null },
          permissionAsk: false,
          reason: `acp-stop-${stopReason || 'unspecified'}`,
        });
        return events;
      }
    // A response to something Orbit did not send, or to a permission answer (which is
    // a response, not a request, and gets no reply). Nothing renders it.
    return statusEvent('acp-response-unmatched');
  }
}

/**
 * The model an ACP agent declared for a new session, or null.
 *
 * MEASURED: OpenCode reports it in `session/new`'s `configOptions` as the entry whose
 * `id` is `model`, with the current choice in `currentValue`. Nothing is inferred from
 * the options LIST — offering a model is not running it — and an agent that declares no
 * such option yields null, which the chrome renders as "model not reported by this
 * agent".
 */
export function readDeclaredModel(sessionNewResult) {
  const options = Array.isArray(sessionNewResult?.configOptions) ? sessionNewResult.configOptions : [];
  for (const option of options) {
    if (option?.id !== 'model') continue;
    const value = option?.currentValue;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Choose the option to select for a human's decision, from the options THE AGENT
 * OFFERED. Returns null when the agent offered nothing of that kind.
 *
 * `allow` never selects `allow_always`. See the header.
 */
export function selectPermissionOption(options, behaviour) {
  const list = Array.isArray(options) ? options : [];
  const wanted = behaviour === 'deny' ? ['reject_once', 'reject_always'] : ['allow_once'];
  for (const kind of wanted) {
    const match = list.find(option => option?.kind === kind && typeof option?.optionId === 'string');
    if (match) return match.optionId;
  }
  return null;
}

/**
 * Spawn a runner in ACP mode and drive the client half of the protocol.
 *
 * Returns the same handle shape `spawnStructuredChannel` returns, so
 * `session-runtime.js` swaps one for the other and every invariant expressed against
 * the structured channel — one writer, no keystrokes, the epoch fence — holds unchanged.
 */
export function spawnAcpChannel({
  command,
  args = [],
  cwd,
  env,
  onEvent = null,
  onExit = null,
  onChannelFault = null,
  maxLineBytes,
} = {}) {
  let stderrTail = '';
  let faulted = false;
  let nextRequestId = 1;
  let acpSessionId = null;
  let handshakeComplete = false;
  // Minted before the stream is wired up, because the fault check in `emit` reads them.
  const initializeId = nextRequestId++;
  const sessionNewId = nextRequestId++;

  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  function fault(reason) {
    if (faulted) return;
    faulted = true;
    if (typeof onChannelFault === 'function') {
      try { onChannelFault(reason); } catch { /* the fault report must never itself throw */ }
    }
  }

  /** The one place bytes leave Orbit on this channel. Never retries, never buffers. */
  function writeFrame(frame) {
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      return { ok: false, reason: 'stdin-not-writable' };
    }
    if (faulted) return { ok: false, reason: 'stdin-faulted' };
    let line;
    try { line = `${JSON.stringify(frame)}\n`; }
    catch { return { ok: false, reason: 'acp-frame-not-serialisable' }; }
    stdin.write(line);
    // The boolean is backpressure, exactly as on the structured channel.
    return { ok: true };
  }

  const normaliser = createAcpNormaliser({
    // Orbit declared it cannot read files, write files or run terminals for the agent.
    // Answering with an error rather than silence keeps the agent from hanging on a
    // request Orbit will never honour.
    onClientRequest: (frame) => {
      writeFrame({
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: RPC_METHOD_NOT_FOUND, message: 'Orbit declares no client capability for this request.' },
      });
    },
    onSessionCreated: (sessionId) => {
      acpSessionId = sessionId;
      handshakeComplete = true;
    },
  });

  const decoder = createStructuredStreamDecoder({
    ...(maxLineBytes ? { maxLineBytes } : {}),
    classify: (parsed) => normaliser.classify(parsed),
  });

  function emit(events) {
    for (const event of events) {
      // A REFUSED HANDSHAKE IS A CHANNEL FAULT, not a status line. Without this the
      // Session would sit attached to an agent that answered "no" and never speak
      // again, which looks exactly like a hang. A refused TURN is not a fault: the
      // agent declined one thing and the conversation is still alive.
      const errored = event?.acpError?.id;
      if (errored !== undefined && (errored === initializeId || errored === sessionNewId)) {
        fault(`acp-handshake-refused:${event.acpError.code ?? 'unknown'}`);
      }
      if (typeof onEvent !== 'function') continue;
      try { onEvent(event); } catch { /* a consumer fault is not a channel fault */ }
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { emit(decoder.push(chunk)); });
  child.stdout.on('end', () => { emit(decoder.end()); });
  child.stdout.on('error', () => { emit(decoder.end()); });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_RETAIN_BYTES);
  });
  child.stderr.on('error', () => { /* diagnostics only */ });

  child.stdin.on('error', (error) => { fault(`stdin-error:${error?.code || 'unknown'}`); });
  child.stdin.on('close', () => { fault('stdin-closed'); });

  child.on('error', (error) => { fault(`spawn-error:${error?.code || 'unknown'}`); });
  child.on('exit', (exitCode, signal) => {
    if (typeof onExit === 'function') {
      try { onExit({ exitCode, signal }); } catch { /* teardown must complete regardless */ }
    }
  });

  // ── The handshake, sent immediately and answered asynchronously ──────────────
  //
  // Both requests go out at once rather than the second waiting for the first, because
  // the responses are matched by id and ACP delivers them in order. A Session that
  // could not create one is faulted rather than left looking like an agent that never
  // spoke.
  normaliser.expectHandshake({ initializeId, sessionNewId });
  const initSent = writeFrame({
    jsonrpc: '2.0',
    id: initializeId,
    method: 'initialize',
    params: { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: ACP_CLIENT_CAPABILITIES },
  });
  if (initSent.ok) {
    writeFrame({
      jsonrpc: '2.0',
      id: sessionNewId,
      method: 'session/new',
      // `mcpServers` is empty on purpose: an Agent Session's tools are the CLI's own,
      // and handing it Orbit-configured servers would widen its reach beyond what the
      // recorded launch environment describes.
      params: { cwd, mcpServers: [] },
    });
  } else {
    fault(`acp-handshake-unwritable:${initSent.reason}`);
  }

  return {
    child,
    pid: child.pid,
    // The launch state machine calls this stage `pty_bound`. There is no PTY here
    // either; the identity says what was actually bound, and names the protocol so a
    // reconciled row can be told from a stream-json one.
    ptyIdentity: `acp:${child.pid}`,
    startIdentity: null,
    jobGroupIdentity: null,

    /**
     * Re-encode ONE canonical Orbit envelope as ACP and write it.
     *
     * The broker built the line; this only changes its clothes. Three kinds are
     * encodable and everything else is refused, which is what keeps "the caller
     * supplies content, never structure" true one layer further down.
     */
    writeLine(line) {
      let envelope;
      try { envelope = JSON.parse(String(line)); }
      catch { return { ok: false, reason: 'acp-envelope-unparsable' }; }
      if (!envelope || typeof envelope !== 'object') return { ok: false, reason: 'acp-envelope-not-an-object' };

      if (envelope.type === 'user') {
        if (!handshakeComplete || !acpSessionId) return { ok: false, reason: 'acp-session-not-ready' };
        const blocks = Array.isArray(envelope.message?.content) ? envelope.message.content : [];
        const text = blocks
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('');
        if (!text) return { ok: false, reason: 'acp-user-message-empty' };
        const id = nextRequestId++;
        normaliser.expectPrompt(id);
        return writeFrame({
          jsonrpc: '2.0',
          id,
          method: 'session/prompt',
          params: { sessionId: acpSessionId, prompt: [{ type: 'text', text }] },
        });
      }

      if (envelope.type === 'control_response') {
        const askId = envelope.response?.request_id;
        const transport = typeof askId === 'string' ? normaliser.askTransport(askId) : null;
        if (!transport) return { ok: false, reason: 'acp-ask-not-outstanding' };
        const behaviour = envelope.response?.response?.behavior === 'deny' ? 'deny' : 'allow';
        const optionId = selectPermissionOption(transport.options, behaviour);
        if (!optionId) {
          // Refuse rather than approximate. The broker reports this as settled but
          // undelivered, which is the truth the person must be shown.
          return { ok: false, reason: `acp-no-${behaviour}-option-offered` };
        }
        normaliser.forgetAsk(askId);
        return writeFrame({
          jsonrpc: '2.0',
          id: transport.rpcId,
          result: { outcome: { outcome: 'selected', optionId } },
        });
      }

      if (envelope.type === 'control_request' && envelope.request?.subtype === 'interrupt') {
        if (!handshakeComplete || !acpSessionId) return { ok: false, reason: 'acp-session-not-ready' };
        normaliser.expectInterrupt(String(envelope.request_id || ''));
        // A notification, not a request: ACP answers a cancel by settling the turn with
        // `stopReason: "cancelled"`, which is what the normaliser turns into the ack.
        return writeFrame({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
      }

      return { ok: false, reason: `acp-envelope-unencodable-${String(envelope.type || 'untyped')}` };
    },

    /** Diagnostics for a launch that misbehaved. Agent-controlled text; never authority. */
    get stderrTail() { return stderrTail; },
    get decoderState() { return decoder.state; },
    get acpSessionId() { return acpSessionId; },
    get handshakeComplete() { return handshakeComplete; },

    kill(signal) {
      try { child.kill(signal); return { ok: true }; }
      catch (error) { return { ok: false, reason: `kill-failed:${error?.code || 'unknown'}` }; }
    },
  };
}
