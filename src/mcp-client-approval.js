// ============================================================
// Orbit — Approval questions sent to the agent's own window (#8566)
// ============================================================
// An approval card (destructive-op-gate.js) can also be answered inside the
// MCP client that made the call, using MCP elicitation: Orbit sends
// `elicitation/create` on the open response stream of the tool call, the
// client shows the person a form, and its answer comes back as a separate POST
// carrying a JSON-RPC response.
//
// Orbit builds a fresh SDK server and transport for every POST, so the SDK's
// own request/response pairing cannot see that answer. This broker owns the
// pairing instead: request ids carry an Orbit prefix, each pending question is
// bound to the MCP session that was asked, and an answer from any other
// session is ignored.

import { randomBytes } from 'node:crypto';

export const CLIENT_APPROVAL_ID_PREFIX = 'orbit-approval-';

// Clients whose elicitation form is shown to a person, never to the model.
// Claude Code documents its dialog as the person's; other clients can be added
// with the vault key `approve_in_client_clients` (comma-separated names).
const DEFAULT_APPROVAL_CLIENT_MARKERS = ['claude'];

// An empty `elicitation: {}` means form mode (MCP 2025-11-25); a capability that
// lists modes must list `form`.
export function clientSupportsFormElicitation(capabilities) {
  const elicitation = capabilities?.elicitation;
  if (!elicitation || typeof elicitation !== 'object') return false;
  const modes = Object.keys(elicitation);
  if (modes.length === 0) return true;
  return Object.prototype.hasOwnProperty.call(elicitation, 'form');
}

export function isApprovalClientAllowed(clientInfo, extraNames = '') {
  const name = String(clientInfo?.name || '').trim().toLowerCase();
  if (!name) return false;
  const extra = String(extraNames || '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (extra.includes(name)) return true;
  return DEFAULT_APPROVAL_CLIENT_MARKERS.some((marker) => name.includes(marker));
}

// A POST body that is an answer to one of Orbit's questions rather than a call.
export function isClientApprovalResponse(message) {
  return Boolean(message)
    && typeof message === 'object'
    && !Array.isArray(message)
    && message.jsonrpc === '2.0'
    && message.method === undefined
    && typeof message.id === 'string'
    && message.id.startsWith(CLIENT_APPROVAL_ID_PREFIX)
    && (Object.prototype.hasOwnProperty.call(message, 'result') || Object.prototype.hasOwnProperty.call(message, 'error'));
}

export function createClientApprovalBroker({ log = () => {} } = {}) {
  const pending = new Map(); // id → { sessionId, resolve, reject }

  // `send(message)` writes one JSON-RPC message on the tool call's stream.
  function ask({ sessionId, send, message, requestedSchema, signal }) {
    if (!sessionId || typeof send !== 'function') return Promise.reject(new Error('no_client_stream'));
    if (signal?.aborted) return Promise.reject(new Error('aborted'));
    const id = `${CLIENT_APPROVAL_ID_PREFIX}${randomBytes(12).toString('hex')}`;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pending.delete(id)) return;
        // Withdraw the question so the client closes its form.
        try {
          send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Answered elsewhere or no longer waiting' } });
        } catch { /* stream may already be closed */ }
        reject(new Error('aborted'));
      };
      pending.set(id, {
        sessionId,
        resolve: (value) => { signal?.removeEventListener?.('abort', onAbort); resolve(value); },
        reject: (error) => { signal?.removeEventListener?.('abort', onAbort); reject(error); },
      });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      Promise.resolve()
        .then(() => send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: { message, requestedSchema } }))
        .catch((error) => {
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          entry.reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
  }

  // Returns true when the message was an answer to one of Orbit's questions
  // (whether or not it was accepted), so the caller does not pass it on.
  function handleResponse(sessionId, message) {
    if (!isClientApprovalResponse(message)) return false;
    const entry = pending.get(message.id);
    if (!entry) {
      log(`[client-approval] answer for an unknown or finished question ${message.id.slice(0, 24)}… ignored`);
      return true;
    }
    if (entry.sessionId !== sessionId) {
      log(`[client-approval] answer from session ${String(sessionId || 'none').slice(0, 8)}… for another session's question ignored`);
      return true;
    }
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error?.message || 'client_error'));
    else entry.resolve(message.result);
    return true;
  }

  return { ask, handleResponse, pendingCount: () => pending.size };
}
