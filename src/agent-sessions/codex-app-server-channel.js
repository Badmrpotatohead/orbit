// ============================================================
// Orbit — Agent Sessions Codex app-server channel (Codex as a conversation)
// ============================================================
// A JSON-RPC client over `codex app-server`'s stdio, normalised into the SAME wire
// vocabulary `structured-channel.js` and `acp-channel.js` produce, so the conversation
// renderer reads one vocabulary and never learns a third protocol.
//
// EVERY SHAPE BELOW WAS MEASURED, NOT READ FROM A SPECIFICATION. The frames are
// committed under `context/audits/appserver-samples/` and the gate table is
// `context/audits/audit-051-codex-app-server.md` (prompt #7641, codex-cli 0.155.0,
// 2026-09-18). A shape this file decodes that is not in a sample is a defect — the same
// bar `acp-channel.js` is held to, and for the same reason.
// Live's opt-in RPC mode uses the official account/thread protocol; its separate
// fixture and authenticated smoke evidence is recorded in apollo-live-codex-8218.md.
//
// ── THIS IS NOT THE INTERACTIVE CODEX CLI, AND IT DOES NOT PRETEND TO BE ────────
//
// `codex app-server` is a separate, vendor-experimental mode. MEASURED_INTERACTION_CHANNELS
// in recorded-outcomes.js still records what audit-038 measured — that Codex's ordinary
// interactive mode offers no structured channel — and that finding is not overturned here.
// What this module adds is a SECOND, separately recorded surface with its own measured
// values, offered beside the terminal rather than replacing it. The terminal stays
// available and stays Codex's default until the operator chooses otherwise.
//
// ── THE ONE DEFENCE THIS PROTOCOL NEEDS, AND WHY IT IS HERE ─────────────────────
//
// MEASURED (audit-051 gate 6, and it is the Codex answer to audit-045's Finding 2): an
// `approval_policy = "never"` in Codex's OWN config silently removes every approval
// request — the command runs and Orbit is never asked. That is exactly the bypass
// audit-045 found for Claude Code's `permissions.allow`.
//
// It is also DEFEATED here, which the Claude path could not do: `thread/start` takes an
// `approvalPolicy` parameter, the per-thread value wins over the config file, and the
// response ECHOES the policy that was actually resolved. So this module pins the policy
// on every thread and treats an echo that does not match as a CHANNEL FAULT rather than
// as a Session quietly running without asks. Two runs prove both halves:
// `appserver-codex-allow-rule-pinned` (config says never, Orbit pins untrusted, 1 ask)
// and `appserver-codex-allow-rule-unpinned` (config says never, Orbit pins nothing, 0
// asks, command ran).
//
// ── WHAT THIS CLIENT REFUSES TO DO FOR THE AGENT ────────────────────────────────
//
// app-server can ask its client to read the clock, elicit input, or answer for an MCP
// server. Orbit answers every request that is not an approval with a JSON-RPC error, for
// the reason acp-channel.js gives: a client-side capability is a second, ungoverned path
// that no Orbit invariant covers. Approvals are the sole exception because answering one
// is the entire point of permission-broker.js — and even then this module only carries
// the answer, it never composes one.

import { spawn } from '../managed-child-process.js';

import { createStructuredStreamDecoder, STRUCTURED_KINDS } from './structured-stream.js';

/** Diagnostics only, matching the other two channels. Agent-controlled text. */
const STDERR_RETAIN_BYTES = 16 * 1024;

/** The one JSON-RPC error code this client sends: it declares no client capabilities. */
const RPC_METHOD_NOT_FOUND = -32601;

/** The prefix on every Orbit request id for an app-server approval ask. */
const ASK_ID_PREFIX = 'codex-perm:';

/**
 * The approval policy Orbit pins on every thread, and the reason it is a constant.
 *
 * `untrusted` is app-server's strictest setting: every command that is not on its own
 * trusted list raises an approval request. Orbit does not offer a looser one, because
 * the looser ones are the config bypass above, expressed as a parameter.
 */
export const PINNED_APPROVAL_POLICY = 'untrusted';

/** The sandbox posture Orbit asks for. MEASURED: echoed back as `workspaceWrite`. */
export const DEFAULT_SANDBOX_MODE = 'workspace-write';

/**
 * The approval methods this client will answer. Everything else that arrives as a
 * request is refused — see the header.
 *
 * The three `item/*` names are the v2 protocol's; `execCommandApproval` and
 * `applyPatchApproval` are the legacy pair app-server still declares in `ServerRequest`.
 * Both are listed because a decoder that knew only the names its own probe happened to
 * produce would silently stop asking the moment the server fell back to the older shape.
 */
