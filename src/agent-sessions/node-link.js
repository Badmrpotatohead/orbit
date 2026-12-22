// ============================================================
// Orbit — Agent Sessions: the desktop ↔ owner-node link
// ============================================================
// The wire contract for a Session that runs on another node. Two things travel it:
//
//   1. REQUESTS — launch, readiness, end, handoff, candidates, history, transcript.
//      Correlated request/response, exactly the shape the relay already carries for
//      project operations (relay-client.js). Nothing here invents a transport; this
//      module owns the ENVELOPE, and the caller supplies a `send` that puts it on
//      whatever link is already connected.
//
//   2. TERMINAL FRAMES — the viewer's websocket, relayed whole in both directions.
//
// ────────────────────────────────────────────────────────────
// THE PROPERTY THIS FILE EXISTS TO ENFORCE
// ────────────────────────────────────────────────────────────
// The desktop never writes to a remote agent. Not a keystroke, not a message, not a
// permission answer. The owner node's broker is the sole writer, exactly as the local
// broker is the sole writer for a local Session (input-broker.js, message-broker.js).
//
// That is easy to say and easy to lose, because a bridge is a thing that sends. So the
// bridge has NO general send: the only functions that put a frame on the link are
// `relayViewerFrame` and `relayOwnerFrame`, each of which stamps an `origin` the other
// side can check, and `assertViewerOriginated` refuses a write-bearing frame that did not
// come off a viewer socket. A future maintainer who adds a helpful "just nudge the agent"
// call has to defeat a named assertion to do it, rather than merely forgetting a rule
// written in a comment.
//
// WHY WHOLE FRAMES AND NOT A RE-IMPLEMENTATION. Permission asks are the sharpest case.
// An ask is a governed exchange between the agent and the owner node's broker: the broker
// minted the request id, the broker holds what is being approved, and the answer is
// matched against the broker's own record so a renderer cannot self-approve something
// nobody saw (session-runtime.js). If the desktop parsed an ask and re-emitted its own,
// the desktop would become a second authority on what was asked. Relaying the frame
// unchanged keeps exactly one authority, and it is the one holding the agent.

/** Request kinds the desktop may address to an owner node. */
export const NODE_LINK_REQUESTS = Object.freeze({
  SWARM: 'agent-session:swarm',
  READINESS: 'agent-session:readiness',
  LAUNCH: 'agent-session:launch',
  END: 'agent-session:end',
  HANDOFF: 'agent-session:handoff',
  HANDOFF_DISMISS: 'agent-session:handoff-dismiss',
  CHROME: 'agent-session:chrome',
  HISTORY: 'agent-session:history',
  HISTORY_DETAIL: 'agent-session:history-detail',
  PROJECTS: 'agent-session:projects',
  TRANSCRIPT_DELETE: 'agent-session:transcript-delete',
  CANDIDATES: 'agent-session:candidates',
  CANDIDATE_ACTION: 'agent-session:candidate-action',
  RECORDING_TOGGLE: 'agent-session:recording-toggle',
});

/** Terminal-stream frame kinds. */
export const NODE_LINK_STREAM = Object.freeze({
  OPEN: 'agent-session:terminal:open',
  FRAME: 'agent-session:terminal:frame',
  CLOSE: 'agent-session:terminal:close',
});

export const NODE_LINK_ENVELOPE_VERSION = 1;

/**
 * The launch body fields the desktop forwards, and nothing else.
 *
 * "Same body" is the requirement, but "same body" cannot mean "whatever the renderer
 * sent" — the launch route already refuses caller-supplied executables and labels
 * (routes/agent-sessions.js: "The route owns runner identity"), and a forwarder that
 * passed unknown keys would hand the node a channel the desktop route closed. So the
 * allow-list is the same set of fields the local handler reads, and an unexpected key is
 * dropped rather than forwarded.
 *
 * Notably ABSENT: command, args, cliVersion, agentLabel, agentVendor. The owner node
 * resolves its own binary from its own PATH, reads its own config dir, and applies its
 * own `structuredModeSupportFor`. A Windows-resolved executable path crossing this line
 * would be meaningless at best and a spawn instruction at worst.
 */
export const FORWARDED_LAUNCH_FIELDS = Object.freeze([
  'agentId',
  'projectId',
  'projectName',
  'workspaceRoot',
  'cols',
  'rows',
  'profileKind',
  'confirmationReceiptId',
  'channelMode',
  'modelId',
  'returnFromSessionId',
]);

/**
 * Viewer frames that cause the agent to be written to.
 *
 * Every one of these must carry viewer provenance. This list is the enforcement surface
 * for the sole-writer property, so a new governed write added to session-runtime.js must
 * be added here too — a write that is not listed would be forwardable without provenance,
 * which is the exact hole this exists to close.
 */
export const WRITE_BEARING_VIEWER_FRAMES = Object.freeze(new Set([
  'input',
  'message',
  'permission-answer',
  'interrupt',
  'take-lease',
  'release-lease',
]));

export class NodeLinkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'NodeLinkError';
    this.code = code;
  }
}

function frameType(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return null;
  return typeof frame.type === 'string' ? frame.type : null;
}

/**
 * Refuse any write-bearing frame that the desktop originated rather than relayed.
 *
 * Called on the SEND side, so the desktop stops itself rather than relying on the node to
 * catch it. The node checks too — see `assertViewerOriginated` being exported for the
 * receiving half — because a security property with one enforcement point has none.
 */
