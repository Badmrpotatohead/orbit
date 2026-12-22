// ============================================================
// Orbit — Agent Sessions: attaching across nodes
// ============================================================
// The desktop's `/agent-sessions/terminal?session=<id>` websocket, for a Session whose
// agent is running on another node, becomes a pipe. Frames go through it unread in both
// directions: attached, chrome, input-mode, lease, events, asks, exit outward; input,
// message, permission-answer, interrupt, lease requests inward.
//
// UNREAD IS THE POINT, not a shortcut. Everything a viewer socket carries is already
// governed at the end that holds the agent — ids are minted by the broker, the lease is
// held by the broker, an ask is answered against the broker's own record of what was
// asked. A bridge that understood those frames would be a second opinion about them, and
// two opinions about who holds an input lease is how a Session gets written to twice. So
// this module knows exactly two things about a frame: which way it is going, and (for the
// provenance assertion in node-link.js) what its `type` field says.
//
// WHAT THE OPERATOR SEES WHEN THE WIRE DROPS.
//
// Not "ended". The link dropping is evidence about the LINK; it is no evidence at all
// about the agent, which is a process on another machine that is very probably still
// working. So a drop emits `node-unreachable` with the node's name and a reconnecting
// flag, the viewer socket STAYS OPEN, and reattach resumes the same remote Session by its
// remote id. Closing the viewer on a transport hiccup would train an operator to abandon
// Sessions that were fine, which is a worse failure than a stalled panel.
//
// THE PHONE. There is no second path. `/api/mobile/agent-sessions/attach` reaches the
// same `handleAgentSessionTerminalConnection`, so a phone attaching to a remote Session
// gets this same bridge with `viewerKind: 'mobile'`. One bridge means the mobile viewer
// cannot drift into a different set of rules about what it may send.

import { NODE_UNREACHABLE_STATE, nodeUnreachableNotice } from './node-authority.js';
import { relayOwnerFrame, relayViewerFrame } from './node-link.js';

/**
 * Which local session ids are remote, and where they live.
 *
 * A local row still exists for every remote Session — the desktop lists it, badges it and
 * routes to it — and it carries `{ ownerNodeId, remoteSessionId }`. Those two fields are
 * the entire difference between a local Session and a remote one from the desktop's side.
 */
export class RemoteSessionRegistry {
  constructor() {
    this.bindings = new Map();
  }

  register(sessionId, { ownerNodeId, remoteSessionId, nodeLabel = null, workspaceRoot = null, displayPath = null }) {
    const id = String(sessionId || '').trim();
    if (!id) throw new TypeError('A remote Session binding needs a local session id.');
    const binding = Object.freeze({
      sessionId: id,
      ownerNodeId: String(ownerNodeId || '').trim().toLowerCase(),
      remoteSessionId: String(remoteSessionId || '').trim(),
      nodeLabel,
      workspaceRoot,
      displayPath,
    });
    this.bindings.set(id, binding);
    return binding;
  }

  get(sessionId) {
    return this.bindings.get(String(sessionId || '').trim()) || null;
  }

  isRemote(sessionId) {
    return this.bindings.has(String(sessionId || '').trim());
  }

  forget(sessionId) {
    return this.bindings.delete(String(sessionId || '').trim());
  }

  /** Every binding on one node — what has to be told the node went away. */
  forNode(ownerNodeId) {
    const wanted = String(ownerNodeId || '').trim().toLowerCase();
    return [...this.bindings.values()].filter((binding) => binding.ownerNodeId === wanted);
  }
}

function send(socket, payload) {
  try {
    socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
    return true;
  } catch {
    // A viewer that went away mid-write is a normal end, not a fault worth throwing over.
    return false;
  }
}

/**
 * Bridge one viewer socket to a remote Session.
 *
 * @param {object}   options.socket    the viewer's websocket (desktop or phone)
 * @param {object}   options.binding   from RemoteSessionRegistry
 * @param {object}   options.link      { open, send, close } onto the owner node
 * @param {string}   options.viewerId  Orbit-minted; never accepted from the wire
 * @param {string}   options.viewerKind 'desktop' | 'mobile'
 *
 * `link.open` resolves when the owner node has attached a viewer of its own to the remote
 * Session; it delivers owner frames through the `onOwnerFrame` callback handed to it.
 */