export const APPROVAL_METHODS = Object.freeze([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'execCommandApproval',
  'applyPatchApproval',
]);

const APPROVAL_METHOD_SET = new Set(APPROVAL_METHODS);

/**
 * The decision this client sends for a human's answer, per approval method.
 *
 * ALLOW NEVER SELECTS A STANDING GRANT. `acceptForSession` and
 * `acceptWithExecpolicyAmendment` both widen the answer past the one thing the person
 * looked at — the first for the rest of the Session, the second by writing a rule into
 * Codex's own execpolicy. Orbit holds no permission policy, so it selects the
 * once-only decision and nothing else. This is the same rule `selectPermissionOption`
 * applies to ACP's `allow_always`, written here as a table because app-server's
 * decisions are per-method rather than offered per-ask.
 */
export const APPROVAL_DECISIONS = Object.freeze({
  'item/commandExecution/requestApproval': Object.freeze({ allow: 'accept', deny: 'cancel' }),
  'item/fileChange/requestApproval': Object.freeze({ allow: 'accept', deny: 'decline' }),
  execCommandApproval: Object.freeze({ allow: 'approved', deny: 'denied' }),
  applyPatchApproval: Object.freeze({ allow: 'approved', deny: 'denied' }),
});

/**
 * Build the JSON-RPC result for one answered approval.
 *
 * `item/permissions/requestApproval` is the odd one out: its response carries the
 * granted PERMISSIONS rather than a decision word. Orbit echoes back exactly the
 * permission set the agent asked for when the human allowed, and an empty grant when
 * they denied — it never composes a permission the agent did not request, which is the
 * same "copy the ask, compose nothing" rule the ACP translation follows.
 */
export function approvalResult(method, behaviour, params) {
  const allow = behaviour !== 'deny';
  if (method === 'item/permissions/requestApproval') {
    return { permissions: allow ? (params?.permissions ?? null) : null, scope: 'turn' };
  }
  const table = APPROVAL_DECISIONS[method];
  if (!table) return null;
  return { decision: allow ? table.allow : table.deny };
}

/**
 * The tool card name for one item. The agent's own words where it has them, never
 * invented, and never the raw item type dressed up as a command.
 */
function toolNameFor(item) {
  if (item?.type === 'commandExecution') return 'Shell';
  if (item?.type === 'fileChange') return 'Edit';
  if (item?.type === 'mcpToolCall') {
    const server = typeof item.server === 'string' ? item.server : '';
    const tool = typeof item.tool === 'string' ? item.tool : '';
    return [server, tool].filter(Boolean).join('.') || 'MCP tool';
  }
  if (item?.type === 'dynamicToolCall') return typeof item.tool === 'string' && item.tool ? item.tool : 'Tool';
  if (item?.type === 'webSearch') return 'Web search';
  return null;
}

/**
 * The arguments a tool card shows, copied from the item and nothing else.
 *
 * `null` for an item type whose arguments are not a shape a card can read; the card
 * then shows the name alone rather than a fabricated argument list.
 */
function toolInputFor(item) {
  if (item?.type === 'commandExecution') {
    return { command: item.command ?? null, cwd: item.cwd ?? null, actions: item.commandActions ?? null };
  }
  if (item?.type === 'fileChange') return { changes: item.changes ?? null };
  if (item?.type === 'mcpToolCall') return item.arguments ?? null;
  if (item?.type === 'dynamicToolCall') return item.arguments ?? null;
  if (item?.type === 'webSearch') return { query: item.query ?? null, action: item.action ?? null };
  return null;
}

/** The tool result a card shows once the item finished. Agent-written, never judged. */
function toolResultFor(item) {
  if (item?.type === 'commandExecution') {
    return { output: item.aggregatedOutput ?? null, exitCode: item.exitCode ?? null, status: item.status ?? null };
  }
  if (item?.type === 'fileChange') return { changes: item.changes ?? null, status: item.status ?? null };
  if (item?.type === 'mcpToolCall') return item.error ?? item.result ?? null;
  if (item?.type === 'dynamicToolCall') return item.contentItems ?? null;
  if (item?.type === 'webSearch') return item.results ?? null;
  return null;
}

/** Item types that become a tool card. Everything else is prose, bookkeeping, or dropped. */
const TOOL_ITEM_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch']);

/**
 * Did this item FAIL? The agent's own status word decides, never Orbit.
 *
 * An item whose status app-server did not set is not reported as an error: "we do not
 * know yet" and "it failed" are different facts and a card that conflated them would
 * show a red result for every tool that simply has no status field.
 */
