// ============================================================
// Orbit — Agent Sessions: the OWNER node's half
// ============================================================
// What a WSL node does when the desktop forwards a Session to it. The desktop's half is
// node-session-service.js; this is the end that actually holds an agent.
//
// THE CENTRAL DESIGN CHOICE: A RELAYED VIEWER IS JUST A VIEWER.
//
// `attachViewer` (session-runtime.js) takes a socket. It sends JSON strings to it, listens
// for JSON strings from it, and cleans up when it closes. Nothing in it cares whether that
// socket is a websocket from a browser on this machine or a pair of relay callbacks to a
// desktop across the link. So a remote viewer is a small object with `send`, `on` and
// `close` — and the ENTIRE governed runtime runs unchanged above it: the same lease, the
// same broker, the same minted frame ids, the same permission register, the same refusals.
//
// That is why the desktop cannot become a second writer even by accident. It is not that
// the bridge is careful; it is that the far end has no API a bridge could abuse. A relayed
// `permission-answer` lands in the same `answerPermissionAsk` call, matched against the
// same broker record, as one typed into a local window.
//
// Equally: a Session launched this way is launched through the SAME route handler the
// desktop uses for its own, so admission, capability grant, recording preference,
// runner readiness and structured-vs-PTY are all decided HERE, by this node, about this
// node. The forwarded body is a request, not a verdict.

import { agentSessionsAvailability } from './availability.js';

/** The owner-node result envelope. Mirrors the project-operation result shape. */
function ok(requestId, data) {
  return { resultVersion: 1, requestId: requestId || null, status: 'completed', code: null, error: null, data };
}

function fail(requestId, code, message) {
  return {
    resultVersion: 1,
    requestId: requestId || null,
    status: 'failed',
    code,
    error: { code, message },
    retryable: code === 'node_offline',
  };
}

/**
 * Run one injected route handler and turn its HTTP-shaped answer into an envelope.
 *
 * A handler that was not supplied answers `operation_unsupported` BY NAME rather than
 * silently succeeding with nothing — an unimplemented surface and an empty result are
 * different facts, and a desktop that cannot tell them apart will show the operator an
 * empty list where it should show "that node cannot do this".
 */
async function routed(requestId, handler, payload, label) {
  if (typeof handler !== 'function') {
    return fail(requestId, 'operation_unsupported',
      `This node does not implement agent-session:${label}.`);
  }
  const response = await handler(payload);
  const statusCode = Number(response?.statusCode) || 200;
  if (statusCode >= 400) {
    return fail(requestId,
      response?.body?.reason || response?.body?.code || `${label}_refused`,
      response?.body?.message || response?.body?.error || `The node refused the ${label} request.`);
  }
  return ok(requestId, response?.body ?? null);
}

/**
 * Build the owner-node handlers.
 *
 * @param {object} deps.launch        the shared launch handler (routes/agent-sessions.js)
 * @param {object} deps.attachViewer  session-runtime's attachViewer
 * @param {object} deps.endSession    session-runtime's endAgentSession
 * @param {object} deps.sessionChrome session-runtime's sessionChrome
 * @param {object} deps.readiness     () => the /agents payload for THIS node
 * @param {object} deps.db            () => the Sessions database handle
 *
 * The remaining deps are the owner-side halves of the request kinds that used to answer
 * `operation_unsupported`. Every one of them is the SAME route handler the desktop calls
 * for its own Sessions, invoked in-process with a synthetic request — see
 * `invokeAgentSessionRoute` in routes/agent-sessions.js. That is deliberate and it is the
 * whole point of the brokered design: a handoff on a remote Session must go through the
 * node's own launch authority, its own content key and its own transcript store, because
 * those are the only copies of any of those things that exist. A second implementation
 * living here would be a second authority on what a handoff is.
 *
 * Each is optional. A dep that is not supplied leaves its kind answering
 * `operation_unsupported` by name, which is the honest answer for a node whose build does
 * not have that surface.
 *
 * @param {function} [deps.handoff]         ({ sessionId, ...body }) => { statusCode, body }
 * @param {function} [deps.handoffDismiss]  ({ sessionId })          => { statusCode, body }
 * @param {function} [deps.candidates]      ({ sessionId, candidateId }) => { statusCode, body }
 * @param {function} [deps.candidateAction] ({ sessionId, candidateId, action, ...body })
 * @param {function} [deps.history]         ({ projectId, limit })   => { statusCode, body }
 * @param {function} [deps.historyDetail]   ({ sessionId })          => { statusCode, body }
 * @param {function} [deps.projects]        () => { statusCode, body }
 * @param {function} [deps.transcriptDelete]({ sessionId })          => { statusCode, body }
 * @param {function} [deps.recordingToggle] ({ scope, projectId, mode, default })
 */