export function bridgeRemoteAgentSession({
  socket,
  binding,
  link,
  viewerId,
  viewerKind = 'desktop',
} = {}) {
  if (!socket || !binding || !link) {
    throw new TypeError('A remote Session bridge needs a socket, a binding and a link.');
  }
  const state = { open: true, attached: false, lost: false, ownerFrames: 0, viewerFrames: 0 };

  const closeViewer = () => {
    if (!state.open) return;
    state.open = false;
    try { link.close(); } catch { /* already detached */ }
    try { socket.close(); } catch { /* already gone */ }
  };

  // Owner → viewer. Raw passthrough: whatever the owner node's `attachViewer` sent, the
  // viewer receives, unparsed and unrewritten. `attached`, `chrome`, `lease`,
  // `input-mode`, `agent-event`, `permission-ask`, `exit` and everything else are the
  // same bytes they were on the other machine.
  const onOwnerFrame = (raw) => {
    if (!state.open) return;
    state.ownerFrames += 1;
    let frame;
    try { frame = JSON.parse(String(raw)); } catch { /* passthrough below */ }
    if (frame?.type === 'attached') {
      state.attached = true;
      state.lost = false;
    }
    if (frame?.type === 'error' && frame.reason === 'session-not-found') {
      send(socket, { type: 'owner-runtime-gone', newSessionRequired: true,
        message: 'The owner no longer has this Session runtime. Start a new Session to continue.' });
      state.attached = false;
    }
    send(socket, typeof raw === 'string' ? raw : String(raw ?? ''));
  };

  // The link went away under a live Session. Say so honestly and KEEP THE SOCKET.
  const onLinkLost = (reason = null) => {
    if (!state.open) return;
    state.attached = false;
    if (state.lost) return;
    state.lost = true;
    send(socket, { ...nodeUnreachableNotice({
      nodeLabel: binding.nodeLabel,
      ownerNodeId: binding.ownerNodeId,
      reconnecting: true,
    }), sessionId: binding.sessionId, reason, delivery: 'uncertain', hasLease: false });
  };

  // The owner node reported the Session genuinely finished. That IS an ending, and it
  // arrives as the owner's own `exit`/`ended` frame through onOwnerFrame; this path is
  // only for the link closing cleanly afterwards.
  const onLinkClosed = () => { closeViewer(); };

  socket.on('message', (data) => {
    if (!state.open) return;
    const raw = String(data);
    let frame = null;
    try { frame = JSON.parse(raw); } catch { return; } // unparseable: dropped, as locally
    if (!frame || typeof frame !== 'object') return;
    if (!state.attached || state.lost) {
      send(socket, { type: `${frame.type}-refused`, reason: 'owner-link-unavailable', delivery: 'refused' });
      return;
    }
    state.viewerFrames += 1;
    // relayViewerFrame stamps `origin: 'viewer'` and asserts that a write-bearing frame
    // could only have come from here. The desktop has no other way to put one on the link.
    let envelope;
    try {
      envelope = relayViewerFrame({
        ownerNodeId: binding.ownerNodeId,
        remoteSessionId: binding.remoteSessionId,
        viewerId,
        frame,
        raw,
      });
    } catch (error) {
      send(socket, { type: 'input-refused', reason: error?.code || 'relay-refused' });
      return;
    }
    if (!link.send(envelope)) {
      send(socket, { type: `${frame.type}-refused`, reason: 'owner-link-unavailable', delivery: 'refused' });
      onLinkLost('send-failed');
    }
  });

  socket.on('close', () => {
    if (!state.open) return;
    state.open = false;
    try { link.close(); } catch { /* link already down */ }
  });

  const opening = Promise.resolve().then(() => {
    if (!state.open || socket.readyState === 3) {
      state.open = false;
      return { ok: false, reason: 'viewer-closed' };
    }
    return link.open({
    remoteSessionId: binding.remoteSessionId,
    ownerNodeId: binding.ownerNodeId,
    viewerId,
    viewerKind,
    onOwnerFrame,
    onLinkLost,
    onLinkClosed,
    });
  }).then((result) => {
    if (result?.ok === false) onLinkLost(result.reason || 'attach-failed');
    return result;
  }).catch((error) => {
    // Failing to attach is not an ending either: the Session may be perfectly alive on a
    // node that is momentarily unreachable, and the viewer is entitled to keep waiting.
    onLinkLost(error?.code || 'attach-failed');
    return { ok: false, reason: error?.code || 'attach-failed' };
  });

  return {
    state,
    opening,
    // Deliberately no `send`. See node-link.js: the only route from this process onto the
    // link is a frame a viewer actually sent.
    relayOwnerFrame: (raw) => relayOwnerFrame({
      ownerNodeId: binding.ownerNodeId,
      remoteSessionId: binding.remoteSessionId,
      viewerId,
      raw,
    }),
    notifyNodeLost: onLinkLost,
    close: closeViewer,
  };
}

export { NODE_UNREACHABLE_STATE };
