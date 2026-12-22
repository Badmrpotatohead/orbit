// ============================================================
// Orbit — Agent Sessions: the node-aware service the routes call
// ============================================================
// One seam between the HTTP/WS surface and the relay. The routes ask this module three
// questions — who owns this folder, what is installed there, and how do I reach it — and
// it answers using the projections and node roster the desktop already maintains.
//
// The relay is imported LAZILY, inside the functions that need it. That is not style:
// routes/agent-sessions.js is loaded by the Agent Sessions test suites, relay-client.js
// opens sockets and reads the vault at import time, and a top-level import would drag all
// of that into every unit test of a pure decision. `__setNodeTransportForTests` replaces
// the transport wholesale so the launch/readiness/bridge paths are exercised against
// fixtures — which is the only way any of this could be tested at all on a machine whose
// WSL node has not been provisioned.

import {
  NodeReadinessCache,
  NODE_LINK_REQUESTS,
  forwardableLaunchBody,
  nodeLinkRequest,
} from './node-link.js';
import { RemoteSessionRegistry } from './remote-bridge.js';
import { OWNER_REFUSALS, resolveAgentSessionOwner } from './node-authority.js';
import { randomUUID } from 'node:crypto';

export const remoteSessions = new RemoteSessionRegistry();
const readinessCache = new NodeReadinessCache();

let _transport = null;

/**
 * The relay-backed transport, or whatever a test installed.
 *
 * Every field is a function so the fixture can be a plain object with no import of the
 * real relay at all.
 */
async function transport() {
  if (_transport) return _transport;
  const relay = await import('../relay-client.js');
  const multiNode = await import('../multi-node.js');
  _transport = {
    localNodeId: () => multiNode.getSivantsNodeId(),
    localNodeLabel: () => 'This machine',
    projections: () => relay.getProjectProjectionState()?.projects || [],
    nodes: () => relay.getRelayStatus?.()?.nodes || [],
    request: (envelope, options) => relay.requestAgentSessionOperation(envelope, options),
    openStream: (options) => relay.openAgentSessionStream(options),
    sendStreamFrame: (envelope) => relay.sendAgentSessionStreamFrame(envelope),
    closeStream: (envelope) => relay.closeAgentSessionStream(envelope),
  };
  return _transport;
}

export function __setNodeTransportForTests(fixture) {
  _transport = fixture || null;
  readinessCache.invalidate();
}

/** Who owns the Session for this folder. Pure resolution over live projections. */
export async function resolveOwnerForWorkspace(workspaceRoot) {
  const link = await transport();
  return resolveAgentSessionOwner({
    workspaceRoot,
    localNodeId: link.localNodeId(),
    localNodeLabel: link.localNodeLabel(),
    projections: link.projections(),
    nodes: link.nodes(),
  });
}

/** An explicit sheet target is still checked against the live roster before use. */
export async function resolveExplicitNodeOwner(ownerNodeId) {
  const link = await transport();
  const wanted = String(ownerNodeId || '').trim().toLowerCase();
  const local = String(link.localNodeId() || '').trim().toLowerCase();
  if (!wanted || wanted === local || wanted === 'local') return { remote: false, ownerKind: 'desktop' };
  const entry = (link.nodes() || []).find(node => String(node?.nodeId || node?.node_id || '').trim().toLowerCase() === wanted);
  if (!entry || entry.online === false) return { refused: true, reason: OWNER_REFUSALS.OWNER_NODE_OFFLINE, message: 'That node is offline.' };
  const capabilities = entry.capabilities || [];
  if (!capabilities.includes('agent-sessions-node-v1')) return { refused: true, reason: OWNER_REFUSALS.OWNER_NODE_LACKS_AGENT_SESSIONS, message: 'That node is not offering Agent Sessions.' };
  return { remote: true, ownerNodeId: wanted, nodeLabel: String(entry.nodeLabel || entry.node_label || entry.name || wanted), displayPath: '' };
}

export async function fetchNodeProjects(owner) {
  const link = await transport();
  const result = await link.request(nodeLinkRequest({ kind: NODE_LINK_REQUESTS.PROJECTS,
    ownerNodeId: owner.ownerNodeId, requestId: randomUUID(), payload: {} }));
  if (result?.status !== 'completed' || !Array.isArray(result?.data?.projects)) {
    return refusalFromResult(result, owner, `Orbit could not read ${owner.nodeLabel}’s projects.`);
  }
  return { projects: result.data.projects, ownerNodeId: owner.ownerNodeId, nodeLabel: owner.nodeLabel };
}