function itemFailed(item) {
  const status = typeof item?.status === 'string' ? item.status : '';
  if (item?.type === 'commandExecution') {
    if (status && status !== 'completed') return true;
    return Number.isFinite(item?.exitCode) && item.exitCode !== 0;
  }
  if (item?.type === 'dynamicToolCall') return item?.success === false;
  if (item?.type === 'mcpToolCall') return Boolean(item?.error) || (Boolean(status) && status !== 'completed');
  return Boolean(status) && status !== 'completed' && status !== 'success';
}

/**
 * Normalise one parsed app-server frame into decoded events in `structured-stream.js`'s
 * vocabulary.
 *
 * PURE and separated from the transport for the reason the other two decoders are: this
 * is where a hostile or merely changed agent stream reaches Orbit, and it must be
 * testable against a saved sample without spawning anything.
 */
export function createCodexAppServerNormaliser({
  onClientRequest = null,
  onThreadCreated = null,
  onTurnStarted = null,
  onApprovalPolicyMismatch = null,
} = {}) {
  /** Orbit ask id -> the agent's own jsonrpc id, method, and the params it sent. */
  const asks = new Map();
  /** jsonrpc ids Orbit minted, so a response can be told from a notification. */
  let handshakeIds = { initialize: null, threadStart: null };
  const turnRequests = new Set();
  let pendingInterrupt = null;
  // The agent's streamed prose for the message being built, and the id it arrived under.
  let pendingText = '';
  let pendingTextItemId = null;
  // Tool items already announced, so a `completed` for an item whose `started` was never
  // seen still gets a card rather than a result with nothing above it.
  const announcedTools = new Set();

  function statusEvent(reason, event = null) {
    return { kind: STRUCTURED_KINDS.STATUS, event, permissionAsk: false, reason };
  }

  function textChunkEvent(text, itemId) {
    return {
      kind: STRUCTURED_KINDS.DELTA,
      // Not part of the fold's vocabulary; read only by the flush below, which needs to
      // give the finished message the identity the agent used for its chunks.
      codexItemId: typeof itemId === 'string' && itemId ? itemId : null,
      event: {
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      },
      permissionAsk: false,
      reason: 'codex-agent-message-delta',
    };
  }

  function toolUseEvent(itemId, name, input, reason) {
    return {
      kind: STRUCTURED_KINDS.ASSISTANT,
      event: {
        type: 'assistant',
        // No `message.id`: replay suppression keys on it, and app-server re-sends the
        // same item under `started` and then `completed` with more of it each time.
        message: { role: 'assistant', content: [{ type: 'tool_use', id: itemId, name, input }] },
      },
      permissionAsk: false,
      reason,
    };
  }

  function toolResultEvent(itemId, isError, content) {
    return {
      kind: STRUCTURED_KINDS.USER,
      event: {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: itemId, is_error: isError, content }] },
      },
      permissionAsk: false,
      reason: 'codex-tool-item-completed',
    };
  }

  /**
   * Turn the prose streamed so far into the AUTHORITATIVE assistant message.
   *
   * Unlike ACP, app-server DOES send a finished message — `item/completed` with an
   * `agentMessage` carrying the full text. So the flush here exists for the narrower
   * case the samples show: a tool card, an approval card or the end of the turn
   * arriving while deltas are still outstanding. Emitting the accumulated prose in
   * front of them keeps the fold's live item from being dropped unrendered.
   */
  function flushAgentText(reason) {
    if (!pendingText) return null;
    const text = pendingText;
    const itemId = pendingTextItemId;
    pendingText = '';
    pendingTextItemId = null;
    return {
      kind: STRUCTURED_KINDS.ASSISTANT,
      event: {
        type: 'assistant',
        message: {
          ...(itemId ? { id: itemId } : {}),
          role: 'assistant',
          content: [{ type: 'text', text }],
        },
      },
      permissionAsk: false,
      reason: reason || 'codex-agent-message-flush',
    };
  }

  /**
   * An approval request, turned into the ONE shape `permission-broker.js` registers.
   *
   * Every field is copied from the agent's own message and nothing is composed. The
   * agent's jsonrpc id may legitimately be 0 — it WAS 0 in the committed sample, the
   * first ask of the probe run — so the guard checks for undefined/null rather than
   * truthiness. A truthiness check would drop the first ask of every Session.
   */
  function normaliseApproval(frame) {
    const rpcId = frame?.id;
    const method = frame.method;
    const params = frame?.params && typeof frame.params === 'object' ? frame.params : null;
    if (rpcId === undefined || rpcId === null || !params) {
      return { kind: STRUCTURED_KINDS.UNKNOWN, event: null, permissionAsk: false, reason: 'codex-approval-malformed' };
    }
    const askId = `${ASK_ID_PREFIX}${String(rpcId)}`;
    asks.set(askId, { rpcId, method, params });
    const toolUseId = typeof params.itemId === 'string' ? params.itemId
      : (typeof params.callId === 'string' ? params.callId : null);
    return {
      kind: STRUCTURED_KINDS.PERMISSION_ASK,
      event: {
        type: 'control_request',
        request_id: askId,
        request: {
          subtype: 'can_use_tool',
          tool_name: method === 'item/fileChange/requestApproval' ? 'Edit'
            : (method === 'item/permissions/requestApproval' ? 'Permissions' : 'Shell'),
          display_name: typeof params.reason === 'string' && params.reason ? params.reason : null,
          // THE APPROVAL SUBJECT, verbatim. This is what the card shows and what the
          // register echoes back; it is never re-read from the client.
          input: approvalSubject(method, params),
          tool_use_id: toolUseId,
        },
      },
      permissionAsk: true,
      reason: `codex-${method}`,
    };
  }

  function normaliseItem(frame, phase) {
    const item = frame?.params?.item;
    const type = typeof item?.type === 'string' ? item.type : '';
    const id = typeof item?.id === 'string' ? item.id : null;
    if (!type) return statusEvent('codex-item-without-type');

    if (type === 'agentMessage') {
      if (phase === 'started') return statusEvent('codex-agent-message-started');
      const text = typeof item.text === 'string' ? item.text : '';
      // The streamed copy of this very message is now superseded by the authoritative
      // one, so it is discarded rather than emitted twice.
      pendingText = '';
      pendingTextItemId = null;
      if (!text) return statusEvent('codex-agent-message-empty');
      return {
        kind: STRUCTURED_KINDS.ASSISTANT,
        event: {
          type: 'assistant',
          message: { ...(id ? { id } : {}), role: 'assistant', content: [{ type: 'text', text }] },
        },
        permissionAsk: false,
        reason: `codex-agent-message-${typeof item.phase === 'string' ? item.phase : 'complete'}`,
      };
    }

    // REASONING IS NOT THE ANSWER. Same decision as the ACP thought chunk: rendering the
    // agent's private working-out through the prose path would put it on screen as if it
    // were what the agent said. Measured, named, deliberately not shown.
    if (type === 'reasoning') return statusEvent('codex-reasoning-not-rendered');

    // RULE 2 of the fold: the agent may not author the user's words. app-server echoes
    // the user's own message back as an item; it is dropped for the same reason a
    // `user`-typed text block is dropped in the stream-json fold.
    if (type === 'userMessage') return statusEvent('codex-user-message-not-rendered');

    if (TOOL_ITEM_TYPES.has(type)) {
      if (!id) return statusEvent(`codex-${type}-without-id`);
      const events = [];
      const flushed = flushAgentText('codex-agent-message-before-tool');
      if (flushed) events.push(flushed);
      if (phase === 'started' || !announcedTools.has(id)) {
        announcedTools.add(id);
        events.push(toolUseEvent(id, toolNameFor(item), toolInputFor(item), `codex-${type}-${phase}`));
      }
      if (phase === 'completed') {
        // A completed item carries the fuller command and arguments the announcement
        // could not know yet. `absorbAssistantBlocks` reconciles them onto the SAME card
        // by id, so this is a fill-in, never a second card.
        events.push(toolUseEvent(id, toolNameFor(item), toolInputFor(item), `codex-${type}-completed-input`));
        events.push(toolResultEvent(id, itemFailed(item), toolResultFor(item)));
        announcedTools.delete(id);
      }
      return events;
    }

    return statusEvent(`codex-item-${type}-${phase}`);
  }

  function classifyFrame(frame) {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      return { kind: STRUCTURED_KINDS.MALFORMED, event: null, permissionAsk: false, reason: 'codex-frame-not-an-object' };
    }
    const method = typeof frame.method === 'string' ? frame.method : '';

    // ── Agent -> client REQUESTS (they carry an id and expect an answer) ──
    if (method && frame.id !== undefined && frame.id !== null) {
      if (APPROVAL_METHOD_SET.has(method)) return normaliseApproval(frame);
      if (typeof onClientRequest === 'function') onClientRequest(frame);
      return statusEvent(`codex-client-request-refused-${method}`);
    }

    // ── Agent -> client NOTIFICATIONS ──
    if (method === 'item/agentMessage/delta') {
      const text = typeof frame?.params?.delta === 'string' ? frame.params.delta : '';
      return text ? textChunkEvent(text, frame?.params?.itemId) : statusEvent('codex-agent-message-delta-empty');
    }
    if (method === 'item/started') return normaliseItem(frame, 'started');
    if (method === 'item/completed') return normaliseItem(frame, 'completed');
    if (method === 'account/rateLimits/updated') {
      return { kind: STRUCTURED_KINDS.RATE_LIMIT, event: { type: 'rate_limit_event', rateLimits: frame?.params?.rateLimits ?? null }, permissionAsk: false, reason: 'codex-rate-limits-updated' };
    }
    if (method === 'turn/started') {
      // The turn identity an interrupt has to name. Read here, from the agent's own
      // notification, rather than guessed by the transport from the order of frames.
      const turnId = typeof frame?.params?.turn?.id === 'string' ? frame.params.turn.id : null;
      if (turnId && typeof onTurnStarted === 'function') onTurnStarted(turnId);
      return statusEvent('codex-turn-started');
    }
    if (method === 'turn/completed') {
      const status = typeof frame?.params?.turn?.status === 'string' ? frame.params.turn.status : null;
      const events = [];
      const flushed = flushAgentText('codex-agent-message-before-turn-end');
      if (flushed) events.push(flushed);
      // A cancelled turn is how app-server answers a stop. If Orbit had one
      // outstanding, that — and only that — settles it, matched on the id ORBIT minted
      // so an agent cannot clear an interrupt Orbit never sent.
      if (pendingInterrupt && status === 'interrupted') {
        events.push({
          kind: STRUCTURED_KINDS.CONTROL_ACK,
          event: { type: 'control_response', response: { request_id: pendingInterrupt, subtype: 'success' } },
          permissionAsk: false,
          acknowledgedRequestId: pendingInterrupt,
          reason: 'codex-turn-interrupted',
        });
        pendingInterrupt = null;
      }
      events.push({
        kind: STRUCTURED_KINDS.RESULT,
        event: { type: 'result', subtype: status || 'unspecified', usage: frame?.params?.turn?.usage ?? null },
        permissionAsk: false,
        reason: `codex-turn-${status || 'unspecified'}`,
      });
      return events;
    }
    if (method) return statusEvent(`codex-notification-${method}`);

    // ── Responses to requests ORBIT sent ──
    if (frame.id === undefined) {
      return { kind: STRUCTURED_KINDS.UNKNOWN, event: null, permissionAsk: false, reason: 'codex-frame-without-method-or-id' };
    }
    if (frame.error) {
      // A refused handshake is fatal and the transport turns it into a fault; a refused
      // turn is the agent declining, which the person must be told about. The id and
      // code only — the agent wrote the message text.
      return {
        kind: STRUCTURED_KINDS.STATUS,
        event: null,
        permissionAsk: false,
        reason: `codex-error-${frame.error?.code ?? 'unknown'}`,
        codexError: { id: frame.id, code: frame.error?.code ?? null },
      };
    }
    if (frame.id === handshakeIds.initialize) {
      // The agent's own account of what it is. Read to decide what Orbit may CLAIM,
      // never to grant anything. `codexHome` is the configuration directory app-server
      // ACTUALLY resolved, which is how a shared-login Session's disclosure can be
      // checked against the directory the child really used.
      return {
        kind: STRUCTURED_KINDS.INIT,
        event: {
          type: 'system',
          subtype: 'init',
          codexAppServer: true,
          userAgent: frame.result?.userAgent ?? null,
          codexHome: frame.result?.codexHome ?? null,
          platformOs: frame.result?.platformOs ?? null,
        },
        permissionAsk: false,
        reason: 'codex-initialize-result',
      };
    }
    if (frame.id === handshakeIds.threadStart) {
      const threadId = typeof frame.result?.thread?.id === 'string' ? frame.result.thread.id : null;
      const resolvedPolicy = frame.result?.approvalPolicy ?? null;
      if (threadId && typeof onThreadCreated === 'function') onThreadCreated(threadId, frame.result);
      // THE DEFENCE, checked rather than assumed. See the header: a config file can
      // remove every approval request, and the per-thread pin is what stops it. An echo
      // that does not match the pin means the Session would run without asks, so it is
      // reported as a fault instead of being rendered as a working conversation.
      if (resolvedPolicy !== PINNED_APPROVAL_POLICY && typeof onApprovalPolicyMismatch === 'function') {
        onApprovalPolicyMismatch(resolvedPolicy);
      }
      return {
        kind: STRUCTURED_KINDS.INIT,
        event: {
          type: 'system',
          subtype: 'init',
          codexAppServer: true,
          codexThreadId: threadId,
          approvalPolicy: resolvedPolicy,
          sandbox: frame.result?.sandbox ?? null,
          // Present ONLY when the agent declared one. Absent means "this agent did not
          // report a model", which the chrome states in those words.
          ...(typeof frame.result?.model === 'string' && frame.result.model ? { model: frame.result.model } : {}),
        },
        permissionAsk: false,
        reason: 'codex-thread-start-result',
      };
    }
    if (turnRequests.has(frame.id)) {
      turnRequests.delete(frame.id);
      // `turn/start` answers immediately with the turn's identity; the turn itself ends
      // at `turn/completed`. Settling the conversation here would close a turn that has
      // not begun streaming.
      return statusEvent('codex-turn-accepted');
    }
    // A response to something Orbit did not send, or to an approval answer (which is a
    // response, not a request, and gets no reply). Nothing renders it.
    return statusEvent('codex-response-unmatched');
  }

  return {
    expectHandshake({ initializeId, threadStartId }) {
      handshakeIds = { initialize: initializeId, threadStart: threadStartId };
    },
    expectTurn(id) { turnRequests.add(id); },
    expectInterrupt(requestId) { pendingInterrupt = String(requestId || ''); },
    askTransport(askId) { return asks.get(askId) || null; },
    forgetAsk(askId) { asks.delete(askId); },

    /**
     * Classify one parsed frame. Returns one decoded event, an array of them, or null
     * when the frame carries nothing a Session needs.
     *
     * The wrapper is where streamed prose is accumulated. It is here rather than inside
     * each branch so a future protocol member cannot be added without it applying.
     */
    classify(frame) {
      const answer = classifyFrame(frame);
      const list = Array.isArray(answer) ? answer.filter(Boolean) : (answer ? [answer] : []);
      const out = [];
      for (const entry of list) {
        if (entry.kind === STRUCTURED_KINDS.DELTA) {
          const chunk = entry.event?.event?.delta?.text;
          if (typeof chunk === 'string') pendingText += chunk;
          if (entry.codexItemId) pendingTextItemId = entry.codexItemId;
          out.push(entry);
          continue;
        }
        if (entry.kind === STRUCTURED_KINDS.PERMISSION_ASK) {
          const flushed = flushAgentText('codex-agent-message-before-approval');
          if (flushed) out.push(flushed);
        }
        out.push(entry);
      }
      return out.length === 1 ? out[0] : out;
    },
  };
}