export function createAgentSessionNodeHost({
  launch,
  attachViewer,
  endSession,
  sessionChrome,
  readiness,
  db,
  handoff,
  handoffDismiss,
  candidates,
  candidateAction,
  history,
  historyDetail,
  projects,
  transcriptDelete,
  recordingToggle,
  swarm,
} = {}) {
  // One relayed viewer per stream. Held so a `frame` message can find the socket that a
  // preceding `open` created, and so `close` can tear the same one down.
  const viewers = new Map();

  async function onRequest(envelope) {
    const requestId = envelope?.requestId || null;
    // The ship switch is per node. A node that is not offering Agent Sessions refuses
    // here as well as omitting the capability, because a stale roster entry on the
    // controller must not be able to talk this node into starting an agent.
    const availability = agentSessionsAvailability();
    if (!availability.available) {
      return fail(requestId, 'agent_sessions_unavailable',
        'This node is not offering Agent Sessions.');
    }
    try {
      switch (envelope?.kind) {
        case 'agent-session:swarm':
          return await routed(requestId, swarm, envelope.payload || {}, 'swarm');
        case 'agent-session:readiness':
          return ok(requestId, await readiness());
        case 'agent-session:launch': {
          const response = await launch(envelope.payload || {});
          if (response.statusCode >= 400) {
            return fail(requestId, response.body?.reason || 'launch_refused',
              response.body?.message || response.body?.error || 'The node refused the launch.');
          }
          return ok(requestId, response.body);
        }
        case 'agent-session:end':
          return ok(requestId, await endSession(db(), String(envelope.payload?.sessionId || ''), {
            reason: String(envelope.payload?.reason || 'user-requested'),
          }));
        case 'agent-session:chrome': {
          const chrome = sessionChrome(String(envelope.payload?.sessionId || ''));
          return chrome ? ok(requestId, chrome) : fail(requestId, 'session_not_found', 'That Session is not on this node.');
        }
        // ── Everything below here is a route handler run in-process ──────────
        //
        // `routed` normalises the { statusCode, body } an Express handler produces into
        // the owner-node envelope. A 4xx/5xx is a REFUSAL, not a transport failure, so it
        // keeps the handler's own `reason` and its own sentence: the desktop then renders
        // exactly the words the node would have shown a local viewer, rather than a
        // generic "the node said no" the operator cannot act on.
        case 'agent-session:handoff':
          return await routed(requestId, handoff, {
            ...(envelope.payload || {}),
            sessionId: String(envelope.payload?.sessionId || ''),
          }, 'handoff');
        case 'agent-session:handoff-dismiss':
          return await routed(requestId, handoffDismiss, {
            sessionId: String(envelope.payload?.sessionId || ''),
          }, 'handoff-dismiss');
        case 'agent-session:candidates':
          return await routed(requestId, candidates, {
            sessionId: String(envelope.payload?.sessionId || ''),
            candidateId: envelope.payload?.candidateId == null
              ? null
              : String(envelope.payload.candidateId),
          }, 'candidates');
        case 'agent-session:candidate-action':
          return await routed(requestId, candidateAction, {
            ...(envelope.payload || {}),
            sessionId: String(envelope.payload?.sessionId || ''),
            candidateId: String(envelope.payload?.candidateId || ''),
            action: String(envelope.payload?.action || ''),
          }, 'candidate-action');
        case 'agent-session:history':
          // NOT filtered to the requesting desktop. A node's history is the node's, and
          // the desktop already knows which rows it forwarded; inventing a per-controller
          // view here would hide Sessions the operator started from the phone.
          return await routed(requestId, history, {
            projectId: envelope.payload?.projectId == null ? '' : String(envelope.payload.projectId),
            limit: envelope.payload?.limit,
          }, 'history');
        case 'agent-session:history-detail':
          return await routed(requestId, historyDetail, {
            sessionId: String(envelope.payload?.sessionId || ''),
          }, 'history-detail');
        case 'agent-session:projects':
          return await routed(requestId, projects, {}, 'projects');
        case 'agent-session:transcript-delete':
          // Deletion runs where the bytes are. The desktop holds no copy of a remote
          // transcript, so there is nothing for it to delete and nothing for it to
          // confirm except what the node reports back.
          return await routed(requestId, transcriptDelete, {
            sessionId: String(envelope.payload?.sessionId || ''),
          }, 'transcript-delete');
        case 'agent-session:recording-toggle':
          // Retention. The recording preference decides what a Session keeps, and it is
          // read at the launch boundary ON THIS NODE, so the setting has to live here.
          return await routed(requestId, recordingToggle, envelope.payload || {}, 'recording-toggle');
        default:
          return fail(requestId, 'operation_unsupported',
            `This node does not implement ${envelope?.kind}.`);
      }
    } catch (error) {
      return fail(requestId, error?.code || 'operation_failed',
        error?.message || 'The node could not complete the request.');
    }
  }

  function onStream({ action, streamKey, remoteSessionId, viewerKind, raw, send }) {
    if (action === 'open') {
      // A returning controller replaces its stream. Detach the old runtime viewer
      // first so an invisible socket cannot keep the one input lease.
      viewers.get(streamKey)?.socket.close();
      // The relayed viewer. `attachViewer` sees a socket and nothing else.
      const handlers = new Map();
      const socket = {
        // session-runtime's broadcast() and lease fan-out send only to sockets
        // whose readyState is 1 (a real ws OPEN). Without this the relayed viewer
        // received the direct `attached` frame and then nothing: every event,
        // chrome update and reply the node produced was silently skipped.
        readyState: 1,
        send: (payload) => send(payload),
        on: (event, handler) => { handlers.set(event, handler); },
        close: () => {
          socket.readyState = 3;
          viewers.delete(streamKey);
          try { handlers.get('close')?.(); } catch { /* runtime already cleaned up */ }
        },
      };
      viewers.set(streamKey, { socket, handlers });
      return attachViewer(String(remoteSessionId || ''), socket, db(), { viewerKind });
    }

    const entry = viewers.get(streamKey);
    if (!entry) return null;

    if (action === 'frame') {
      // Verbatim into the runtime's own message handler. Everything it refuses locally —
      // a forbidden structural field, an input without the lease, a message on a terminal
      // channel — it refuses here identically, because it is the same code.
      try { entry.handlers.get('message')?.(String(raw ?? '')); } catch { /* refused upstream */ }
      return null;
    }

    if (action === 'close') {
      entry.socket.close();
      return null;
    }
    return null;
  }

  return { onRequest, onStream, viewers };
}