/** Read an owner's public Session history over the existing owner-node link. */
export async function fetchNodeHistory(owner) {
  const link = await transport();
  const result = await link.request(nodeLinkRequest({ kind: NODE_LINK_REQUESTS.HISTORY,
    ownerNodeId: owner.ownerNodeId, requestId: randomUUID(), payload: {} }));
  if (result?.status !== 'completed' || !Array.isArray(result?.data?.sessions)) return null;
  return result.data.sessions;
}

function refusalFromResult(result, owner, fallback) {
  const code = result?.code || result?.error?.code || 'node_offline';
  const message = result?.error?.message || fallback;
  return {
    refused: true,
    reason: code === 'agent_sessions_unavailable'
      ? OWNER_REFUSALS.OWNER_NODE_LACKS_AGENT_SESSIONS
      : OWNER_REFUSALS.OWNER_NODE_OFFLINE,
    code,
    message,
    nodeLabel: owner?.nodeLabel || null,
    ownerNodeId: owner?.ownerNodeId || null,
  };
}

/**
 * What is installed and signed in ON THE OWNER NODE.
 *
 * Cached per node for a few seconds because the Agent dropdown re-reads it on every
 * folder change. A cache MISS returns null-shaped readiness rather than an empty agent
 * list: "we have not asked yet" and "nothing is installed" are different sentences and
 * the sheet renders them differently.
 */
export async function fetchNodeReadiness(owner, { refresh = false } = {}) {
  if (!owner || owner.refused || !owner.remote) return null;
  if (!refresh) {
    const cached = readinessCache.get(owner.ownerNodeId);
    if (cached) return cached;
  }
  const link = await transport();
  const result = await link.request(nodeLinkRequest({
    kind: NODE_LINK_REQUESTS.READINESS,
    ownerNodeId: owner.ownerNodeId,
    requestId: randomUUID(),
    payload: {},
  }));
  if (result?.status !== 'completed' || !result?.data) {
    return refusalFromResult(result, owner, `Orbit could not read ${owner.nodeLabel}’s agents.`);
  }
  return readinessCache.set(owner.ownerNodeId, {
    ...result.data,
    ownerNodeId: owner.ownerNodeId,
    nodeLabel: owner.nodeLabel,
  });
}

/**
 * Forward a launch to the owner node.
 *
 * The body is filtered to FORWARDED_LAUNCH_FIELDS (node-link.js). The node applies its
 * OWN admission, grant, runner-readiness and structured-mode decisions — this is not a
 * pre-approved launch riding across the wire, it is the same request arriving at a
 * different authority.
 */
export async function forwardLaunch(owner, body) {
  const link = await transport();
  const result = await link.request(nodeLinkRequest({
    kind: NODE_LINK_REQUESTS.LAUNCH,
    ownerNodeId: owner.ownerNodeId,
    requestId: randomUUID(),
    payload: forwardableLaunchBody(body),
  }));
  if (result?.status !== 'completed' || !result?.data?.sessionId) {
    return refusalFromResult(result, owner,
      `${owner.nodeLabel} could not start this Session.`);
  }
  const remoteSessionId = String(result.data.sessionId);
  return {
    ok: true,
    remote: true,
    ownerNodeId: owner.ownerNodeId,
    nodeLabel: owner.nodeLabel,
    remoteSessionId,
    displayPath: owner.displayPath,
    started: result.data,
  };
}

/** Any per-session control (end, handoff, candidates, recording, transcript) by owner. */
export async function forwardSessionRequest(kind, binding, payload = {}) {
  const link = await transport();
  return link.request(nodeLinkRequest({
    kind,
    ownerNodeId: binding.ownerNodeId,
    requestId: randomUUID(),
    payload: { ...payload, sessionId: binding.remoteSessionId },
  }));
}

/** The { open, send, close } the viewer bridge drives. */
export async function createRemoteLink(binding) {
  const link = await transport();
  let viewer = null;
  return {
    async open(options) {
      viewer = options;
      return link.openStream({
        ownerNodeId: binding.ownerNodeId,
        remoteSessionId: binding.remoteSessionId,
        viewerId: options.viewerId,
        viewerKind: options.viewerKind,
        onOwnerFrame: options.onOwnerFrame,
        onLinkLost: options.onLinkLost,
        onLinkClosed: options.onLinkClosed,
      });
    },
    send(envelope) { return link.sendStreamFrame(envelope) !== false; },
    close() {
      return link.closeStream({
        ownerNodeId: binding.ownerNodeId,
        remoteSessionId: binding.remoteSessionId,
        viewerId: viewer?.viewerId,
      });
    },
  };
}