/**
 * The verbatim subject of one approval, per method. Copied, never composed.
 *
 * Exported because the audit's gate-4 table is expressed against it and a test asserts
 * the card shows the agent's own command rather than a summary of it.
 */
export function approvalSubject(method, params) {
  if (method === 'item/commandExecution/requestApproval') {
    return {
      command: params?.command ?? null,
      cwd: params?.cwd ?? null,
      actions: params?.commandActions ?? null,
      availableDecisions: params?.availableDecisions ?? null,
    };
  }
  if (method === 'execCommandApproval') {
    return { command: params?.command ?? null, cwd: params?.cwd ?? null, actions: params?.parsedCmd ?? null };
  }
  if (method === 'item/fileChange/requestApproval') return { grantRoot: params?.grantRoot ?? null };
  if (method === 'applyPatchApproval') return { changes: params?.changes ?? params?.fileChanges ?? null };
  if (method === 'item/permissions/requestApproval') {
    return { permissions: params?.permissions ?? null, cwd: params?.cwd ?? null };
  }
  return null;
}

/**
 * Spawn `codex app-server` and drive the client half of the protocol.
 *
 * Returns the same handle shape `spawnStructuredChannel` and `spawnAcpChannel` return,
 * so `session-runtime.js` swaps one for another and every invariant expressed against
 * the structured channel — one writer, no keystrokes, the epoch fence — holds unchanged.
 */