export function assertViewerOriginated(envelope) {
  const type = frameType(envelope?.frame);
  if (type && WRITE_BEARING_VIEWER_FRAMES.has(type) && envelope?.origin !== 'viewer') {
    throw new NodeLinkError(
      'desktop_originated_write',
      `The desktop may not originate "${type}" for a remote agent; only the owner node writes to it.`,
    );
  }
  return envelope;
}

/** Only the allow-listed launch fields, with the renderer's values untouched. */
export function forwardableLaunchBody(body = {}) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const forwarded = {};
  for (const field of FORWARDED_LAUNCH_FIELDS) {
    if (source[field] !== undefined) forwarded[field] = source[field];
  }
  return forwarded;
}

/** A correlated request envelope for the owner node. */
export function nodeLinkRequest({
  kind,
  ownerNodeId,
  requestId,
  payload = {},
} = {}) {
  if (!Object.values(NODE_LINK_REQUESTS).includes(kind)) {
    throw new NodeLinkError('unsupported_request', `Unsupported Agent Sessions node request: ${kind}`);
  }
  const target = String(ownerNodeId || '').trim().toLowerCase();
  if (!target) throw new NodeLinkError('owner_required', 'A node request needs an owner node id.');
  return Object.freeze({
    envelopeVersion: NODE_LINK_ENVELOPE_VERSION,
    kind,
    ownerNodeId: target,
    requestId: String(requestId || '').trim() || null,
    payload,
  });
}

/**
 * A viewer frame, on its way to the owner node, byte-for-byte as the viewer sent it.
 *
 * `frame` is the PARSED object only so the write-provenance assertion can read its type;
 * `raw` is what actually crosses, so nothing this module does can alter a frame's meaning
 * through a re-serialisation quirk.
 */
export function relayViewerFrame({ ownerNodeId, remoteSessionId, viewerId, frame, raw }) {
  const envelope = {
    envelopeVersion: NODE_LINK_ENVELOPE_VERSION,
    kind: NODE_LINK_STREAM.FRAME,
    direction: 'to-owner',
    origin: 'viewer',
    ownerNodeId: String(ownerNodeId || '').trim().toLowerCase(),
    remoteSessionId: String(remoteSessionId || ''),
    viewerId: String(viewerId || ''),
    frame,
    raw: typeof raw === 'string' ? raw : JSON.stringify(frame),
  };
  return Object.freeze(assertViewerOriginated(envelope));
}

/** An owner-node frame on its way back to the viewer, likewise unaltered. */
export function relayOwnerFrame({ ownerNodeId, remoteSessionId, viewerId, raw }) {
  return Object.freeze({
    envelopeVersion: NODE_LINK_ENVELOPE_VERSION,
    kind: NODE_LINK_STREAM.FRAME,
    direction: 'to-viewer',
    origin: 'owner',
    ownerNodeId: String(ownerNodeId || '').trim().toLowerCase(),
    remoteSessionId: String(remoteSessionId || ''),
    viewerId: String(viewerId || ''),
    raw: typeof raw === 'string' ? raw : String(raw ?? ''),
  });
}

// ────────────────────────────────────────────────────────────
// Per-node readiness, cached
// ────────────────────────────────────────────────────────────
// The Agent dropdown must describe the CHOSEN folder's node, not this computer. That
// answer lives on the node — its PATH, its config dir, its sign-in — so it has to be
// fetched, and a dropdown that blocks on a network round-trip per keystroke is a dropdown
// that feels broken. Hence a short TTL cache keyed by node.
//
// A MISS IS NOT AN EMPTY LIST. `null` means "not fetched yet", and the sheet must render
// that as unknown rather than as "nothing is installed" — the same discipline
// `executablePresent: null` already carries in the local /agents route.

const DEFAULT_READINESS_TTL_MS = 30_000;

export class NodeReadinessCache {
  constructor({ ttlMs = DEFAULT_READINESS_TTL_MS, now = () => Date.now() } = {}) {
    this.ttlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_READINESS_TTL_MS);
    this.now = now;
    this.entries = new Map();
  }

  get(nodeId) {
    const entry = this.entries.get(String(nodeId || '').toLowerCase());
    if (!entry) return null;
    if (this.now() - entry.storedAt > this.ttlMs) {
      this.entries.delete(String(nodeId || '').toLowerCase());
      return null;
    }
    return entry.value;
  }

  set(nodeId, value) {
    this.entries.set(String(nodeId || '').toLowerCase(), { value, storedAt: this.now() });
    return value;
  }

  invalidate(nodeId) {
    if (nodeId === undefined) this.entries.clear();
    else this.entries.delete(String(nodeId || '').toLowerCase());
  }
}

/**
 * "Codex CLI is not installed on Ubuntu-24.04."
 *
 * The node is named because the operator has two machines' worth of CLIs in their head
 * and the sentence "Codex CLI is not installed" is false on the one they are looking at.
 * Reusing the desktop's copy here was the bug this replaces.
 */
export function nodeReadinessMessage(entry, nodeLabel) {
  const label = String(entry?.label || 'This agent');
  const node = String(nodeLabel || '').trim();
  if (!entry) return node ? `Orbit could not check that agent on ${node}.` : null;
  if (entry.executablePresent === false) {
    return node ? `${label} is not installed on ${node}.` : `${label} is not installed.`;
  }
  if (entry.executablePresent == null) {
    return node ? `Orbit could not check whether ${label} is installed on ${node}.` : null;
  }
  if (entry.launchable === false && entry.launchReason) {
    return node ? `${entry.launchReason} (on ${node})` : entry.launchReason;
  }
  return null;
}