export function spawnCodexAppServerChannel({
  command,
  args = [],
  cwd,
  env,
  model = null,
  sandboxMode = DEFAULT_SANDBOX_MODE,
  onEvent = null,
  onExit = null,
  onChannelFault = null,
  maxLineBytes,
  // Live uses the same process/decoder/one writer, with an awaited RPC handshake.
  // The default Agent Sessions normaliser and approval broker remain unchanged.
  rpcMode = false,
} = {}) {
  let stderrTail = '';
  let faulted = false;
  let nextRequestId = 1;
  let codexThreadId = null;
  let currentTurnId = null;
  let handshakeComplete = false;
  const pendingRpc = new Map();
  function rejectRpc(reason) {
    for (const entry of pendingRpc.values()) entry.reject(Object.assign(new Error(reason), { code: reason }));
    pendingRpc.clear();
  }
  // Minted before the stream is wired up, because the fault check in `emit` reads them.
  const initializeId = nextRequestId++;
  const threadStartId = nextRequestId++;

  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  function fault(reason) {
    if (faulted) return;
    faulted = true;
    rejectRpc('CODEX_CONNECTION_LOST');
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
    catch { return { ok: false, reason: 'codex-frame-not-serialisable' }; }
    stdin.write(line);
    // The boolean is backpressure, exactly as on the other two channels.
    return { ok: true };
  }

  const normaliser = createCodexAppServerNormaliser({
    onClientRequest: (frame) => {
      writeFrame({
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: RPC_METHOD_NOT_FOUND, message: 'Orbit declares no client capability for this request.' },
      });
    },
    onThreadCreated: (threadId) => {
      codexThreadId = threadId;
      handshakeComplete = true;
    },
    onTurnStarted: (turnId) => { currentTurnId = turnId; },
    // A Session whose approvals were silently disabled is worse than one that failed to
    // start: it looks like it is working. See the header.
    onApprovalPolicyMismatch: (resolved) => {
      fault(`codex-approval-policy-not-pinned:${resolved ?? 'absent'}`);
    },
  });

  const decoder = createStructuredStreamDecoder({
    ...(maxLineBytes ? { maxLineBytes } : {}),
    classify: (parsed) => rpcMode
      ? { kind: STRUCTURED_KINDS.STATUS, event: parsed, permissionAsk: false }
      : normaliser.classify(parsed),
  });

  function emit(events) {
    for (const event of events) {
      if (rpcMode && [STRUCTURED_KINDS.MALFORMED, STRUCTURED_KINDS.OVERSIZED].includes(event.kind)) {
        fault('codex-rpc-malformed');
        continue;
      }
      if (rpcMode && pendingRpc.has(event.event?.id) && !event.event?.method) {
        const frame = event.event, entry = pendingRpc.get(frame.id);
        pendingRpc.delete(frame.id);
        if (frame.error) {
          // Provider error text can contain credentials. Classify, then discard it.
          const text = JSON.stringify(frame.error).toLowerCase();
          const code = /quota|usage.?limit|rate.?limit|429/.test(text) ? 'CODEX_QUOTA_EXHAUSTED'
            : /unauthor|auth|401|token|login/.test(text) ? 'CODEX_AUTH_REQUIRED'
              : /model/.test(text) ? 'CODEX_MODEL_UNAVAILABLE' : 'CODEX_RPC_FAILED';
          entry.reject(Object.assign(new Error(code), { code }));
        } else entry.resolve(frame.result);
        continue;
      }
      // A REFUSED HANDSHAKE IS A CHANNEL FAULT, not a status line — the same reasoning
      // acp-channel.js gives. A refused turn is not: the agent declined one thing and
      // the conversation is still alive.
      const errored = event?.codexError?.id;
      if (errored !== undefined && (errored === initializeId || errored === threadStartId)) {
        fault(`codex-handshake-refused:${event.codexError.code ?? 'unknown'}`);
      }
      // Remember the turn currently in flight, so an interrupt can name it. Read from
      // Orbit's own decoded event rather than from a field the agent could re-send.
      if (event?.kind === STRUCTURED_KINDS.RESULT) currentTurnId = null;
      if (typeof onEvent !== 'function') continue;
      try { onEvent(event); } catch { /* a consumer fault is not a channel fault */ }
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { emit(decoder.push(chunk)); });
  child.stdout.on('end', () => { emit(decoder.end()); if (rpcMode) fault('stdout-ended'); });
  child.stdout.on('error', () => { emit(decoder.end()); });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-STDERR_RETAIN_BYTES); });
  child.stderr.on('error', () => { /* diagnostics only */ });

  child.stdin.on('error', (error) => { fault(`stdin-error:${error?.code || 'unknown'}`); });
  child.stdin.on('close', () => { fault('stdin-closed'); });

  child.on('error', (error) => { fault(`spawn-error:${error?.code || 'unknown'}`); });
  child.on('exit', (exitCode, signal) => {
    rejectRpc('CODEX_CONNECTION_LOST');
    if (typeof onExit === 'function') {
      try { onExit({ exitCode, signal }); } catch { /* teardown must complete regardless */ }
    }
  });

  // ── The handshake ───────────────────────────────────────────────────────────
  //
  // `initialize`, then the `initialized` notification the protocol requires, then
  // `thread/start`. All three go out at once: responses are matched by id and
  // app-server answers in order, and a Session that could not create a thread is
  // faulted rather than left looking like an agent that never spoke.
  if (!rpcMode) {
    normaliser.expectHandshake({ initializeId, threadStartId });
    const initSent = writeFrame({
      jsonrpc: '2.0',
      id: initializeId,
      method: 'initialize',
      params: {
        clientInfo: { name: 'orbit', title: 'Orbit Agent Sessions', version: '1' },
        // Experimental API members are NOT requested. Orbit decodes only what its
        // committed samples contain, and asking for more surface than the audit covers is
        // how a decoder ends up written from a specification.
        capabilities: { experimentalApi: false },
      },
    });
    if (initSent.ok) {
      writeFrame({ jsonrpc: '2.0', method: 'initialized' });
      writeFrame({
        jsonrpc: '2.0',
        id: threadStartId,
        method: 'thread/start',
        params: {
          cwd,
          // Pinned, not defaulted. See the header — this is the whole gate-6 defence.
          approvalPolicy: PINNED_APPROVAL_POLICY,
          sandbox: sandboxMode,
          ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}),
        },
      });
    } else {
      fault(`codex-handshake-unwritable:${initSent.reason}`);
    }
  }

  return {
    child,
    pid: child.pid,
    // The launch state machine calls this stage `pty_bound`. There is no PTY here; the
    // identity says what was actually bound and names the protocol, so a reconciled row
    // can be told from a stream-json or ACP one.
    ptyIdentity: `codex-app-server:${child.pid}`,
    startIdentity: null,
    jobGroupIdentity: null,
    request(method, params = {}) {
      if (!rpcMode) return Promise.reject(new Error('RPC mode required'));
      const id = nextRequestId++;
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject });
        const sent = writeFrame({ jsonrpc: '2.0', id, method, params });
        if (!sent.ok) {
          pendingRpc.delete(id);
          reject(Object.assign(new Error('CODEX_CONNECTION_LOST'), { code: 'CODEX_CONNECTION_LOST' }));
        }
      });
    },
    sendRpc(frame) { return rpcMode ? writeFrame({ jsonrpc: '2.0', ...frame }) : { ok: false }; },

    /**
     * Re-encode ONE canonical Orbit envelope as app-server JSON-RPC and write it.
     *
     * The broker built the line; this only changes its clothes. Three kinds are
     * encodable and everything else is refused, which is what keeps "the caller
     * supplies content, never structure" true one layer further down.
     */
    writeLine(line) {
      let envelope;
      try { envelope = JSON.parse(String(line)); }
      catch { return { ok: false, reason: 'codex-envelope-unparsable' }; }
      if (!envelope || typeof envelope !== 'object') return { ok: false, reason: 'codex-envelope-not-an-object' };

      if (envelope.type === 'user') {
        if (!handshakeComplete || !codexThreadId) return { ok: false, reason: 'codex-thread-not-ready' };
        const blocks = Array.isArray(envelope.message?.content) ? envelope.message.content : [];
        const text = blocks
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('');
        if (!text) return { ok: false, reason: 'codex-user-message-empty' };
        const id = nextRequestId++;
        normaliser.expectTurn(id);
        return writeFrame({
          jsonrpc: '2.0',
          id,
          method: 'turn/start',
          params: { threadId: codexThreadId, input: [{ type: 'text', text }] },
        });
      }

      if (envelope.type === 'control_response') {
        const askId = envelope.response?.request_id;
        const transport = typeof askId === 'string' ? normaliser.askTransport(askId) : null;
        if (!transport) return { ok: false, reason: 'codex-ask-not-outstanding' };
        const behaviour = envelope.response?.response?.behavior === 'deny' ? 'deny' : 'allow';
        const result = approvalResult(transport.method, behaviour, transport.params);
        if (!result) {
          // Refuse rather than approximate. The broker reports this as settled but
          // undelivered, which is the truth the person must be shown.
          return { ok: false, reason: `codex-no-${behaviour}-decision-for-${transport.method}` };
        }
        normaliser.forgetAsk(askId);
        return writeFrame({ jsonrpc: '2.0', id: transport.rpcId, result });
      }

      if (envelope.type === 'control_request' && envelope.request?.subtype === 'interrupt') {
        if (!handshakeComplete || !codexThreadId) return { ok: false, reason: 'codex-thread-not-ready' };
        normaliser.expectInterrupt(String(envelope.request_id || ''));
        const id = nextRequestId++;
        return writeFrame({
          jsonrpc: '2.0',
          id,
          method: 'turn/interrupt',
          params: { threadId: codexThreadId, ...(currentTurnId ? { turnId: currentTurnId } : {}) },
        });
      }

      return { ok: false, reason: `codex-envelope-unencodable-${String(envelope.type || 'untyped')}` };
    },

    /** Diagnostics for a launch that misbehaved. Agent-controlled text; never authority. */
    get stderrTail() { return stderrTail; },
    get decoderState() { return decoder.state; },
    get codexThreadId() { return codexThreadId; },
    get handshakeComplete() { return handshakeComplete; },

    kill(signal) {
      rejectRpc('CODEX_CONNECTION_LOST');
      try { child.kill(signal); return { ok: true }; }
      catch (error) { return { ok: false, reason: `kill-failed:${error?.code || 'unknown'}` }; }
    },
  };
}
