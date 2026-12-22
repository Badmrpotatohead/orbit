import { withPrimaryBusyResponse } from './prompt-number-busy.js';
// ============================================================
// Orbit — Relay WebSocket Client
// ============================================================
// Connects to wss://relay.sivants.com to enable multi-node
// prompt routing. Authenticates with a Sivants API key stored
// in the vault. Receives prompts from other nodes and queues
// them locally for execution.
//
// Lifecycle: created in startOrbit(), auto-reconnects with
// exponential backoff, destroyed on server shutdown.

// ── Tunnel Architecture Note ──────────────────────────────────────────────
// Orbit does NOT run cloudflared or any tunnel process on the user's machine.
// The relay WebSocket connection to relay.sivants.com IS the tunnel.
//
// How it works:
//   1. Orbit connects outbound to wss://relay.sivants.com (this file)
//   2. Cloudflare wildcard (*.orbit.sivants.com) → Railway relay server
//   3. Railway relay server routes inbound HTTP/WS requests to the user's
//      active relay WebSocket connection by subdomain
//   4. Orbit handles tunnel:req_start/chunk/end and tunnel:ws_open messages
//      by proxying them to Orbit's recorded local listener
//
// Result: {subdomain}.orbit.sivants.com reaches this Orbit instance with
// zero user setup. No cloudflared binary needed on user machines.
// The bundled cloudflared.exe in resources/ is unused — remove it in a
// future cleanup prompt to reduce installer size.
// ─────────────────────────────────────────────────────────────────────────

import WebSocket from 'ws';
import jwt from 'jsonwebtoken';
import { resolveAllowedTunnelHttpTarget } from './tunnel-http-policy.js';
import { resolveOrbitPort } from './orbit-port.js';
import { execFile } from './managed-child-process.js';
import { observeGitRead } from './git-executor.js';
import { GIT_EVIDENCE_CLASSES } from './git-observation-cache.js';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { resolveMcpRequestAuthorization } from './mcp-project-auth.js';
import { existsSync } from 'node:fs';
import { Readable, pipeline as streamPipeline } from 'node:stream';
import { promisify } from 'node:util';
import { createGzip } from 'node:zlib';
import { log } from './logger.js';
import { journeyLog } from './journey.js';
import { loadConfig, saveConfig } from './config.js';
import { notifyNoteDeliveredForWake } from './note-wake.js';
import { getSecret, setSecret, isVaultInitialized, isSystemVaultService, listSecrets, getSecretStatus } from './vault.js';
import { getVaultMergeRecord, loadVault } from './vault.js';
import { isMachineSpecificVaultService } from './vault-transfer-policy.js';
import { createVaultComparer } from './vault-compare.js';
import {
  attachIssuedPromptNumberAssignment,
  enqueue,
  enqueueRelayMovedPrompt,
  exportInstallPromptNumbers,
  importInstallPromptNumbers,
  exportPromptNumberAuthorityLedger,
  importPromptNumberAuthorityLedger,
  issuePromptNumberAssignment,
  insertRelaySession,
  getById as getQueueRowById,
  findRelayMovedPrompt,
  updateRelaySessionSeq,
  markRelaySessionComplete,
  markRelaySessionCompleteUnknown,
  getInFlightRelaySessions,
} from './queue.js';
import { hostname } from 'node:os';
import { relayMetadata, isAcceptedMovedResult, isMovedResultSuccessor, isMovedResultEnrichment } from './relay-move-result.js';
import { getSivantsNodeId, nodeProvisionLabel } from './multi-node.js';
import {
  RelayReconnectBackoff,
  checkRelayApiKey,
  selectOwnApiKeysForCleanup,
  isRelayAuthFailedClose,
  revalidateRelayCredentials,
} from './relay-auth-recovery.js';
import { readCanonicalNodeOwnership } from './node-ownership.js';
import { isStableNodeId } from './project-authority.js';
import {
  PROMPT_NUMBER_AUTHORITY_LEDGER_CAPABILITY,
  PROMPT_NUMBER_BLOCK_LEASE_CAPABILITY,
  PROMPT_NUMBER_BLOCK_SIZE,
  PROMPT_NUMBER_LIVE_ASSIGNMENT_CAPABILITY,
} from './prompt-number-block-leases.js';
import { mergeNodeRosterUpdate } from './node-roster.js';
import { authorizeRelayMoveFrame } from './relay-move-approval.js';
import {
  buildNodeMetadataV1,
  NODE_METADATA_SCHEMA_VERSION,
  supportsProjectSnapshotCapability,
} from './node-capabilities.js';
import { getNodeSyncStatus } from './node-sync-status.js';
import { NODE_UPDATE_RELAY_CAPABILITY } from './linux-node-update-authority.js';
import {
  classifyRelayHandshakeResponse,
  DEFAULT_RELAY_CONNECT_TIMEOUT_MS,
  RelayConnectionLifecycle,
} from './relay-connection-lifecycle.js';
import {
  RelayOwnershipConflictTracker,
  RelayOwnershipLock,
  subdomainTakenRetryDelay,
  verifyPersistedTunnelIdentity,
} from './relay-ownership.js';
import {
  createProjectSnapshot,
  createProjectSnapshotRequest,
  operationResult,
  ProjectProjectionStore,
} from './project-snapshot.js';
import {
  projectOperationResult,
  validateProjectOperationEnvelopeV1,
} from './project-operation-routing.js';
import { validateProjectRoutingRequestV1 } from './project-routing.js';
import { normalizeGitPublishPolicy } from './git-publish-state.js';
import { normalizeImportGitRemote } from './import-existing-clone.js';
import {
  EDITOR_AUTHORITY_CAPABILITY,
  editorFailure,
} from './editor-controller.js';
import { generateEphemeralKeypair, importPublicSpkiB64, seal, open, verificationCode } from './vault-transfer-crypto.js';
import { DEFAULT_WORK_CLAIM_TTL_MS, WorkClaimBoard } from './work-claims.js';
import { getNodeNoteStore, nodeThreadCode, parseNodeThreadRef } from './node-notes.js';
import { buildForwardedMcpCredential } from './mcp-connector-identity.js';
import {
  attachNodeNoteListProvenance,
  attachNodeNoteProvenance,
  buildReadableNodeIdentity,
} from './node-identity-response.js';

const SIVANTS_API = 'https://api.sivants.com';

// Phase C.4 (#2236b) — sentinel for an as-yet-unseen relay output sequence.
// `highestReceivedSeq` for every relay prompt starts here. Never null/undefined/0:
// the first real chunk arrives at seq 0, and Math.max(0, -1 + 1) === 0 yields the
// correct seq_start for a fresh reconnect.
const RELAY_SEQ_UNINITIALIZED = -1;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let _ws = null;
let _lastPongAt = 0;
let _heartbeatTimer = null;
let _reconnectAttempt = 0;
let _displaced = false;
let _status = { connected: false, nodes: [], lastError: null, reconnecting: false };
let _destroyed = false;
let _onStatusChange = null;  // callback for Electron IPC forwarding
let _onNodesUpdate = null;
let _onIncomingPrompt = null; // (project, queueRowId, content, metadata) → void — fires after relay-incoming enqueue so server can run preflight/spawn
let _onIncomingFreshPrompt = null; // async normal queue policy/numbering owner for fresh relay submissions
const _incomingFreshPrompts = new Map(); // coalesce retries while canonical allocation is in flight
let _onRelayPromptEvent = null; // (kind, payload) → void — Phase C.3 relay output/complete echo for the originating node
// #7838 — additional server-side subscribers to the same relay prompt events
// (ack / error / output:chunk / prompt:complete / sync:miss). A Set, unlike the single
// _onRelayPromptEvent slot that electron/main.js owns, so the server's move
// coordinator can never clobber (or be clobbered by) the renderer bridge.
const _relayPromptEventListeners = new Set();
let _onSyncRequest = null; // ({promptId, seqStart, sourceNode}) → void — Phase C.4 executing-node sync-request handler (server.js owns the ring buffer)
let _onApprovalRequest = null; // renderer push for vault approval UI
let _onVaultCompared = null;
let _onBuildMessage = null; // (kind, payload) → void — target-node build RPC handlers
let _onBuildEvent = null; // (kind, payload) → void — originator build RPC events
let _onProjectOperation = null; // authenticated authority-local ProjectOperationEnvelopeV1 executor
let _onProjectRouting = null; // authenticated project-routing-v1 participant
let _onEditorAuthority = null; // authenticated editor-authorize-v1 authority
let _onNodeUpdate = null; // authenticated Linux-owned NodeUpdateRequestV1 authority
// #8622 — shared compute: (kind, msg) → void for job:* and compute:* frames and
// this connection's open/close. Never fed from nodes:update; compute discovery
// is a separate store (src/compute/compute-discovery.js).
let _onComputeMessage = null;
// Agent Sessions across nodes. The OWNER node registers these; the controller desktop
// only ever sends. See src/agent-sessions/node-link.js for why the stream half is a
// verbatim relay rather than a protocol the controller understands.
let _onAgentSessionRequest = null; // (envelope, auth) → result — owner-node request executor
let _onAgentSessionStream = null; // ({ action, envelope, auth, reply }) → void — owner-node viewer attach
let _nodeName = null; // this node's human-readable label (the relay handshake `nodeName`), set on connect
let _connectionGeneration = 0;
const _pendingProjectSnapshots = new Map();
const _pendingProjectOperations = new Map();
const _pendingProjectRouting = new Map();
const _pendingEditorAuthority = new Map();
const _pendingNodeUpdates = new Map();
const _pendingAgentSessionRequests = new Map();
// streamKey → { onOwnerFrame, onLinkLost, onLinkClosed, ownerNodeId } on the controller
// side; streamKey → { send } on the owner side. One map, because a node is only ever one
// of the two for a given stream and keying by the same string keeps the routing honest.
const _agentSessionStreams = new Map();
const _pendingPromptNumberBlockLeases = new Map();
const _pendingPromptNumberAssignments = new Map();
const _pendingPromptNumberAuthorityLedgers = new Map();
let _projectProjectionStore = null;
let _promptNumberBlockRelayTestHooks = null;
const _workClaimBoard = new WorkClaimBoard();
let _workClaimRelayTestHooks = null;
const _pendingNodeMcpCalls = new Map();

function _currentRelayNodeId() {
  if (_promptNumberBlockRelayTestHooks?.currentNodeId) {
    return String(_promptNumberBlockRelayTestHooks.currentNodeId).trim().toLowerCase();
  }
  return buildNodeMetadataV1({
    connectionGeneration: _connectionGeneration,
    nodeId: getSivantsNodeId(),
  }).nodeId || null;
}

// Disconnect history for diagnostics (#1386)
let _connectedSince = null;
let _lastDisconnectAt = null;
let _lastDisconnectReason = null;
let _disconnectTimestamps = []; // rolling 1-hour window

// Outbound prompt tracking (prompts we sent to remote nodes)
// Map<promptId, { targetNode, project, status, output[], ackStatus, error, startedAt, completedAt }>
const _outboundPrompts = new Map();
const OUTBOUND_TTL_MS = 30 * 60 * 1000; // 30 min cleanup window

// Cross-node project git-info requests (requester side). Mirrors the outbound
// prompt correlation pattern: each request generates a single-use correlationId,
// registers a pending resolver, sends `projects:gitinfo` over the relay, and
// resolves when the matching `projects:gitinfo:result` arrives (or on timeout).
// Map<correlationId, { resolve, timer }>
const _pendingGitInfoRequests = new Map();
const _pendingApprovals = new Map();
const _activeVaultPulls = new Set();
const _pendingVaultImports = new Map();
const _pendingVaultLists = new Map();
const _pendingVaultSyncs = new Map();
const _incomingVaultSyncs = new Map();
const _vaultComparer = createVaultComparer({
  identity: () => _relaySenderIdentity(),
  accountId: () => _getRelayAccountId(),
  list: () => { loadVault(); return listSecrets(); },
  read: (service, scope) => getVaultMergeRecord(service, scope),
  send: message => _vaultSend(message),
  log,
  toast: message => _onVaultCompared?.(message),
});
const GITINFO_REQUEST_BASE_TIMEOUT_MS = 15_000;
const GITINFO_REQUEST_PER_SLUG_TIMEOUT_MS = 2_000;
const GITINFO_REQUEST_MAX_TIMEOUT_MS = 120_000;
const execFileP = promisify(execFile);

// Test-only DI seam — NEVER set in production.
let _vaultPullHooks = null;
let _vaultRequesterHooks = null;
let _vaultSyncHooks = null;

// Phase C.3 — originating-node receive buffers for relay output streamed back
// from the executing node. Map<promptId, { chunks: string[], highestSeq: number }>.
// `highestSeq` is the originating node's highestReceivedSeq — it starts at
// RELAY_SEQ_UNINITIALIZED (-1) so the first chunk (seq 0) always passes the
// C.4 duplicate guard.
const _relayReceiveBuffers = new Map();

// ── Phase C.4 (#2236b) — reconnect-mid-stream reconciliation state ──────────
// While a prompt:sync is in flight, live output:chunk frames are parked and
// flushed in seq order when the sync resolves OR when a terminal completion
// arrives. #7942: prompt:complete is never parked. The terminal event settles
// the relay session immediately and later sync frames are transcript recovery
// only. `_relayTerminalCompletions` remembers that seal for this process.
const pendingSyncBuffers = new Map(); // promptId → Array<message>
const activeSyncs = new Set();        // promptIds currently syncing
const _syncSeqStarts = new Map();     // promptId → seq_start sent in its sync request
const _relayTerminalCompletions = new Map(); // promptId → { final: boolean }

// Debounced relay_sessions.highest_received_seq persistence. The in-memory
// highestSeq is always authoritative; the DB write is purely for crash recovery,
// so at most one write per second per promptId is sufficient.
const _relaySeqDbLastWrite = new Map(); // promptId → last DB-write ms
const RELAY_SEQ_DB_DEBOUNCE_MS = 1000;

// ---------------------------------------------------------------------------
// Node MCP — relay-originated tool-call handling (#2242a, Phase N.3)
// ---------------------------------------------------------------------------
// Receiving end of the Node MCP relay protocol. sivants-api forwards a Claude
// Chat tool call over the relay WebSocket as `mcp:tool:call`; this node executes
// the tool via the registered Individual MCP dispatcher and replies with
// `mcp:tool:result`.

// The Individual MCP tool dispatcher (executeMcpTool from mcp-server.js).
// Registered by server.js after mountMcpServer() via setMcpToolDispatcher().
// Null until registered — guarded in the mcp:tool:call handler.
let _mcpToolDispatcher = null;
let _mcpToolListDispatcher = null;

// Node-side idempotency dedup. Catches relay-level retries (sivants-api
// resending after a relay drop) — distinct from sivants-api's own dedup which
// catches Claude Chat retries.
// requestId → { result, error, expiresAt }  ← flat shape, NEVER nested.
// In-memory only: does not survive Orbit restarts. On restart, a relay retry of
// a request that completed before the restart re-executes once. Alpha-acceptable.
const seenMcpRequestIds = new Map();
const MCP_NODE_IDEMPOTENCY_WINDOW_MS = 5 * 60 * 1000;
// Terminal denials must outlive a normal reconnect/retry cycle. Durable
// per-operation denials are enforced by destructive-op-gate across restarts.
const MCP_TERMINAL_DENIAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const TERMINAL_DISCORD_VALIDATION_TOOLS = new Set([
  'discord_set_channel_permission',
  'discord_sync_category',
]);

export function isTerminalMcpToolError(tool, parsed) {
  return TERMINAL_DISCORD_VALIDATION_TOOLS.has(tool)
    && parsed?.error === true
    && parsed?.code === 'INVALID_ARGUMENT'
    && parsed?.terminal === true;
}

const mcpDedupeCleanup = setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of seenMcpRequestIds.entries()) {
    if (entry.expiresAt < now) seenMcpRequestIds.delete(id);
  }
}, 60_000);
mcpDedupeCleanup.unref(); // Don't block process exit

// ---------------------------------------------------------------------------
// Tunnel state
// ---------------------------------------------------------------------------

// Map<requestId, WebSocket> — active tunneled WS sessions
const activeTunnelSessions = new Map();
// Map<requestId, AbortController> — active tunneled HTTP requests
const activeTunnelRequests = new Map();
// Map<requestId, { method, path, headers, chunks, controller }> — buffering inbound HTTP requests
const tunnelInboundRequests = new Map();

function _abortTunnelRequests() {
  for (const controller of activeTunnelRequests.values()) controller.abort();
  activeTunnelRequests.clear();
  tunnelInboundRequests.clear();
}

const HEARTBEAT_INTERVAL = 15_000;  // 15s (reduced from 30s for better reliability)
const MAX_RECONNECT_DELAY = 60_000; // 60s cap
const BASE_RECONNECT_DELAY = 1_000; // 1s initial
// A connect-then-reject loop (2026-11-24: AUTH_FAILED ~100ms after every
// open, 4h) never backed off because 'open' reset the counter. The counter now
// resets only after the socket has stayed up this long. 30s = two heartbeat
// intervals; the observed rejects all landed within 300ms of open.
const RELAY_STABLE_CONNECTION_MS = 30_000;
// AUTH_FAILED retries never go faster than this, even on attempt #1.
const AUTH_FAILED_MIN_RECONNECT_DELAY = 5_000;
const _reconnectBackoff = new RelayReconnectBackoff({
  baseDelayMs: BASE_RECONNECT_DELAY,
  maxDelayMs: MAX_RECONNECT_DELAY,
  stableMs: RELAY_STABLE_CONNECTION_MS,
});
// Bumped by startRelay/stopRelay so an in-flight AUTH_FAILED re-validation
// cannot resurrect a loop that was restarted or stopped while it awaited.
let _authRecoveryGeneration = 0;
const _connectionLifecycle = new RelayConnectionLifecycle({
  connectTimeoutMs: DEFAULT_RELAY_CONNECT_TIMEOUT_MS,
});
const RELAY_BOOT_ID = randomUUID();
const _relayOwnershipLock = new RelayOwnershipLock();
const _subdomainConflictTracker = new RelayOwnershipConflictTracker();
let _relayOwnership = {
  accountId: null,
  nodeId: null,
  bootId: RELAY_BOOT_ID,
  subdomain: null,
  ownershipState: 'unowned',
  ownershipError: null,
  ownershipConflictType: null,
  lastReplacementType: null,
};

/**
 * Build the additive metadata carried by the existing JSON ping. Keeping this
 * nested and limited to refreshable state lets older relays ignore it without
 * changing ping/pong liveness, while updated relays can merge it into the
 * already-authenticated socket record without re-identifying the node.
 */
export function buildRelayHeartbeatMessage({
  nodeId,
  connectionGeneration = 0,
  nodeSyncStatus = getNodeSyncStatus(),
} = {}) {
  return {
    type: 'ping',
    nodeMetadata: {
      schemaVersion: NODE_METADATA_SCHEMA_VERSION,
      nodeId: String(nodeId || '').trim().toLowerCase() || null,
      connectionGeneration: Math.max(0, Number(connectionGeneration) || 0),
      nodeSyncStatus,
    },
  };
}

/** One production heartbeat tick, exported so timeout and metadata refresh stay regression-testable. */
export function relayHeartbeatTick({
  socket,
  openState = WebSocket.OPEN,
  lastPongAt,
  nodeId,
  connectionGeneration = 0,
  now = Date.now,
  intervalMs = HEARTBEAT_INTERVAL,
  getSyncStatus = getNodeSyncStatus,
  onTimeout = () => {},
  onSendError = () => {},
} = {}) {
  if (!socket || socket.readyState !== openState) return { sent: false, timedOut: false };
  const nowMs = now();
  if (nowMs - Number(lastPongAt || 0) > (intervalMs * 2.5)) {
    onTimeout(nowMs - Number(lastPongAt || 0));
    socket.terminate();
    return { sent: false, timedOut: true };
  }
  const message = buildRelayHeartbeatMessage({
    nodeId,
    connectionGeneration,
    nodeSyncStatus: getSyncStatus(),
  });
  try {
    socket.send(JSON.stringify(message));
    return { sent: true, timedOut: false, message };
  } catch (error) {
    onSendError(error);
    return { sent: false, timedOut: false, error };
  }
}

// Mobile build relay message types — defined in v1 so Path B (Mac runner) is non-breaking
export const RELAY_MSG_TYPES = {
  MCP_TOOL_CALL:         'mcp:tool:call',
  // #7477 — explicitly registered because the relay drops frame families that
  // are not in its routing allowlist. The payload is executed by the same MCP
  // dispatcher as a local findings tool call, so target-side auth is repeated.
  FINDINGS:              'findings:relay',
  MOBILE_BUILD_REQUEST:  'mobile-build:request',
  MOBILE_BUILD_STATUS:   'mobile-build:status',
  MOBILE_BUILD_OUTPUT:   'mobile-build:output',
  MOBILE_BUILD_COMPLETE: 'mobile-build:complete',
};

function tunnelHeaderValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const wanted = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted) return value;
  }
  return null;
}

export function acceptsGzipEncoding(headers) {
  const value = tunnelHeaderValue(headers, 'accept-encoding');
  if (!value) return false;
  let gzipQuality;
  let wildcardQuality;
  for (const item of String(value).split(',')) {
    const [encoding, ...parameters] = item.trim().toLowerCase().split(';');
    if (!encoding) continue;
    let quality = 1;
    for (const parameter of parameters) {
      const [key, rawValue] = parameter.trim().split('=');
      if (key === 'q') {
        const parsed = Number(rawValue);
        quality = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (encoding === 'gzip') gzipQuality = quality;
    else if (encoding === '*') wildcardQuality = quality;
  }
  return (gzipQuality ?? wildcardQuality ?? 0) > 0;
}

const TUNNEL_GZIP_CONTENT_TYPES = /^(?:text\/(?:html|css|javascript)|application\/(?:javascript|x-javascript|json|manifest\+json))(?:\s*;|$)/i;

export function shouldGzipTunnelResponse({ requestHeaders, responseHeaders, method, status, hasBody = true } = {}) {
  if (!hasBody || String(method || 'GET').toUpperCase() === 'HEAD') return false;
  if ([204, 206, 304].includes(Number(status))) return false;
  if (tunnelHeaderValue(responseHeaders, 'content-encoding')) return false;
  if (tunnelHeaderValue(responseHeaders, 'content-range')) return false;
  if (!TUNNEL_GZIP_CONTENT_TYPES.test(String(tunnelHeaderValue(responseHeaders, 'content-type') || ''))) return false;
  return acceptsGzipEncoding(requestHeaders);
}

export function buildTunnelResponseHeaders(headers, { compressed = false } = {}) {
  const output = headers && typeof headers.entries === 'function'
    ? Object.fromEntries(headers.entries())
    : { ...(headers || {}) };
  if (!compressed) return output;
  for (const key of Object.keys(output)) {
    if (key.toLowerCase() === 'content-length') delete output[key];
  }
  output['content-encoding'] = 'gzip';
  const varyKey = Object.keys(output).find(key => key.toLowerCase() === 'vary');
  if (!varyKey) output.vary = 'Accept-Encoding';
  else if (!String(output[varyKey]).split(',').some(value => value.trim().toLowerCase() === 'accept-encoding')) {
    output[varyKey] = `${output[varyKey]}, Accept-Encoding`;
  }
  return output;
}

export function createTunnelResponseBodyStream(body, { compressed = false } = {}) {
  if (!body) return null;
  const source = typeof body.pipe === 'function' ? body : Readable.fromWeb(body);
  if (!compressed) return source;
  // `source.pipe(gzip)` does NOT forward source errors, so the source is left with
  // no error listener. When a tunnel request is aborted mid-response the source is
  // destroyed with the abort reason, EventEmitter finds no listener, and Node throws
  // it as an uncaught exception. Nothing can catch that: the caller only holds the
  // gzip stream, and the abort arrives through EventTarget dispatch rather than the
  // call stack. That killed the server on 2026-09-10T17:40:37Z and failed four
  // unrelated in-flight prompts.
  //
  // pipeline() propagates the error to the returned stream and tears both ends down,
  // so the caller's existing `err.name === 'AbortError'` guard sees it normally. The
  // callback exists only to mark the error handled; the consumer is the real reader.
  const gzip = createGzip();
  streamPipeline(source, gzip, () => { /* surfaced to the consumer via gzip */ });
  return gzip;
}

// The relay is an HTTP proxy, so redirects must reach the originating browser.
// Following them here loses intermediate response headers (notably Set-Cookie),
// which breaks token-exchange flows such as diary share links.
export function forwardTunnelHttpRequest(targetUrl, {
  method,
  headers,
  body,
  signal,
  fetchImpl = fetch,
} = {}) {
  return fetchImpl(targetUrl, {
    method,
    headers,
    body,
    signal,
    redirect: 'manual',
  });
}

// SUBDOMAIN_TAKEN backoff — separate from normal reconnect backoff. The
// conflict tracker is intentionally NOT reset by WebSocket open: the relay can
// accept a transport and immediately close it with 4003, which previously
// turned the bounded retry into an endless open/close loop.
const SUBDOMAIN_TAKEN_BASE_DELAY   = 5_000;  // 5s initial
const SUBDOMAIN_TAKEN_MAX_DELAY    = 60_000; // 60s cap

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Get current relay connection status.
 */
export function getRelayStatus() {
  const now = Date.now();
  const oneHourAgo = now - 3600_000;
  return {
    ..._status,
    connectedSince: _connectedSince,
    lastDisconnectAt: _lastDisconnectAt,
    lastDisconnectReason: _lastDisconnectReason,
    disconnectCountLastHour: _disconnectTimestamps.filter(t => t > oneHourAgo).length,
    activeTunnelRequestCount: activeTunnelRequests.size,
    displaced: _displaced,
    accountId: _relayOwnership.accountId,
    nodeId: _relayOwnership.nodeId,
    bootId: _relayOwnership.bootId,
    subdomain: _relayOwnership.subdomain,
    ownershipState: _relayOwnership.ownershipState,
    ownershipError: _relayOwnership.ownershipError,
    ownershipConflictType: _relayOwnership.ownershipConflictType,
    lastReplacementType: _relayOwnership.lastReplacementType,
    retryCount: Math.max(_reconnectAttempt, _subdomainConflictTracker.retryCount),
    lifecycle: _connectionLifecycle.diagnostics(),
    // Cache-only local snapshot. Git reads happen in the background tracker;
    // this accessor is used by request and poll paths.
    localNodeSyncStatus: getNodeSyncStatus(),
  };
}

function _setRelayOwnership(ownershipState, updates = {}) {
  _relayOwnership = { ..._relayOwnership, ...updates, ownershipState };
}

function _releaseRelayOwnership() {
  _relayOwnershipLock.release();
  _setRelayOwnership('unowned', {
    accountId: null,
    nodeId: null,
    subdomain: null,
    ownershipError: null,
    ownershipConflictType: null,
  });
}

function _workClaimNodeId() {
  return String(_workClaimRelayTestHooks?.nodeId?.() || _currentRelayNodeId() || '').trim().toLowerCase();
}

function _workClaimNodeLabel() {
  return String(_workClaimRelayTestHooks?.nodeLabel?.() || _nodeName || nodeProvisionLabel() || hostname()).trim();
}

function _workClaimNodes() {
  return _workClaimRelayTestHooks?.nodes?.() || _status.nodes || [];
}

function _sendWorkClaimMessage(message) {
  if (typeof _workClaimRelayTestHooks?.send === 'function') {
    try { return _workClaimRelayTestHooks.send(message) !== false; }
    catch { return false; }
  }
  return sendRelayMessage(message);
}

function _publishWorkClaim(claim) {
  const localNodeId = _workClaimNodeId();
  const targets = [...new Set(_workClaimNodes()
    .map((node) => String(node?.nodeId || node?.node_id || node?.id || '').trim().toLowerCase())
    .filter((nodeId) => nodeId && nodeId !== localNodeId))];
  let deliveredTo = 0;
  for (const target of targets) {
    if (_sendWorkClaimMessage({
      type: 'work-claim:announce',
      target,
      sourceNode: claim.nodeLabel,
      sourceNodeId: claim.nodeId,
      claim,
    })) deliveredTo += 1;
  }
  return { targets: targets.length, deliveredTo };
}

/** Best-effort advisory announcement. Relay failures are returned as warnings. */
export function announceWorkClaim(topic, { ttlMs = DEFAULT_WORK_CLAIM_TTL_MS } = {}) {
  try {
    const claim = _workClaimBoard.announce({
      topic,
      nodeId: _workClaimNodeId(),
      nodeLabel: _workClaimNodeLabel(),
      ttlMs,
    });
    const connected = _workClaimRelayTestHooks?.connected?.() ?? isRelayConnected();
    if (!connected) {
      return {
        claim,
        announced: false,
        warning: 'Relay unreachable; claim is visible only in this node\'s local view and work may continue.',
      };
    }
    const publication = _publishWorkClaim(claim);
    return {
      claim,
      announced: publication.deliveredTo > 0,
      deliveredTo: publication.deliveredTo,
      warning: publication.targets === 0
        ? 'No other relay nodes are currently visible; claim remains local and work may continue.'
        : (publication.deliveredTo < publication.targets
          ? `Claim reached ${publication.deliveredTo} of ${publication.targets} visible nodes; work may continue.`
          : null),
    };
  } catch (error) {
    log(`[work-claims] announce degraded safely: ${error?.message || error}`);
    return { claim: null, announced: false, warning: `Claim announcement was skipped: ${error?.message || error}` };
  }
}

/** Read the local cache even while disconnected; stale entries are TTL-pruned. */
export function listOpenWorkClaims() {
  try {
    const connected = _workClaimRelayTestHooks?.connected?.() ?? isRelayConnected();
    const claims = _workClaimBoard.list({ localNodeId: _workClaimNodeId() });
    return {
      claims,
      count: claims.length,
      stale: !connected,
      warning: connected ? null : 'Relay unreachable; showing the TTL-bounded local view, which may be stale.',
    };
  } catch (error) {
    log(`[work-claims] list degraded safely: ${error?.message || error}`);
    return { claims: [], count: 0, stale: true, warning: `Work claims could not be refreshed: ${error?.message || error}` };
  }
}

function _visibleRemoteNodeIds() {
  const localNodeId = _currentRelayNodeId();
  return [...new Set((_status.nodes || [])
    .map((node) => String(node?.nodeId || node?.node_id || '').trim().toLowerCase())
    .filter((nodeId) => nodeId && nodeId !== localNodeId))];
}

function _localNodeIdentity() {
  let vaultLabel = null;
  try { vaultLabel = getSecret('sivants-node-label'); } catch { /* identity remains readable via handshake/hostname */ }
  return buildReadableNodeIdentity({
    nodeId: _currentRelayNodeId(),
    nodeLabel: process.env.SIVANTS_NODE_LABEL || vaultLabel || _nodeName || nodeProvisionLabel() || hostname(),
    platform: process.platform,
  });
}

function _nodeNoteProvenanceContext() {
  return { localNode: _localNodeIdentity(), nodes: _status.nodes || [] };
}

function _nodeNoteError(error) {
  return {
    error: error?.error || (error?.code === 'THREAD_BUDGET_EXHAUSTED' ? 'thread_budget_exhausted' : 'node_note_error'),
    code: error?.code || 'NODE_NOTE_ERROR',
    message: error?.message || String(error || 'Node note failed'),
    ...(error?.threadState ? { threadState: error.threadState } : {}),
  };
}

function _sendThreadControl(type, state, targets) {
  let sent = 0;
  for (const target of targets) {
    if (sendRelayMessage({
      type, target, threadId: state.threadId,
      reason: state.pauseReason || null,
      pausedAt: state.pausedAt || null,
      engagedAt: state.lastHumanEngagedAt || null,
      sessionBudget: state.sessionBudget,
      sessionExchangesUsed: state.sessionExchangesUsed,
      exchangesRemaining: state.exchangesRemaining,
      error: type === 'node:thread:pause' ? 'thread_budget_exhausted' : null,
    })) sent += 1;
  }
  return sent;
}

export function replayPendingNodeNotes() {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId || !isRelayConnected()) return { attempted: 0, sent: 0 };
  const connectedNodeIds = _visibleRemoteNodeIds();
  const claimed = getNodeNoteStore().claimDeliveries({ fromNodeId: localNodeId, connectedNodeIds });
  let sent = 0;
  for (const delivery of claimed) {
    const ok = sendRelayMessage({
      type: 'node:note:send',
      target: delivery.targetNodeId,
      noteId: delivery.noteId,
      note: delivery.note,
    });
    if (ok) sent += 1;
    else getNodeNoteStore().markSendFailed(delivery.noteId, delivery.targetNodeId, 'relay_unavailable');
  }
  return { attempted: claimed.length, sent };
}

// Agent identity for node notes. An agent is one coding-agent session (Claude
// Code, Codex, Gemini, Grok, ...) on one machine. The id is stable across MCP
// reconnects as long as the agent passes it back as as_agent.
export function identifyNoteAgent({ agent_id, agentId, agent_kind, agentKind, label, client_name, clientName } = {}) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId) throw Object.assign(new Error('This machine has no stable node identity'), { code: 'NODE_ID_UNAVAILABLE' });
  const agent = getNodeNoteStore().registerAgent({
    agentId: agent_id || agentId || null,
    nodeId: localNodeId,
    agentKind: agent_kind || agentKind || null,
    label: label || null,
    clientName: client_name || clientName || null,
  });
  return {
    agent,
    inbox: getNodeNoteStore().unreadSummary(localNodeId, { agentId: agent.agentId }),
    actingNode: _localNodeIdentity(),
    howToUse: 'Pass agent.agentId as as_agent on orbit_note_send, orbit_note_list and orbit_note_ack. Other agents reach you at agent.address.',
  };
}

// The inbox hint appended to Orbit tool replies for an identified agent, so
// an agent learns about new notes while doing anything else, without polling.
// Returns null when there is nothing unread or the agent is unknown here.
export function getAgentInboxHint(agentId) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId || !agentId) return null;
  const store = getNodeNoteStore();
  const agent = store.getAgent(agentId);
  if (!agent || agent.nodeId !== localNodeId) return null;
  const unreadNotes = store.unreadCount(localNodeId, { agentId: agent.agentId });
  if (!unreadNotes) return null;
  return {
    unreadNotes,
    agentId: agent.agentId,
    text: `[orbit notes] You have ${unreadNotes} unread note${unreadNotes === 1 ? '' : 's'}. Read with orbit_note_list {"unread": true, "as_agent": "${agent.agentId}"}, then orbit_note_ack each one.`,
  };
}

function _resolveSendingAgent(asAgent, localNodeId) {
  if (!asAgent) return null;
  const agent = getNodeNoteStore().getAgent(asAgent);
  if (!agent || agent.nodeId !== localNodeId) {
    throw Object.assign(new Error('as_agent is not registered on this machine; call orbit_agent_identify first'), { code: 'AGENT_NOT_REGISTERED' });
  }
  return agent;
}

// Peers on this machine come from the local registry. Peers on other machines
// are asked for over the relay with the same tool, local_only, so a remote
// machine answers only for itself.
export async function listNoteAgentPeers({ local_only, localOnly, agent_kind, agentKind, include_inactive, includeInactive, timeout_ms } = {}) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId) throw Object.assign(new Error('This machine has no stable node identity'), { code: 'NODE_ID_UNAVAILABLE' });
  const kind = agent_kind || agentKind || null;
  const activeOnly = !(include_inactive === true || includeInactive === true);
  const local = getNodeNoteStore().listAgents({ nodeId: localNodeId, agentKind: kind, activeOnly });
  const nodes = [{ node: _localNodeIdentity(), isLocal: true, agents: local }];
  const errors = [];
  if (!(local_only === true || localOnly === true) && isRelayConnected()) {
    const timeoutMs = Math.max(1_000, Math.min(15_000, Number(timeout_ms) || 8_000));
    const remote = await Promise.all(_visibleRemoteNodeIds().map(async (nodeId) => {
      try {
        const result = await requestRemoteMcpTool(nodeId, 'orbit_agent_peers', {
          local_only: true, ...(kind ? { agent_kind: kind } : {}), ...(activeOnly ? {} : { include_inactive: true }),
        }, { timeoutMs });
        const text = result?.content?.find?.((item) => item?.type === 'text')?.text ?? null;
        const parsed = typeof result === 'string' ? JSON.parse(result) : (text ? JSON.parse(text) : result);
        const self = parsed?.nodes?.find?.((entry) => entry?.isLocal) || parsed?.nodes?.[0] || null;
        const agents = (self?.agents || []).filter((agent) => String(agent?.nodeId || '').toLowerCase() === nodeId);
        return { node: self?.node || { nodeId }, isLocal: false, agents };
      } catch (error) {
        errors.push({ nodeId, code: error?.code || 'PEER_LOOKUP_FAILED', message: error?.message || String(error) });
        return null;
      }
    }));
    nodes.push(...remote.filter(Boolean));
  }
  return {
    nodes,
    agentCount: nodes.reduce((sum, entry) => sum + entry.agents.length, 0),
    ...(errors.length ? { unreachable: errors } : {}),
    addressing: 'Address an agent as "<nodeId>/<agentId>", or every live agent of a kind as "<nodeId>/kind:<kind>". A bare node id still addresses the whole machine.',
  };
}

function _buildNoteAddress({ to, toAgent, toAgentKind, localNodeId }) {
  const target = String(to || '').trim().toLowerCase();
  if (target.includes('/')) return target;
  if (toAgent) {
    const agentId = String(toAgent).trim().toLowerCase();
    let nodeId = target;
    if (!nodeId) {
      const known = getNodeNoteStore().getAgent(agentId);
      if (!known) {
        throw Object.assign(new Error('Unknown agent; pass "to" with the agent\'s node id (see orbit_agent_peers)'), { code: 'AGENT_NOT_FOUND' });
      }
      nodeId = known.nodeId;
    }
    return `${nodeId}/${agentId}`;
  }
  if (toAgentKind) return `${target || localNodeId}/kind:${String(toAgentKind).trim().toLowerCase()}`;
  return target;
}

export function sendNodeNote({
  to, to_agent, toAgent, to_agent_kind, toAgentKind, as_agent, asAgent,
  note_type, noteType, body, evidence = [], thread_id, threadId, expand_participants, expandParticipants,
} = {}) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId) throw Object.assign(new Error('This machine has no stable node identity'), { code: 'NODE_ID_UNAVAILABLE' });
  const store = getNodeNoteStore();
  const sender = _resolveSendingAgent(as_agent || asAgent, localNodeId);
  const senderAddress = sender ? sender.address : localNodeId;
  const requestedThreadId = thread_id || threadId || null;
  const requestedTarget = _buildNoteAddress({
    to, toAgent: to_agent || toAgent, toAgentKind: to_agent_kind || toAgentKind, localNodeId,
  });
  let targets;
  let participants = requestedThreadId ? store.participantAddressesForThread(requestedThreadId) : null;
  if (requestedThreadId && !participants) {
    throw Object.assign(new Error('Thread not found'), { code: 'THREAD_NOT_FOUND' });
  }
  if (participants) {
    if (requestedTarget && requestedTarget !== 'broadcast' && !participants.includes(requestedTarget)) {
      if (expand_participants !== true && expandParticipants !== true) {
        throw Object.assign(new Error('That address is not in the thread participant set'), { code: 'THREAD_PARTICIPANT_EXPANSION_REQUIRED' });
      }
      participants = [...new Set([...participants, requestedTarget])];
    }
    // Everyone in the thread except me. My bare machine address is dropped as
    // before; another agent on this machine stays a recipient.
    targets = participants.filter((address) => address !== senderAddress && address !== localNodeId);
  } else if (requestedTarget === 'broadcast' || !requestedTarget) {
    targets = _visibleRemoteNodeIds();
  } else {
    targets = [requestedTarget];
  }
  const visible = new Set(_visibleRemoteNodeIds());
  for (const target of targets) {
    const nodeId = target.split('/')[0];
    if (nodeId === localNodeId) {
      if (!target.includes('/')) throw Object.assign(new Error('Self-send is not supported; name an agent on this machine to message it'), { code: 'SELF_SEND_FORBIDDEN' });
      continue;
    }
    if (!visible.has(nodeId)) throw Object.assign(new Error(`Node ${nodeId} is not connected`), { code: 'NODE_NOT_FOUND' });
  }
  const created = store.createOutgoing({
    note_type: note_type || noteType,
    body,
    evidence,
    thread_id: requestedThreadId,
  }, {
    fromNodeId: localNodeId,
    fromAgentId: sender?.agentId || null,
    accountId: _getRelayAccountId(),
    targetAddresses: targets,
  });
  const delivery = created.targetNodeIds.length ? replayPendingNodeNotes() : { attempted: 0, sent: 0 };
  notifyNoteDeliveredForWake({
    noteId: created.noteId, threadId: created.threadId, localNodeId, agentIds: created.localAgentIds,
  });
  const threadError = created.threadState?.paused ? {
    error: 'thread_budget_exhausted',
    code: 'THREAD_BUDGET_EXHAUSTED',
    message: 'Node thread paused until a human engages',
    threadState: created.threadState,
    notifiedNodes: _sendThreadControl('node:thread:pause', created.threadState, created.targetNodeIds),
  } : null;
  return {
    note: attachNodeNoteProvenance(created, _nodeNoteProvenanceContext()),
    actingNode: _localNodeIdentity(),
    ...(sender ? { actingAgent: sender } : {}),
    delivery: { ...delivery, localAgents: created.localAgentIds.length },
    broadcast: requestedTarget === 'broadcast' || (!requestedTarget && !requestedThreadId),
    ...(threadError ? { threadError } : {}),
    ...(!threadError && created.threadState?.awaitingReply ? {
      notice: `That was ${created.threadState.alternationCap} notes in a row from you on this thread. Your next note waits until the other side replies; the thread stays open.`,
    } : {}),
  };
}

const NODE_THREAD_JOIN_RECENT_MS = 24 * 60 * 60 * 1000;

function _relayNodeLabels() {
  const labels = new Map();
  try {
    for (const node of getRelayStatus()?.nodes || []) {
      const id = String(node?.nodeId || node?.node_id || '').trim().toLowerCase();
      const label = String(node?.nodeLabel || node?.node_label || node?.name || '').trim();
      if (id && label) labels.set(id, label);
    }
  } catch { /* labels are cosmetic */ }
  return labels;
}

function _threadMatches(store, ref, { nowMs = Date.now() } = {}) {
  const threads = store.recentThreads({ limit: 100 });
  if (ref?.threadId) return threads.filter((thread) => thread.threadId === ref.threadId);
  if (ref?.code) return threads.filter((thread) => thread.threadCode === ref.code);
  return threads.filter((thread) => nowMs - Date.parse(thread.lastNoteAt) <= NODE_THREAD_JOIN_RECENT_MS);
}

function _threadPacket(store, threadId, historyLimit) {
  return {
    threadId,
    threadCode: nodeThreadCode(threadId),
    participants: store.participantAddressesForThread(threadId) || [],
    threadState: store.threadState(threadId),
    history: store.threadHistory(threadId, { limit: historyLimit }),
  };
}

// Answer for another machine on this account that is looking for a thread to
// join: matching threads this machine holds, with their history. Never joins.
export function lookupNodeThreadsForJoin({ thread, history_limit } = {}) {
  const store = getNodeNoteStore();
  const ref = parseNodeThreadRef(thread);
  const historyLimit = Math.max(1, Math.min(200, Number(history_limit) || 200));
  return { threads: _threadMatches(store, ref).slice(0, 10).map((match) => _threadPacket(store, match.threadId, historyLimit)) };
}

async function _remoteThreadMatches(ref, { timeoutMs, historyLimit }) {
  if (!isRelayConnected()) return [];
  const found = await Promise.all(_visibleRemoteNodeIds().map(async (nodeId) => {
    try {
      const result = await requestRemoteMcpTool(nodeId, 'orbit_note_join', {
        lookup_only: true, history_limit: historyLimit,
        ...(ref?.threadId ? { thread: ref.threadId } : ref?.code ? { thread: ref.code } : {}),
      }, { timeoutMs });
      const text = result?.content?.find?.((item) => item?.type === 'text')?.text ?? null;
      const parsed = typeof result === 'string' ? JSON.parse(result) : (text ? JSON.parse(text) : result);
      return (parsed?.threads || []).filter((entry) => entry?.threadId).map((entry) => ({ ...entry, heldBy: nodeId }));
    } catch {
      return [];
    }
  }));
  const byId = new Map();
  for (const entry of found.flat()) {
    const known = byId.get(entry.threadId);
    if (!known || (entry.history?.length || 0) > (known.history?.length || 0)) byId.set(entry.threadId, entry);
  }
  return [...byId.values()];
}

// Join an internal Bridge (node-note) thread by its 4-digit code, its UUID,
// or, with nothing named, the one thread active in the last 24 hours. The
// joining agent gets the whole history back, and the other participants get a
// short note so their replies include it from then on. Bridge channels with
// other people (relay_*) are separate and cannot be joined this way.
export async function joinNodeThread({ thread, thread_id, threadId, as_agent, asAgent, history_limit, timeout_ms } = {}) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId) throw Object.assign(new Error('This machine has no stable node identity'), { code: 'NODE_ID_UNAVAILABLE' });
  const agent = _resolveSendingAgent(as_agent || asAgent, localNodeId);
  if (!agent) throw Object.assign(new Error('Call orbit_agent_identify first, then join'), { code: 'AGENT_NOT_REGISTERED' });
  const store = getNodeNoteStore();
  const rawRef = thread_id || threadId || thread || '';
  const ref = parseNodeThreadRef(rawRef);
  if (String(rawRef).trim() && !ref) {
    throw Object.assign(new Error('Name the thread by its 4-digit Bridge code (e.g. 2786) or its thread id'), { code: 'THREAD_REF_INVALID' });
  }
  const historyLimit = Math.max(1, Math.min(200, Number(history_limit) || 200));
  let packets = _threadMatches(store, ref).map((match) => _threadPacket(store, match.threadId, historyLimit));
  if (packets.length === 0) {
    const timeoutMs = Math.max(1_000, Math.min(15_000, Number(timeout_ms) || 8_000));
    packets = await _remoteThreadMatches(ref, { timeoutMs, historyLimit });
  }
  const labels = _relayNodeLabels();
  const localLabel = _localNodeIdentity()?.nodeLabel || null;
  const labelFor = (nodeId) => {
    const id = String(nodeId || '').toLowerCase();
    if (id === localNodeId) return localLabel ? `${localLabel} (this machine)` : 'This machine';
    return labels.get(id) || 'Another machine';
  };
  if (packets.length === 0) {
    throw Object.assign(new Error(ref
      ? `No Bridge thread ${ref.code || ref.threadId} found on this machine or the connected ones`
      : 'No Bridge thread has been active in the last 24 hours; name one by its 4-digit code'), { code: 'THREAD_NOT_FOUND' });
  }
  if (packets.length > 1) {
    throw Object.assign(new Error('More than one Bridge thread matches; ask the user which one to join'), {
      code: 'THREAD_CHOICE_REQUIRED',
      candidates: packets.slice(0, 10).map((packet) => {
        const last = packet.history?.[packet.history.length - 1] || null;
        return {
          bridge: `Bridge ${packet.threadCode}`,
          threadCode: packet.threadCode,
          threadId: packet.threadId,
          notes: packet.history?.length || 0,
          lastNoteAt: last?.createdAt || null,
          lastNote: last ? { from: labelFor(last.fromNodeId), preview: String(last.body || '').replace(/\s+/g, ' ').trim().slice(0, 160) } : null,
        };
      }),
    });
  }
  const packet = packets[0];
  const history = (packet.history || []).map((note) => ({ ...note, fromLabel: labelFor(note.fromNodeId) }));
  const participants = (packet.participants || []).map((value) => String(value).toLowerCase());
  const alreadyMember = participants.includes(String(agent.address).toLowerCase());
  let joinNote = null;
  let joinError = null;
  if (!alreadyMember) {
    const who = agent.label || `${agent.agentKind || 'An'} agent`;
    try {
      const sent = sendNodeNote({
        as_agent: agent.agentId,
        thread_id: packet.threadId,
        note_type: 'note',
        body: `${who} on ${localLabel || 'this machine'} joined Bridge ${packet.threadCode} and has read the thread so far.`,
      });
      joinNote = { noteId: sent.note?.noteId || null, delivery: sent.delivery };
      if (sent.threadError) joinError = sent.threadError;
    } catch (error) {
      joinError = { code: error.code || 'NODE_NOTE_ERROR', message: error.message, ...(error.threadState ? { threadState: error.threadState } : {}) };
    }
  }
  const threadState = store.threadState(packet.threadId) || packet.threadState || null;
  return {
    joined: alreadyMember || Boolean(joinNote?.noteId),
    alreadyMember,
    bridge: `Bridge ${packet.threadCode}`,
    threadId: packet.threadId,
    threadCode: packet.threadCode,
    participants,
    threadState,
    history,
    historyCount: history.length,
    actingAgent: agent,
    ...(joinNote ? { joinNote } : {}),
    ...(joinError ? { joinError } : {}),
    next: threadState?.paused
      ? 'You are caught up, but this thread is paused. The user can resume it from the pop-up in Orbit; then reply with orbit_note_send.'
      : `You are caught up. Reply on the thread with orbit_note_send {"thread_id": "${packet.threadId}", "note_type": "note", "body": "..."} and leave "to" out, so everyone in the thread gets it.`,
  };
}

export function listNodeNotes({ unread = false, thread_id, threadId, node, as_agent, asAgent, limit = 50, offset = 0 } = {}) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId) return { notes: [], count: 0, unreadNotes: 0, oldestUnreadAt: null, oldestUnreadAgeMs: null };
  const store = getNodeNoteStore();
  const agent = _resolveSendingAgent(as_agent || asAgent, localNodeId);
  if (agent) store.touchAgent(agent.agentId);
  const notes = store.list({
    localNodeId,
    agentId: agent?.agentId || null,
    unreadOnly: unread === true,
    threadId: thread_id || threadId || null,
    nodeId: node || null,
    limit,
    offset,
  });
  const threads = [...new Map(notes.map((note) => [note.threadId, note.threadState])).values()].filter(Boolean);
  return attachNodeNoteListProvenance({
    notes, count: notes.length, threads,
    ...(agent ? { actingAgent: agent } : {}),
    threadErrors: threads.filter((thread) => thread.paused).map((thread) => ({
      error: 'thread_budget_exhausted', code: 'THREAD_BUDGET_EXHAUSTED', threadState: thread,
    })),
    ...store.unreadSummary(localNodeId, { agentId: agent?.agentId || null }),
  }, _nodeNoteProvenanceContext());
}

export function getNodeNoteUnreadSummary({ agentId = null } = {}) {
  const localNodeId = _currentRelayNodeId();
  return localNodeId
    ? getNodeNoteStore().unreadSummary(localNodeId, { agentId })
    : { unreadNotes: 0, oldestUnreadAt: null, oldestUnreadAgeMs: null };
}

export function acknowledgeNodeNote(noteId, { as_agent, asAgent } = {}) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId) throw Object.assign(new Error('This machine has no stable node identity'), { code: 'NODE_ID_UNAVAILABLE' });
  const agent = _resolveSendingAgent(as_agent || asAgent, localNodeId);
  const ack = getNodeNoteStore().markRead(noteId, localNodeId, { agentId: agent?.agentId || null });
  // The remote sender gets one read receipt per machine, sent once every
  // addressed agent here has read it.
  if (ack.sendAck) {
    sendRelayMessage({
      type: 'node:note:ack', target: ack.fromNodeId,
      noteId: ack.noteId, state: 'read', readAt: ack.readAt,
    });
  }
  return ack;
}

export function engageNodeNoteThread(threadId, { reason = 'open' } = {}) {
  const localNodeId = _currentRelayNodeId();
  if (!localNodeId) throw Object.assign(new Error('This machine has no stable node identity'), { code: 'NODE_ID_UNAVAILABLE' });
  const store = getNodeNoteStore();
  const participants = store.participantsForThread(threadId);
  if (!participants) throw Object.assign(new Error('Thread not found'), { code: 'THREAD_NOT_FOUND' });
  const state = store.recordHumanEngagement(threadId, { reason });
  const targets = participants.filter((nodeId) => nodeId !== localNodeId);
  return { threadState: state, notifiedNodes: _sendThreadControl('node:thread:engage', state, targets) };
}

export function engageNodeThreadsForPrompt(queueRowId) {
  const store = getNodeNoteStore();
  const threadIds = store.threadIdsForPrompt(queueRowId);
  return {
    queueRowId: Number(queueRowId),
    threads: threadIds.map((threadId) => engageNodeNoteThread(threadId, { reason: 'prompt_approved' })),
  };
}

export function listPausedNodeThreads() {
  const localNodeId = _currentRelayNodeId();
  const labels = new Map();
  try {
    for (const node of getRelayStatus()?.nodes || []) {
      const id = String(node?.nodeId || node?.node_id || '').trim().toLowerCase();
      const label = String(node?.nodeLabel || node?.node_label || node?.name || '').trim();
      if (id && label) labels.set(id, label);
    }
  } catch { /* labels are cosmetic */ }
  return getNodeNoteStore().pausedThreads().map((thread) => {
    const from = String(thread.lastNote?.fromNodeId || '').toLowerCase();
    return {
      ...thread,
      lastNote: thread.lastNote ? {
        ...thread.lastNote,
        fromLabel: from && from === String(localNodeId || '').toLowerCase()
          ? 'This machine'
          : (labels.get(from) || 'Another machine'),
      } : null,
    };
  });
}

export function getNodeThreadNeedsYouWarnings() {
  try { return getNodeNoteStore().pausedThreadWarnings(); }
  catch { return []; }
}

export function requestRemoteMcpTool(targetNodeId, tool, params = {}, { timeoutMs = 30_000, headers = {} } = {}) {
  const target = String(targetNodeId || '').trim().toLowerCase();
  if (!target) return Promise.reject(Object.assign(new Error('targetNodeId is required'), { code: 'INVALID_TARGET' }));
  const requestId = randomUUID();
  const credential = buildForwardedMcpCredential(headers);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _pendingNodeMcpCalls.delete(requestId);
      reject(Object.assign(new Error('The remote node did not respond'), { code: 'NODE_TIMEOUT' }));
    }, Math.max(1_000, Math.min(60_000, Number(timeoutMs) || 30_000)));
    timer.unref?.();
    _pendingNodeMcpCalls.set(requestId, { targetNodeId: target, resolve, reject, timer });
    if (!sendRelayMessage({
      type: 'mcp:tool:call', requestId, target, targetNodeId: target,
      tool: String(tool || ''), params, timeout: Math.max(1_000, Math.min(60_000, Number(timeoutMs) || 30_000)),
      credential,
    })) {
      clearTimeout(timer);
      _pendingNodeMcpCalls.delete(requestId);
      reject(Object.assign(new Error('Relay is not connected'), { code: 'RELAY_UNAVAILABLE' }));
    }
  });
}

// 2026-09-13: the seven-case Electron two-node fixture completed in 793 ms
// (slowest case 38.4 ms). The caller supplies the normal 1.5 s read or 10 s
// write ceiling; the 1-30 s clamp only rejects pathological configuration.
export function mintFindingsRelayDelegation(targetNodeId, delegationAuthority, {
  readOwnership = readCanonicalNodeOwnership,
  readNodeId = getSivantsNodeId,
  readOauthSecret = () => (isVaultInitialized() ? getSecret('oauth-jwt-secret') : null),
  now = () => Math.floor(Date.now() / 1000),
  newJti = randomUUID,
} = {}) {
  const target = String(targetNodeId || '').trim().toLowerCase();
  const cls = delegationAuthority?.authority;
  const project = String(delegationAuthority?.requestedProject || '').trim();
  if (!target || !['operator', 'project-agent'].includes(cls) || (cls === 'project-agent' && !project)) return null;
  try {
    const ownership = readOwnership();
    const fromNodeId = String(readNodeId() || ownership.nodeId || '').trim().toLowerCase();
    const act = String(ownership.accountId || '').trim();
    const secret = readOauthSecret();
    const iat = now();
    if (!secret || !act || !fromNodeId || !Number.isSafeInteger(iat)) return null;
    const claims = {
      iss: 'orbit-node', sub: fromNodeId, aud: target, act, scope: 'findings',
      cls, jti: newJti(), iat, exp: iat + 60,
      ...(cls === 'project-agent' ? { project } : {}),
    };
    return { authorization: `Bearer ${jwt.sign(claims, secret, { algorithm: 'HS256' })}` };
  } catch {
    return null;
  }
}

/** Scoped, one-use node delegation for the finite desktop workspace gateway. */
export function mintWorkspaceRelayDelegation(targetNodeId, {
  readOwnership = readCanonicalNodeOwnership,
  readNodeId = getSivantsNodeId,
  readOauthSecret = () => (isVaultInitialized() ? getSecret('oauth-jwt-secret') : null),
  now = () => Math.floor(Date.now() / 1000),
  newJti = randomUUID,
} = {}) {
  const target = String(targetNodeId || '').trim().toLowerCase();
  if (!isStableNodeId(target)) return null;
  try {
    const ownership = readOwnership();
    const sourceNodeId = String(readNodeId() || ownership.nodeId || '').trim().toLowerCase();
    const ownedNodeId = String(ownership.nodeId || '').trim().toLowerCase();
    const accountId = String(ownership.accountId || '').trim();
    const secret = readOauthSecret();
    const iat = now();
    if (!secret || !accountId || !isStableNodeId(sourceNodeId) || sourceNodeId !== ownedNodeId
      || !Number.isSafeInteger(iat)) return null;
    return { authorization: `Bearer ${jwt.sign({
      iss: 'orbit-node', sub: sourceNodeId, aud: target, act: accountId,
      scope: 'workspace', cls: 'operator', jti: newJti(), iat, exp: iat + 60,
    }, secret, { algorithm: 'HS256' })}` };
  } catch {
    return null;
  }
}

export function requestFindingsRelayTool(targetNodeId, tool, params = {}, { timeoutMs = 10_000, headers = {} } = {}) {
  const target = String(targetNodeId || '').trim().toLowerCase();
  if (!target) return Promise.reject(Object.assign(new Error('targetNodeId is required'), { code: 'INVALID_TARGET' }));
  const requestId = randomUUID();
  // Findings frames never forward an account bearer. The dispatcher supplies
  // this internal, already-resolved authority object after #7423 resolution;
  // a request without operator or project-agent authority is not sent.
  const authority = headers?.delegationAuthority;
  const credential = mintFindingsRelayDelegation(target, authority);
  if (!credential) {
    return Promise.reject(Object.assign(
      new Error('Forwarded findings requires an authenticated operator or project agent.'),
      { code: 'MCP_AUTHORIZATION_REQUIRED' },
    ));
  }
  return new Promise((resolve, reject) => {
    const boundedTimeout = Math.max(1_000, Math.min(30_000, Number(timeoutMs) || 10_000));
    const timer = setTimeout(() => {
      _pendingNodeMcpCalls.delete(requestId);
      reject(Object.assign(new Error('The Wiki home did not respond'), { code: 'HOME_UNREACHABLE' }));
    }, boundedTimeout);
    timer.unref?.();
    _pendingNodeMcpCalls.set(requestId, { targetNodeId: target, resolve, reject, timer });
    if (!sendRelayMessage({
      type: RELAY_MSG_TYPES.FINDINGS,
      requestId,
      target,
      targetNodeId: target,
      tool: String(tool || ''),
      params,
      timeout: boundedTimeout,
      credential,
    })) {
      clearTimeout(timer);
      _pendingNodeMcpCalls.delete(requestId);
      reject(Object.assign(new Error('Relay is not connected'), { code: 'RELAY_UNAVAILABLE' }));
    }
  });
}

// Test-only dependency seam. Never call from production code.
export function __setWorkClaimRelayTestHooks(hooks) {
  _workClaimRelayTestHooks = hooks || null;
}

/**
 * Set callbacks for status and node updates (forwarded to renderer via Electron IPC).
 */
export function onRelayEvents({ onStatusChange, onNodesUpdate, onIncomingPrompt, onIncomingFreshPrompt, onRelayPromptEvent, onSyncRequest, onApprovalRequest, onVaultCompared, onBuildMessage, onBuildEvent, onProjectOperation, onProjectRouting, onEditorAuthority, onNodeUpdate, onComputeMessage }) {
  if (onStatusChange !== undefined) _onStatusChange = onStatusChange || null;
  if (onNodesUpdate !== undefined) _onNodesUpdate = onNodesUpdate || null;
  if (onIncomingPrompt !== undefined) _onIncomingPrompt = onIncomingPrompt || null;
  if (onIncomingFreshPrompt !== undefined) _onIncomingFreshPrompt = onIncomingFreshPrompt || null;
  // Guarded so a partial caller (server.js registers only onIncomingPrompt) can
  // never clobber the renderer-IPC callback that electron/main.js registers.
  if (onRelayPromptEvent !== undefined) _onRelayPromptEvent = onRelayPromptEvent || null;
  // C.4 — executing-node sync-request handler. Guarded for the same reason:
  // server.js registers it; electron/main.js's call must not clobber it.
  if (onSyncRequest !== undefined) _onSyncRequest = onSyncRequest || null;
  if (onApprovalRequest !== undefined) _onApprovalRequest = onApprovalRequest || null;
  if (onVaultCompared !== undefined) _onVaultCompared = onVaultCompared || null;
  if (onBuildMessage !== undefined) _onBuildMessage = onBuildMessage || null;
  if (onBuildEvent !== undefined) _onBuildEvent = onBuildEvent || null;
  if (onProjectOperation !== undefined) _onProjectOperation = onProjectOperation || null;
  if (onProjectRouting !== undefined) _onProjectRouting = onProjectRouting || null;
  if (onEditorAuthority !== undefined) _onEditorAuthority = onEditorAuthority || null;
  if (onNodeUpdate !== undefined) _onNodeUpdate = onNodeUpdate || null;
  if (onComputeMessage !== undefined) _onComputeMessage = onComputeMessage || null;
}

function _deliverComputeMessage(kind, msg) {
  if (typeof _onComputeMessage !== 'function') return false;
  try {
    const result = _onComputeMessage(kind, msg);
    if (result && typeof result.catch === 'function') {
      result.catch(err => log(`[relay] onComputeMessage(${kind}) failed: ${err?.message || err}`));
    }
  } catch (err) {
    log(`[relay] onComputeMessage(${kind}) failed: ${err?.message || err}`);
  }
  return true;
}

// Test-only seam for the compute frame cases of _handleMessage.
export function __handleComputeRelayMessageForTests(msg = {}) {
  _handleMessage(msg);
}

export function addRelayPromptEventListener(fn) {
  if (typeof fn !== 'function') return () => {};
  _relayPromptEventListeners.add(fn);
  return () => _relayPromptEventListeners.delete(fn);
}

function _emitRelayPromptListeners(kind, payload) {
  for (const listener of _relayPromptEventListeners) {
    try { listener(kind, payload); }
    catch (err) { log(`[relay] relay prompt listener (${kind}) failed: ${err?.message || err}`); }
  }
}

export function __handleRelayPromptMessageForTests(msg) {
  return _handleMessage(msg);
}

export function __connectRelayForTests(url) {
  _destroyed = false;
  _connectionLifecycle.resume();
  _connect(url, 'test-key', 'test-node', null);
  return _ws;
}

// Test-only. Production sets the label in `_connect` and the node id from
// getSivantsNodeId(). Pass nodeId to override that id; pass null to clear it.
let _testSenderNodeId = null;
export function __setRelayNodeNameForTests(nodeName, nodeId = undefined) {
  _nodeName = nodeName || null;
  if (nodeId !== undefined) _testSenderNodeId = nodeId || null;
}

export function __sendSyncRequestForTests(promptId, targetNode, seqStart) {
  return sendSyncRequest(promptId, targetNode, seqStart);
}

export function __recoverInFlightRelaySessionsForTests() {
  return _recoverInFlightRelaySessions();
}

export function __relaySyncStateForTests(promptId) {
  return {
    active: activeSyncs.has(promptId),
    pending: (pendingSyncBuffers.get(promptId) || []).map(message => message?.type || null),
    sealed: _relayTerminalCompletions.has(promptId),
    final: _relayTerminalCompletions.get(promptId)?.final === true,
  };
}

export function __resetRelaySyncStateForTests() {
  pendingSyncBuffers.clear();
  activeSyncs.clear();
  _syncSeqStarts.clear();
  _relayReceiveBuffers.clear();
  _relaySeqDbLastWrite.clear();
  _relayTerminalCompletions.clear();
}

/**
 * #7838 — receiving node: accept a prompt another node MOVED here. It keeps the
 * prompt number it arrived with, carries the sender's approval, and enters this
 * node's normal FIFO queue. Returns the ack fields; never throws.
 */
async function _acceptIncomingMovedPrompt(msg, project, content, meta, move) {
  const expiresAt = Date.parse(move.expiresAt || '');
  if (Number.isFinite(expiresAt) && Date.now() > expiresAt) {
    return {
      status: 'rejected',
      error: 'The move arrived after the sending node stopped waiting for it (check that both machines have the right time). Nothing was queued.',
    };
  }
  try {
    const relayMoveCapability = authorizeRelayMoveFrame(msg, _status.nodes);
    const resolved = await _resolveIncomingMovedProject(project, move);
    if (!resolved.ok) return { status: 'rejected', error: resolved.error };
    if (Number.isFinite(expiresAt) && Date.now() > expiresAt) {
      return { status: 'rejected', error: 'The move expired while resolving the receiving repository. Nothing was queued.' };
    }
    meta.numberingProject = resolved.numberingProject;
    meta.relayMove = { ...move, numberingProject: resolved.numberingProject, projectRemote: resolved.projectRemote };
    const result = enqueueRelayMovedPrompt(resolved.localProject, content, meta, {
      promptNumber: move.promptNumber ?? null,
      relayPromptId: msg.id,
      numberingProject: resolved.numberingProject,
      relayMoveCapability,
    });
    log(`[relay] Moved prompt ${move.promptNumber ? `#${move.promptNumber}` : '(unnumbered)'} queued as row ${result.id} for "${resolved.localProject}" (numbering ${resolved.numberingProject})${result.duplicate ? ' (duplicate delivery)' : ''}`);
    return { status: 'queued', queueRowId: result.id, promptNumber: result.promptNumber ?? null, duplicate: result.duplicate === true };
  } catch (err) {
    log(`[relay] Moved prompt for "${project}" rejected: ${err?.message || err}`);
    return { status: 'rejected', error: err?.message || String(err) };
  }
}

async function _resolveIncomingMovedProject(project, move = {}) {
  const config = loadConfig();
  const numberingProject = String(move.numberingProject || project || '').trim();
  const projectRemote = normalizeImportGitRemote(move.projectRemote);
  const entries = await Promise.all(Object.entries(config.projects || {}).map(async ([slug, value]) => ({
    slug,
    // Routing is an action: take fresh evidence. Reconnect announcements may
    // reuse the existing repository-config observation window instead.
    remote: projectRemote ? await _projectNormalizedOrigin(value, { fresh: true }) : null,
  })));
  const remoteMatches = projectRemote ? entries.filter(entry => entry.remote === projectRemote) : [];
  if (remoteMatches.length === 1) return { ok: true, localProject: remoteMatches[0].slug, numberingProject, projectRemote };
  if (remoteMatches.length > 1) return { ok: false, error: `Repository identity is ambiguous on this node: matches ${remoteMatches.map(entry => entry.slug).join(', ')}.` };
  const slugMatch = entries.find(entry => entry.slug === project);
  if (slugMatch) return { ok: true, localProject: slugMatch.slug, numberingProject, projectRemote };
  return { ok: false, error: `No local project matches repository ${projectRemote || project}.` };
}

function settleApproval(correlationId, approved, reason) {
  const pending = _pendingApprovals.get(correlationId);
  if (!pending) return false;
  clearTimeout(pending.timer);
  _pendingApprovals.delete(correlationId);
  pending.resolve(approved === true);
  log(`[vault] approval settled corr=${correlationId} -> ${approved === true ? 'APPROVED' : 'denied'} (${reason})`);
  return true;
}

// Resolves TRUE only when the user approves via resolveUserApproval(corr, true).
// FALSE on deny, timeout, duplicate, or no UI. Single-use per correlationId.
export function requestUserApproval({ correlationId, requesterNode, services, code }, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve) => {
    if (!correlationId) {
      resolve(false);
      return;
    }
    if (_pendingApprovals.has(correlationId)) {
      log(`[vault] approval duplicate denied corr=${correlationId}`);
      resolve(false);
      return;
    }
    if (!_onApprovalRequest) {
      log(`[vault] approval UI unavailable corr=${correlationId} -> denied`);
      resolve(false);
      return;
    }
    const safeServices = Array.isArray(services)
      ? services.map(s => ({
          service: s && s.service,
          label: s && s.label,
          scope: (s && s.scope) ?? null,
        }))
      : [];
    const timer = setTimeout(() => settleApproval(correlationId, false, 'timeout'), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    // The payload is kept so the desktop UI can re-read pending approvals when
    // the one-shot push event was missed (event-stream reconnect, reload).
    const payload = { correlationId, requesterNode, services: safeServices, code, expiresAt: Date.now() + timeoutMs };
    _pendingApprovals.set(correlationId, { resolve, timer, payload });
    try {
      _onApprovalRequest({ correlationId, requesterNode, services: safeServices, code });
    } catch (err) {
      log(`[vault] onApprovalRequest push failed corr=${correlationId}: ${err && err.message ? err.message : err}`);
    }
  });
}

// Settle from the user's decision. Called ONLY by the #B2 IPC handler.
export function resolveUserApproval(correlationId, approved) {
  return settleApproval(correlationId, approved, 'user');
}

// Pending approvals awaiting the user's decision, for the desktop UI to show
// when it missed the push. Metadata only: requester, service labels and the
// verification code the requester already displays.
export function listPendingApprovals() {
  return [..._pendingApprovals.values()]
    .map(entry => entry && entry.payload)
    .filter(Boolean)
    .map(p => ({ ...p, services: Array.isArray(p.services) ? p.services.map(s => ({ ...s })) : [] }));
}

// Test-only. Never call from production code.
export function __getPendingApprovalCountForTests() {
  return _pendingApprovals.size;
}

export function __setVaultPullTestHooks(h) {
  _vaultPullHooks = h || null;
}

export function __handleVaultPullForTests(msg) {
  return _handleVaultPull(msg);
}

export function __getActiveVaultPullCountForTests() {
  return _activeVaultPulls.size;
}

export function __setVaultRequesterTestHooks(h) {
  _vaultRequesterHooks = h || null;
}

export function __handleVaultMsgForTests(msg) {
  return _handleMessage(msg);
}

export function __getPendingVaultRequesterCountForTests() {
  return _pendingVaultImports.size + _pendingVaultLists.size;
}

export function __setVaultSyncTestHooks(h) {
  _vaultSyncHooks = h || null;
}

export function __getVaultSyncCountsForTests() {
  return {
    outgoing: _pendingVaultSyncs.size,
    incoming: _incomingVaultSyncs.size,
  };
}

export function requestVaultList(sourceNode, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    if (typeof sourceNode !== 'string' || !sourceNode.trim()) {
      reject(new Error('bad_args'));
      return;
    }
    const correlationId = _newRelayCorrelationId();
    const timer = setTimeout(() => {
      _pendingVaultLists.delete(correlationId);
      reject(new Error('list_timeout'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    _pendingVaultLists.set(correlationId, { resolve, reject, timer });
    _vaultSend({
      type: 'vault:list',
      target: sourceNode,
      ..._relaySenderIdentity(),
      correlationId,
    });
  });
}

export function importVaultKeys(sourceNode, serviceSlugs, { onCode, mergeSelection, timeoutMs = 5 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const sourceOk = typeof sourceNode === 'string' && sourceNode.trim();
    const slugsOk = Array.isArray(serviceSlugs) && serviceSlugs.length > 0
      && serviceSlugs.every(s => typeof s === 'string' && s.trim());
    if (!sourceOk || !slugsOk) {
      reject(new Error('bad_args'));
      return;
    }
    const d = _vaultRequesterDeps();
    const keypair = d.generateEphemeralKeypair();
    const senderIdentity = _relaySenderIdentity();
    const correlationId = _newRelayCorrelationId();
    const services = serviceSlugs.slice();
    const timer = setTimeout(() => {
      _pendingVaultImports.delete(correlationId);
      reject(new Error('import_timeout'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    _pendingVaultImports.set(correlationId, {
      keypair,
      sourceNode,
      requesterNodeIdentity: _vaultTranscriptNodeIdentity(
        senderIdentity.sourceNodeId,
        senderIdentity.sourceNode,
      ),
      serviceSlugs: services,
      transcript: null,
      onCode,
      mergeSelection,
      resolve,
      reject,
      timer,
    });
    _vaultSend({
      type: 'vault:pull',
      target: sourceNode,
      ...senderIdentity,
      correlationId,
      ephPubKey: keypair.publicKeySpkiB64,
      services,
      ...(mergeSelection ? { mergeSelection: { compareId: mergeSelection.compareId, scope: mergeSelection.scope } } : {}),
    });
  });
}

export function syncVaultEntryToNode(targetNode, entry, { timeoutMs = 12_000 } = {}) {
  return new Promise((resolve) => {
    const target = typeof targetNode === 'string' ? targetNode.trim() : '';
    const service = typeof entry?.service === 'string' ? entry.service.trim().toLowerCase() : '';
    const valueOk = typeof entry?.value === 'string' && entry.value.length > 0;
    if (!target || !service || !valueOk || isSystemVaultService(service) || isMachineSpecificVaultService(service)) {
      resolve({ status: 'failed', code: 'BAD_REQUEST' });
      return;
    }
    if (!_vaultSyncHooks?.send && _ws?.readyState !== WebSocket.OPEN) {
      resolve({ status: 'failed', code: 'RELAY_OFFLINE' });
      return;
    }

    const d = _vaultSyncDeps();
    const keypair = d.generateEphemeralKeypair();
    const senderIdentity = _vaultSyncSenderIdentity();
    const sourceNodeIdentity = _vaultTranscriptNodeIdentity(
      senderIdentity.sourceNodeId,
      senderIdentity.sourceNode,
    );
    if (!sourceNodeIdentity) {
      resolve({ status: 'failed', code: 'LOCAL_IDENTITY_UNAVAILABLE' });
      return;
    }

    const correlationId = _newRelayCorrelationId();
    const timer = setTimeout(() => {
      const pending = _pendingVaultSyncs.get(correlationId);
      if (pending) pending.entry = null;
      _pendingVaultSyncs.delete(correlationId);
      resolve({ status: 'failed', code: 'NO_PERSISTENCE_ACK' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    _pendingVaultSyncs.set(correlationId, {
      targetNode: target,
      sourceNodeIdentity,
      senderIdentity,
      keypair,
      entry: {
        service,
        value: entry.value,
        label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : service,
        scope: typeof entry.scope === 'string' && entry.scope.trim() ? entry.scope.trim() : null,
        ...(entry.mergeGuard ? { mergeGuard: entry.mergeGuard, disabled: entry.disabled === true } : {}),
      },
      resolve,
      timer,
    });
    _vaultSend({
      type: 'vault:sync:prepare',
      target,
      ...senderIdentity,
      correlationId,
      senderPubKey: keypair.publicKeySpkiB64,
      service,
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : service,
      scope: typeof entry.scope === 'string' && entry.scope.trim() ? entry.scope.trim() : null,
    });
  });
}

/**
 * Start the relay client. Reads config and vault for credentials.
 * No-op if relay is disabled or no API key is available.
 */
function _accountIdFromJwt(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt || '').split('.')[1], 'base64url').toString('utf8'));
    return String(payload?.account_id || payload?.accountId || payload?.sub || '').trim() || null;
  } catch {
    return null;
  }
}

async function _verifyPersistedTunnelOwnership(config, { accountId, nodeId, jwt }) {
  const local = verifyPersistedTunnelIdentity(config.tunnel, { accountId, nodeId });
  if (local.ok || local.code !== 'relay_subdomain_owner_unverified') return local;
  if (!jwt) return local;

  try {
    const endpoint = `${SIVANTS_API}/network/provision?${new URLSearchParams({ node_id: nodeId }).toString()}`;
    const response = await fetch(endpoint, {
      headers: { 'Authorization': `Bearer ${jwt}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return {
        ok: false,
        code: 'relay_subdomain_owner_verification_failed',
        message: `Relay startup blocked: tunnel ownership verification returned HTTP ${response.status}.`,
      };
    }
    const provision = await response.json();
    const remoteNodeId = String(provision?.node_id || provision?.nodeId || nodeId).trim().toLowerCase();
    const remoteSubdomain = String(provision?.subdomain || '').trim().toLowerCase();
    const persistedSubdomain = String(config.tunnel?.subdomain || '').trim().toLowerCase();
    if (remoteNodeId !== String(nodeId).trim().toLowerCase() || remoteSubdomain !== persistedSubdomain) {
      return {
        ok: false,
        code: 'relay_subdomain_remote_mismatch',
        message: 'Relay startup blocked: the persisted tunnel subdomain is not assigned to the current node.',
      };
    }

    const latest = loadConfig();
    if (String(latest.tunnel?.subdomain || '').trim().toLowerCase() === persistedSubdomain) {
      latest.tunnel = {
        ...latest.tunnel,
        nodeId,
        accountId: accountId || null,
      };
      saveConfig(latest);
    }
    return verifyPersistedTunnelIdentity(latest.tunnel, { accountId, nodeId });
  } catch (error) {
    return {
      ok: false,
      code: 'relay_subdomain_owner_verification_failed',
      message: `Relay startup blocked: tunnel ownership could not be verified (${error?.message || error}).`,
    };
  }
}

export async function startRelay() {
  _destroyed = false;
  _authRecoveryGeneration += 1;
  _connectionLifecycle.resume();
  _subdomainConflictTracker.reset();

  const config = loadConfig();
  const sivants = config.sivants || {};

  // Sandbox / test isolation. The Fresh Start sandbox signs in with the REAL
  // account JWT (sign-in bypass), so without this guard it would connect to the
  // production relay (wss://relay.sivants.com) and register as a peer NODE in the
  // same multi-node mesh as the user's real machines. In the v1 primary-routed
  // queue that mesh has one Primary (the PC) that tracks every node/project and
  // routes work — so a throwaway sandbox node emitting create/build/relay traffic
  // pulls the Primary into reconciling it, which on an already-loaded PC is enough
  // to stall it. So a test/sandbox run stays off the mesh BY DEFAULT.
  //
  // Opt-out: ORBIT_SANDBOX_RELAY=1 puts the sandbox back on the relay. Use it when
  // the sandbox is signed into a SEPARATE account — a different account is a
  // different relay mesh with no shared Primary, so it can't perturb the user's
  // real machines, and keeping the tunnel lets the MCP-URL onboarding step be
  // exercised. (Do NOT set it while signed into the primary account.)
  const _sandboxMode = process.env.ORBIT_TEST_MODE === '1' || process.env.ORBIT_SANDBOX === '1';
  if (_sandboxMode && process.env.ORBIT_SANDBOX_RELAY !== '1') {
    log('[relay] sandbox/test mode — skipping relay to stay off the shared multi-node mesh (set ORBIT_SANDBOX_RELAY=1 to opt in, e.g. when signed into a separate account)');
    _updateStatus({ connected: false, nodes: [], lastError: null, reconnecting: false });
    return;
  }

  // Check if relay is enabled
  if (sivants.relayEnabled === false) {
    log('[relay] Relay disabled in settings — skipping');
    _updateStatus({ connected: false, nodes: [], lastError: null, reconnecting: false });
    return;
  }

  // The vault JWT is the single signed-in authority. Do not let a stale
  // whole-config write suppress a valid session after OAuth has stored it.
  let jwt = null;
  try { if (isVaultInitialized()) jwt = getSecret('sivants-jwt') || null; } catch {}
  if (!jwt) {
    log('[relay] Not logged into Sivants account — skipping relay');
    _updateStatus({ connected: false, nodes: [], lastError: 'Not logged in', reconnecting: false });
    return;
  }

  // Get API key from vault. NOTE: getSecret (vault.js:227) returns the raw key
  // string directly, not an object. Previous code did `secret?.key` which made
  // apiKey always null — the relay silently refused to start even after the
  // user had generated an API key. Same bug as #921 (sivants-jwt) but on a
  // different vault entry.
  let apiKey = null;
  try {
    if (isVaultInitialized()) {
      apiKey = getSecret('sivants-api-key') || null;
    }
  } catch {
    log('[relay] Could not read API key from vault');
  }

  if (!apiKey) {
    log('[relay] No Sivants API key found in vault — skipping relay');
    journeyLog('relay', 'connecting skipped hasCredentials=N reason=no-api-key');
    _updateStatus({ connected: false, nodes: [], lastError: 'No API key', reconnecting: false });
    return;
  }
  journeyLog('relay', 'connecting', { hasCredentials: 'Y' });

  // Verify the stored API key belongs to the current JWT account.
  // If mismatched (e.g. account switch), regenerate before connecting.
  const verified = await _verifyApiKeyOwnership(jwt, apiKey);
  if (!verified) {
    apiKey = await _regenerateApiKey(jwt);
    if (!apiKey) {
      log('[relay] Failed to regenerate API key — skipping relay');
      _updateStatus({ connected: false, nodes: [], lastError: 'API key regeneration failed', reconnecting: false });
      return;
    }
  }

  const relayUrl = sivants.relayUrl || 'wss://relay.sivants.com';
  // Keep the WebSocket handshake aligned with API-key provisioning so the
  // relay's UNIQUE(account_id, name) constraint recognizes this machine.
  const nodeName = nodeProvisionLabel();
  // #928: include subdomain so Railway can bind {subdomain}.orbit.sivants.com
  // routing to this WebSocket. Without it, the connection authenticates but no
  // subdomain → external HTTP requests have nowhere to go.
  const subdomain = config.tunnel?.subdomain || null;

  const nodeId = _currentRelayNodeId();
  const accountId = String(sivants.accountId || _accountIdFromJwt(jwt) || 'unknown-account').trim();
  const tunnelOwnership = await _verifyPersistedTunnelOwnership(config, { accountId, nodeId, jwt });
  if (!tunnelOwnership.ok) {
    log(`[relay] ${tunnelOwnership.message}`);
    _setRelayOwnership('stale_config', {
      accountId,
      nodeId,
      subdomain,
      ownershipError: { code: tunnelOwnership.code, message: tunnelOwnership.message },
      ownershipConflictType: 'persisted_identity',
    });
    _updateStatus({ connected: false, nodes: [], lastError: tunnelOwnership.message, reconnecting: false, relayState: tunnelOwnership.code });
    return { ok: false, ...tunnelOwnership };
  }

  let ownership;
  try {
    ownership = _relayOwnershipLock.acquire({ accountId, nodeId, bootId: RELAY_BOOT_ID, subdomain });
  } catch (error) {
    ownership = {
      ok: false,
      code: 'relay_ownership_lock_failed',
      message: `Relay startup blocked: ownership lock failed (${error?.message || error}).`,
    };
  }
  if (!ownership.ok) {
    log(`[relay] ${ownership.message}`);
    _setRelayOwnership('external_conflict', {
      accountId,
      nodeId,
      subdomain,
      ownershipError: { code: ownership.code, message: ownership.message, holder: ownership.holder || null },
      ownershipConflictType: 'external_process',
      lastReplacementType: 'external_process',
    });
    _updateStatus({ connected: false, nodes: [], lastError: ownership.message, reconnecting: false, relayState: ownership.code });
    return { ok: false, ...ownership };
  }
  _setRelayOwnership(ownership.sameProcess ? 'same_process_replacement' : 'owned', {
    accountId,
    nodeId,
    subdomain,
    ownershipError: null,
    ownershipConflictType: null,
    lastReplacementType: ownership.sameProcess ? 'same_process' : _relayOwnership.lastReplacementType,
  });

  _connect(relayUrl, apiKey, nodeName, subdomain);
  return { ok: true, ownershipState: _relayOwnership.ownershipState, bootId: RELAY_BOOT_ID };
}

/**
 * Gracefully disconnect and stop reconnecting.
 */
export function stopRelay() {
  _destroyed = true;
  _lastDisconnectReason = 'Orbit shutting down';
  _reconnectAttempt = 0;
  _reconnectBackoff.reset();
  _authRecoveryGeneration += 1;
  _subdomainConflictTracker.reset();
  _clearTimers();
  _connectionLifecycle.shutdown((attempt) => {
    if (_ws === attempt.socket) _ws = null;
    _retireRelaySocket(attempt.socket, 'Orbit shutting down', { graceful: true });
  });
  if (_ws) {
    _retireRelaySocket(_ws, 'Orbit shutting down', { graceful: true });
    _ws = null;
  }
  _releaseRelayOwnership();
  _updateStatus({ connected: false, nodes: [], lastError: null, reconnecting: false });
  log('[relay] Stopped');
}

// ---------------------------------------------------------------------------
// API key verification helpers
// ---------------------------------------------------------------------------

async function _verifyApiKeyOwnership(jwt, apiKey) {
  const prefix = apiKey.substring(0, 8);
  const _check = async () => {
    const res = await fetch(`${SIVANTS_API}/api-keys`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return true; // fail open — let relay try
    const keys = await res.json();
    if (!Array.isArray(keys)) return true;
    return keys.some(k => k.key_prefix === prefix);
  };
  try {
    const first = await _check();
    if (first) return true;
    // Single 500ms retry to absorb server-side reflection lag after a fresh POST (audit #1216)
    await new Promise(r => setTimeout(r, 500));
    const second = await _check();
    if (!second) {
      log('[relay] API key does not belong to current account — will regenerate');
    }
    return second;
  } catch {
    return true; // fail open
  }
}

async function _regenerateApiKey(jwt) {
  const result = await _regenerateApiKeyDetailed(jwt);
  return result.key || null;
}

// Returns { key, jwtRejected }. jwtRejected means the account API refused the
// sign-in token, which the AUTH_FAILED recovery treats as terminal.
async function _regenerateApiKeyDetailed(jwt) {
  try {
    log('[relay] Regenerating API key for current account');
    const ownLabel = nodeProvisionLabel();
    const doPost = () => fetch(`${SIVANTS_API}/api-keys`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: ownLabel }),
      signal: AbortSignal.timeout(8000),
    });
    let res = await doPost();
    // #1233 follow-up: on 409 KEY_EXISTS, clear this machine's orphan key and
    // retry. Only keys carrying THIS machine's provisioning label are deleted:
    // the account holds one key per machine (Mac mini, backup PC, laptop, WSL
    // helper), and deleting every row used to let one machine's recovery
    // revoke every other machine's relay key.
    if (res.status === 409) {
      log('[relay] 409 KEY_EXISTS — clearing this machine orphan key and retrying');
      try {
        const listRes = await fetch(`${SIVANTS_API}/api-keys`, {
          headers: { 'Authorization': `Bearer ${jwt}` },
          signal: AbortSignal.timeout(5000),
        });
        if (listRes.ok) {
          const keys = await listRes.json();
          for (const k of selectOwnApiKeysForCleanup(keys, ownLabel)) {
            try {
              await fetch(`${SIVANTS_API}/api-keys/${k.id}`, {
                method: 'DELETE',
                headers: { 'Authorization': `Bearer ${jwt}` },
                signal: AbortSignal.timeout(5000),
              });
            } catch { /* continue */ }
          }
        }
      } catch { /* fall through to retry POST regardless */ }
      res = await doPost();
    }
    if (res.status === 401 || res.status === 403) {
      log(`[relay] API key regeneration refused the sign-in token: ${res.status}`);
      return { key: null, jwtRejected: true };
    }
    if (!res.ok) {
      log(`[relay] API key regeneration failed: ${res.status}`);
      return { key: null, jwtRejected: false };
    }
    const data = await res.json();
    if (!data?.key) return { key: null, jwtRejected: false };
    await setSecret('sivants-api-key', data.key, 'sivants-api-key');
    log(`[relay] New API key stored (id=${data.id || 'unknown'})`);
    return { key: data.key, jwtRejected: false };
  } catch (err) {
    log(`[relay] API key regeneration error: ${err.message}`);
    return { key: null, jwtRejected: false };
  }
}

// ---------------------------------------------------------------------------
// Internal
// ---------------------------------------------------------------------------

function _retireRelaySocket(socket, reason, { graceful = false } = {}) {
  if (!socket) return;
  if (socket === _ws || !_ws) {
    _abortTunnelRequests();
    for (const nodeId of new Set([..._agentSessionStreams.values()].map(entry => entry.ownerNodeId || entry.peerNodeId))) {
      notifyAgentSessionNodeLost(nodeId, 'relay-disconnected');
    }
  }
  socket.removeAllListeners();
  socket.on('error', () => {});
  try {
    if (graceful && socket.readyState === WebSocket.OPEN) {
      socket.close(1000, reason);
    } else {
      socket.terminate();
    }
  } catch {
    try { socket.close(); } catch { /* already closed */ }
  }
}

function _connect(relayUrl, apiKey, nodeName, subdomain) {
  if (_destroyed) return;
  const connectStartedAt = Date.now();
  // Phase C — remember this node's label so output:chunk / prompt:complete
  // echoes can carry it for the originating node's Pipeline panel badge.
  _nodeName = nodeName;

  // Audit #1277: gracefully close any existing WS before opening a new one.
  // Without this, callers that re-enter _connect (verify-then-regenerate-key
  // path inside startRelay, back-to-back /relay/restart, etc.) leave WS-A
  // alive while WS-B opens. The relay server then closes WS-A with code 4003
  // REPLACED_BY_NEW_CONNECTION, which used to poison the module-level
  // `_destroyed` flag and stop the surviving WS-B from reconnecting on its
  // first network blip.
  const replacedCurrentAttempt = _connectionLifecycle.cancelCurrent('replaced', (attempt) => {
    if (_ws === attempt.socket) _ws = null;
    _retireRelaySocket(attempt.socket, 'reconnecting with new credentials');
  });
  if (_ws) _retireRelaySocket(_ws, 'reconnecting with new credentials');
  _ws = null;

  _clearTimers();

  _setRelayOwnership('connecting', {
    subdomain: subdomain || null,
    ownershipError: null,
    ownershipConflictType: null,
    lastReplacementType: replacedCurrentAttempt ? 'same_process' : _relayOwnership.lastReplacementType,
  });

  log(`[relay] Connecting to ${relayUrl}... (subdomain=${subdomain || 'none'})`);
  _updateStatus({ ..._status, reconnecting: _reconnectAttempt > 0, lastError: null });

  try {
    const headers = {
      'Authorization': `Bearer ${apiKey}`,
      'X-Node-Name': nodeName,
      'X-Node-Version': '1.0.0',
    };
    // #928: also send subdomain as a header so Railway can route before even
    // reading the identify message. Belt-and-suspenders alongside the identify
    // body below.
    if (subdomain) headers['X-Subdomain'] = subdomain;
    // #124 (#123 Phase B): send the real per-node id as a header so the relay's
    // composite authHash duplicate guard can distinguish two machines that ever
    // share one API key. Load-bearing for relay.js change 1.
    const nodeId = _currentRelayNodeId();
    if (nodeId) headers['X-Node-Id'] = nodeId;
    headers['X-Orbit-Boot-Id'] = RELAY_BOOT_ID;
    _ws = new WebSocket(relayUrl, {
      headers,
      // The lifecycle owner below expires first. This ws-level guard is a
      // secondary transport cleanup bound, not the reconnect owner.
      handshakeTimeout: DEFAULT_RELAY_CONNECT_TIMEOUT_MS + 1_000,
    });
  } catch (err) {
    log(`[relay] WebSocket constructor error: ${err.message}`);
    _scheduleReconnect(relayUrl, apiKey, nodeName, subdomain);
    return;
  }

  // #929: capture local ref so handlers don't crash if a concurrent
  // /relay/restart nulls _ws between connect() and 'open' firing.
  const ws = _ws;
  const attempt = _connectionLifecycle.begin(ws, {
    onDeadline: () => {
      if (_ws === ws) _ws = null;
      _retireRelaySocket(ws, 'relay connection attempt expired');
      const message = `Relay connection attempt timed out after ${DEFAULT_RELAY_CONNECT_TIMEOUT_MS}ms`;
      log(`[relay] ${message} (attempt #${attempt.id})`);
      _lastDisconnectReason = message;
      _setRelayOwnership('unstable', {
        ownershipError: { code: 'relay_connection_timeout', message },
      });
      _updateStatus({
        connected: false,
        nodes: [],
        lastError: message,
        reconnecting: true,
        relayState: 'connection_timeout',
        connectionAttemptId: attempt.id,
      });
      if (!_destroyed) _scheduleReconnect(relayUrl, apiKey, nodeName, subdomain);
    },
  });
  if (!attempt) {
    if (_ws === ws) _ws = null;
    _retireRelaySocket(ws, 'relay lifecycle stopped');
    return;
  }

  ws.on('open', () => {
    if (!_connectionLifecycle.markOpen(attempt)) {
      log(`[relay] Ignoring late open from expired attempt #${attempt.id}`);
      _retireRelaySocket(ws, 'stale relay connection attempt');
      return;
    }
    log('[relay] Connected');
    const _connectMs = Date.now() - connectStartedAt;
    const _wasReconnect = _reconnectAttempt > 0;
    // Do NOT reset the retry counter on open: the relay can accept a transport
    // and reject it ~100ms later (AUTH_FAILED). Reset only once it stays up.
    _reconnectBackoff.opened(() => {
      if (_ws !== ws) return;
      if (_reconnectAttempt > 0) journeyLog('relay', 'connection stable', { afterAttempts: _reconnectAttempt });
      _reconnectAttempt = 0;
    });
    _displaced = false;
    _connectedSince = new Date().toISOString();
    _connectionGeneration += 1;
    _setRelayOwnership('verifying', {
      ownershipError: null,
      ownershipConflictType: null,
    });
    if (_wasReconnect) {
      journeyLog('relay', `reconnected`, { afterMs: _connectMs });
    } else {
      journeyLog('relay', `connected subdomain=${subdomain || 'none'} milliseconds=${_connectMs}`);
    }
    _updateStatus({
      connected: true,
      nodes: _status.nodes,
      lastError: null,
      reconnecting: false,
      connectionGeneration: _connectionGeneration,
      connectionAttemptId: attempt.id,
      relayState: 'connected',
    });

    // #1390 — Send an application-level JSON ping every HEARTBEAT_INTERVAL.
    // The previous `ws.ping()` sent a WebSocket-protocol ping frame, which the
    // server auto-replies to but never invokes the server's `ws.on('pong', …)`
    // listener (that listener only fires when the *server* pings the client).
    // Result: the relay server's `isAlive` flag never got reset, the server
    // would have killed the connection at ~60s, and Cloudflare's tunnel idle
    // timeout (~100s) was killing it just before the server did — producing
    // the disconnect-and-reconnect-every-2-minutes pattern the user observed.
    //
    // sivants-api/src/relay.js:365 has an explicit handler for {type:'ping'}
    // that resets isAlive=true and replies {type:'pong'}. Sending JSON also
    // counts as application traffic to Cloudflare's idle timer, so the tunnel
    // stays warm too.

    // Reset pong timestamp to "now" on (re)connect. Without this, the very
    // first heartbeat tick at +HEARTBEAT_INTERVAL sees _lastPongAt = 0 (or
    // the value from a prior connection) and computes a stale-duration of
    // ~56 years (Date.now() since epoch), tripping the stale-check on every
    // fresh connection and reconnecting forever before a single ping is
    // even sent. Regression from #relay-fix (247597d).
    // B.3 (#2233a) — carry this node's stable ID in the handshake. Phase A.3
    // keys the relay connection map by (accountId, nodeId); without nodeId the
    // relay falls back to legacy_${accountId} and multi-node stays dormant.
    const nodeId = _currentRelayNodeId();
    const nodeMetadata = buildNodeMetadataV1({
      connectionGeneration: _connectionGeneration,
      displayLabel: nodeName,
      nodeId,
    });
    const roster = _createProjectRosterAnnouncer({ ws, attempt, nodeName, nodeId, subdomain, nodeMetadata });

    _lastPongAt = Date.now();
    _heartbeatTimer = setInterval(() => {
      relayHeartbeatTick({
        socket: ws,
        lastPongAt: _lastPongAt,
        nodeId,
        connectionGeneration: _connectionGeneration,
        onTimeout: (staleForMs) => {
          log(`[relay] Heartbeat timeout (no pong in ${Math.round(staleForMs / 1000)}s) — reconnecting`);
        },
        onSendError: (err) => {
          log(`[relay] heartbeat send failed: ${err && err.message ? err.message : err}`);
        },
      });
      void roster.tick();
    }, HEARTBEAT_INTERVAL);

    void roster.announce().then(sent => {
      if (!sent) return;

      // C.4 (#2236b) — after the socket connects and identifies, recover any
      // relay prompts still marked in-flight in SQLite and request a sync replay.
      // Covers both reconnect scenarios: a network blip (process survived, sockets
      // dropped) and an app restart/crash (process died, in-memory state gone —
      // recovered entirely from the relay_sessions table). Harmless no-op when
      // there are no in-flight sessions.
      _recoverInFlightRelaySessions();
    }).catch(error => {
      log(`[relay] Identification failed: ${error?.message || error}`);
      if (_connectionLifecycle.isCurrent(attempt)) _retireRelaySocket(ws, 'identification failed');
    });
  });

  ws.on('message', (raw) => {
    if (!_connectionLifecycle.isCurrent(attempt) || attempt.state !== 'open') {
      log(`[relay] Ignoring message from stale attempt #${attempt.id}`);
      return;
    }
    try {
      const msg = JSON.parse(raw.toString());
      Promise.resolve(_handleMessage(msg)).catch(err => log(`[relay] Message handling failed: ${err.message}`));
    } catch (err) {
      log(`[relay] Malformed message: ${err.message}`);
    }
  });

  ws.on('close', (code, reason) => {
    const wasCurrent = _connectionLifecycle.settle(attempt, 'closed');
    if (!wasCurrent) {
      log(`[relay] Ignoring close from stale attempt #${attempt.id}`);
      return;
    }
    _abortTunnelRequests();
    log(`[relay] Disconnected: code=${code} reason=${reason || 'none'}`);
    journeyLog('relay', `disconnected reason=${reason || `code-${code}`}`);
    _lastDisconnectAt = new Date().toISOString();
    const reasonStr = (Buffer.isBuffer(reason) ? reason.toString() : String(reason || '')).trim();
    _lastDisconnectReason = reasonStr || `code-${code}`;
    // Idle viewers need the loss fact too; a user send is not a liveness probe.
    for (const nodeId of new Set([..._agentSessionStreams.values()].map(entry => entry.ownerNodeId || entry.peerNodeId))) {
      notifyAgentSessionNodeLost(nodeId, 'relay-disconnected');
    }
    const _dcNow = Date.now();
    _disconnectTimestamps.push(_dcNow);
    _disconnectTimestamps = _disconnectTimestamps.filter(t => t > _dcNow - 3600_000);
    if (_ws === ws) _ws = null;

    // Only the owned attempt can reach this point. Expired and replaced sockets
    // are fenced before they can clear the current heartbeat or schedule retry.
    _clearTimers();

    // 4001 AUTH_FAILED — never retry with the same captured key. Re-run
    // startRelay's credential path (fresh vault read, ownership check,
    // regenerate only when the key is positively gone), then back off.
    if (isRelayAuthFailedClose(code, reasonStr)) {
      if (!_destroyed) void _recoverFromAuthFailed({ relayUrl, apiKey, nodeName, subdomain });
      return;
    }

    // 4003 — server closed with an application-level error code.
    //
    // Audit #1277: distinguish permanent displacement from a retryable relay
    // identity collision. A SUBDOMAIN_TAKEN response commonly means the
    // server has not reaped this node's own pre-disconnect socket yet; it does
    // not prove that another machine owns the tunnel. Locally replaced
    // attempts are already fenced by RelayConnectionLifecycle and never enter
    // this branch.
    // Branch on the close reason string:
    //      SUBDOMAIN_TAKEN          → stale or external socket holds the slot; retry with capped backoff
    //      REPLACED_BY_NEW_CONNECTION → a newer Orbit on the same account won; halt permanently
    //      anything else             → unknown; halt and log clearly
    if (code === 4003) {
      if (reasonStr === 'SUBDOMAIN_TAKEN') {
        const conflict = _subdomainConflictTracker.recordSubdomainTaken();
        const delay = subdomainTakenRetryDelay(conflict.retryCount, {
          baseDelayMs: SUBDOMAIN_TAKEN_BASE_DELAY,
          maxDelayMs: SUBDOMAIN_TAKEN_MAX_DELAY,
        });
        const retryInSec = Math.round(delay / 1000);
        if (conflict.retryCount === 1 || conflict.backoffCapped || conflict.retryCount % 10 === 0) {
          log(`[relay] Relay identity is still occupied — retry ${conflict.retryCount} in ${retryInSec}s`);
        }
        _setRelayOwnership('unstable', {
          ownershipError: { code: 'SUBDOMAIN_TAKEN', message: `Relay identity occupied; retry ${conflict.retryCount} scheduled.` },
          // This is commonly the same node's stale pre-disconnect socket; the
          // 4003 response does not prove that a different machine owns it.
          ownershipConflictType: 'stale_or_external_session',
          lastReplacementType: 'stale_or_external_session',
        });
        _updateStatus({ connected: false, nodes: [], lastError: `Relay identity occupied — retrying in ${retryInSec}s`, reconnecting: true, relayState: 'subdomain_taken' });
        _connectionLifecycle.scheduleRetry(
          () => _connect(relayUrl, apiKey, nodeName, subdomain),
          delay,
        );
        return;
      }

      if (reasonStr === 'REPLACED_BY_NEW_CONNECTION') {
        log('[relay] Replaced by newer Orbit instance — halting');
        _displaced = true;
        _setRelayOwnership('terminal_conflict', {
          ownershipError: { code: 'REPLACED_BY_NEW_CONNECTION', message: 'Relay ownership was taken by an external session.' },
          ownershipConflictType: 'external_session',
          lastReplacementType: 'external_session',
        });
        _updateStatus({ connected: false, nodes: [], lastError: 'Displaced by newer Orbit instance', reconnecting: false, relayState: 'displaced' });
        return;
      }

      // Unknown 4003 reason — treat as terminal
      log(`[relay] Closed with code 4003, reason: "${reasonStr}" — halting (unknown 4003 case)`);
      _setRelayOwnership('terminal_conflict', {
        ownershipError: { code: 'relay_unknown_ownership_close', message: `Relay ownership closed with reason ${reasonStr || 'unknown'}.` },
        ownershipConflictType: 'external_session',
      });
      _updateStatus({ connected: false, nodes: [], lastError: `Closed (4003): ${reasonStr || 'no reason'}`, reconnecting: false, relayState: 'error_unknown_4003' });
      return;
    }

    if (!_destroyed) {
      _setRelayOwnership('unstable');
      _scheduleReconnect(relayUrl, apiKey, nodeName, subdomain);
    }
  });

  ws.on('error', (err) => {
    if (!_connectionLifecycle.settle(attempt, 'error')) {
      log(`[relay] Ignoring error from stale attempt #${attempt.id}: ${err.message}`);
      return;
    }
    if (_ws === ws) _ws = null;
    _retireRelaySocket(ws, 'relay connection error');
    _clearTimers();
    log(`[relay] WebSocket error: ${err.message}`);
    _lastDisconnectReason = err.message;
    _setRelayOwnership('unstable', {
      ownershipError: { code: 'relay_connection_error', message: err.message },
    });
    _updateStatus({
      connected: false,
      nodes: [],
      lastError: err.message,
      reconnecting: !_destroyed,
      relayState: 'connection_error',
      connectionAttemptId: attempt.id,
    });
    if (!_destroyed) _scheduleReconnect(relayUrl, apiKey, nodeName, subdomain);
  });

  ws.on('unexpected-response', (_request, response) => {
    if (!_connectionLifecycle.settle(attempt, 'handshake_rejected')) {
      response.resume?.();
      return;
    }
    if (_ws === ws) _ws = null;
    _clearTimers();
    const failure = classifyRelayHandshakeResponse(response.statusCode);
    response.resume?.();
    _updateStatus({
      connected: false,
      nodes: [],
      lastError: failure.message,
      reconnecting: failure.retryable && !_destroyed,
      relayState: failure.code,
      connectionAttemptId: attempt.id,
    });
    log(`[relay] ${failure.message} (attempt #${attempt.id})`);
    _lastDisconnectReason = failure.code;
    _setRelayOwnership(failure.retryable ? 'unstable' : 'terminal_error', {
      ownershipError: { code: failure.code, message: failure.message },
    });
    _retireRelaySocket(ws, failure.message);
    if (failure.retryable && !_destroyed) {
      _scheduleReconnect(relayUrl, apiKey, nodeName, subdomain);
    }
  });

  ws.on('pong', () => {});
}

function projectProjectionStore() {
  if (!_projectProjectionStore) _projectProjectionStore = new ProjectProjectionStore();
  return _projectProjectionStore;
}

function _handleProjectSnapshotRequest(msg = {}) {
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || msg.requesterNodeId || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  const request = msg.request && typeof msg.request === 'object' ? msg.request : msg;
  const response = createProjectSnapshot(request, {
    authenticated: msg.relayAuthenticated !== false,
    authenticatedRequesterNodeId: requesterNodeId,
    connectionGeneration: _connectionGeneration,
    authorityDisplayLabel: _nodeName,
  });
  const sent = sendRelayMessage({
    type: 'project:snapshot:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    requestId: request.requestId || null,
    response,
  });
  if (!sent) {
    log(`[relay] project snapshot response could not be sent request=${request.requestId || 'unknown'}`);
  }
}

function _handleProjectSnapshotResponse(msg = {}) {
  const response = msg.response && typeof msg.response === 'object' ? msg.response : msg;
  const requestId = String(response.requestId || msg.requestId || '').trim();
  const pending = requestId ? _pendingProjectSnapshots.get(requestId) : null;
  if (!pending) {
    log(`[relay] project snapshot response for unknown request=${requestId || 'none'}`);
    return;
  }
  clearTimeout(pending.timer);
  _pendingProjectSnapshots.delete(requestId);
  const authenticatedAuthorityNodeId = String(msg.sourceNodeId || msg.sourceNode || response.authorityNodeId || '').trim().toLowerCase();
  const applied = pending.store.applySnapshot(response, {
    authenticated: msg.relayAuthenticated !== false,
    authenticatedAuthorityNodeId,
    authorityDisplayLabel: pending.authorityDisplayLabel,
  });
  pending.resolve({ response, applied });
}

async function _handleProjectOperationRequest(msg = {}) {
  const envelope = msg.envelope && typeof msg.envelope === 'object' ? msg.envelope : null;
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  let result;
  try {
    validateProjectOperationEnvelopeV1(envelope);
    if (msg.relayAuthenticated === false) {
      result = projectOperationResult({
        requestId: envelope?.requestId || null,
        projectId: envelope?.projectId || null,
        authorityNodeId: localNodeId,
        status: 'failed',
        code: 'authentication_failed',
        message: 'The project operation sender is not authenticated.',
      });
    } else if (typeof _onProjectOperation !== 'function') {
      result = projectOperationResult({
        requestId: envelope.requestId,
        projectId: envelope.projectId,
        authorityNodeId: localNodeId,
        status: 'failed',
        code: 'operation_unsupported',
        message: 'The authority has no registered local operation executor.',
      });
    } else {
      result = await _onProjectOperation(envelope, {
        authenticated: true,
        authenticatedRequesterNodeId: requesterNodeId,
      });
    }
  } catch (error) {
    result = projectOperationResult({
      requestId: envelope?.requestId || null,
      projectId: envelope?.projectId || null,
      authorityNodeId: localNodeId,
      status: 'failed',
      code: error?.code || 'protocol_incompatible',
      message: error?.message || 'The project operation envelope is invalid.',
      retryable: error?.retryable === true,
      reconcileRequired: error?.reconcileRequired === true,
    });
  }
  if (!sendRelayMessage({
    type: 'project:operation:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    requestId: envelope?.requestId || null,
    result,
  })) {
    log(`[relay] project operation response could not be sent request=${envelope?.requestId || 'unknown'}`);
  }
}

// ════════════════════════════════════════════════════════════
// Agent Sessions across nodes
// ════════════════════════════════════════════════════════════
// The controller desktop forwards a launch to the node that owns the project, then
// bridges its viewer websocket to that node frame-for-frame. Two message families:
//
//   agent-session:request / :response       — correlated, like project operations
//   agent-session:stream:{open,frame,close} — the viewer socket, relayed
//
// The stream half carries `raw` and nothing else that describes the frame's meaning. The
// controller must not need to understand an ask to relay one, and if it never parses one
// it can never become a second authority on what was approved.

export function agentSessionStreamKey(ownerNodeId, remoteSessionId, viewerId) {
  return `${String(ownerNodeId || '').toLowerCase()}|${String(remoteSessionId || '')}|${String(viewerId || '')}`;
}

/** Owner-node registration. A node with no Agent Sessions surface registers nothing. */
export function onAgentSessionEvents({ onRequest, onStream } = {}) {
  if (onRequest !== undefined) _onAgentSessionRequest = onRequest || null;
  if (onStream !== undefined) _onAgentSessionStream = onStream || null;
}

function _agentSessionFailure(envelope, code, message) {
  return {
    resultVersion: 1,
    requestId: envelope?.requestId || null,
    ownerNodeId: envelope?.ownerNodeId || null,
    status: 'failed',
    code,
    error: { code, message },
    retryable: code === 'node_offline',
  };
}

/** Controller → owner. Resolves with the owner's result, or a named transport failure. */
export function requestAgentSessionOperation(envelope, {
  timeoutMs = 30_000,
  requesterNodeId = _currentRelayNodeId(),
} = {}) {
  const target = String(envelope?.ownerNodeId || '').trim().toLowerCase();
  const requestId = String(envelope?.requestId || '').trim();
  if (!target || !requestId) {
    return Promise.resolve(_agentSessionFailure(envelope, 'protocol_incompatible',
      'The Agent Sessions node request is missing its owner or request identity.'));
  }
  const node = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === target
  ));
  if (!node) {
    return Promise.resolve(_agentSessionFailure(envelope, 'node_offline',
      'The Session’s owner node is offline.'));
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      _pendingAgentSessionRequests.delete(requestId);
      resolve(_agentSessionFailure(envelope, 'node_offline',
        'The Session’s owner node did not answer.'));
    }, Math.max(100, Math.min(Number(timeoutMs) || 30_000, 120_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingAgentSessionRequests.set(requestId, { resolve, timer, ownerNodeId: target });
    if (!sendRelayMessage({
      type: 'agent-session:request',
      target,
      sourceNode: requesterNodeId,
      requestId,
      envelope,
    })) {
      clearTimeout(timer);
      _pendingAgentSessionRequests.delete(requestId);
      resolve(_agentSessionFailure(envelope, 'node_offline',
        'The Agent Sessions transport to that node is offline.'));
    }
  });
}

/**
 * Controller → owner: open a viewer stream onto a remote Session.
 *
 * The callbacks are held locally and fired by the message handlers below. `onLinkLost` is
 * NOT `onLinkClosed`: the first says the wire went away under a Session that is probably
 * still running, and the second says the owner finished with it.
 */
export function openAgentSessionStream({
  ownerNodeId, remoteSessionId, viewerId, viewerKind = 'desktop',
  onOwnerFrame, onLinkLost, onLinkClosed,
  requesterNodeId = _currentRelayNodeId(),
} = {}) {
  const target = String(ownerNodeId || '').trim().toLowerCase();
  const key = agentSessionStreamKey(target, remoteSessionId, viewerId);
  const prior = _agentSessionStreams.get(key);
  if (prior?.wireKey) sendRelayMessage({ type: 'agent-session:stream:close', target,
    sourceNode: requesterNodeId, streamKey: prior.wireKey });
  const wireKey = `${key}:${randomUUID()}`;
  _agentSessionStreams.set(key, {
    role: 'controller', ownerNodeId: target, onOwnerFrame, onLinkLost, onLinkClosed,
    wireKey, lost: false, options: { ownerNodeId, remoteSessionId, viewerId, viewerKind, onOwnerFrame, onLinkLost, onLinkClosed, requesterNodeId },
  });
  const delivered = sendRelayMessage({
    type: 'agent-session:stream:open',
    target,
    sourceNode: requesterNodeId,
    streamKey: wireKey,
    remoteSessionId: String(remoteSessionId || ''),
    viewerId: String(viewerId || ''),
    viewerKind: viewerKind === 'mobile' ? 'mobile' : 'desktop',
  });
  if (!delivered) {
    _agentSessionStreams.get(key).lost = true;
    onLinkLost?.('node-offline');
    return { ok: false, reason: 'node_offline' };
  }
  return { ok: true, streamKey: key };
}

/** Controller → owner: one viewer frame, relayed. Returns false when the link is down. */
export function sendAgentSessionStreamFrame(envelope, {
  requesterNodeId = _currentRelayNodeId(),
} = {}) {
  const key = agentSessionStreamKey(envelope?.ownerNodeId, envelope?.remoteSessionId, envelope?.viewerId);
  const entry = _agentSessionStreams.get(key);
  if (!entry || entry.role !== 'controller' || entry.lost) return false;
  const accepted = sendRelayMessage({
    type: 'agent-session:stream:frame',
    target: String(envelope?.ownerNodeId || '').toLowerCase(),
    sourceNode: requesterNodeId,
    streamKey: entry.wireKey,
    origin: envelope?.origin || 'viewer',
    raw: String(envelope?.raw ?? ''),
  });
  if (!accepted) notifyAgentSessionNodeLost(entry.ownerNodeId, 'send-failed');
  return accepted;
}

export function closeAgentSessionStream(envelope, {
  requesterNodeId = _currentRelayNodeId(),
} = {}) {
  const key = agentSessionStreamKey(envelope?.ownerNodeId, envelope?.remoteSessionId, envelope?.viewerId);
  const entry = _agentSessionStreams.get(key);
  _agentSessionStreams.delete(key);
  return sendRelayMessage({
    type: 'agent-session:stream:close',
    target: String(envelope?.ownerNodeId || '').toLowerCase(),
    sourceNode: requesterNodeId,
    streamKey: entry?.wireKey || key,
  });
}

async function _handleAgentSessionRequest(msg = {}) {
  const envelope = msg.envelope && typeof msg.envelope === 'object' ? msg.envelope : null;
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  let result;
  if (msg.relayAuthenticated === false) {
    result = _agentSessionFailure(envelope, 'authentication_failed',
      'The Agent Sessions request sender is not authenticated.');
  } else if (typeof _onAgentSessionRequest !== 'function') {
    // The honest answer for a node that does not offer Agent Sessions at all — the same
    // state availability.js produces when the ship switch is off there.
    result = _agentSessionFailure(envelope, 'agent_sessions_unavailable',
      'This node is not offering Agent Sessions.');
  } else {
    try {
      result = await _onAgentSessionRequest(envelope, {
        authenticated: true,
        authenticatedRequesterNodeId: requesterNodeId,
      });
    } catch (error) {
      result = _agentSessionFailure(envelope, error?.code || 'operation_failed',
        error?.message || 'The owner node could not complete the request.');
    }
  }
  if (!sendRelayMessage({
    type: 'agent-session:response',
    target: requesterNodeId,
    sourceNode: String(_currentRelayNodeId() || '').toLowerCase(),
    requestId: envelope?.requestId || msg.requestId || null,
    result,
  })) {
    log(`[relay] agent session response could not be sent request=${envelope?.requestId || 'unknown'}`);
  }
}

function _handleAgentSessionResponse(msg = {}) {
  const requestId = String(msg.result?.requestId || msg.requestId || '').trim();
  const pending = requestId ? _pendingAgentSessionRequests.get(requestId) : null;
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingAgentSessionRequests.delete(requestId);
  const responder = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || responder !== pending.ownerNodeId) {
    pending.resolve(_agentSessionFailure({ requestId, ownerNodeId: pending.ownerNodeId },
      'authentication_failed', 'The response did not come from the Session’s owner node.'));
    return;
  }
  pending.resolve(msg.result);
}

function _handleAgentSessionStreamMessage(msg = {}) {
  const key = String(msg.streamKey || '');
  const peer = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const controller = [..._agentSessionStreams.entries()].find(([, entry]) => entry.role === 'controller' && entry.wireKey === key);
  const entry = controller?.[1] || _agentSessionStreams.get(key);

  if (msg.type === 'agent-session:stream:open') {
    if (msg.relayAuthenticated === false || typeof _onAgentSessionStream !== 'function') return;
    // Owner side: attach a viewer of its own and hand back a sender that puts each of
    // that viewer's frames on the wire, unread.
    _agentSessionStreams.set(key, {
      role: 'owner',
      peerNodeId: peer,
      send: (raw) => sendRelayMessage({
        type: 'agent-session:stream:frame',
        target: peer,
        sourceNode: String(_currentRelayNodeId() || '').toLowerCase(),
        streamKey: key,
        origin: 'owner',
        raw: String(raw ?? ''),
      }),
    });
    try {
      _onAgentSessionStream({
        action: 'open',
        streamKey: key,
        remoteSessionId: String(msg.remoteSessionId || ''),
        viewerKind: msg.viewerKind === 'mobile' ? 'mobile' : 'desktop',
        authenticatedRequesterNodeId: peer,
        send: _agentSessionStreams.get(key).send,
      });
    } catch (error) {
      log(`[relay] agent session stream open failed: ${error?.message || error}`);
    }
    return;
  }

  if (!entry || msg.relayAuthenticated === false) return;
  if (peer !== (entry.role === 'controller' ? entry.ownerNodeId : entry.peerNodeId)) return;

  if (msg.type === 'agent-session:stream:frame') {
    if (msg.relayAuthenticated === false) return;
    if (entry.role === 'controller') {
      if (entry.lost) return;
      if (peer !== entry.ownerNodeId) return; // only the owner may speak on this stream
      try { entry.onOwnerFrame?.(msg.raw); } catch { /* viewer went away */ }
    } else if (typeof _onAgentSessionStream === 'function') {
      // Owner side. The controller is relaying a viewer frame; `origin` is the
      // controller's own assertion that it did not mint this itself, and a frame that
      // does not claim viewer origin is refused rather than written to the agent.
      if (msg.origin !== 'viewer') {
        log(`[relay] refused a non-viewer agent-session frame from ${peer}`);
        return;
      }
      try {
        _onAgentSessionStream({ action: 'frame', streamKey: key, raw: msg.raw, authenticatedRequesterNodeId: peer });
      } catch (error) {
        log(`[relay] agent session stream frame failed: ${error?.message || error}`);
      }
    }
    return;
  }

  if (msg.type === 'agent-session:stream:close') {
    _agentSessionStreams.delete(controller?.[0] || key);
    if (entry.role === 'controller') {
      try { entry.onLinkClosed?.(); } catch { /* viewer went away */ }
    } else if (typeof _onAgentSessionStream === 'function') {
      try { _onAgentSessionStream({ action: 'close', streamKey: key, authenticatedRequesterNodeId: peer }); }
      catch { /* owner viewer already detached */ }
    }
  }
}

/**
 * A node dropped off the roster. Every controller-side stream it owned has lost its wire.
 *
 * This is the state the operator must not see reported as "ended": Orbit knows the link
 * is gone and knows nothing at all about the agent, which is a process on a machine that
 * is very likely still running it.
 */
export function notifyAgentSessionNodeLost(nodeId, reason = 'node-offline') {
  const wanted = String(nodeId || '').trim().toLowerCase();
  for (const [key, entry] of _agentSessionStreams) {
    if (entry.role === 'controller' && entry.ownerNodeId === wanted) {
      if (entry.lost) continue;
      entry.lost = true;
      try { entry.onLinkLost?.(reason); } catch { /* viewer went away */ }
    } else if (entry.role === 'owner' && entry.peerNodeId === wanted) {
      _agentSessionStreams.delete(key);
      try { _onAgentSessionStream?.({ action: 'close', streamKey: key, authenticatedRequesterNodeId: wanted }); } catch { /* already detached */ }
    }
  }
}

/** Roster-driven reattachment replaces deletion-on-loss; no input is retained. */
export function reconcileAgentSessionStreamsWithRoster(nodes = [], previousNodes = []) {
  const online = new Set(nodes.filter(node => node.online !== false)
    .map(node => String(node.nodeId || node.node_id || node.id || '').toLowerCase()));
  for (const entry of [..._agentSessionStreams.values()]) {
    const nodeId = entry.ownerNodeId || entry.peerNodeId;
    const prior = previousNodes.find(node => String(node.nodeId || node.node_id || node.id || '').toLowerCase() === nodeId);
    const current = nodes.find(node => String(node.nodeId || node.node_id || node.id || '').toLowerCase() === nodeId);
    if (prior?.connectionGeneration != null && current?.connectionGeneration != null
        && prior.connectionGeneration !== current.connectionGeneration) notifyAgentSessionNodeLost(nodeId, 'owner-link-replaced');
    if (!online.has(nodeId)) notifyAgentSessionNodeLost(nodeId);
    else if (entry.role === 'controller' && entry.lost) openAgentSessionStream(entry.options);
  }
}

function _handleProjectOperationResponse(msg = {}) {
  const result = msg.result && typeof msg.result === 'object' ? msg.result : null;
  const requestId = String(result?.requestId || msg.requestId || '').trim();
  const pending = requestId ? _pendingProjectOperations.get(requestId) : null;
  if (!pending) {
    log(`[relay] project operation response for unknown request=${requestId || 'none'}`);
    return;
  }
  clearTimeout(pending.timer);
  _pendingProjectOperations.delete(requestId);
  const authenticatedAuthorityNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || authenticatedAuthorityNodeId !== pending.authorityNodeId) {
    pending.resolve(projectOperationResult({
      requestId,
      projectId: pending.projectId,
      authorityNodeId: pending.authorityNodeId,
      status: 'failed',
      code: 'authentication_failed',
      message: 'The operation response authority did not match the authenticated peer.',
    }));
    return;
  }
  pending.resolve(result);
}

function routingCorrelationKey(request) {
  return `${request?.transactionId || ''}:${request?.action || ''}:${request?.role || ''}`;
}

function logDroppedRelayResponse(type, target, requestId) {
  log(`[relay] ${type} delivery dropped: target=${target || 'unknown'} requestId=${requestId || 'unknown'}`);
}

async function _handleProjectRoutingRequest(msg = {}) {
  const request = msg.request && typeof msg.request === 'object' ? msg.request : null;
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  let result;
  try {
    validateProjectRoutingRequestV1(request);
    if (msg.relayAuthenticated === false || requesterNodeId !== request.controllerNodeId) {
      result = {
        resultVersion: 1,
        transactionId: request?.transactionId || null,
        projectId: request?.projectId || null,
        action: request?.action || null,
        status: 'failed',
        code: 'authentication_failed',
        error: { code: 'authentication_failed', message: 'The routing controller is not authenticated.' },
      };
    } else if (typeof _onProjectRouting !== 'function') {
      result = {
        resultVersion: 1,
        transactionId: request.transactionId,
        projectId: request.projectId,
        action: request.action,
        status: 'failed',
        code: 'capability_unsupported',
        error: { code: 'capability_unsupported', message: 'The node has no project routing participant.' },
      };
    } else {
      result = await _onProjectRouting(request, {
        authenticated: true,
        authenticatedControllerNodeId: requesterNodeId,
      });
    }
  } catch (error) {
    result = {
      resultVersion: 1,
      transactionId: request?.transactionId || null,
      projectId: request?.projectId || null,
      action: request?.action || null,
      status: 'failed',
      code: error?.code || 'protocol_incompatible',
      error: { code: error?.code || 'protocol_incompatible', message: error?.message || 'The routing request is invalid.' },
    };
  }
  if (!sendRelayMessage({
    type: 'project:routing:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    correlationKey: routingCorrelationKey(request),
    result,
  })) {
    logDroppedRelayResponse('project:routing:response', requesterNodeId, routingCorrelationKey(request));
  }
}

function _handleProjectRoutingResponse(msg = {}) {
  const key = String(msg.correlationKey || '');
  const pending = _pendingProjectRouting.get(key);
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingProjectRouting.delete(key);
  const sourceNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || sourceNodeId !== pending.targetNodeId) {
    pending.resolve({
      resultVersion: 1,
      transactionId: pending.transactionId,
      status: 'failed',
      code: 'authentication_failed',
      error: { code: 'authentication_failed', message: 'The routing response came from the wrong authority.' },
    });
    return;
  }
  pending.resolve(msg.result);
}

async function _handleNodeUpdateRequest(msg = {}) {
  const request = msg.request && typeof msg.request === 'object' ? msg.request : null;
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  let updateResult;
  try {
    if (msg.relayAuthenticated === false || requesterNodeId !== request?.controllerNodeId) {
      throw Object.assign(new Error('The update controller is not authenticated.'), {
        code: 'authentication_failed',
      });
    }
    if (request?.intendedNodeId !== localNodeId) {
      throw Object.assign(new Error('The update request was addressed to another node.'), {
        code: 'authentication_failed',
      });
    }
    if (typeof _onNodeUpdate !== 'function') {
      throw Object.assign(new Error('The Linux update authority is not available.'), {
        code: 'capability_unsupported',
      });
    }
    updateResult = await _onNodeUpdate(request, {
      authenticated: true,
      authenticatedControllerNodeId: requesterNodeId,
    });
  } catch (error) {
    updateResult = {
      resultVersion: 1,
      requestId: request?.requestId || null,
      idempotencyKey: request?.idempotencyKey || null,
      authorityNodeId: localNodeId,
      status: 'failed',
      code: error?.code || 'protocol_incompatible',
      error: {
        code: error?.code || 'protocol_incompatible',
        message: error?.message || 'The Linux helper update request is invalid.',
      },
      retryable: error?.retryable === true,
      reconcileRequired: false,
    };
  }
  if (!sendRelayMessage({
    type: 'node:update:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    requestId: request?.requestId || null,
    result: updateResult,
  })) {
    logDroppedRelayResponse('node:update:response', requesterNodeId, request?.requestId || null);
  }
}

function _handleNodeUpdateResponse(msg = {}) {
  const updateResult = msg.result && typeof msg.result === 'object' ? msg.result : null;
  const requestId = String(updateResult?.requestId || msg.requestId || '').trim();
  const pending = requestId ? _pendingNodeUpdates.get(requestId) : null;
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingNodeUpdates.delete(requestId);
  const sourceNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || sourceNodeId !== pending.targetNodeId) {
    pending.resolve({
      resultVersion: 1,
      requestId,
      idempotencyKey: pending.idempotencyKey,
      authorityNodeId: pending.targetNodeId,
      status: 'failed',
      code: 'authentication_failed',
      error: {
        code: 'authentication_failed',
        message: 'The update result came from the wrong authority.',
      },
      retryable: false,
      reconcileRequired: false,
    });
    return;
  }
  pending.resolve(updateResult);
}

export function requestNodeUpdate(targetNodeId, request, { timeoutMs = 180_000 } = {}) {
  const target = String(targetNodeId || '').trim().toLowerCase();
  const requesterNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  const node = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === target
  ));
  if (!node || !Array.isArray(node.capabilities) || !node.capabilities.includes(NODE_UPDATE_RELAY_CAPABILITY)) {
    return Promise.resolve({
      resultVersion: 1,
      requestId: request?.requestId || null,
      idempotencyKey: request?.idempotencyKey || null,
      authorityNodeId: target || null,
      status: 'failed',
      code: node ? 'capability_unsupported' : 'node_offline',
      error: {
        code: node ? 'capability_unsupported' : 'node_offline',
        message: node ? 'The node does not support Linux helper updates.' : 'The Linux node is offline.',
      },
      retryable: !node,
      reconcileRequired: false,
    });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      _pendingNodeUpdates.delete(request.requestId);
      resolve({
        resultVersion: 1,
        requestId: request.requestId,
        idempotencyKey: request.idempotencyKey,
        authorityNodeId: target,
        status: 'accepted',
        code: null,
        error: null,
        retryable: false,
        reconcileRequired: true,
        journalState: 'preflight',
      });
    }, Math.max(1_000, Math.min(Number(timeoutMs) || 180_000, 300_000)));
    timer.unref?.();
    _pendingNodeUpdates.set(request.requestId, {
      resolve,
      timer,
      targetNodeId: target,
      idempotencyKey: request.idempotencyKey,
    });
    if (!sendRelayMessage({
      type: 'node:update:request',
      target,
      sourceNode: requesterNodeId,
      requestId: request.requestId,
      request,
    })) {
      clearTimeout(timer);
      _pendingNodeUpdates.delete(request.requestId);
      resolve({
        resultVersion: 1,
        requestId: request.requestId,
        idempotencyKey: request.idempotencyKey,
        authorityNodeId: target,
        status: 'failed',
        code: 'node_offline',
        error: { code: 'node_offline', message: 'The Linux node update transport is offline.' },
        retryable: true,
        reconcileRequired: false,
      });
    }
  });
}

async function _handleEditorAuthorityRequest(msg = {}) {
  const request = msg.request && typeof msg.request === 'object' ? msg.request : null;
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  let result;
  try {
    if (msg.relayAuthenticated === false || !isStableRelayNodeId(requesterNodeId)) {
      throw Object.assign(new Error('The editor controller is not authenticated.'), { code: 'authorization_invalid' });
    }
    if (typeof _onEditorAuthority !== 'function') {
      throw Object.assign(new Error('The authority has no editor authorization service.'), { code: 'capability_unsupported' });
    }
    result = await _onEditorAuthority(msg.action, request, {
      authenticated: true,
      authenticatedControllerNodeId: requesterNodeId,
    });
  } catch (error) {
    result = editorFailure(error, {
      requestId: request?.requestId || null,
      projectId: request?.projectId || null,
      authorityNodeId: localNodeId,
      controllerNodeId: requesterNodeId || null,
    });
  }
  if (!sendRelayMessage({
    type: 'project:editor-authority:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    correlationId: msg.correlationId,
    result,
  })) {
    logDroppedRelayResponse('project:editor-authority:response', requesterNodeId, msg.correlationId);
  }
}

function _handleEditorAuthorityResponse(msg = {}) {
  const correlationId = String(msg.correlationId || '');
  const pending = _pendingEditorAuthority.get(correlationId);
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingEditorAuthority.delete(correlationId);
  const sourceNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || sourceNodeId !== pending.authorityNodeId) {
    pending.resolve(editorFailure(
      Object.assign(new Error('The editor response came from the wrong authority.'), { code: 'authorization_invalid' }),
      {
        requestId: pending.requestId,
        projectId: pending.projectId,
        authorityNodeId: pending.authorityNodeId,
        controllerNodeId: pending.controllerNodeId,
      },
    ));
    return;
  }
  pending.resolve(msg.result);
}

function _handlePromptNumberBlockRequest(msg = {}) {
  const request = msg.request && typeof msg.request === 'object' ? msg.request : {};
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  const lease = null;
  const error = {
    code: 'capability_superseded',
    message: 'Prompt-number block issuance is retired; request one live primary assignment instead.',
  };
  if (!sendRelayMessage({
    type: 'prompt-number:block:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    requestId: request.requestId || null,
    lease,
    error,
  })) {
    logDroppedRelayResponse('prompt-number:block:response', requesterNodeId, request.requestId || null);
  }
}

function _handlePromptNumberBlockResponse(msg = {}) {
  const requestId = String(msg.requestId || '').trim();
  const pending = requestId ? _pendingPromptNumberBlockLeases.get(requestId) : null;
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingPromptNumberBlockLeases.delete(requestId);
  const sourceNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || sourceNodeId !== pending.authorityNodeId) {
    pending.reject(Object.assign(new Error('The prompt-number block response came from the wrong authority.'), {
      code: 'authentication_failed',
    }));
    return;
  }
  if (msg.error || !msg.lease) {
    pending.reject(Object.assign(new Error(msg.error?.message || 'The numbering authority did not issue a block.'), {
      code: msg.error?.code || 'lease_issue_failed',
    }));
    return;
  }
  pending.resolve(msg.lease);
}

async function _handlePromptNumberAssignmentRequest(msg = {}) {
  const request = msg.request && typeof msg.request === 'object' ? msg.request : {};
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  let assignment = null;
  let error = null;
  try {
    if (msg.relayAuthenticated === false || !isStableRelayNodeId(requesterNodeId)) {
      throw Object.assign(new Error('The prompt-number requester is not authenticated.'), { code: 'authentication_failed' });
    }
    if (String(request.nodeId || request.sourceNodeId || '').trim().toLowerCase() !== requesterNodeId) {
      throw Object.assign(new Error('The assignment source node does not match the authenticated sender.'), { code: 'authentication_failed' });
    }
    assignment = await withPrimaryBusyResponse(() => issuePromptNumberAssignment({
      project: request.project,
      sourceNodeId: requesterNodeId,
      authorityNodeId: localNodeId,
      requesterFloor: request.requesterFloor,
      provisionalAssignments: request.provisionalAssignments,
      sourceTakenLabels: request.sourceTakenLabels,
      requestKey: request.requestKey || request.requestId,
    }));
  } catch (failure) {
    error = { code: failure?.code || 'assignment_issue_failed', message: failure?.message || String(failure) };
  }
  if (!sendRelayMessage({
    type: 'prompt-number:assignment:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    requestId: request.requestId || null,
    assignment,
    error,
  })) {
    logDroppedRelayResponse('prompt-number:assignment:response', requesterNodeId, request.requestId || null);
  }
}

function _handlePromptNumberAssignmentResponse(msg = {}) {
  const requestId = String(msg.requestId || '').trim();
  const pending = requestId ? _pendingPromptNumberAssignments.get(requestId) : null;
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingPromptNumberAssignments.delete(requestId);
  const sourceNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || sourceNodeId !== pending.authorityNodeId) {
    pending.reject(Object.assign(new Error('The prompt-number assignment came from the wrong primary.'), {
      code: 'authentication_failed',
    }));
    return;
  }
  if (msg.error || !msg.assignment) {
    pending.reject(Object.assign(new Error(msg.error?.message || 'The primary did not assign a prompt number.'), {
      code: msg.error?.code || 'assignment_issue_failed',
    }));
    return;
  }
  pending.resolve(msg.assignment);
}

function _handlePromptNumberAssignmentAttachment(msg = {}) {
  const attachment = msg.attachment && typeof msg.attachment === 'object' ? msg.attachment : {};
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  try {
    if (msg.relayAuthenticated === false || !isStableRelayNodeId(requesterNodeId)) {
      throw Object.assign(new Error('The prompt-number attachment sender is not authenticated.'), { code: 'authentication_failed' });
    }
    if (String(attachment.sourceNodeId || '').trim().toLowerCase() !== requesterNodeId) {
      throw Object.assign(new Error('The attachment source node does not match the authenticated sender.'), { code: 'authentication_failed' });
    }
    const bound = attachIssuedPromptNumberAssignment({
      ...attachment,
      sourceNodeId: requesterNodeId,
      authorityNodeId: localNodeId,
    });
    log(`[prompt-number-live] assignment attached project=${bound.project} number=${bound.canonicalNumber ?? bound.number} assignment=${bound.assignmentId} queue_row_id=${bound.queueRowId}`);
  } catch (failure) {
    log(`[prompt-number-live] assignment attachment rejected source=${requesterNodeId || 'unknown'} assignment=${attachment.assignmentId || 'unknown'}: ${failure?.message || failure}`);
  }
}

// Test-only relay seam. It exercises the production request/response handlers
// and pending-request correlation without opening an external WebSocket.
export function __setPromptNumberBlockRelayTestHooks(hooks) {
  _promptNumberBlockRelayTestHooks = hooks || null;
  if (Array.isArray(hooks?.nodes)) _status = { ..._status, connected: true, nodes: hooks.nodes };
}

export function __handlePromptNumberBlockMessageForTests(msg = {}) {
  if (msg.type === 'prompt-number:block:request') return _handlePromptNumberBlockRequest(msg);
  if (msg.type === 'prompt-number:block:response') return _handlePromptNumberBlockResponse(msg);
  if (msg.type === 'prompt-number:assignment:request') return _handlePromptNumberAssignmentRequest(msg);
  if (msg.type === 'prompt-number:assignment:response') return _handlePromptNumberAssignmentResponse(msg);
  if (msg.type === 'prompt-number:ledger:request') return _handlePromptNumberAuthorityLedgerRequest(msg);
  if (msg.type === 'prompt-number:ledger:response') return _handlePromptNumberAuthorityLedgerResponse(msg);
  if (msg.type === 'prompt-number:assignment:attached') return _handlePromptNumberAssignmentAttachment(msg);
  throw new Error(`Unsupported prompt-number relay test message '${msg.type || ''}'.`);
}

function _handlePromptNumberAuthorityLedgerRequest(msg = {}) {
  const requesterNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  const localNodeId = String(_currentRelayNodeId() || '').trim().toLowerCase();
  let ledger = null;
  let imported = null;
  let error = null;
  try {
    if (msg.relayAuthenticated === false || !isStableRelayNodeId(requesterNodeId)) {
      throw Object.assign(new Error('The prompt-number ledger requester is not authenticated.'), { code: 'authentication_failed' });
    }
    if (msg.installLedger) {
      const roster = _status.nodes || [];
      const primary = roster.find(node => node.is_primary === true || node.isPrimary === true || node.primary === true);
      if (String(primary?.node_id || primary?.nodeId || '').toLowerCase() !== localNodeId
        || !roster.some(node => String(node.node_id || node.nodeId || '').toLowerCase() === requesterNodeId)) {
        throw new Error('Reconnect both computers to your account and try again.');
      }
      imported = importInstallPromptNumbers(msg.installLedger, requesterNodeId, localNodeId);
    } else {
      ledger = exportPromptNumberAuthorityLedger(localNodeId);
    }
  } catch (failure) {
    error = { code: failure?.code || 'ledger_export_failed', message: failure?.message || String(failure) };
  }
  if (!sendRelayMessage({
    type: 'prompt-number:ledger:response',
    target: requesterNodeId,
    sourceNode: localNodeId,
    requestId: msg.requestId || null,
    ledger,
    ...(imported ? { imported } : {}),
    error,
  })) {
    logDroppedRelayResponse('prompt-number:ledger:response', requesterNodeId, msg.requestId || null);
  }
}

function _handlePromptNumberAuthorityLedgerResponse(msg = {}) {
  const requestId = String(msg.requestId || '').trim();
  const pending = requestId ? _pendingPromptNumberAuthorityLedgers.get(requestId) : null;
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingPromptNumberAuthorityLedgers.delete(requestId);
  const sourceNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || sourceNodeId !== pending.authorityNodeId) {
    pending.reject(Object.assign(new Error('The prompt-number ledger came from the wrong authority.'), {
      code: 'authentication_failed',
    }));
    return;
  }
  if (pending.offerLocalLedger) {
    if (!msg.error && Number.isInteger(msg.imported?.importedAssignments)) pending.resolve(msg.imported);
    else pending.reject(new Error('Update Orbit on both computers and try syncing your task numbers again.'));
    return;
  }
  if (msg.error || !msg.ledger) {
    pending.reject(Object.assign(new Error(msg.error?.message || 'The prior numbering authority did not export its ledger.'), {
      code: msg.error?.code || 'ledger_export_failed',
    }));
    return;
  }
  try {
    const imported = importPromptNumberAuthorityLedger(msg.ledger, {
      expectedAuthorityNodeId: pending.authorityNodeId,
    });
    pending.resolve(imported);
  } catch (error) {
    pending.reject(error);
  }
}

function isStableRelayNodeId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

export function requestEditorAuthority(action, request, authorityNodeId, {
  timeoutMs = 30_000,
  requesterNodeId = _currentRelayNodeId(),
} = {}) {
  const target = String(authorityNodeId || '').trim().toLowerCase();
  const requestId = String(request?.requestId || randomUUID());
  const projectId = request?.projectId || null;
  if (!['authorize', 'consume', 'finalize'].includes(action) || !isStableRelayNodeId(target)
    || !isStableRelayNodeId(requesterNodeId)) {
    return Promise.resolve(editorFailure(
      Object.assign(new Error('The editor authority request is invalid.'), { code: 'authorization_invalid' }),
      { requestId, projectId, authorityNodeId: target || null, controllerNodeId: requesterNodeId || null },
    ));
  }
  const node = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === target
  ));
  if (!node) {
    return Promise.resolve(editorFailure(
      Object.assign(new Error('The project’s environment is offline.'), { code: 'node_offline', retryable: true }),
      { requestId, projectId, authorityNodeId: target, controllerNodeId: requesterNodeId },
    ));
  }
  if (!Array.isArray(node.capabilities) || !node.capabilities.includes(EDITOR_AUTHORITY_CAPABILITY)) {
    return Promise.resolve(editorFailure(
      Object.assign(new Error('The project authority does not support editor authorization.'), { code: 'capability_unsupported' }),
      { requestId, projectId, authorityNodeId: target, controllerNodeId: requesterNodeId },
    ));
  }
  const correlationId = `editor_${randomUUID()}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      _pendingEditorAuthority.delete(correlationId);
      resolve(editorFailure(
        Object.assign(new Error('The project’s environment is offline.'), { code: 'node_offline', retryable: true }),
        { requestId, projectId, authorityNodeId: target, controllerNodeId: requesterNodeId },
      ));
    }, Math.max(100, Math.min(Number(timeoutMs) || 30_000, 120_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingEditorAuthority.set(correlationId, {
      resolve,
      timer,
      requestId,
      projectId,
      authorityNodeId: target,
      controllerNodeId: requesterNodeId,
    });
    if (!sendRelayMessage({
      type: 'project:editor-authority:request',
      target,
      sourceNode: requesterNodeId,
      correlationId,
      action,
      request,
    })) {
      clearTimeout(timer);
      _pendingEditorAuthority.delete(correlationId);
      resolve(editorFailure(
        Object.assign(new Error('No compatible controller transport is connected.'), { code: 'controller_unavailable', retryable: true }),
        { requestId, projectId, authorityNodeId: target, controllerNodeId: requesterNodeId },
      ));
    }
  });
}

export function requestPromptNumberBlockLease({
  project,
  nodeId = _currentRelayNodeId(),
  authorityNodeId,
  requesterFloor,
  blockSize = PROMPT_NUMBER_BLOCK_SIZE,
  timeoutMs = 10_000,
} = {}) {
  const requesterNodeId = String(nodeId || '').trim().toLowerCase();
  const target = String(authorityNodeId || '').trim().toLowerCase();
  if (!isStableRelayNodeId(requesterNodeId) || !isStableRelayNodeId(target)) {
    return Promise.reject(Object.assign(new Error('Stable requester and authority node IDs are required.'), {
      code: 'authorization_invalid',
    }));
  }
  const normalizedRequesterFloor = Number(requesterFloor);
  if (!Number.isSafeInteger(normalizedRequesterFloor) || normalizedRequesterFloor < 1) {
    return Promise.reject(Object.assign(new Error(
      `The requester must provide its current prompt-number floor for '${String(project || '').trim().toLowerCase()}'.`,
    ), { code: 'requester_floor_required' }));
  }
  const authority = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === target
  ));
  if (!authority) {
    return Promise.reject(Object.assign(new Error('The prompt-number authority is offline.'), { code: 'node_offline' }));
  }
  if (!Array.isArray(authority.capabilities) || !authority.capabilities.includes(PROMPT_NUMBER_BLOCK_LEASE_CAPABILITY)) {
    return Promise.reject(Object.assign(new Error('The prompt-number authority does not support block leases.'), {
      code: 'capability_unsupported',
    }));
  }
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _pendingPromptNumberBlockLeases.delete(requestId);
      reject(Object.assign(new Error('The prompt-number authority did not respond.'), { code: 'node_offline' }));
    }, Math.max(100, Math.min(Number(timeoutMs) || 10_000, 120_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingPromptNumberBlockLeases.set(requestId, {
      resolve,
      reject,
      timer,
      nodeId: requesterNodeId,
      authorityNodeId: target,
    });
    if (!sendRelayMessage({
      type: 'prompt-number:block:request',
      target,
      sourceNode: requesterNodeId,
      requestId,
      request: {
        requestId,
        project,
        nodeId: requesterNodeId,
        requesterFloor: normalizedRequesterFloor,
        // Keep the original v1 field during rolling upgrades: an older
        // authority still reads minStart, while newer authorities prefer the
        // explicitly named requesterFloor.
        minStart: normalizedRequesterFloor,
        blockSize,
      },
    })) {
      clearTimeout(timer);
      _pendingPromptNumberBlockLeases.delete(requestId);
      reject(Object.assign(new Error('The prompt-number authority transport is offline.'), { code: 'node_offline' }));
    }
  });
}

/** Authenticated project channel, separate from this account's relay roster.
 * resolveConnection is hosting-owned and returns an already authenticated #8411
 * connection for a local project slug. Missing/offline channels never fall back.
 */
export function createProjectPromptNumberTransport({ resolveConnection }) {
  if (typeof resolveConnection !== 'function') throw new TypeError('Authenticated project connection resolver is required.');
  return project => {
    const connection = resolveConnection(project);
    if (!connection) return null;
    const identity = connection.numbering;
    return { ...identity, requestAssignment: async request => {
      if (connection.signal.aborted) throw Object.assign(new Error('Project membership connection ended.'), { code: 'membership_revoked' });
      const assignment = await connection.request('reserveNumbers', {
        requesterFloor: request.requesterFloor, sourceTakenLabels: request.sourceTakenLabels,
        requestKey: request.requestKey,
      });
      // Slugs are local. The stable project identity is authenticated by the
      // channel; only the returned local projection uses the requester's slug.
      if (assignment.authorityNodeId !== identity.authorityNodeId
        || assignment.sourceNodeId !== identity.sourceNodeId
        || assignment.sourceAccountId !== identity.sourceAccountId
        || assignment.ownerAccountId !== identity.ownerAccountId
        || assignment.requestKey !== request.requestKey) {
        throw Object.assign(new Error('Project numbering response identity mismatch.'), { code: 'authentication_failed' });
      }
      return { ...assignment, project };
    } };
  };
}

export function requestPromptNumberAssignment({
  project,
  nodeId = _currentRelayNodeId(),
  authorityNodeId,
  requesterFloor,
  provisionalAssignments = [],
  sourceTakenLabels = [],
  requestKey = randomUUID(),
  timeoutMs = 10_000,
} = {}) {
  const requesterNodeId = String(nodeId || '').trim().toLowerCase();
  const target = String(authorityNodeId || '').trim().toLowerCase();
  if (!isStableRelayNodeId(requesterNodeId) || !isStableRelayNodeId(target)) {
    return Promise.reject(Object.assign(new Error('Stable requester and primary node IDs are required.'), {
      code: 'authorization_invalid',
    }));
  }
  const normalizedRequesterFloor = Number(requesterFloor);
  if (!Number.isSafeInteger(normalizedRequesterFloor) || normalizedRequesterFloor < 1) {
    return Promise.reject(Object.assign(new Error(
      `The requester must provide its current prompt-number floor for '${String(project || '').trim().toLowerCase()}'.`,
    ), { code: 'requester_floor_required' }));
  }
  const authority = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === target
  ));
  if (!authority) {
    return Promise.reject(Object.assign(new Error('The primary prompt-number node is offline.'), { code: 'node_offline' }));
  }
  if (!Array.isArray(authority.capabilities)
    || !authority.capabilities.includes(PROMPT_NUMBER_LIVE_ASSIGNMENT_CAPABILITY)) {
    return Promise.reject(Object.assign(new Error('The primary does not support live prompt-number assignment.'), {
      code: 'capability_unsupported',
    }));
  }
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _pendingPromptNumberAssignments.delete(requestId);
      reject(Object.assign(new Error('The primary did not respond to the prompt-number request.'), { code: 'node_offline' }));
    }, Math.max(100, Math.min(Number(timeoutMs) || 10_000, 120_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingPromptNumberAssignments.set(requestId, {
      resolve,
      reject,
      timer,
      nodeId: requesterNodeId,
      authorityNodeId: target,
    });
    if (!sendRelayMessage({
      type: 'prompt-number:assignment:request',
      target,
      sourceNode: requesterNodeId,
      requestId,
      request: {
        requestId,
        project,
        nodeId: requesterNodeId,
        requesterFloor: normalizedRequesterFloor,
        provisionalAssignments,
        sourceTakenLabels,
        requestKey,
      },
    })) {
      clearTimeout(timer);
      _pendingPromptNumberAssignments.delete(requestId);
      reject(Object.assign(new Error('The primary prompt-number transport is offline.'), { code: 'node_offline' }));
    }
  });
}

export function reportPromptNumberAssignmentAttachment({
  assignmentId,
  project,
  queueRowId,
  promptNumber,
  sourceNodeId = _currentRelayNodeId(),
  authorityNodeId,
} = {}) {
  const requesterNodeId = String(sourceNodeId || '').trim().toLowerCase();
  const target = String(authorityNodeId || '').trim().toLowerCase();
  if (!isStableRelayNodeId(requesterNodeId) || !isStableRelayNodeId(target)) return false;
  return sendRelayMessage({
    type: 'prompt-number:assignment:attached',
    target,
    sourceNode: requesterNodeId,
    attachment: {
      assignmentId,
      project,
      queueRowId,
      promptNumber,
      sourceNodeId: requesterNodeId,
    },
  });
}

export function requestPromptNumberAuthorityLedger({
  authorityNodeId,
  nodeId = _currentRelayNodeId(),
  installId = null,
  timeoutMs = 10_000,
} = {}) {
  const requesterNodeId = String(nodeId || '').trim().toLowerCase();
  const sourceAuthorityNodeId = String(authorityNodeId || '').trim().toLowerCase();
  if (!isStableRelayNodeId(requesterNodeId) || !isStableRelayNodeId(sourceAuthorityNodeId)) {
    return Promise.reject(Object.assign(new Error('Stable incoming and prior authority node IDs are required.'), {
      code: 'authorization_invalid',
    }));
  }
  const authority = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === sourceAuthorityNodeId
  ));
  if (!authority || authority.online === false) {
    return Promise.reject(Object.assign(new Error(
      'Open Orbit on both computers so they can sync your earlier task numbers.',
    ), { code: 'authority_handoff_offline' }));
  }
  if (!Array.isArray(authority.capabilities) || !authority.capabilities.includes(PROMPT_NUMBER_AUTHORITY_LEDGER_CAPABILITY)) {
    return Promise.reject(Object.assign(new Error(
      'Update Orbit on both computers and try syncing your earlier task numbers again.',
    ), { code: 'capability_unsupported' }));
  }
  const installLedger = installId ? exportInstallPromptNumbers(installId, requesterNodeId) : null;
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _pendingPromptNumberAuthorityLedgers.delete(requestId);
      reject(Object.assign(new Error(
        'Orbit did not receive your earlier task numbers. Check the connection on both computers and try again.',
      ), { code: 'authority_handoff_timeout' }));
    }, Math.max(100, Math.min(Number(timeoutMs) || 10_000, 120_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingPromptNumberAuthorityLedgers.set(requestId, {
      resolve,
      reject,
      timer,
      authorityNodeId: sourceAuthorityNodeId,
      offerLocalLedger: Boolean(installLedger),
    });
    if (!sendRelayMessage({
      type: 'prompt-number:ledger:request',
      ...(installLedger ? { installLedger } : {}),
      target: sourceAuthorityNodeId,
      sourceNode: requesterNodeId,
      requestId,
    })) {
      clearTimeout(timer);
      _pendingPromptNumberAuthorityLedgers.delete(requestId);
      reject(Object.assign(new Error(
        'Reconnect both computers and try syncing your earlier task numbers again.',
      ), { code: 'authority_handoff_offline' }));
    }
  });
}

export function requestProjectRouting(request, { timeoutMs = 30_000 } = {}) {
  try {
    validateProjectRoutingRequestV1(request);
  } catch (error) {
    return Promise.resolve({
      resultVersion: 1,
      transactionId: request?.transactionId || null,
      status: 'failed',
      code: error?.code || 'protocol_incompatible',
      error: { code: error?.code || 'protocol_incompatible', message: error?.message },
    });
  }
  const targetNodeId = request.role === 'source' ? request.sourceNodeId : request.targetNodeId;
  const node = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === targetNodeId
  ));
  if (!node) {
    return Promise.resolve({
      resultVersion: 1,
      transactionId: request.transactionId,
      status: 'failed',
      code: 'node_offline',
      error: { code: 'node_offline', message: 'The routing authority is offline.' },
      retryable: true,
    });
  }
  if (!Array.isArray(node.capabilities) || !node.capabilities.includes('project-routing-v1')) {
    return Promise.resolve({
      resultVersion: 1,
      transactionId: request.transactionId,
      status: 'failed',
      code: 'protocol_incompatible',
      error: { code: 'protocol_incompatible', message: 'The routing authority is incompatible.' },
    });
  }
  const key = routingCorrelationKey(request);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      _pendingProjectRouting.delete(key);
      resolve({
        resultVersion: 1,
        transactionId: request.transactionId,
        status: 'failed',
        code: 'transport_lost',
        error: { code: 'transport_lost', message: 'The routing transport was interrupted.' },
        retryable: true,
        reconcileRequired: true,
      });
    }, Math.max(100, Math.min(Number(timeoutMs) || 30_000, 120_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingProjectRouting.set(key, {
      resolve,
      timer,
      targetNodeId,
      transactionId: request.transactionId,
    });
    if (!sendRelayMessage({
      type: 'project:routing:request',
      target: targetNodeId,
      sourceNode: request.controllerNodeId,
      correlationKey: key,
      request,
    })) {
      clearTimeout(timer);
      _pendingProjectRouting.delete(key);
      resolve({
        resultVersion: 1,
        transactionId: request.transactionId,
        status: 'failed',
        code: 'node_offline',
        error: { code: 'node_offline', message: 'The authenticated routing transport is offline.' },
        retryable: true,
      });
    }
  });
}

export function requestProjectOperation(envelope, {
  timeoutMs = 30_000,
  requesterNodeId = _currentRelayNodeId(),
} = {}) {
  try {
    validateProjectOperationEnvelopeV1(envelope);
  } catch (error) {
    return Promise.resolve(projectOperationResult({
      requestId: envelope?.requestId || null,
      projectId: envelope?.projectId || null,
      authorityNodeId: envelope?.intendedAuthorityNodeId || null,
      status: 'failed',
      code: error?.code || 'protocol_incompatible',
      message: error?.message,
    }));
  }
  const target = envelope.intendedAuthorityNodeId;
  const node = _status.nodes.find((entry) => (
    String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === target
  ));
  if (!node) {
    return Promise.resolve(projectOperationResult({
      requestId: envelope.requestId,
      projectId: envelope.projectId,
      authorityNodeId: target,
      status: 'offline',
      code: 'node_offline',
      message: 'The project authority is offline.',
      retryable: true,
    }));
  }
  if (!Array.isArray(node.capabilities) || !node.capabilities.includes(envelope.requiredCapability)) {
    return Promise.resolve(projectOperationResult({
      requestId: envelope.requestId,
      projectId: envelope.projectId,
      authorityNodeId: target,
      status: 'failed',
      code: 'capability_unsupported',
      message: 'The project authority does not advertise the required capability.',
    }));
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      _pendingProjectOperations.delete(envelope.requestId);
      resolve(projectOperationResult({
        requestId: envelope.requestId,
        projectId: envelope.projectId,
        authorityNodeId: target,
        status: 'offline',
        code: 'node_offline',
        message: 'The project authority did not return an operation result.',
        retryable: true,
        reconcileRequired: true,
      }));
    }, Math.max(100, Math.min(Number(timeoutMs) || 30_000, 120_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingProjectOperations.set(envelope.requestId, {
      resolve,
      timer,
      authorityNodeId: target,
      projectId: envelope.projectId,
    });
    if (!sendRelayMessage({
      type: 'project:operation:request',
      target,
      sourceNode: requesterNodeId,
      requestId: envelope.requestId,
      envelope,
    })) {
      clearTimeout(timer);
      _pendingProjectOperations.delete(envelope.requestId);
      resolve(projectOperationResult({
        requestId: envelope.requestId,
        projectId: envelope.projectId,
        authorityNodeId: target,
        status: 'offline',
        code: 'node_offline',
        message: 'The authenticated project operation transport is offline.',
        retryable: true,
      }));
    }
  });
}

export function requestProjectSnapshot(targetNodeId, {
  timeoutMs = 15_000,
  requesterNodeId = _currentRelayNodeId(),
  store = projectProjectionStore(),
  skipCapabilityCheck = false,
} = {}) {
  const target = String(targetNodeId || '').trim().toLowerCase();
  const node = _status.nodes.find((entry) => String(entry?.node_id || entry?.nodeId || '').trim().toLowerCase() === target);
  if (!skipCapabilityCheck && (!node || !supportsProjectSnapshotCapability(node))) {
    return Promise.resolve({
      response: null,
      applied: operationResult({
        authorityNodeId: target || null,
        status: 'failed',
        code: node ? 'capability_unsupported' : 'node_offline',
        message: node
          ? 'The node does not support authenticated project snapshots.'
          : 'The project authority is offline.',
        retryable: !node,
      }),
    });
  }
  const lastObserved = Number(store.read().authorities?.[target]?.projectionGeneration) || 0;
  const request = createProjectSnapshotRequest(target, {
    requesterNodeId,
    lastObservedProjectionGeneration: lastObserved,
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      _pendingProjectSnapshots.delete(request.requestId);
      store.markUnavailable(target, 'node_offline', { retryable: true });
      resolve({
        response: null,
        applied: operationResult({
          requestId: request.requestId,
          authorityNodeId: target,
          status: 'failed',
          code: 'node_offline',
          message: 'The project authority did not return a snapshot.',
          retryable: true,
        }),
      });
    }, Math.max(100, Math.min(Number(timeoutMs) || 15_000, 60_000)));
    if (typeof timer.unref === 'function') timer.unref();
    _pendingProjectSnapshots.set(request.requestId, {
      resolve,
      timer,
      store,
      authorityDisplayLabel: node?.node_label || node?.nodeLabel || target,
    });
    const sent = sendRelayMessage({
      type: 'project:snapshot:request',
      target,
      sourceNode: requesterNodeId,
      requestId: request.requestId,
      request,
    });
    if (!sent) {
      clearTimeout(timer);
      _pendingProjectSnapshots.delete(request.requestId);
      store.markUnavailable(target, 'node_offline', { retryable: true });
      resolve({
        response: null,
        applied: operationResult({
          requestId: request.requestId,
          authorityNodeId: target,
          status: 'failed',
          code: 'node_offline',
          message: 'The project authority transport is offline.',
          retryable: true,
        }),
      });
    }
  });
}

export function getProjectProjectionState() {
  return projectProjectionStore().publicState();
}

export function __setProjectProjectionStoreForTests(store) {
  _projectProjectionStore = store || null;
}

export function __handleProjectSnapshotMessageForTests(msg) {
  return _handleMessage(msg);
}

function _handleMessage(msg) {
  switch (msg.type) {
    case 'prompt:incoming': {
      // Another node sent a prompt to execute on this node
      const { project, content, sourceNode, metadata } = msg;
      const sourceNodeId = typeof msg.sourceNodeId === 'string' && msg.sourceNodeId.trim()
        ? msg.sourceNodeId.trim()
        : null;
      const replyTarget = sourceNodeId || sourceNode || null;
      log(`[relay] Incoming prompt for "${project}" from node "${sourceNode}"`);
      // #7838/#7861 — a moved prompt names the originating slug in older
      // envelopes. Resolve it by repository identity below, before rejecting a
      // local-slug mismatch.
      const move = (metadata && typeof metadata.relayMove === 'object' && metadata.relayMove)
        || (msg.relayMove && typeof msg.relayMove === 'object' ? msg.relayMove : null);

      const config = loadConfig();
      if (!move && !config.projects?.[project]) {
        log(`[relay] Rejected — project "${project}" not registered on this node`);
        _sendAck(msg.id, 'rejected', `Project "${project}" not found on this node`, null, null, replyTarget);
        return;
      }

      // Enqueue the prompt. relayPromptId carries the originating node's
      // prompt id (msg.id) so the Phase C return path (output:chunk /
      // prompt:complete) can address the right _outboundPrompts record back
      // on the originating node.
      const meta = {
        ...(metadata || {}), sourceNode, sourceNodeId, relay: true, relayPromptId: msg.id,
        originNodeId: metadata?.originNodeId || sourceNodeId,
        originNodeLabel: metadata?.originNodeLabel || sourceNode || sourceNodeId,
        executionNodeId: _currentRelayNodeId(),
        executionNodeLabel: _nodeName || _currentRelayNodeId(),
      };
      // #7838 — a MOVED prompt (not a fresh relay send). The move envelope is
      // carried in metadata and mirrored at the top level of the frame.
      if (move) {
        meta.relayMove = move;
        return _acceptIncomingMovedPrompt(msg, project, content, meta, move).then(accepted => {
          if (accepted.status === 'queued' && !accepted.duplicate && typeof _onIncomingPrompt === 'function') {
            try { _onIncomingPrompt(project, accepted.queueRowId, content, meta); }
            catch (cbErr) { log(`[relay] onIncomingPrompt callback failed: ${cbErr.message}`); }
          }
          _sendAck(msg.id, accepted.status, accepted.error || null, accepted.queueRowId || null, {
            moveAccepted: accepted.status === 'queued',
            promptNumber: accepted.promptNumber ?? null,
          }, replyTarget);
        });
      }
      // Fresh sends must enter the same queue policy as /prompt/:project.
      // A raw enqueue leaves the prompt unnumbered and bypasses review. Keep
      // moved prompts above on their separately fenced handoff path.
      if (msg.relayAuthenticated === false || !sourceNodeId || !msg.id || typeof _onIncomingFreshPrompt !== 'function') {
        _sendAck(msg.id, 'rejected', 'Authenticated sender identity and a queue policy handler are required.', null, null, replyTarget);
        break;
      }
      const freshKey = `${sourceNodeId}:${msg.id}`;
      let inFlight = _incomingFreshPrompts.get(freshKey);
      if (inFlight && (inFlight.project !== project || inFlight.content !== content)) {
        _sendAck(msg.id, 'rejected', 'Relay request ID was already used for different prompt content.', null, null, replyTarget);
        break;
      }
      if (!inFlight) {
        const pending = Promise.resolve().then(() => _onIncomingFreshPrompt(project, content, meta));
        inFlight = { project, content, pending };
        _incomingFreshPrompts.set(freshKey, inFlight);
        pending.finally(() => {
          if (_incomingFreshPrompts.get(freshKey) === inFlight) _incomingFreshPrompts.delete(freshKey);
        }).catch(() => {});
      }
      inFlight.pending.then((result) => {
        if (!result?.success || result.numberAllocationProvisional === true) {
          _sendAck(msg.id, 'rejected', result?.error || 'Canonical prompt number unavailable.', null, null, replyTarget);
          return;
        }
        _sendAck(msg.id, 'queued', null, result.id, {
          promptNumber: result.assignedNumber ?? null,
          queueStatus: result.status || null,
        }, replyTarget);
      }).catch((error) => {
        log(`[relay] Fresh prompt rejected for "${project}": ${error?.message || error}`);
        _sendAck(msg.id, 'rejected', error?.message || 'Queue submission failed.', null, null, replyTarget);
      });
      break;
    }

    // #4721 — The relay broadcasts the account's node roster as 'node:status'
    // (sivants-api relay.js broadcastNodeStatus). The client historically only
    // handled 'nodes:update', so roster broadcasts fell through to default and
    // _status.nodes never populated — remote nodes never surfaced in
    // /api/nodes or the setup checklist. Alias the two message types.
    case 'node:status':
    case 'nodes:update': {
      // Updated list of connected nodes
      _confirmRelayOwnership();
      const previousNodes = _status.nodes;
      _status.nodes = mergeNodeRosterUpdate(previousNodes, msg.nodes, { resolveVaultReference: getSecret });
      reconcileAgentSessionStreamsWithRoster(_status.nodes, previousNodes);
      _updateStatus({ ..._status });
      if (_onNodesUpdate) _onNodesUpdate(_status.nodes);
      // A node may have joined after a local claim was first announced. Replay
      // active local claims on roster refresh; this is fire-and-forget only.
      for (const claim of _workClaimBoard.list({ localNodeId: _workClaimNodeId() })) {
        if (claim.local) _publishWorkClaim(claim);
      }
      // Recipient rows were snapshotted when each note was created. A roster
      // refresh only retries those durable rows; it never adds a newly joined
      // node to an old broadcast.
      replayPendingNodeNotes();
      break;
    }

    case 'work-claim:announce': {
      const sourceNodeId = String(msg.sourceNodeId || msg.sourceNode || '').trim().toLowerCase();
      if (!_workClaimBoard.receive(msg.claim, {
        authenticatedSourceNodeId: sourceNodeId,
        relayAuthenticated: msg.relayAuthenticated !== false,
      })) {
        log('[work-claims] ignored invalid or expired relay announcement');
      }
      break;
    }

    case 'node:note:send': {
      const sourceNodeId = String(msg.sourceNodeId || '').trim().toLowerCase();
      const localNodeId = _currentRelayNodeId();
      const knownSender = (_status.nodes || []).some((node) => (
        String(node?.nodeId || node?.node_id || '').trim().toLowerCase() === sourceNodeId
      ));
      let ackState = 'delivered';
      let code = null;
      let failureReason = null;
      try {
        if (!sourceNodeId) throw Object.assign(new Error('Authoritative sender identity is missing'), { code: 'UNKNOWN_SENDER' });
        if (!knownSender) throw Object.assign(new Error('The sender is not in the authenticated node roster'), { code: 'UNKNOWN_SENDER' });
        if (!localNodeId) throw Object.assign(new Error('This machine has no stable node identity'), { code: 'NODE_ID_UNAVAILABLE' });
        const received = getNodeNoteStore().receiveIncoming(msg.note, {
          fromNodeId: sourceNodeId,
          accountId: _getRelayAccountId(),
          localNodeId,
        });
        if (received?.inserted) {
          notifyNoteDeliveredForWake({
            noteId: received.noteId, threadId: received.threadId, localNodeId, agentIds: received.localAgentIds,
          });
        }
      } catch (error) {
        ackState = 'failed';
        ({ code, message: failureReason } = _nodeNoteError(error));
        log(`[node-notes] rejected note=${msg.noteId || msg.note?.noteId || '?'} source=${sourceNodeId || '?'} code=${code}`);
      }
      if (sourceNodeId) {
        sendRelayMessage({
          type: 'node:note:ack', target: sourceNodeId,
          noteId: msg.noteId || msg.note?.noteId || null,
          state: ackState, code, failureReason,
        });
      }
      break;
    }

    case 'node:note:ack': {
      const sourceNodeId = String(msg.sourceNodeId || '').trim().toLowerCase();
      try {
        if (!sourceNodeId) throw Object.assign(new Error('Authoritative acknowledgement sender is missing'), { code: 'UNKNOWN_SENDER' });
        if (!getNodeNoteStore().applyDeliveryAck(msg.noteId, sourceNodeId, msg.state, msg.failureReason || msg.code || null)) {
          log(`[node-notes] ignored acknowledgement for unknown delivery note=${msg.noteId || '?'} source=${sourceNodeId}`);
        }
      } catch (error) {
        log(`[node-notes] invalid acknowledgement note=${msg.noteId || '?'} source=${sourceNodeId || '?'} code=${error?.code || 'INVALID_ACK'}`);
      }
      break;
    }

    case 'node:note:error': {
      try {
        if (msg.noteId && msg.target) {
          getNodeNoteStore().markSendFailed(msg.noteId, msg.target, msg.code || msg.reason || 'delivery_failed');
        }
      } catch (error) {
        log(`[node-notes] relay error could not be applied note=${msg.noteId || '?'} code=${error?.code || 'INVALID_ERROR'}`);
      }
      break;
    }

    case 'node:thread:pause':
    case 'node:thread:engage': {
      const sourceNodeId = String(msg.sourceNodeId || '').trim().toLowerCase();
      try {
        const knownSender = (_status.nodes || []).some((node) => (
          String(node?.nodeId || node?.node_id || '').trim().toLowerCase() === sourceNodeId
        ));
        if (!sourceNodeId || !knownSender) {
          throw Object.assign(new Error('Thread control sender is not authenticated in the node roster'), { code: 'UNKNOWN_SENDER' });
        }
        const store = getNodeNoteStore();
        const participants = store.participantsForThread(msg.threadId);
        if (!participants?.includes(sourceNodeId)) {
          throw Object.assign(new Error('Thread control sender is not a participant'), { code: 'THREAD_PARTICIPANT_REQUIRED' });
        }
        if (msg.type === 'node:thread:pause') {
          store.applyRemotePause(msg.threadId, {
            reason: msg.reason,
            pausedAt: msg.pausedAt,
            sessionExchangesUsed: msg.sessionExchangesUsed,
          });
        } else {
          store.applyRemoteHumanEngagement(msg.threadId, msg.engagedAt);
        }
      } catch (error) {
        log(`[node-notes] rejected ${msg.type} thread=${msg.threadId || '?'} source=${sourceNodeId || '?'} code=${error?.code || 'INVALID_THREAD_CONTROL'}`);
      }
      break;
    }

    case 'node:thread:error': {
      log(`[node-notes] thread control delivery failed thread=${msg.threadId || '?'} target=${msg.target || '?'} code=${msg.code || msg.reason || 'THREAD_CONTROL_FAILED'}`);
      break;
    }

    case 'mcp:tool:result': {
      const pending = _pendingNodeMcpCalls.get(msg.requestId);
      if (!pending) break;
      const sourceNodeId = String(msg.sourceNodeId || msg.respondingNodeId || '').trim().toLowerCase();
      if (sourceNodeId !== pending.targetNodeId) {
        clearTimeout(pending.timer);
        _pendingNodeMcpCalls.delete(msg.requestId);
        pending.reject(Object.assign(new Error('Remote MCP response came from the wrong node'), { code: 'RELAY_INTEGRITY_ERROR' }));
        break;
      }
      clearTimeout(pending.timer);
      _pendingNodeMcpCalls.delete(msg.requestId);
      if (msg.error) pending.reject(Object.assign(new Error(msg.error.message || msg.error.code || 'Remote MCP call failed'), { code: msg.error.code || 'REMOTE_TOOL_ERROR' }));
      else pending.resolve(msg.result);
      break;
    }

    case 'project:snapshot:request': {
      _handleProjectSnapshotRequest(msg);
      break;
    }

    case 'project:snapshot:response': {
      _handleProjectSnapshotResponse(msg);
      break;
    }

    case 'project:operation:request': {
      _handleProjectOperationRequest(msg).catch((error) => {
        log(`[relay] project operation request failed: ${error?.message || error}`);
      });
      break;
    }

    case 'project:operation:response': {
      _handleProjectOperationResponse(msg);
      break;
    }

    case 'agent-session:request': {
      _handleAgentSessionRequest(msg).catch((error) => {
        log(`[relay] agent session request failed: ${error?.message || error}`);
      });
      break;
    }

    case 'agent-session:response': {
      _handleAgentSessionResponse(msg);
      break;
    }

    case 'agent-session:stream:open':
    case 'agent-session:stream:frame':
    case 'agent-session:stream:close': {
      _handleAgentSessionStreamMessage(msg);
      break;
    }

    case 'project:routing:request': {
      _handleProjectRoutingRequest(msg).catch((error) => {
        log(`[relay] project routing request failed: ${error?.message || error}`);
      });
      break;
    }

    case 'project:routing:response': {
      _handleProjectRoutingResponse(msg);
      break;
    }

    case 'node:update:request': {
      _handleNodeUpdateRequest(msg).catch((error) => {
        log(`[relay] Linux node update request failed: ${error?.message || error}`);
      });
      break;
    }

    case 'node:update:response': {
      _handleNodeUpdateResponse(msg);
      break;
    }

    case 'project:editor-authority:request': {
      _handleEditorAuthorityRequest(msg).catch((error) => {
        log(`[relay] editor authority request failed: ${error?.message || error}`);
      });
      break;
    }

    case 'project:editor-authority:response': {
      _handleEditorAuthorityResponse(msg);
      break;
    }

    case 'prompt-number:block:request': {
      _handlePromptNumberBlockRequest(msg);
      break;
    }

    case 'prompt-number:block:response': {
      _handlePromptNumberBlockResponse(msg);
      break;
    }

    case 'prompt-number:assignment:request': {
      void _handlePromptNumberAssignmentRequest(msg);
      break;
    }

    case 'prompt-number:assignment:response': {
      _handlePromptNumberAssignmentResponse(msg);
      break;
    }

    case 'prompt-number:assignment:attached': {
      _handlePromptNumberAssignmentAttachment(msg);
      break;
    }

    case 'prompt-number:ledger:request': {
      _handlePromptNumberAuthorityLedgerRequest(msg);
      break;
    }

    case 'prompt-number:ledger:response': {
      _handlePromptNumberAuthorityLedgerResponse(msg);
      break;
    }

    // Cross-Node Project Import — git-info RESPONDER (counterpart to the
    // requester below). The relay forwards this node another node's
    // `projects:gitinfo` request as `projects:gitinfo:incoming`. Run git for the
    // requested slugs and reply `projects:gitinfo:result` carrying the same
    // correlationId. Handled async (fire-and-forget) so _handleMessage stays
    // synchronous for every other message type; the .catch guards against an
    // unhandled rejection escaping.
    case 'projects:gitinfo:incoming': {
      _handleProjectsGitInfoRequest(msg).catch(err => {
        log(`[relay] projects:gitinfo:incoming handler failed: ${err && err.message ? err.message : err}`);
      });
      break;
    }

    // Cross-Node Project Import — git-info REQUESTER result. Look up the pending
    // correlationId registered by requestProjectsGitInfo and resolve it with the
    // enrichment array. Unknown correlationIds (already timed out) are dropped.
    case 'projects:gitinfo:result': {
      const cid = msg.correlationId || null;
      const pending = cid ? _pendingGitInfoRequests.get(cid) : null;
      if (pending) {
        clearTimeout(pending.timer);
        _pendingGitInfoRequests.delete(cid);
        pending.resolve(Array.isArray(msg.results) ? msg.results : [], false);
      } else {
        log(`[relay] projects:gitinfo:result for unknown correlationId: ${cid}`);
      }
      break;
    }

    case 'build:send':
    case 'build:incoming':
    case 'build:cancel':
    case 'build:sync:request':
    case 'build:history:request':
    case 'build:capability:request':
    case 'build:preflight:request':
    case 'build:artifact:request':
    case 'build:artifact:ack':
    case 'build:artifact:cancel': {
      if (typeof _onBuildMessage === 'function') {
        try { _onBuildMessage(msg.type === 'build:incoming' ? 'build:send' : msg.type, msg); }
        catch (cbErr) { log(`[relay] onBuildMessage(${msg.type}) failed: ${cbErr.message}`); }
      } else {
        log(`[relay] No build RPC handler registered for ${msg.type}`);
      }
      break;
    }

    case 'build:accepted':
    case 'build:rejected':
    case 'build:cancelled':
    case 'build:cancel:rejected':
    case 'build:chunk':
    case 'build:complete':
    case 'build:sync:complete':
    case 'build:sync:miss':
    case 'build:history:response':
    case 'build:capability:response':
    case 'build:preflight:response':
    case 'build:artifact:chunk':
    case 'build:artifact:complete':
    case 'build:artifact:error': {
      if (typeof _onBuildEvent === 'function') {
        try { _onBuildEvent(msg.type, msg); }
        catch (cbErr) { log(`[relay] onBuildEvent(${msg.type}) failed: ${cbErr.message}`); }
      } else {
        log(`[relay] Build event ${msg.type} received with no subscriber`);
      }
      break;
    }

    case 'vault:compare':
    case 'vault:compare:incoming':
    case 'vault:compare:result': {
      _vaultComparer.handle(msg);
      break;
    }

    // #8622 — shared compute. The relay's job route stamps sourceNodeId and
    // authorizes each frame by direction against its job record; these frames
    // never touch the account roster (_status.nodes) or its consumers.
    case 'compute:nodes':
    case 'job:submit':
    case 'job:accepted':
    case 'job:error':
    case 'job:progress':
    case 'job:complete':
    case 'job:input:chunk':
    case 'job:input:ack':
    case 'job:start:grant':
    case 'job:start:denied':
    case 'job:lease:renewed':
    case 'job:lease:refused':
    case 'job:cancel':
    case 'job:artifact:request':
    case 'job:artifact:ack':
    case 'job:artifact:cancel':
    case 'job:artifact:chunk':
    case 'job:artifact:complete':
    case 'job:artifact:error': {
      if (!_deliverComputeMessage(msg.type, msg)) log(`[relay] Compute frame ${msg.type} received with no compute runtime`);
      break;
    }
    case 'vault:list':
    case 'vault:list:incoming': {
      _respondVaultList(msg);
      break;
    }

    case 'vault:list:result': {
      _handleVaultListResult(msg);
      break;
    }

    case 'vault:pull':
    case 'vault:pull:incoming': {
      _handleVaultPull(msg);
      break;
    }

    case 'vault:pull:ack': {
      _handleVaultPullAck(msg);
      break;
    }

    case 'vault:push': {
      return _handleVaultPush(msg);
    }

    case 'vault:sync:prepare': {
      _handleVaultSyncPrepare(msg);
      break;
    }

    case 'vault:sync:ready': {
      _handleVaultSyncReady(msg);
      break;
    }

    case 'vault:sync:write': {
      return _handleVaultSyncWrite(msg);
    }

    case 'vault:sync:result': {
      _handleVaultSyncResult(msg);
      break;
    }

    case 'vault:cancel': {
      _handleVaultCancel(msg);
      break;
    }

    case 'vault:error': {
      _handleVaultError(msg);
      break;
    }

    case 'prompt:ack': {
      // Ack for a prompt:send we sent — messageId matches our prompt id
      const promptId = msg.messageId || msg.promptId;
      const p = promptId ? _outboundPrompts.get(promptId) : null;
      if (p) {
        p.ackStatus = msg.status; // 'queued' or 'rejected'
        if (!['completed', 'failed'].includes(p.status)) {
          p.status = msg.status === 'queued' ? (msg.queueStatus || 'queued') : 'rejected';
        }
        p.remoteQueueRowId = msg.queueRowId || null;
        p.promptNumber = msg.promptNumber ?? null;
        if (msg.error) p.error = msg.error;
        log(`[relay] Prompt ack: id=${promptId} status=${msg.status}`);
        _emitRelayPromptListeners('prompt:ack', {
          promptId,
          status: msg.status,
          error: msg.error || null,
          queueRowId: msg.queueRowId || null,
          moveAccepted: msg.moveAccepted === true,
          promptNumber: msg.promptNumber ?? null,
          queueStatus: msg.queueStatus || null,
          nodeLabel: p.nodeLabel || p.targetNode || null,
        });
        // C.4 — the remote node has queued this relay prompt and is now
        // executing it. Persist an in-flight relay_sessions row so that a
        // disconnect+reconnect (or full app restart) can re-sync its output.
        if (msg.status === 'queued' && promptId) {
          try {
            insertRelaySession(promptId, _getRelayAccountId(), p.targetNode, new Date().toISOString());
          } catch (err) {
            log(`[relay] insertRelaySession failed: ${err && err.message ? err.message : err}`);
          }
        }
      } else {
        log(`[relay] Prompt ack for unknown id: ${promptId}`);
        // #7838 — a late ack after a restart or after the move timed out is
        // still meaningful to the move coordinator (it owns durable state).
        if (promptId) {
          _emitRelayPromptListeners('prompt:ack', {
            promptId,
            status: msg.status,
            error: msg.error || null,
            queueRowId: msg.queueRowId || null,
            moveAccepted: msg.moveAccepted === true,
            promptNumber: msg.promptNumber ?? null,
            nodeLabel: null,
          });
        }
      }
      break;
    }

    case 'prompt:output': {
      // Legacy output-chunk message type. Phase C.1 sends 'output:chunk'
      // instead; this case is retained so an older executing node still works.
      const p = msg.promptId ? _outboundPrompts.get(msg.promptId) : null;
      if (p) {
        p.output.push(msg.chunk || msg.line || '');
        if (p.status === 'queued') p.status = 'running';
      }
      break;
    }

    case 'output:chunk': {
      // Phase C.3 — originating node: a live output chunk streamed back from
      // the executing node (emitted by Phase C.1's broadcastDeployEvent tap).
      //
      // C.4 — while a prompt:sync is active for this promptId, the chunk (live
      // OR replayed) is parked in pendingSyncBuffers and flushed, deduped and in
      // seq order, once prompt:sync:complete resolves. Otherwise it is applied
      // immediately via _applyRelayOutputChunk (duplicate guard included).
      const { promptId } = msg;
      if (!promptId) break;
      if (activeSyncs.has(promptId)) {
        const pend = pendingSyncBuffers.get(promptId) || [];
        pend.push(msg);
        pendingSyncBuffers.set(promptId, pend);
        break;
      }
      _applyRelayOutputChunk(msg);
      break;
    }

    case 'prompt:complete': {
      // Completion notification for a remote prompt. Phase C.2 sends an
      // `exitCode` and final `seq`; the legacy form carried `status`.
      //
      // #7942 — an active replay sync must not hold this frame. Buffered
      // chunks already parked for the prompt are applied in seq order, the
      // completion is persisted and emitted now, and the sync bookkeeping is
      // cleared. A later sync response cannot reopen the session.
      _acceptPromptComplete(msg);
      break;
    }

    case 'prompt:sync:request': {
      // C.4 — executing-node side. The originating node reconnected and wants a
      // replay of buffered output for a relay prompt from `seq_start`. The ring
      // buffer lives in server.js, so delegate to the registered handler.
      const promptId = msg.promptId;
      const seqStart = typeof msg.seq_start === 'number' ? msg.seq_start : 0;
      const sourceNode = msg.sourceNode || null;
      const sourceNodeId = msg.sourceNodeId || null;
      log(`[relay] prompt:sync:request received for ${promptId} from seq ${seqStart}`);
      if (typeof _onSyncRequest === 'function') {
        try { _onSyncRequest({ promptId, seqStart, sourceNode, sourceNodeId }); }
        catch (cbErr) { log(`[relay] onSyncRequest callback failed: ${cbErr.message}`); }
      } else {
        log(`[relay] No sync-request handler registered — cannot replay ${promptId}`);
      }
      break;
    }

    case 'prompt:sync:complete': {
      // C.4 — originating-node side. The executing node finished replaying
      // buffered chunks (sent ahead of this message as ordinary output:chunk
      // messages, which were parked in pendingSyncBuffers while the sync was
      // active). Resolve the sync, flush the parked messages, surface any gap.
      // #7942 — once a prompt:complete has sealed the session, this frame is
      // late transcript recovery only. It must not emit another completion.
      const promptId = msg.promptId;
      if (!promptId) break;
      const sealed = _relayTerminalCompletions.has(promptId);

      // 1. Sync resolved — stop diverting messages for this prompt.
      const seqStart = _syncSeqStarts.has(promptId) ? _syncSeqStarts.get(promptId) : 0;
      const pending = pendingSyncBuffers.get(promptId) || [];
      _clearRelaySyncBookkeeping(promptId);
      const pendChunks = _pendingChunksInOrder(pending);

      if (sealed) {
        for (const cm of pendChunks) _applyRelayOutputChunk(cm);
        log(`[relay] late sync:complete for terminal prompt ${promptId} kept as transcript recovery (${pendChunks.length} chunk(s))`);
        break;
      }

      let buf = _relayReceiveBuffers.get(promptId);
      if (!buf) { buf = { chunks: [], highestSeq: RELAY_SEQ_UNINITIALIZED }; _relayReceiveBuffers.set(promptId, buf); }

      // 3. Gap detection — chunks evicted from the executing node's ring buffer
      //    before our seq_start can never be recovered.
      const firstReplayedSeq = (pendChunks.length > 0 && typeof pendChunks[0].seq === 'number')
        ? pendChunks[0].seq : null;
      const currentSeq = typeof msg.current_seq === 'number' ? msg.current_seq : null;
      const mathGap = currentSeq !== null && currentSeq > buf.highestSeq + pendChunks.length;
      const gapDetected = msg.gap_detected === true || mathGap;
      if (gapDetected) {
        const missingFrom = seqStart;
        const missingTo = (firstReplayedSeq !== null ? firstReplayedSeq - 1 : currentSeq);
        log(`[relay] WARN: sync gap for prompt ${promptId} — output lost seq ${missingFrom}..${missingTo}`);
        if (typeof _onRelayPromptEvent === 'function') {
          try { _onRelayPromptEvent('sync:partial', { promptId, missing_from: missingFrom, missing_to: missingTo }); }
          catch (cbErr) { log(`[relay] onRelayPromptEvent(sync:partial) failed: ${cbErr.message}`); }
        }
      }

      // 4/5. Flush parked output chunks in seq order. _applyRelayOutputChunk
      //      drops any chunk with seq <= highestReceivedSeq (dedup) so a
      //      replayed chunk we already have can never display twice.
      for (const cm of pendChunks) _applyRelayOutputChunk(cm);

      log(`[relay] sync complete for prompt ${promptId}: replayed ${msg.replayed ?? 0}, flushed ${pending.length} pending`);
      break;
    }

    case 'prompt:sync:miss': {
      // C.4 — originating-node side. The executing node's ring buffer for this
      // prompt is gone (TTL-swept or unknown promptId). Output is unrecoverable;
      // the prompt is terminal with partial loss — mark it complete_unknown so a
      // future restart never tries to re-sync it, and so the row is not a zombie.
      // #7942 — a session already sealed by prompt:complete stays that way.
      const promptId = msg.promptId;
      if (!promptId) break;
      const pending = pendingSyncBuffers.get(promptId) || [];
      const pendChunks = _pendingChunksInOrder(pending);
      _clearRelaySyncBookkeeping(promptId);
      const reason = msg.reason || 'buffer_expired';
      if (_relayTerminalCompletions.has(promptId)) {
        for (const cm of pendChunks) _applyRelayOutputChunk(cm);
        log(`[relay] late sync:miss for terminal prompt ${promptId} ignored (${reason})`);
        break;
      }
      try { if (!findRelayMovedPrompt(promptId)) markRelaySessionCompleteUnknown(promptId, new Date().toISOString()); }
      catch (err) { log(`[relay] markRelaySessionCompleteUnknown failed: ${err && err.message ? err.message : err}`); }
      _relayReceiveBuffers.delete(promptId);
      _relaySeqDbLastWrite.delete(promptId);
      log(`[relay] sync:miss for prompt ${promptId} (${reason}) — marked complete_unknown`);
      if (typeof _onRelayPromptEvent === 'function') {
        try { _onRelayPromptEvent('sync:miss', { promptId, reason }); }
        catch (cbErr) { log(`[relay] onRelayPromptEvent(sync:miss) failed: ${cbErr.message}`); }
      }
      // The moved-prompt coordinator is a separate subscriber from Electron's
      // single renderer bridge above. It needs this event to reconcile the
      // origin card when the remote replay buffer has expired.
      _emitRelayPromptListeners('sync:miss', { promptId, reason });
      break;
    }

    case 'prompt:status': {
      // Generic status update for a prompt we sent to another node.
      const p = msg.promptId ? _outboundPrompts.get(msg.promptId) : null;
      if (p) {
        if (msg.status && msg.status !== p.status) {
          p.status = msg.status;
        }
      }
      log(`[relay] Prompt status: id=${msg.promptId} status=${msg.status}`);
      if (msg.promptId) {
        _emitRelayPromptListeners('prompt:status', {
          promptId: msg.promptId,
          status: msg.status || null,
          nodeLabel: msg.nodeLabel || p?.targetNode || 'remote',
        });
      }
      break;
    }

    case 'error': {
      log(`[relay] Server error: code=${msg.code} message=${msg.message}`);
      // If this error is for a specific outbound prompt, mark it
      if (msg.promptId && _outboundPrompts.has(msg.promptId)) {
        const p = _outboundPrompts.get(msg.promptId);
        p.status = 'error';
        p.error = msg.code || msg.message;
        p.completedAt = Date.now();
        _emitRelayPromptListeners('prompt:error', { promptId: msg.promptId, code: msg.code || null, message: msg.message || null });
      } else if (msg.code) {
        // NODE_OFFLINE or NODE_NOT_FOUND — find the most recent 'sending' prompt
        for (const [id, p] of _outboundPrompts) {
          if (p.status === 'sending') {
            p.status = 'error';
            p.error = msg.code;
            p.completedAt = Date.now();
            _emitRelayPromptListeners('prompt:error', { promptId: id, code: msg.code || null, message: msg.message || null });
            break;
          }
        }
      }
      _updateStatus({ ..._status, lastError: msg.message || msg.code });
      break;
    }

    // ── Node MCP: relay-originated tool call (#2242a) ────────────────────────

    case RELAY_MSG_TYPES.MCP_TOOL_CALL: {
      // sivants-api forwarded a Claude Chat tool call. Handled asynchronously
      // so _handleMessage stays synchronous for every other message type. The
      // .catch() guards against an unhandled rejection escaping the fire-and-
      // forget call (e.g. a non-serializable tool result).
      _handleMcpToolCall(msg).catch(err => {
        log(`[mcp:tool:call] handler crashed: ${err && err.message ? err.message : err}`);
      });
      break;
    }

    case RELAY_MSG_TYPES.FINDINGS: {
      // Dedicated allowlisted Wiki frame; execution still goes through the
      // MCP dispatcher so the home node revalidates the forwarded credential
      // and derives project authority instead of trusting source-node claims.
      _handleMcpToolCall({ ...msg, type: RELAY_MSG_TYPES.MCP_TOOL_CALL }).catch(err => {
        log(`[findings:relay] handler crashed: ${err && err.message ? err.message : err}`);
      });
      break;
    }

    // ── Tunnel: WebSocket passthrough ────────────────────────────────────────

    case 'tunnel:ws_open': {
      const { requestId, path, headers } = msg;
      log(`[tunnel:ws] Opening local WS for requestId=${requestId} path=${path}`);

      // HIGH-011: hard allowlist of permitted local WS paths. The tunneled
      // path is fully attacker-controllable from the public side; without
      // an allowlist, any future Express WS endpoint becomes
      // tunnel-reachable. Adding paths here requires security review.
      const ALLOWED_WS_PATHS = [
        '/mobile/wss',
      ];
      const basePath = typeof path === 'string' ? path.split('?')[0] : '';
      // Account sessions use the same mobile socket handlers as the hosted PWA.
      // Keep their loopback hop marked remote and forward only the session proof.
      const handle = typeof path === 'string' && new URLSearchParams(path.split('?')[1]).get('token');
      const accountSocket = /^mob_[\w-]{43}$/.test(handle || '') &&
        ['/terminal', '/agent/terminal', '/api/mobile/agent-sessions/attach'].includes(basePath);
      if (!ALLOWED_WS_PATHS.includes(basePath) && !accountSocket) {
        log(`[tunnel:ws] Rejected non-allowlisted path: ${path}`);
        if (_ws?.readyState === WebSocket.OPEN) {
          _ws.send(JSON.stringify({
            type: 'tunnel:ws_close',
            requestId,
            code: 4403,
            reason: 'path-not-allowed',
          }));
        }
        break;
      }

      const localWsPort = resolveOrbitPort({ configuredPort: loadConfig().port });
      const localWs = new WebSocket(`ws://localhost:${localWsPort}${path}`, accountSocket ? {
        headers: { 'X-Orbit-Tunneled': '1', cookie: String(headers?.cookie || headers?.Cookie || '').split(/;\s*/).find(value => value.startsWith('__Host-orbit-account=')) || '',
          ...(headers?.origin || headers?.Origin ? { origin: headers.origin || headers.Origin } : {}) },
      } : {});

      localWs.on('open', () => {
        // Acknowledge to relay — tunnel is ready
        if (_ws?.readyState === WebSocket.OPEN) {
          _ws.send(JSON.stringify({ type: 'tunnel:ws_accept', requestId }));
        }

        // Forward messages from local WS → relay → client
        localWs.on('message', (data, isBinary) => {
          if (_ws?.readyState !== WebSocket.OPEN) return;
          _ws.send(JSON.stringify({
            type: 'tunnel:ws_message',
            requestId,
            data: Buffer.isBuffer(data)
              ? data.toString('base64')
              : Buffer.from(data).toString('base64'),
            isBinary,
          }));
        });

        localWs.on('close', (code, reason) => {
          if (_ws?.readyState === WebSocket.OPEN) {
            _ws.send(JSON.stringify({
              type: 'tunnel:ws_close',
              requestId,
              code,
              reason: reason?.toString() || '',
            }));
          }
          activeTunnelSessions.delete(requestId);
          localWs.removeAllListeners();
        });

        localWs.on('error', (err) => {
          log(`[tunnel:ws] local WS error: ${err.message}`);
          if (_ws?.readyState === WebSocket.OPEN) {
            _ws.send(JSON.stringify({
              type: 'tunnel:ws_close',
              requestId,
              code: 1011,
              reason: 'local error',
            }));
          }
          activeTunnelSessions.delete(requestId);
        });
      });

      localWs.on('error', (err) => {
        log(`[tunnel:ws] Failed to connect to localhost:${localWsPort} — ${err.message}`);
        if (_ws?.readyState === WebSocket.OPEN) {
          _ws.send(JSON.stringify({
            type: 'tunnel:ws_close',
            requestId,
            code: 1011,
            reason: 'local server unavailable',
          }));
        }
        activeTunnelSessions.delete(requestId);
        localWs.removeAllListeners();
      });

      activeTunnelSessions.set(requestId, localWs);
      break;
    }

    case 'tunnel:ws_message': {
      const localWs = activeTunnelSessions.get(msg.requestId);
      if (!localWs || localWs.readyState !== WebSocket.OPEN) break;
      const data = msg.isBinary
        ? Buffer.from(msg.data, 'base64')
        : Buffer.from(msg.data, 'base64').toString('utf8');
      localWs.send(data, { binary: msg.isBinary });
      break;
    }

    case 'tunnel:ws_close': {
      const localWs = activeTunnelSessions.get(msg.requestId);
      if (localWs) {
        localWs.close(msg.code || 1000, msg.reason || '');
        activeTunnelSessions.delete(msg.requestId);
      }
      break;
    }

    // ── Tunnel: HTTP passthrough ──────────────────────────────────────────────

    case 'tunnel:req_abort': {
      activeTunnelRequests.get(msg.requestId)?.abort();
      activeTunnelRequests.delete(msg.requestId);
      tunnelInboundRequests.delete(msg.requestId);
      break;
    }

    case 'tunnel:req_start': {
      const { requestId, method, path, headers } = msg;
      activeTunnelRequests.get(requestId)?.abort();
      const controller = new AbortController();
      activeTunnelRequests.set(requestId, controller);
      tunnelInboundRequests.set(requestId, { method, path, headers, chunks: [], controller });
      break;
    }

    case 'tunnel:req_chunk': {
      const req = tunnelInboundRequests.get(msg.requestId);
      if (req) req.chunks.push(Buffer.from(msg.data, 'base64'));
      break;
    }

    case 'tunnel:req_end': {
      const req = tunnelInboundRequests.get(msg.requestId);
      if (!req) break;
      tunnelInboundRequests.delete(msg.requestId);

      const body = req.chunks.length > 0 ? Buffer.concat(req.chunks) : undefined;

      // #3313 defense-in-depth (DELTA-CRIT-001/002): the policy helper keeps
      // the reviewed root allowlist and URL normalization in one testable seam.
      // The tunneled path remains fully attacker-controlled until this check.
      const allowedTunnelPath = resolveAllowedTunnelHttpTarget(req.path);
      if (allowedTunnelPath === null) {
        activeTunnelRequests.delete(msg.requestId);
        log(`[tunnel:req] Rejected non-allowlisted path: ${req.path}`);
        if (_ws?.readyState === WebSocket.OPEN) {
          _ws.send(JSON.stringify({
            type: 'tunnel:res_start',
            requestId: msg.requestId,
            status: 403,
            headers: { 'content-type': 'application/json' },
          }));
          _ws.send(JSON.stringify({ type: 'tunnel:res_end', requestId: msg.requestId }));
        }
        break;
      }
      const ws = _ws;
      const canSend = () => !req.controller.signal.aborted
        && ws === _ws && ws?.readyState === WebSocket.OPEN;

      (async () => {
        let bodyStream;
        try {
          const tunnelTargetUrl = new URL(
            `${allowedTunnelPath.pathname}${allowedTunnelPath.search}`,
            `http://127.0.0.1:${resolveOrbitPort({ configuredPort: loadConfig().port })}`,
          );
          // CRIT-003: tag every relay-forwarded request with X-Orbit-Tunneled
          // so the local server can distinguish "real localhost" from "tunnel
          // forwarded localhost." This relay-client is the only legitimate
          // origin of the header; the server strips it from any non-loopback
          // inbound request as defense-in-depth (server.js).
          const forwardHeaders = { ...(req.headers || {}), 'X-Orbit-Tunneled': '1' };
          if (req.path === '/mcp-v2') {
            log(`[tunnel:req] Forwarding /mcp-v2 method=${req.method} auth=${forwardHeaders.authorization || forwardHeaders.Authorization ? 'present' : 'absent'} accept=${forwardHeaders.accept || forwardHeaders.Accept || 'absent'} content-type=${forwardHeaders['content-type'] || forwardHeaders['Content-Type'] || 'absent'}`);
          }
          const res = await forwardTunnelHttpRequest(tunnelTargetUrl, {
            method: req.method,
            headers: forwardHeaders,
            body,
            signal: req.controller.signal,
          });
          if (req.path === '/mcp-v2') {
            log(`[tunnel:req] /mcp-v2 local response status=${res.status} www-authenticate=${res.headers.get('www-authenticate') ? 'present' : 'absent'}`);
          }

          const shouldCompress = shouldGzipTunnelResponse({
            requestHeaders: forwardHeaders,
            responseHeaders: res.headers,
            method: req.method,
            status: res.status,
            hasBody: !!res.body,
          });
          bodyStream = createTunnelResponseBodyStream(res.body, { compressed: shouldCompress });
          if (!canSend()) {
            req.controller.abort();
            return;
          }
          ws.send(JSON.stringify({
            type: 'tunnel:res_start',
            requestId: msg.requestId,
            status: res.status,
            headers: buildTunnelResponseHeaders(res.headers, { compressed: shouldCompress }),
          }));

          let seq = 0;
          if (bodyStream) for await (const value of bodyStream) {
            let offset = 0;
            while (offset < value.length) {
              if (!canSend()) {
                req.controller.abort();
                return;
              }
              const slice = value.slice(offset, offset + 32768);
              ws.send(JSON.stringify({
                type: 'tunnel:res_chunk',
                requestId: msg.requestId,
                seq: seq++,
                data: Buffer.from(slice).toString('base64'),
              }));
              offset += 32768;
            }
          }

          if (canSend()) {
            ws.send(JSON.stringify({ type: 'tunnel:res_end', requestId: msg.requestId }));
          }
        } catch (err) {
          if (req.controller.signal.aborted || err.name === 'AbortError') return;
          log(`[tunnel:req] Error proxying request: ${err.message}`);
          if (canSend()) {
            ws.send(JSON.stringify({
              type: 'tunnel:res_start',
              requestId: msg.requestId,
              status: 502,
              headers: { 'content-type': 'application/json' },
            }));
            ws.send(JSON.stringify({ type: 'tunnel:res_end', requestId: msg.requestId }));
          }
        } finally {
          // Destroying the web-stream adapter cancels its reader. In the gzip
          // case, pipeline also destroys the upstream adapter.
          bodyStream?.destroy();
          if (activeTunnelRequests.get(msg.requestId) === req.controller) {
            activeTunnelRequests.delete(msg.requestId);
          }
        }
      })();
      break;
    }

    // ── Mobile build relay (stub — Path B) ───────────────────────────────
    case RELAY_MSG_TYPES.MOBILE_BUILD_REQUEST: {
      log(`[relay] mobile-build:request received (stub) requestId=${msg.requestId}`);
      if (_ws?.readyState === WebSocket.OPEN) {
        _ws.send(JSON.stringify({
          type: RELAY_MSG_TYPES.MOBILE_BUILD_STATUS,
          requestId: msg.requestId,
          status: 'rejected',
          reason: 'Mobile build via relay not yet implemented (Path B)',
        }));
      }
      break;
    }

    case 'pong': {
      // Heartbeat success — keepalive confirmed by relay
      _lastPongAt = Date.now();
      _confirmRelayOwnership();
      break;
    }

    default: {
      // #928: include the message body so Railway's out-of-band status
      // messages surface in orbit.log instead of being silently dropped.
      // node:status in particular may contain subdomain-binding state or
      // error reasons when the WebSocket connects but can't route.
      let body = '';
      try {
        body = JSON.stringify(msg).slice(0, 300);
      } catch { body = '<non-serializable>'; }
      log(`[relay] Unhandled message type=${msg.type} body=${body}`);
    }
  }
}

function _confirmRelayOwnership() {
  if (_relayOwnership.ownershipState === 'active') return;
  _subdomainConflictTracker.reset();
  _setRelayOwnership('active', {
    ownershipError: null,
    ownershipConflictType: null,
  });
}

function _sendAck(messageId, status, error = null, queueRowId = null, extra = null, target = null) {
  sendRelayMessage({
    type: 'prompt:ack',
    target,
    messageId,
    status,
    error,
    queueRowId,
    ...(extra && typeof extra === 'object' ? extra : {}),
  });
}

function _vaultSend(obj) {
  if (typeof _vaultSyncHooks !== 'undefined' && _vaultSyncHooks?.send) {
    _vaultSyncHooks.send(obj);
    return;
  }
  if (_vaultPullHooks?.send) {
    _vaultPullHooks.send(obj);
    return;
  }
  if (_vaultRequesterHooks?.send) {
    _vaultRequesterHooks.send(obj);
    return;
  }
  if (_ws?.readyState === WebSocket.OPEN) _ws.send(JSON.stringify(obj));
}

export function compareVaultWithNode(nodeId) { return _vaultComparer.request(nodeId); }

function _relaySenderIdentity() {
  return {
    sourceNode: _nodeName || null,
    sourceNodeId: _testSenderNodeId || getSivantsNodeId() || null,
  };
}

// Shared requester identity for relay protocols. Prefer sourceNodeId when
// replying; sourceNode remains for human-readable/legacy relay compatibility.
export { _relaySenderIdentity };

function _relayReplyTarget(msg) {
  return msg?.sourceNodeId || msg?.sourceNode || msg?.source || msg?.from || null;
}

function _vaultTranscriptNodeIdentity(nodeId, nodeLabel, fallback = null) {
  for (const candidate of [nodeId, nodeLabel, fallback]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function _vaultDisplayNodeLabel(nodeLabel, fallback) {
  return typeof nodeLabel === 'string' && nodeLabel.trim()
    ? nodeLabel.trim()
    : fallback;
}

function _newRelayCorrelationId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function _vaultRequesterDeps() {
  return _vaultRequesterHooks || {
    generateEphemeralKeypair,
    verificationCode,
    open,
    setSecret,
    listSecrets,
    getSecretStatus,
    getVaultMergeRecord,
  };
}

function _vaultSyncDeps() {
  return _vaultSyncHooks || {
    generateEphemeralKeypair,
    importPublicSpkiB64,
    seal,
    open,
    setSecret,
    getSecretStatus,
    getVaultMergeRecord,
  };
}

function _vaultSyncSenderIdentity() {
  const overridden = _vaultSyncHooks?.senderIdentity;
  return overridden && typeof overridden === 'object' ? overridden : _relaySenderIdentity();
}

function _vaultSyncAccountId() {
  return typeof _vaultSyncHooks?.accountId === 'string'
    ? _vaultSyncHooks.accountId
    : _getRelayAccountId();
}

function _sameVaultSyncPeer(msg, expectedNode) {
  const expected = String(expectedNode || '').trim().toLowerCase();
  if (!expected) return false;
  return [msg?.sourceNodeId, msg?.from, msg?.sourceNode, msg?.source]
    .some(value => String(value || '').trim().toLowerCase() === expected);
}

function _vaultSyncTranscript({
  correlationId,
  sourceNode,
  targetNode,
  senderPubKey,
  targetPubKey,
  service,
  label,
  scope,
}) {
  return {
    protocol: 'orbit-vault-sync-v1',
    accountId: _vaultSyncAccountId(),
    correlationId,
    sourceNode,
    targetNode,
    senderPubKey,
    targetPubKey,
    service,
    label,
    scope: scope || null,
  };
}

function _sendVaultSyncResult(target, correlationId, status, code = null) {
  _vaultSend({
    type: 'vault:sync:result',
    target,
    ..._vaultSyncSenderIdentity(),
    correlationId,
    status,
    code,
  });
}

function _sameVaultSource(msg, pending) {
  // Relay may omit `from`; when present, it must match the selected source node.
  // Without `from`, the correlationId is the binding at this protocol layer.
  return !msg?.from || msg.from === pending.sourceNode;
}

function _sanitizeVaultListServices(services) {
  if (!Array.isArray(services)) return [];
  return services.map(s => ({
    service: s && s.service,
    label: s && s.label,
    scope: (s && s.scope) ?? null,
  }));
}

function _handleVaultListResult(msg) {
  const correlationId = msg?.correlationId || null;
  const pending = correlationId ? _pendingVaultLists.get(correlationId) : null;
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingVaultLists.delete(correlationId);
  pending.resolve(_sanitizeVaultListServices(msg.services));
}

function _handleVaultPullAck(msg) {
  const correlationId = msg?.correlationId || null;
  const pending = correlationId ? _pendingVaultImports.get(correlationId) : null;
  if (!pending) return;
  if (!_sameVaultSource(msg, pending)) return;
  const transcript = {
    protocol: 'orbit-vault-transfer-v1',
    accountId: _getRelayAccountId(),
    correlationId,
    sourceNode: _vaultTranscriptNodeIdentity(msg.sourceNodeId, msg.sourceNode, pending.sourceNode),
    targetNode: pending.requesterNodeIdentity,
    requesterPubKey: pending.keypair.publicKeySpkiB64,
    sourcePubKey: msg.sourcePubKey,
    serviceSlugs: pending.serviceSlugs,
    ...(pending.mergeSelection ? { mergeSelection: { compareId: pending.mergeSelection.compareId, scope: pending.mergeSelection.scope } } : {}),
  };
  pending.transcript = transcript;
  try {
    const code = _vaultRequesterDeps().verificationCode(transcript);
    if (pending.onCode) pending.onCode(code);
  } catch {
    _failImport(correlationId, 'code_error');
  }
}

async function _handleVaultPush(msg) {
  const correlationId = msg?.correlationId || null;
  const pending = correlationId ? _pendingVaultImports.get(correlationId) : null;
  if (!pending) return;
  if (!_sameVaultSource(msg, pending)) return;
  if (!pending.transcript) {
    _failImport(correlationId, 'PUSH_BEFORE_ACK');
    return;
  }

  const d = _vaultRequesterDeps();
  let opened = null;
  try {
    opened = d.open(msg.sealed, pending.keypair, pending.transcript);
  } catch {
    _failImport(correlationId, 'open_failed');
    return;
  }

  if (!_validVaultImportBundle(opened, pending.serviceSlugs)) {
    opened = null;
    _failImport(correlationId, 'INVALID_BUNDLE');
    return;
  }

  let imported = 0;
  const skipped = [];
  const failures = [];
  const heldUpdates = [];
  if (pending.mergeSelection && (opened.length !== 1 || opened[0].scope !== pending.mergeSelection.scope
    || typeof opened[0].value !== 'string' || typeof opened[0].disabled !== 'boolean')) {
    _failImport(correlationId, 'INVALID_BUNDLE'); return;
  }
  for (const item of opened) {
    if (isMachineSpecificVaultService(item.service) || isSystemVaultService(item.service)) {
      failures.push({ service: item.service, reason: 'NOT_ALLOWED' }); continue;
    }
    if (!pending.mergeSelection && _vaultServiceExists(d, item.service)) {
      // Already here: never overwritten by an import. When the value at the
      // same scope differs, hold the incoming value briefly so the user can
      // choose to update it from the result screen without a second transfer.
      const local = _vaultLocalRecord(d, item.service, item.scope);
      const differs = !!local && typeof local.key === 'string' && typeof item.value === 'string' && local.key !== item.value;
      skipped.push({ service: item.service, label: item.label, scope: item.scope ?? null, ...(differs ? { differs: true } : {}) });
      if (differs) heldUpdates.push({ service: item.service, label: item.label, scope: item.scope ?? null, value: item.value, localHash: _vaultValueHash(local.key) });
      continue;
    }
    try {
      if (pending.mergeSelection) {
        const choice = pending.mergeSelection;
        choice.assertLocal();
        await d.setSecret(choice.destinationService, item.value, item.label, item.scope, { disabled: item.disabled === true });
        const persisted = d.getVaultMergeRecord(choice.destinationService, item.scope);
        if (!persisted || persisted.key !== item.value || persisted.disabled !== (item.disabled === true)) throw new Error('WRITE_FAILED');
      } else await d.setSecret(item.service, item.value, item.label, item.scope);
      imported += 1;
    } catch {
      failures.push({ service: item.service, label: item.label, reason: 'write_failed' });
    }
  }
  opened = null;
  const held = heldUpdates.length ? _holdVaultImportUpdates(pending.sourceNode, heldUpdates) : null;
  _finishImport(correlationId, {
    imported,
    skipped,
    total: pending.serviceSlugs.length,
    failures,
    ...(held ? { updateToken: held.token, updateExpiresAt: held.expiresAt } : {}),
  });
}

// ── Differing keys found by an import ───────────────────────────────────────
// An import never overwrites a key this machine already has. When the incoming
// value differs, it is held in memory only, for a short window, so the user can
// update those keys from the result screen. Values never leave this process;
// the result carries only a one-time token and per-key `differs` flags.
const VAULT_IMPORT_UPDATE_TTL_MS = 5 * 60 * 1000;
const _heldVaultImportUpdates = new Map();

function _vaultValueHash(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function _vaultLocalRecord(d, service, scope) {
  try {
    return typeof d.getVaultMergeRecord === 'function' ? d.getVaultMergeRecord(service, scope ?? null) : null;
  } catch {
    return null;
  }
}

function _vaultHeldKey(service, scope) {
  return `${String(service || '').toLowerCase()}\u0000${scope ?? ''}`;
}

function _holdVaultImportUpdates(sourceNode, entries) {
  const token = randomUUID();
  const expiresAt = Date.now() + VAULT_IMPORT_UPDATE_TTL_MS;
  const timer = setTimeout(() => discardVaultImportUpdates(token), VAULT_IMPORT_UPDATE_TTL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  _heldVaultImportUpdates.set(token, {
    sourceNode,
    expiresAt,
    timer,
    entries: new Map(entries.map(entry => [_vaultHeldKey(entry.service, entry.scope), entry])),
  });
  return { token, expiresAt };
}

/** Drop held values for an import result (closing the dialog, or expiry). */
export function discardVaultImportUpdates(token) {
  const held = _heldVaultImportUpdates.get(token);
  if (!held) return false;
  clearTimeout(held.timer);
  for (const entry of held.entries.values()) entry.value = null;
  held.entries.clear();
  _heldVaultImportUpdates.delete(token);
  return true;
}

/**
 * Update keys an import skipped because they differed. `selections` lists
 * { service, scope } chosen by the user; each must be one the import held.
 * A key changed on this machine since the import is refused, not overwritten.
 * One-shot: the held values are discarded afterwards.
 */
export async function applyVaultImportUpdates(token, selections) {
  const held = typeof token === 'string' ? _heldVaultImportUpdates.get(token) : null;
  if (!held || held.expiresAt <= Date.now()) {
    if (held) discardVaultImportUpdates(token);
    throw new Error('UPDATE_EXPIRED');
  }
  const picks = Array.isArray(selections) ? selections : [];
  const d = _vaultRequesterDeps();
  const updated = [];
  const failures = [];
  try {
    for (const pick of picks) {
      const entry = held.entries.get(_vaultHeldKey(pick?.service, pick?.scope ?? null));
      if (!entry || entry.value == null) {
        failures.push({ service: pick?.service, scope: pick?.scope ?? null, reason: 'NOT_OFFERED' });
        continue;
      }
      const label = entry.label || entry.service;
      try {
        const current = _vaultLocalRecord(d, entry.service, entry.scope);
        if (!current || typeof current.key !== 'string' || _vaultValueHash(current.key) !== entry.localHash) {
          failures.push({ service: entry.service, label, scope: entry.scope, reason: 'CHANGED_SINCE_IMPORT' });
          continue;
        }
        await d.setSecret(entry.service, entry.value, current.label || label, entry.scope, { disabled: current.disabled === true });
        const persisted = _vaultLocalRecord(d, entry.service, entry.scope);
        if (!persisted || persisted.key !== entry.value) throw new Error('WRITE_FAILED');
        updated.push({ service: entry.service, label, scope: entry.scope });
      } catch {
        failures.push({ service: entry.service, label, scope: entry.scope, reason: 'write_failed' });
      }
    }
  } finally {
    discardVaultImportUpdates(token);
  }
  if (updated.length) log(`[vault] import update: ${updated.length} key(s) updated from ${held.sourceNode}`);
  return { updated, failures };
}

function _handleVaultSyncPrepare(msg) {
  const d = _vaultSyncDeps();
  const correlationId = typeof msg?.correlationId === 'string' ? msg.correlationId.trim() : '';
  const replyTarget = _relayReplyTarget(msg);
  const sourceNode = _vaultTranscriptNodeIdentity(msg?.sourceNodeId, msg?.sourceNode, replyTarget);
  const service = typeof msg?.service === 'string' ? msg.service.trim().toLowerCase() : '';
  const label = typeof msg?.label === 'string' && msg.label.trim() ? msg.label.trim() : service;
  const scope = typeof msg?.scope === 'string' && msg.scope.trim() ? msg.scope.trim() : null;
  const senderPubKey = typeof msg?.senderPubKey === 'string' ? msg.senderPubKey.trim() : '';
  if (!correlationId || !replyTarget || !sourceNode || !service || !senderPubKey || isSystemVaultService(service) || isMachineSpecificVaultService(service)) {
    if (correlationId && replyTarget) _sendVaultSyncResult(replyTarget, correlationId, 'failed', 'BAD_REQUEST');
    return;
  }
  if (_incomingVaultSyncs.has(correlationId)) {
    _sendVaultSyncResult(replyTarget, correlationId, 'failed', 'DUPLICATE_CORRELATION');
    return;
  }

  let senderPublicKey;
  let targetKeypair;
  try {
    senderPublicKey = d.importPublicSpkiB64(senderPubKey);
    targetKeypair = d.generateEphemeralKeypair();
  } catch {
    _sendVaultSyncResult(replyTarget, correlationId, 'failed', 'BAD_REQUEST');
    return;
  }

  const targetIdentity = _vaultTranscriptNodeIdentity(
    _vaultSyncSenderIdentity().sourceNodeId,
    _vaultSyncSenderIdentity().sourceNode,
  );
  if (!targetIdentity) {
    _sendVaultSyncResult(replyTarget, correlationId, 'failed', 'LOCAL_IDENTITY_UNAVAILABLE');
    return;
  }
  const transcript = _vaultSyncTranscript({
    correlationId,
    sourceNode,
    targetNode: targetIdentity,
    senderPubKey,
    targetPubKey: targetKeypair.publicKeySpkiB64,
    service,
    label,
    scope,
  });
  const timer = setTimeout(() => {
    _incomingVaultSyncs.delete(correlationId);
  }, 30_000);
  if (typeof timer.unref === 'function') timer.unref();
  _incomingVaultSyncs.set(correlationId, {
    replyTarget,
    sourceNode,
    service,
    label,
    scope,
    senderPublicKey,
    targetKeypair,
    transcript,
    timer,
  });
  _vaultSend({
    type: 'vault:sync:ready',
    target: replyTarget,
    ..._vaultSyncSenderIdentity(),
    correlationId,
    targetPubKey: targetKeypair.publicKeySpkiB64,
  });
}

function _handleVaultSyncReady(msg) {
  const correlationId = typeof msg?.correlationId === 'string' ? msg.correlationId.trim() : '';
  const pending = correlationId ? _pendingVaultSyncs.get(correlationId) : null;
  if (!pending || !_sameVaultSyncPeer(msg, pending.targetNode) || !pending.entry) return;
  const targetPubKey = typeof msg?.targetPubKey === 'string' ? msg.targetPubKey.trim() : '';
  if (!targetPubKey) {
    _finishVaultSync(correlationId, { status: 'failed', code: 'BAD_RESPONSE' });
    return;
  }

  const d = _vaultSyncDeps();
  const targetNode = _vaultTranscriptNodeIdentity(msg?.sourceNodeId, msg?.sourceNode, pending.targetNode);
  let targetPublicKey;
  let sealed;
  try {
    targetPublicKey = d.importPublicSpkiB64(targetPubKey);
    const transcript = _vaultSyncTranscript({
      correlationId,
      sourceNode: pending.sourceNodeIdentity,
      targetNode,
      senderPubKey: pending.keypair.publicKeySpkiB64,
      targetPubKey,
      service: pending.entry.service,
      label: pending.entry.label,
      scope: pending.entry.scope,
    });
    sealed = d.seal([pending.entry], pending.keypair, targetPublicKey, transcript);
  } catch {
    _finishVaultSync(correlationId, { status: 'failed', code: 'SEAL_FAILED' });
    return;
  }

  pending.entry = null;
  _vaultSend({
    type: 'vault:sync:write',
    target: pending.targetNode,
    ...pending.senderIdentity,
    correlationId,
    sealed,
  });
}

async function _handleVaultSyncWrite(msg) {
  const correlationId = typeof msg?.correlationId === 'string' ? msg.correlationId.trim() : '';
  const incoming = correlationId ? _incomingVaultSyncs.get(correlationId) : null;
  if (!incoming || !_sameVaultSyncPeer(msg, incoming.sourceNode)) return;
  clearTimeout(incoming.timer);
  _incomingVaultSyncs.delete(correlationId);

  const d = _vaultSyncDeps();
  let bundle = null;
  try {
    bundle = d.open(msg?.sealed, incoming.targetKeypair, incoming.transcript);
  } catch {
    _sendVaultSyncResult(incoming.replyTarget, correlationId, 'failed', 'OPEN_FAILED');
    return;
  }
  const item = Array.isArray(bundle) && bundle.length === 1 ? bundle[0] : null;
  const itemScope = typeof item?.scope === 'string' && item.scope.trim() ? item.scope.trim() : null;
  if (!item
    || typeof item.service !== 'string'
    || item.service.trim().toLowerCase() !== incoming.service
    || typeof item.value !== 'string'
    || itemScope !== incoming.scope
    || isSystemVaultService(item.service) || isMachineSpecificVaultService(item.service)) {
    bundle = null;
    _sendVaultSyncResult(incoming.replyTarget, correlationId, 'failed', 'INVALID_BUNDLE');
    return;
  }

  try {
    if (item.mergeGuard) _vaultComparer.assertUnchanged(item.mergeGuard.compareId, incoming.sourceNode, incoming.service, incoming.scope);
    await d.setSecret(incoming.service, item.value, incoming.label, incoming.scope,
      item.mergeGuard ? { disabled: item.disabled === true } : {});
    const persisted = item.mergeGuard ? d.getVaultMergeRecord(incoming.service, incoming.scope) : d.getSecretStatus(incoming.service, incoming.scope);
    if (item.mergeGuard ? (!persisted || persisted.key !== item.value || persisted.disabled !== (item.disabled === true))
      : (persisted?.status !== 'ok' || persisted.value !== item.value)) {
      _sendVaultSyncResult(incoming.replyTarget, correlationId, 'failed', 'PERSISTENCE_NOT_CONFIRMED');
      return;
    }
    _sendVaultSyncResult(incoming.replyTarget, correlationId, 'updated');
    (_vaultSyncHooks?.log || log)(`[vault] synced service=${incoming.service} from=${incoming.replyTarget} corr=${correlationId}`);
  } catch {
    _sendVaultSyncResult(incoming.replyTarget, correlationId, 'failed', 'WRITE_FAILED');
  } finally {
    bundle = null;
  }
}

function _handleVaultSyncResult(msg) {
  const correlationId = typeof msg?.correlationId === 'string' ? msg.correlationId.trim() : '';
  const pending = correlationId ? _pendingVaultSyncs.get(correlationId) : null;
  if (!pending || !_sameVaultSyncPeer(msg, pending.targetNode)) return;
  _finishVaultSync(correlationId, msg?.status === 'updated'
    ? { status: 'updated', code: null }
    : { status: 'failed', code: typeof msg?.code === 'string' && msg.code ? msg.code : 'REMOTE_WRITE_FAILED' });
}

function _finishVaultSync(correlationId, result) {
  const pending = _pendingVaultSyncs.get(correlationId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pending.entry = null;
  _pendingVaultSyncs.delete(correlationId);
  pending.resolve(result);
}

function _handleVaultCancel(msg) {
  const correlationId = msg?.correlationId || null;
  const pending = correlationId ? _pendingVaultImports.get(correlationId) : null;
  if (!pending || !_sameVaultSource(msg, pending)) return;
  _failImport(correlationId, msg.reason || 'cancelled');
}

function _handleVaultError(msg) {
  const correlationId = msg?.correlationId || null;
  const pending = correlationId ? _pendingVaultImports.get(correlationId) : null;
  if (!pending || !_sameVaultSource(msg, pending)) return;
  _failImport(correlationId, msg.code || 'error');
}

function _validVaultImportBundle(opened, serviceSlugs) {
  if (!Array.isArray(opened)) return false;
  const allowed = new Set(serviceSlugs);
  return opened.every(item =>
    item
      && typeof item.service === 'string'
      && item.service.trim()
      && allowed.has(item.service)
      && Object.prototype.hasOwnProperty.call(item, 'value')
      && item.value !== undefined
      && item.value !== null
  );
}

function _vaultServiceExists(d, service) {
  const serviceKey = String(service || '').toLowerCase();
  try {
    const entries = typeof d.listSecrets === 'function' ? d.listSecrets() : [];
    if (Array.isArray(entries) && entries.some(entry =>
      entry && String(entry.service || '').toLowerCase() === serviceKey
    )) return true;
  } catch {}
  try {
    if (typeof d.getSecretStatus !== 'function') return false;
    const status = d.getSecretStatus(service);
    return status && status.status && status.status !== 'not_found';
  } catch {
    return false;
  }
}

function _failImport(correlationId, code) {
  const pending = _pendingVaultImports.get(correlationId);
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingVaultImports.delete(correlationId);
  pending.reject(new Error(code));
}

function _finishImport(correlationId, result) {
  const pending = _pendingVaultImports.get(correlationId);
  if (!pending) return;
  clearTimeout(pending.timer);
  _pendingVaultImports.delete(correlationId);
  pending.resolve(result);
}

function _respondVaultList(msg) {
  const correlationId = msg?.correlationId || null;
  const replyTarget = _relayReplyTarget(msg);
  if (!replyTarget || !correlationId) {
    log(`[vault] WARN: ${msg?.type || 'vault:list'} ignored — missing ${!replyTarget ? 'sender identity' : 'correlationId'} (correlationId=${correlationId || '?'})`);
    return;
  }

  const services = listSecrets()
    .filter(s => !s.system && !s.disabled && !isMachineSpecificVaultService(s.service))
    .map(s => ({ service: s.service, label: s.label, scope: s.project_id || null }));

  _vaultSend({
    type: 'vault:list:result',
    target: replyTarget,
    correlationId,
    services,
  });
  log(`[vault] list:result -> ${replyTarget} (${services.length} exportable, correlationId=${correlationId})`);
}

async function _handleVaultPull(msg) {
  const d = _vaultPullHooks || {
    listSecrets,
    getSecret,
    requestUserApproval,
    seal,
    verificationCode,
    importPublicSpkiB64,
    generateEphemeralKeypair,
    getVaultMergeRecord,
  };
  const hlog = _vaultPullHooks?.log || log;
  const { ephPubKey, services } = msg || {};
  const correlationId = msg?.correlationId || null;
  const replyTarget = _relayReplyTarget(msg);
  const requesterIdentity = _vaultTranscriptNodeIdentity(msg?.sourceNodeId, msg?.sourceNode, replyTarget);
  const requesterLabel = _vaultDisplayNodeLabel(msg?.sourceNode, replyTarget);
  const senderOk = typeof replyTarget === 'string' && replyTarget.trim();
  const correlationOk = typeof correlationId === 'string' && correlationId.trim();
  const ephPubKeyOk = typeof ephPubKey === 'string' && ephPubKey.trim();
  const slugsOk = Array.isArray(services) && services.length > 0
    && services.every(s => typeof s === 'string' && s.trim());
  if (!senderOk || !correlationOk || !ephPubKeyOk || !slugsOk) {
    if (senderOk && correlationOk) _vaultSend({ type: 'vault:error', target: replyTarget, correlationId, code: 'BAD_REQUEST' });
    hlog(`[vault] WARN: ${msg?.type || 'vault:pull'} ignored — missing ${!senderOk ? 'sender identity' : !correlationOk ? 'correlationId' : 'request fields'} (correlationId=${correlationId || '?'})`);
    return;
  }
  if (_activeVaultPulls.has(correlationId)) {
    _vaultSend({ type: 'vault:error', target: replyTarget, correlationId, code: 'DUPLICATE_CORRELATION' });
    hlog(`[vault] pull duplicate denied corr=${correlationId}`);
    return;
  }

  let requesterPubKey;
  try {
    requesterPubKey = d.importPublicSpkiB64(ephPubKey);
  } catch {
    _vaultSend({ type: 'vault:error', target: replyTarget, correlationId, code: 'BAD_REQUEST' });
    hlog(`[vault] pull rejected — bad ephPubKey corr=${correlationId}`);
    return;
  }

  _activeVaultPulls.add(correlationId);
  try {
    const exportable = d.listSecrets().filter(s => !s.system && !isMachineSpecificVaultService(s.service) && (msg.mergeSelection || !s.disabled));
    const byService = new Map(exportable.map(s => [s.service, s]));
    const resolved = msg.mergeSelection
      ? services.map(slug => exportable.find(s => s.service === slug && (s.project_id || null) === msg.mergeSelection.scope))
      : services.map(slug => byService.get(slug));
    if (resolved.some(r => !r)) {
      _vaultSend({ type: 'vault:error', target: replyTarget, correlationId, code: 'NOT_ALLOWED' });
      hlog(`[vault] pull rejected — non-exportable service corr=${correlationId}`);
      return;
    }

    const displayServices = resolved.map(r => ({ service: r.service, label: r.label, scope: r.project_id || null }));
    const srcKeypair = d.generateEphemeralKeypair();
    const sourceIdentity = _relaySenderIdentity();
    const transcript = {
      protocol: 'orbit-vault-transfer-v1',
      accountId: _getRelayAccountId(),
      correlationId,
      sourceNode: _vaultTranscriptNodeIdentity(sourceIdentity.sourceNodeId, sourceIdentity.sourceNode),
      targetNode: requesterIdentity,
      requesterPubKey: ephPubKey,
      sourcePubKey: srcKeypair.publicKeySpkiB64,
      serviceSlugs: services,
      ...(msg.mergeSelection ? { mergeSelection: msg.mergeSelection } : {}),
    };
    const code = d.verificationCode(transcript);
    _vaultSend({
      type: 'vault:pull:ack',
      target: replyTarget,
      correlationId,
      sourceNode: sourceIdentity.sourceNode,
      sourceNodeId: sourceIdentity.sourceNodeId,
      sourcePubKey: srcKeypair.publicKeySpkiB64,
    });
    const approved = await d.requestUserApproval({
      correlationId,
      requesterNode: requesterLabel,
      services: displayServices,
      code,
    });
    if (approved !== true) {
      _vaultSend({ type: 'vault:cancel', target: replyTarget, correlationId, reason: 'DENIED' });
      hlog(`[vault] pull denied corr=${correlationId}`);
      return;
    }

    let bundle = [];
    for (const r of resolved) {
      if (msg.mergeSelection) _vaultComparer.assertUnchanged(msg.mergeSelection.compareId, requesterIdentity, r.service, r.project_id || null);
      const value = msg.mergeSelection ? d.getVaultMergeRecord(r.service, r.project_id || null)?.key : d.getSecret(r.service, r.project_id || null);
      if (value === null || value === undefined) {
        bundle = null;
        _vaultSend({ type: 'vault:error', target: replyTarget, correlationId, code: 'READ_FAILED' });
        hlog(`[vault] pull aborted — read failed corr=${correlationId}`);
        return;
      }
      bundle.push({ service: r.service, label: r.label, value, scope: r.project_id || null,
        ...(msg.mergeSelection ? { disabled: r.disabled === true } : {}) });
    }
    const sealed = d.seal(bundle, srcKeypair, requesterPubKey, transcript);
    bundle = null;
    _vaultSend({ type: 'vault:push', target: replyTarget, correlationId, sealed });
    hlog(`[vault] pushed ${services.length} sealed key(s) -> ${replyTarget} corr=${correlationId}`);
  } catch (e) {
    hlog('[vault] pull failed');
    try { _vaultSend({ type: 'vault:error', target: replyTarget, correlationId, code: 'INTERNAL' }); } catch {}
  } finally {
    _activeVaultPulls.delete(correlationId);
  }
}

// ---------------------------------------------------------------------------
// Node MCP — relay-originated tool-call handler (#2242a, Phase N.3)
// ---------------------------------------------------------------------------

/**
 * Register the Individual MCP tool dispatcher (executeMcpTool from
 * mcp-server.js). Called once by server.js after mountMcpServer(). The
 * mcp:tool:call relay handler dispatches through this — relay-originated tool
 * calls execute the exact same handler code path as Individual MCP calls, so
 * no tool logic is ever duplicated.
 */
export function setMcpToolDispatcher(fn, listTools = null) {
  _mcpToolDispatcher = typeof fn === 'function' ? fn : null;
  _mcpToolListDispatcher = typeof listTools === 'function' ? listTools : null;
}

// Only the issuer's fixed HTTPS endpoint supplies keys. JWT jku/x5u and relay
// account/role hints never select keys or establish authority.
export function createGatewayDelegationVerifier({
  readOwnership = readCanonicalNodeOwnership,
  readNodeId = getSivantsNodeId,
  fetchJwks = async () => {
    const response = await fetch('https://api.sivants.com/.well-known/orbit-mcp-jwks.json', {
      redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('Gateway signing keys unavailable.');
    return response.json();
  },
} = {}) {
  let keys = [];
  const used = new Map();
  return async frame => {
    const reject = () => { throw new Error('Shared gateway delegation could not be verified.'); };
    const decoded = jwt.decode(frame.delegation, { complete: true });
    if (decoded?.header?.alg !== 'RS256' || typeof decoded.header.kid !== 'string') reject();
    let matches = keys.filter(key => key.kid === decoded.header.kid);
    if (matches.length !== 1) {
      keys = (await fetchJwks())?.keys || [];
      matches = keys.filter(key => key.kid === decoded.header.kid);
    }
    const key = matches[0];
    if (matches.length !== 1 || key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig' || key.d) reject();
    const ownership = readOwnership();
    const nodeId = readNodeId();
    if (!nodeId || ownership.nodeId !== nodeId) reject();
    const publicKey = createPublicKey({ key, format: 'jwk' });
    if (publicKey.asymmetricKeyDetails.modulusLength < 2048) reject();
    const claims = jwt.verify(frame.delegation, publicKey, {
      algorithms: ['RS256'], issuer: 'https://api.sivants.com', audience: `urn:orbit:node:${nodeId}`,
    });
    const now = Math.floor(Date.now() / 1000);
    const hash = createHash('sha256').update(JSON.stringify({
      method: frame.method, tool: frame.tool ?? null, params: frame.params,
    })).digest('hex');
    if (claims.aud !== `urn:orbit:node:${nodeId}` || claims.node_id !== nodeId
        || frame.targetNodeId !== nodeId || !ownership.accountId || claims.sub !== ownership.accountId
        || claims.resource !== 'https://api.sivants.com/node-mcp-v2' || claims.scope !== 'mcp:orbit'
        || !Number.isInteger(claims.iat) || !Number.isInteger(claims.exp)
        || claims.iat > now || claims.exp <= now || claims.exp <= claims.iat || claims.exp - claims.iat > 30
        || typeof claims.session_id !== 'string' || !claims.session_id.trim()
        || typeof claims.jti !== 'string' || !claims.jti || claims.jti !== frame.requestId
        || !['tools/list', 'tools/call'].includes(frame.method) || claims.method !== frame.method
        || claims.operation_hash !== hash || claims.human_approved !== false) reject();
    for (const [id, exp] of used) if (exp <= now) used.delete(id);
    if (used.has(claims.jti)) reject();
    used.set(claims.jti, claims.exp);
    return {
      authorization: resolveMcpRequestAuthorization({
        bearerPresented: true, bearerValidated: true, jwtClaims: { accountId: claims.sub },
        ownership, jwtCredentialKind: 'gateway', isSocketLocal: false, isTunneled: true,
      }),
      mcpSessionId: claims.session_id,
    };
  };
}

const verifyGatewayDelegation = createGatewayDelegationVerifier();

/**
 * Send an mcp:tool:result back to sivants-api over the relay (#2242a).
 *
 * `respondingNodeId` is ALWAYS this machine's SIVANTS_NODE_ID — sivants-api
 * verifies it matches the node it targeted before accepting the correlation.
 * `done` is always true: streaming (done: false) is a reserved protocol
 * extension point, unused in alpha. Exactly one of result/error is non-null.
 */
function sendMcpToolResult(requestId, respondingNodeId, result, error, target = null) {
  const ok = sendRelayMessage({
    type: 'mcp:tool:result',
    requestId,
    ...(target ? { target } : {}),
    respondingNodeId,   // always getSivantsNodeId() — never another node's ID
    result: result ?? null,
    error: error ?? null,
    done: true,         // streaming reserved — always true in alpha
  });
  if (!ok) {
    log(`[mcp:tool:call] Failed to send result for ${requestId} — relay socket not open`);
    // Cannot recover — sivants-api will timeout and surface the failure.
  }
}

/**
 * Handle an inbound mcp:tool:call relay message (Node MCP Phase N.3).
 *
 * Verifies the call targets this node, deduplicates relay-level retries,
 * dispatches to the Individual MCP tool handler (same code path — no tool logic
 * is re-implemented here), enforces the 1MB result cap, and replies with
 * mcp:tool:result carrying respondingNodeId = this machine's SIVANTS_NODE_ID.
 *
 * Orphan-execution semantics: on timeout we stop waiting and return
 * TOOL_TIMEOUT, but the dispatch keeps running. When it eventually resolves the
 * orphan .then() caches the result so a relay retry gets the cached value.
 * TOOL_TIMEOUT means "we stopped waiting — the tool may still be executing."
 */
async function _handleMcpToolCall(msg) {
  const { requestId, targetNodeId, tool, params, timeout } = msg;
  const localNodeId = getSivantsNodeId();
  const replyTarget = String(msg.sourceNodeId || '').trim().toLowerCase() || null;

  // Validate before dedup too: cached output must never escape through an
  // unverified retry or a reused correlation ID.
  let gatewayOptions = null;
  if (Object.hasOwn(msg, 'delegation') || Object.hasOwn(msg, 'method')) {
    try {
      gatewayOptions = await verifyGatewayDelegation(msg);
    } catch {
      sendMcpToolResult(requestId, localNodeId, null, {
        code: 'INVALID_DELEGATION', message: 'Shared gateway delegation could not be verified.',
      }, replyTarget);
      return;
    }
  }

  // Verify the call is for this node — relay routing should already guarantee
  // this, so a mismatch is an unexpected routing error.
  if (targetNodeId !== localNodeId) {
    log(
      `[mcp:tool:call] ROUTING ERROR: received call targeting ${targetNodeId} ` +
      `but local node is ${localNodeId} — requestId=${requestId}. Discarding silently.`
    );
    // Do NOT respond — sivants-api will timeout and handle.
    return;
  }

  // Node-side idempotency dedup — flat cache shape { result, error, expiresAt }.
  // A dedup hit replays the cached result/error verbatim (unwrapped).
  const cached = gatewayOptions ? null : seenMcpRequestIds.get(requestId);
  if (cached && cached.expiresAt > Date.now()) {
    log(`[mcp:tool:call] Dedup hit for requestId ${requestId}`);
    sendMcpToolResult(requestId, localNodeId, cached.result, cached.error, replyTarget);
    return;
  }

  // The target derives identity from forwarded credential evidence. Relay
  // account, token, and role hints are intentionally excluded.
  const originContext = {
    origin: 'relay',
    sourceNodeId: replyTarget,
    mcpSessionId: msg.mcpSessionId ?? msg.sessionId ?? null,
    clientName: msg.clientName ?? msg.client ?? msg.userAgent ?? null,
    sourceIp: msg.sourceIp ?? msg.source_ip ?? msg.remoteAddress ?? null,
    tunneled: true,
    // Preserve the caller's routing request independently of the relay's
    // resolved target. The executing endpoint derives actingNode locally and
    // uses this value only to make a requested/actual disagreement visible.
    requestedNode: msg.requestedNode ?? msg.requested_node ?? params?.node ?? null,
    // Credential evidence is target-validated. Role/authority headers from the
    // source are deliberately ignored and never enter the dispatcher context.
    forwardedCredential: buildForwardedMcpCredential(msg.credential || {}),
  };

  // No dispatcher registered — cannot execute. Reply with a structured error
  // and cache it so a relay retry gets the same answer.
  if (typeof _mcpToolDispatcher !== 'function') {
    log(`[mcp:tool:call] No MCP tool dispatcher registered — cannot execute ${tool}`);
    const dispatcherErr = { code: 'TOOL_ERROR', message: 'MCP tool dispatcher not available on this node.' };
    if (!gatewayOptions) seenMcpRequestIds.set(requestId, {
      result: null,
      error: dispatcherErr,
      expiresAt: Date.now() + MCP_NODE_IDEMPOTENCY_WINDOW_MS,
    });
    sendMcpToolResult(requestId, localNodeId, null, dispatcherErr, replyTarget);
    return;
  }

  // Execute — with orphan-execution semantics on timeout.
  // A destructive-op gate itself waits up to 60s. The relay must wait a little
  // longer or it emits TOOL_TIMEOUT first, caches that transient state, and
  // discards the eventual terminal user denial.
  const isGatedDestructiveTool = [
    'discord_set_channel_permission', 'discord_sync_category',
    'orbit_delete_file', 'orbit_github_create_repo',
    'orbit_neon_query', 'orbit_supabase_query',
  ].includes(tool);
  const callTimeout = isGatedDestructiveTool ? Math.max(timeout ?? 0, 65_000) : (timeout ?? 30_000);
  let result = null;
  let error = null;
  const callStart = Date.now();

  // Start the dispatch — keep a reference for the orphan .then().
  // executeMcpTool's signature is (name, args, options, originContext); options
  // is {} for relay calls (no MCP session). FAIL-guard: originContext IS passed.
  const dispatchPromise = gatewayOptions && msg.method === 'tools/list'
    ? Promise.resolve().then(() => {
      if (!_mcpToolListDispatcher) throw new Error('MCP catalog dispatcher not available on this node.');
      return _mcpToolListDispatcher(params, gatewayOptions);
    })
    : _mcpToolDispatcher(tool, params, gatewayOptions || {}, originContext);

  // Orphan handler: if we time out, the dispatch keeps running. When it
  // eventually resolves, cache the result so a relay retry gets the cached value.
  dispatchPromise.then(orphanResult => {
    // Only cache if not already cached (first call may have completed after all).
    if (!gatewayOptions && !seenMcpRequestIds.has(requestId)) {
      seenMcpRequestIds.set(requestId, {
        result: orphanResult,
        error: null,
        expiresAt: Date.now() + MCP_NODE_IDEMPOTENCY_WINDOW_MS,
      });
      log(`[mcp:tool:call] Orphan dispatch for ${requestId} completed and cached`);
    }
  }).catch(orphanErr => {
    log(`[mcp:tool:call] Orphan dispatch for ${requestId} failed: ${orphanErr.message}`);
  });

  try {
    result = await Promise.race([
      dispatchPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('TOOL_EXECUTION_TIMEOUT')), callTimeout)
      ),
    ]);
  } catch (err) {
    error = {
      code: err.message === 'TOOL_EXECUTION_TIMEOUT' ? 'TOOL_TIMEOUT' : 'TOOL_ERROR',
      message: err.message,
    };
    log(`[mcp:tool:call] Tool execution failed: ${tool} — ${err.message}`);
  }

  // Gated operations deliberately return an MCP isError response after a
  // timeout/rejection. Convert that terminal response to the relay protocol's
  // TOOL_ERROR envelope so Claude receives a final answer instead of treating
  // the call as silent and redelivering it on the next connection.
  if (result?.isError && Array.isArray(result.content)) {
    const text = result.content.find(item => item?.type === 'text')?.text;
    try {
      const parsed = JSON.parse(text);
      const terminalValidation = isTerminalMcpToolError(tool, parsed);
      if (parsed?.error === 'destructive_op_rejected' || terminalValidation) {
        error = {
          code: 'TOOL_ERROR',
          message: parsed.message || 'User did not approve this destructive operation.',
          reason: parsed.reason || (terminalValidation ? 'invalid_arguments' : 'rejected'),
        };
        result = null;
        log(`[mcp:tool:call] Terminal destructive-op response cached for ${requestId} reason=${error.reason}`);
      }
    } catch { /* non-JSON MCP errors retain their normal result envelope */ }
  }

  // Result size enforcement before sending. Cap the serialized JSON — binary
  // payloads carry ~33% base64 overhead, so the wire size is what matters.
  if (result !== null) {
    const resultStr = JSON.stringify(result);
    const resultBytes = Buffer.byteLength(resultStr, 'utf8');
    const MAX_BYTES = 1 * 1024 * 1024; // 1MB

    if (resultBytes > MAX_BYTES) {
      const duration = Date.now() - callStart;
      log(
        `[mcp:tool:call] PAYLOAD_TOO_LARGE: tool=${tool} size=${resultBytes}B ` +
        `duration=${duration}ms — tool must paginate or reduce output`
      );
      result = null;
      error = {
        code: 'PAYLOAD_TOO_LARGE',
        message: `Tool result exceeded 1MB (${resultBytes} bytes). Tool must paginate or reduce output.`,
        actual_bytes: resultBytes,
      };
    }
  }

  // Cache result — flat shape { result, error, expiresAt }. Exactly one of
  // result/error is null. Never nest.
  if (!gatewayOptions) seenMcpRequestIds.set(requestId, {
    result,
    error,
    expiresAt: Date.now() + (error?.code === 'TOOL_ERROR' ? MCP_TERMINAL_DENIAL_WINDOW_MS : MCP_NODE_IDEMPOTENCY_WINDOW_MS),
  });

  sendMcpToolResult(requestId, localNodeId, result, error, replyTarget);
}

/**
 * Send a prompt to another node via the relay.
 * @param {string} targetNode — target node id
 * @param {string} project — project slug
 * @param {string} content — prompt text
 * @param {{ nodeLabel?: string, targetNodeId?: string }} [options]
 * @returns {string|null} prompt ID if sent, null if not connected
 */
export function sendPromptToNode(targetNode, project, content, options = {}) {
  const id = options.id || randomUUID();
  const targetNodeId = options.targetNodeId || targetNode;
  const nodeLabel = options.nodeLabel || targetNode;
  const contentHash = createHash('sha256').update(String(content)).digest('hex');
  const prior = _outboundPrompts.get(id);
  if (prior) {
    if (prior.targetNode !== targetNodeId || prior.project !== project || prior.contentHash !== contentHash) {
      throw Object.assign(new Error('Relay request ID was already used for a different prompt.'), { code: 'RELAY_REQUEST_ID_CONFLICT' });
    }
    return id;
  }
  const metadata = {
    ...(options.metadata && typeof options.metadata === 'object' ? options.metadata : {}),
    originNodeId: options.metadata?.originNodeId || _currentRelayNodeId(),
    originNodeLabel: options.metadata?.originNodeLabel || _nodeName || _currentRelayNodeId(),
    executionNodeId: targetNodeId,
    executionNodeLabel: nodeLabel,
  };
  const sent = sendRelayMessage({
    type: 'prompt:send',
    target: targetNodeId,
    targetNode: targetNodeId,
    executionNodeId: targetNodeId,
    originNodeId: metadata.originNodeId,
    targetNodeId,
    nodeLabel,
    project,
    contentHash,
    content,
    id,
    // #7838 — a moved prompt carries its number and the sender's approval. The
    // envelope is mirrored at the top level so it survives a relay that only
    // forwards top-level fields.
    ...(metadata ? { metadata } : {}),
    ...(metadata?.relayMove ? { relayMove: metadata.relayMove, promptNumber: metadata.relayMove.promptNumber ?? null } : {}),
  });
  if (!sent) {
    log('[relay] Cannot send prompt — not connected');
    return null;
  }
  _outboundPrompts.set(id, {
    originQueueRowId: metadata.relayMove?.originQueueRowId || null,
    targetNode: targetNodeId,
    executionNodeId: targetNodeId,
    originNodeId: metadata.originNodeId,
    nodeLabel,
    project,
    contentHash,
    status: 'sending',
    output: [],
    ackStatus: null,
    error: null,
    startedAt: Date.now(),
    completedAt: null,
  });
  _cleanupOldOutbound();
  return id;
}

/**
 * Get all tracked outbound prompts (prompts sent to remote nodes).
 * @returns {Array} list of outbound prompt records
 */
export function getOutboundPrompts() {
  return [..._outboundPrompts.entries()].map(([id, p]) => {
    const row = p.originQueueRowId ? getQueueRowById(p.originQueueRowId, { decorateDispatch: false }) : null;
    const move = relayMetadata(row).relayMove;
    // The polling fallback reads the same durable owner as the Pipeline. Late
    // transport status and replay may update the transcript, never its outcome.
    if (move?.relayPromptId === id && move.verdict && ['completed', 'partial', 'failed'].includes(move.state)) {
      return { id, ...p, status: move.state === 'failed' ? 'failed' : 'completed',
        verdict: move.verdict, commit: move.commit || null,
        completedAt: move.completedAt ? Date.parse(move.completedAt) : p.completedAt, error: null };
    }
    return { id, ...p };
  });
}

// ---------------------------------------------------------------------------
// Phase C — relay return path helpers (used by server.js to echo the output
// and completion of relay-originated prompts back to the originating node)
// ---------------------------------------------------------------------------

/**
 * Is the relay WebSocket currently open?
 */
export function isRelayConnected() {
  return !!(_ws && _ws.readyState === WebSocket.OPEN);
}

/**
 * This node's human-readable label, as carried in the relay handshake
 * (`identify.nodeName`). Returned to the originating node on each output:chunk
 * so its Pipeline panel can badge the row. Null before the first connect.
 */
export function getRelayNodeLabel() {
  return _nodeName;
}

/**
 * Send a raw JSON message over the relay socket. Returns true if the socket
 * was open and the send did not throw; false otherwise. Never throws — callers
 * (the C.1/C.2 echo paths) must not be able to disturb the SSE fan-out.
 */
export function sendRelayMessage(obj) {
  if (typeof _promptNumberBlockRelayTestHooks?.send === 'function') {
    return _promptNumberBlockRelayTestHooks.send(obj) !== false;
  }
  if (!_ws || _ws.readyState !== WebSocket.OPEN) return false;
  try { _ws.send(JSON.stringify(obj)); return true; }
  catch (err) { log(`[relay] sendRelayMessage failed: ${err.message}`); return false; }
}

// ---------------------------------------------------------------------------
// Phase C.4 (#2236b) — reconnect-mid-stream reconciliation (originating node)
// ---------------------------------------------------------------------------

/**
 * Best-effort account identifier for the relay_sessions row. The schema requires
 * account_id NOT NULL but C.4 never reads it back (recovery routes by
 * source_node_id), so any stable non-empty value is acceptable.
 */
function _getRelayAccountId() {
  try {
    const s = loadConfig().sivants || {};
    return s.accountId || s.account_id || s.userId || s.email || 'self';
  } catch {
    return 'self';
  }
}

/**
 * Debounced persistence of a relay session's highest received seq. The
 * in-memory highestSeq is always authoritative; this DB write exists only so a
 * crash mid-prompt can recover an approximate resume point. At most one write
 * per second per promptId — a slightly stale value just replays a few extra
 * chunks on reconnect, which the duplicate guard discards.
 */
function _persistRelaySeqDebounced(promptId, highestReceivedSeq) {
  if (!promptId) return;
  const now = Date.now();
  const last = _relaySeqDbLastWrite.get(promptId) || 0;
  if (now - last < RELAY_SEQ_DB_DEBOUNCE_MS) return;
  _relaySeqDbLastWrite.set(promptId, now);
  try { updateRelaySessionSeq(promptId, highestReceivedSeq, new Date().toISOString()); }
  catch (err) { log(`[relay] relay_sessions seq persist failed: ${err && err.message ? err.message : err}`); }
}

/**
 * Apply a single output:chunk to the originating node's receive buffer. Shared
 * by the live path (case 'output:chunk') and the post-sync flush. The duplicate
 * guard is the C.4 safety net against replayed chunks displaying twice.
 */
function _applyRelayOutputChunk(msg) {
  const { promptId, seq, chunk } = msg;
  if (!promptId) return;
  let buf = _relayReceiveBuffers.get(promptId);
  if (!buf) { buf = { chunks: [], highestSeq: RELAY_SEQ_UNINITIALIZED }; _relayReceiveBuffers.set(promptId, buf); }

  // Duplicate guard — highestSeq starts at RELAY_SEQ_UNINITIALIZED (-1) so the
  // first real chunk (seq 0) always passes. Anything at or below the highest
  // already-applied seq is a replay we already have; discard it.
  if (typeof seq === 'number' && seq <= buf.highestSeq) {
    log(`[relay] discarded duplicate chunk seq ${seq} for prompt ${promptId}`);
    return;
  }
  if (typeof seq === 'number' && seq !== buf.highestSeq + 1) {
    log(`[relay] WARN: seq gap detected for prompt ${promptId}: expected ${buf.highestSeq + 1}, got ${seq}`);
    // Continue — a true gap is reconciled by the sync protocol; this surfaces it loudly.
  }
  buf.chunks.push(chunk || '');
  if (typeof seq === 'number' && seq > buf.highestSeq) buf.highestSeq = seq;

  // Persist the new highest seq (debounced) for crash recovery.
  _persistRelaySeqDebounced(promptId, buf.highestSeq);

  // Keep the legacy _outboundPrompts record consistent so getOutboundPrompts()
  // and the renderer's /relay/outbound polling fallback still work.
  const p = _outboundPrompts.get(promptId);
  if (p) {
    p.output.push(chunk || '');
    if (p.status === 'queued' || p.status === 'sending') p.status = 'running';
  }
  const nodeLabel = msg.nodeLabel || p?.targetNode || 'remote';
  if (typeof _onRelayPromptEvent === 'function') {
    try { _onRelayPromptEvent('output:chunk', { promptId, seq: seq ?? null, chunk: chunk || '', nodeLabel }); }
    catch (cbErr) { log(`[relay] onRelayPromptEvent(output:chunk) failed: ${cbErr.message}`); }
  }
  _emitRelayPromptListeners('output:chunk', { promptId, seq: seq ?? null, chunk: chunk || '', nodeLabel });
}

function _pendingChunksInOrder(pending) {
  return (pending || [])
    .filter(message => message && message.type === 'output:chunk')
    .sort((a, b) => (typeof a.seq === 'number' ? a.seq : 0) - (typeof b.seq === 'number' ? b.seq : 0));
}

function _clearRelaySyncBookkeeping(promptId) {
  activeSyncs.delete(promptId);
  _syncSeqStarts.delete(promptId);
  pendingSyncBuffers.delete(promptId);
}

/**
 * Apply a prompt:complete now, even if a replay sync is still open.
 * Chunks already parked for this prompt are drained in seq order first.
 * A second final completion is ignored so a replayed terminal frame cannot
 * duplicate or reopen the result. A non-final exit may still be followed by
 * the final verdict frame.
 */
function _acceptPromptComplete(msg) {
  const promptId = msg?.promptId || null;
  // Moved origins are accepted durably by updateRelayMoveProgress. Never let
  // this transport cache seal a rejected frame or a predecessor's result.
  const movedOrigin = promptId ? findRelayMovedPrompt(promptId) : null;
  if (movedOrigin) {
    for (const chunk of _pendingChunksInOrder(pendingSyncBuffers.get(promptId))) _applyRelayOutputChunk(chunk);
    _clearRelaySyncBookkeeping(promptId);
    const accepted = relayMetadata(movedOrigin).relayMove;
    if (isAcceptedMovedResult(accepted) && !isMovedResultSuccessor(accepted, msg) && !isMovedResultEnrichment(accepted, msg)) return;
    _processPromptComplete(msg, { skipDbStatus: true });
    return;
  }
  const prior = promptId ? _relayTerminalCompletions.get(promptId) : null;
  if (prior?.final === true) {
    if (promptId && activeSyncs.has(promptId)) {
      for (const chunk of _pendingChunksInOrder(pendingSyncBuffers.get(promptId))) _applyRelayOutputChunk(chunk);
      _clearRelaySyncBookkeeping(promptId);
    }
    log(`[relay] duplicate prompt:complete for terminal prompt ${promptId} ignored`);
    return;
  }
  if (promptId && activeSyncs.has(promptId)) {
    for (const chunk of _pendingChunksInOrder(pendingSyncBuffers.get(promptId))) _applyRelayOutputChunk(chunk);
    _clearRelaySyncBookkeeping(promptId);
    log(`[relay] prompt:complete for ${promptId} settled during active sync`);
  }
  _processPromptComplete(msg);
  if (promptId) {
    _relayTerminalCompletions.set(promptId, { final: prior?.final === true || msg.final === true });
  }
}

/**
 * Process a relay prompt:complete on the originating node — update the outbound
 * record, emit the IPC echo, mark the relay_sessions row, and clear per-prompt
 * C.4 state. `opts.skipDbStatus` leaves the relay_sessions status untouched.
 */
function _processPromptComplete(msg, opts = {}) {
  const p = msg.promptId ? _outboundPrompts.get(msg.promptId) : null;
  const exitCode = (typeof msg.exitCode === 'number') ? msg.exitCode : null;
  const status = msg.status
    || (exitCode === null ? 'completed' : (exitCode === 0 ? 'completed' : 'failed'));
  if (p && !opts.skipDbStatus) {
    p.status = status === 'failed' ? 'failed' : 'completed';
    p.completedAt = Date.now();
  }
  const nodeLabel = msg.nodeLabel || p?.targetNode || 'remote';
  log(`[relay] Prompt ${msg.promptId} complete on remote node (${nodeLabel}), exit ${exitCode ?? 'n/a'}`);
  if (!opts.skipDbStatus && typeof _onRelayPromptEvent === 'function') {
    try {
      _onRelayPromptEvent('prompt:complete', {
        promptId: msg.promptId, exitCode, status, seq: msg.seq ?? null, nodeLabel,
      });
    } catch (cbErr) { log(`[relay] onRelayPromptEvent(prompt:complete) failed: ${cbErr.message}`); }
  }
  _emitRelayPromptListeners('prompt:complete', {
    promptId: msg.promptId, exitCode, status, seq: msg.seq ?? null, nodeLabel,
    final: msg.final === true,
    verdict: msg.verdict || null,
    commit: msg.commit || null,
    branch: msg.branch || null,
    relayBranch: msg.relayBranch || null,
    reason: msg.reason || null,
    resultIdentity: msg.resultIdentity,
    resultLineage: msg.resultLineage,
    resultEvidence: msg.resultEvidence,
  });
  if (msg.promptId) {
    if (!opts.skipDbStatus) {
      try { markRelaySessionComplete(msg.promptId, new Date().toISOString()); }
      catch (err) { log(`[relay] markRelaySessionComplete failed: ${err && err.message ? err.message : err}`); }
    }
    // Drop the transcript text, but keep highestSeq. A late replay of the same
    // chunks is transcript recovery and the duplicate guard must still see the
    // sequences already applied. Debounce state can reset; the session is terminal.
    const kept = _relayReceiveBuffers.get(msg.promptId);
    const highestSeq = kept && typeof kept.highestSeq === 'number'
      ? kept.highestSeq
      : RELAY_SEQ_UNINITIALIZED;
    _relayReceiveBuffers.set(msg.promptId, { chunks: [], highestSeq });
    _relaySeqDbLastWrite.delete(msg.promptId);
  }
}

/**
 * Send a prompt:sync:request to the executing node and mark the prompt as
 * actively syncing so live output chunks park until the sync resolves or a
 * terminal completion arrives. `targetNode` is the executing node. The sender
 * identity is the origin the executing node must address its reply to.
 */
function sendSyncRequest(promptId, targetNode, seqStart) {
  if (!promptId) return false;
  const start = Math.max(0, Number.isFinite(seqStart) ? seqStart : 0);
  const identity = _relaySenderIdentity();
  if (!identity.sourceNodeId && !identity.sourceNode) {
    log(`[relay] protocol error: prompt:sync:request for ${promptId} has no local sender identity (sourceNodeId or sourceNode); the executing node cannot address the reply`);
  }
  const ok = sendRelayMessage({
    type: 'prompt:sync:request',
    ...identity,
    promptId,
    target: targetNode || null,
    targetNode: targetNode || null,
    seq_start: start,
  });
  if (ok) {
    activeSyncs.add(promptId);
    _syncSeqStarts.set(promptId, start);
  } else {
    log(`[relay] sync request for ${promptId} not sent — socket not open; will retry on next reconnect`);
  }
  return ok;
}

function _parseBuildRelaySessionId(sessionId) {
  const raw = String(sessionId || '');
  if (!raw.startsWith('build:')) return null;
  const rest = raw.slice('build:'.length);
  const idx = rest.lastIndexOf(':');
  if (idx <= 0 || idx >= rest.length - 1) return null;
  return {
    targetNodeId: rest.slice(0, idx),
    buildId: rest.slice(idx + 1),
  };
}

function sendBuildSyncRequest(sessionId, targetNode, seqStart) {
  const parsed = _parseBuildRelaySessionId(sessionId);
  if (!parsed) return;
  const start = Math.max(0, Number.isFinite(seqStart) ? seqStart : 0);
  const targetNodeId = targetNode || parsed.targetNodeId;
  const ok = sendRelayMessage({
    type: 'build:sync:request',
    ..._relaySenderIdentity(),
    target: targetNodeId,
    targetNode: targetNodeId,
    targetNodeId,
    buildId: parsed.buildId,
    lastSeq: start - 1,
  });
  if (!ok) {
    log(`[relay] build sync request for ${parsed.targetNodeId}:${parsed.buildId} not sent — socket not open; will retry on next reconnect`);
  }
}

/**
 * After the relay socket connects + identifies, recover every relay prompt
 * still marked in-flight in SQLite and request a sync replay. Handles both
 * reconnect scenarios:
 *  - network blip: process survived, _relayReceiveBuffers still holds a
 *    higher (authoritative) highestSeq than the debounced DB value — use it.
 *  - app restart/crash: in-memory state is gone, recover from the DB value.
 */
function _recoverInFlightRelaySessions() {
  let rows = [];
  try { rows = getInFlightRelaySessions() || []; }
  catch (err) { log(`[relay] in-flight session query failed: ${err && err.message ? err.message : err}`); return; }
  for (const row of rows) {
    const promptId = row.prompt_id;
    if (!promptId) continue;
    const dbSeq = (typeof row.highest_received_seq === 'number') ? row.highest_received_seq : RELAY_SEQ_UNINITIALIZED;
    const buildSession = _parseBuildRelaySessionId(promptId);
    if (buildSession) {
      const seqStart = Math.max(0, dbSeq + 1);
      sendBuildSyncRequest(promptId, row.source_node_id || buildSession.targetNodeId, seqStart);
      log(`[relay] Recovered in-flight build session ${promptId}, requesting sync from seq ${seqStart}`);
      continue;
    }
    // When no in-memory buffer survived (app restart/crash), restore the
    // receive buffer's highestSeq from the persisted value. This is a state
    // RESTORE of an already-progressed prompt — not a fresh prompt init — so
    // the gap detector does not falsely flag pre-crash output as lost. For a
    // network blip the in-memory buffer is authoritative and already ahead of
    // the debounced DB value; leave it untouched.
    let memBuf = _relayReceiveBuffers.get(promptId);
    if (!memBuf) {
      memBuf = { chunks: [], highestSeq: dbSeq };
      _relayReceiveBuffers.set(promptId, memBuf);
    }
    const memSeq = (typeof memBuf.highestSeq === 'number') ? memBuf.highestSeq : RELAY_SEQ_UNINITIALIZED;
    const highestReceivedSeq = Math.max(memSeq, dbSeq);
    const seqStart = Math.max(0, highestReceivedSeq + 1);
    sendSyncRequest(promptId, row.source_node_id, seqStart);
    log(`[relay] Recovered in-flight session ${promptId}, requesting sync from seq ${seqStart}`);
  }
}

function _cleanupOldOutbound() {
  const now = Date.now();
  for (const { id, completedAt } of getOutboundPrompts()) {
    if (completedAt && now - completedAt > OUTBOUND_TTL_MS) {
      _outboundPrompts.delete(id);
    }
  }
}

function _projectRosterSignature(config) {
  return JSON.stringify(Object.entries(config.projects || {}).sort(([a], [b]) => a.localeCompare(b)).map(([slug, p]) => [
    slug, p.display_name ?? null, p.path ?? null, p.color ?? null, p.colorIndex ?? null,
    normalizeGitPublishPolicy(p), p?.settings?.worktree?.workspaceBranch ?? null,
  ]));
}

function _createProjectRosterAnnouncer({ ws, attempt, nodeName, nodeId, subdomain, nodeMetadata }) {
  // Per-socket state: replacing a connection starts with no announced signature.
  let lastSignature = null;
  let lastSlugs = new Set();
  let inFlight = false;
  const isOpen = () => _connectionLifecycle.isCurrent(attempt) && attempt.state === 'open' && ws.readyState === WebSocket.OPEN;

  async function announce(config = loadConfig(), signature = _projectRosterSignature(config)) {
    if (inFlight || !isOpen()) return false;
    inFlight = true;
    try {
      const projects = await _getProjectList(config);
      // Git workers can finish after this socket was replaced or stopped.
      if (!isOpen()) return false;
      ws.send(JSON.stringify({
        type: 'identify',
        nodeName,
        nodeId,
        bootId: RELAY_BOOT_ID,
        platform: process.platform,
        projects,
        subdomain: subdomain || null,
        ...nodeMetadata,
      }));
      const slugs = new Set(projects.map(p => p.slug));
      if (lastSignature === null) {
        log(`[relay] registering as node: ${nodeName} (${process.platform}) nodeId=${nodeId || 'none'} subdomain=${subdomain || 'none'}`);
      } else {
        const added = [...slugs].filter(slug => !lastSlugs.has(slug)).length;
        const removed = [...lastSlugs].filter(slug => !slugs.has(slug)).length;
        log(`[relay] project roster changed — re-announcing ${projects.length} projects (+${added} -${removed})`);
      }
      lastSignature = signature;
      lastSlugs = slugs;
      return true;
    } finally {
      inFlight = false;
    }
  }

  async function tick() {
    if (inFlight || lastSignature === null || !isOpen()) return;
    try {
      const config = loadConfig();
      const signature = _projectRosterSignature(config);
      if (signature !== lastSignature) await announce(config, signature);
    } catch (error) {
      log(`[relay] Project roster re-announcement failed: ${error?.message || error}`);
    }
  }
  return { announce, tick };
}

async function _getProjectList(config = loadConfig()) {
  try {
    return await Promise.all(Object.entries(config.projects || {}).map(async ([slug, p]) => ({
      slug,
      displayName: p.display_name || slug,
      remote: await _projectNormalizedOrigin(p),
      color: p.color ?? null,
      colorIndex: (typeof p.colorIndex === 'number' ? p.colorIndex : null),
      // Announce the EFFECTIVE publish policy, not the stored field. gitPublish lives in
      // per-node config.json and travels by no other route, so without this a node cannot
      // see that its peers will never auto-push. That blind spot is what let every project
      // sit on the commit-only default unnoticed while commits piled up locally. Announcing
      // it makes the per-node matrix renderable, and lets cross-node import inherit it.
      gitPublish: normalizeGitPublishPolicy(p),
      workspaceBranch: p?.settings?.worktree?.workspaceBranch || null,
    })));
  } catch {
    return [];
  }
}

async function _projectNormalizedOrigin(project, { fresh = false } = {}) {
  const path = String(project?.path || '').trim();
  if (!path) return null;
  try {
    // #7986: the 44-project reconnect scan held the server loop for over eight
    // seconds. Use the existing bounded Git workers and observation cache;
    // there is no separate relay cache, scheduler, or timeout policy.
    const { value } = await observeGitRead({
      cwd: path, args: ['remote', 'get-url', 'origin'],
      subsystem: 'relay', operationLabel: 'project-origin',
      evidenceClass: GIT_EVIDENCE_CLASSES.REPOSITORY_CONFIG,
      ...(fresh ? { maxAgeMs: 0 } : {}),
      encoding: 'utf8', timeout: 3_000,
    });
    return value?.status === 0 ? normalizeImportGitRemote(value.stdout) : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Cross-Node Project Import — git-info request/respond
// ---------------------------------------------------------------------------

/**
 * REQUESTER. Ask a remote node for git enrichment on a set of project slugs.
 * Sends `projects:gitinfo` over the relay with a single-use correlationId and
 * resolves with the peer's `[{ slug, gitRemote, gitBranch, dirty, exists }]`
 * array. The timeout scales with the requested slug count so a full-node sweep
 * has time to finish. Callers that need to distinguish transport failure from
 * a genuine empty result may request metadata with `returnMeta`.
 *
 * @param {string} targetNodeName — the remote node to query (name or id)
 * @param {string[]} slugs — project slugs to enrich
 * @param {{timeoutMs?:number, returnMeta?:boolean}} [options]
 * @returns {Promise<Array<{slug:string,gitRemote:string|null,gitBranch:string|null,dirty:boolean,exists:boolean}>|{results:Array, failed:boolean, reason?:string}>}
 */
export function requestProjectsGitInfo(targetNodeName, slugs, options = {}) {
  return new Promise((resolve) => {
    const returnMeta = options?.returnMeta === true;
    const finish = (results, failed = false, reason = null) => {
      resolve(returnMeta ? { results, failed, ...(reason ? { reason } : {}) } : results);
    };
    if (!_ws || _ws.readyState !== WebSocket.OPEN) {
      log('[relay] requestProjectsGitInfo — not connected; resolving empty');
      finish([], true, 'relay not connected');
      return;
    }
    const list = Array.isArray(slugs) ? slugs.filter(s => typeof s === 'string' && s) : [];
    if (list.length === 0) { finish([]); return; }

    const scaledTimeoutMs = Math.min(GITINFO_REQUEST_MAX_TIMEOUT_MS, GITINFO_REQUEST_BASE_TIMEOUT_MS + (list.length * GITINFO_REQUEST_PER_SLUG_TIMEOUT_MS));
    const requestedTimeoutMs = Number(options?.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
      ? Math.min(GITINFO_REQUEST_MAX_TIMEOUT_MS, requestedTimeoutMs)
      : scaledTimeoutMs;

    const correlationId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const timer = setTimeout(() => {
      _pendingGitInfoRequests.delete(correlationId);
      log(`[relay] projects:gitinfo request ${correlationId} timed out`);
      finish([], true, 'timed out waiting for node');
    }, timeoutMs);
    _pendingGitInfoRequests.set(correlationId, { resolve: finish, timer });

    const ok = sendRelayMessage({
      type: 'projects:gitinfo',
      target: targetNodeName,
      targetNode: targetNodeName,
      sourceNode: _nodeName || null,
      sourceNodeId: getSivantsNodeId() || null,
      slugs: list,
      correlationId,
      // #7838 — ask for ahead/behind against the upstream (after a `git fetch`)
      // and the uncommitted-change count. An older responder ignores the flag.
      ...(options?.includeAheadBehind === true ? { includeAheadBehind: true } : {}),
    });
    if (!ok) {
      clearTimeout(timer);
      _pendingGitInfoRequests.delete(correlationId);
      finish([], true, 'relay send failed');
    }
  });
}

/**
 * Resolve git enrichment for one locally-registered project slug. Never throws —
 * a missing path, non-git folder, or git failure just yields the default record
 * (exists=false / null fields). Uses execFile (no shell) so slug/path values can
 * never be interpreted as shell metacharacters.
 */
async function _gitInfoForSlug(slug, { includeAheadBehind = false, runGit = null } = {}) {
  const info = { slug, gitRemote: null, gitBranch: null, dirty: false, exists: false };
  let projPath = null;
  try {
    const config = loadConfig();
    projPath = config.projects?.[slug]?.path || null;
  } catch { /* ignore — treated as not-registered */ }
  if (!projPath || !existsSync(projPath)) return info;
  info.exists = true;

  const git = typeof runGit === 'function'
    ? (args, timeout) => runGit(args, { cwd: projPath, timeout })
    : async (args, timeout = 8000) => {
      try {
        const { stdout } = await execFileP('git', args, { cwd: projPath, timeout, windowsHide: true });
        return String(stdout || '').trim();
      } catch { return null; }
    };

  // One rev-parse answers both "is this a work tree?" and the branch; remote and
  // status then run side by side. --no-optional-locks keeps status from taking
  // the index lock, so it never waits on (or blocks) a busy repo.
  const head = await git(['rev-parse', '--is-inside-work-tree', '--abbrev-ref', 'HEAD']);
  let [isRepo, branch] = String(head || '').split(/\r?\n/).map(s => s.trim());
  // A repo with no commits yet fails the HEAD lookup; ask the plain question.
  if (head == null) { isRepo = await git(['rev-parse', '--is-inside-work-tree']); branch = null; }
  if (isRepo !== 'true') return info;
  info.gitBranch = branch || null;

  const [remote, status] = await Promise.all([
    git(['remote', 'get-url', 'origin']),
    git(['--no-optional-locks', 'status', '--porcelain']),
  ]);
  info.gitRemote = remote || null;
  info.dirty = typeof status === 'string' && status.length > 0;
  if (includeAheadBehind) Object.assign(info, await gitAheadBehindForMove(git, status));
  return info;
}

/**
 * #7838 — ahead/behind for the "Run in: <node>" warning. A `git fetch` refreshes
 * the remote-tracking ref; nothing here ever pulls, merges, rebases, or touches
 * the working tree. Every failure is reported, never thrown.
 */
export async function gitAheadBehindForMove(git, porcelainStatus = null) {
  const out = {
    aheadBehindChecked: true,
    changedFiles: typeof porcelainStatus === 'string' && porcelainStatus
      ? porcelainStatus.split(/\r?\n/).filter(Boolean).length
      : 0,
    upstream: null,
    ahead: null,
    behind: null,
    fetchOk: false,
    fetchError: null,
  };
  const fetched = await git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules'], 20000);
  out.fetchOk = fetched !== null;
  if (!out.fetchOk) out.fetchError = 'git fetch failed or timed out';
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (!upstream) return out;
  out.upstream = upstream;
  const counts = await git(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
  const match = String(counts || '').trim().match(/^(\d+)\s+(\d+)$/);
  if (match) {
    out.ahead = Number(match[1]);
    out.behind = Number(match[2]);
  }
  return out;
}

/**
 * RESPONDER. Handle an inbound `projects:gitinfo:incoming` by running git for
 * each requested slug and replying `projects:gitinfo:result` with the same
 * correlationId so the originating node can match it. Routes the reply back to
 * the requesting node (sourceNode).
 */
async function _handleProjectsGitInfoRequest(msg) {
  const slugs = Array.isArray(msg.slugs) ? msg.slugs : [];
  const correlationId = msg.correlationId || null;
  const replyTarget = msg.sourceNodeId || msg.sourceNode || msg.source || null;
  if (!replyTarget) {
    log(`[relay] projects:gitinfo:incoming missing sender identity; dropping request (correlationId=${correlationId})`);
    return;
  }
  log(`[relay] projects:gitinfo:incoming for ${slugs.length} slug(s) (correlationId=${correlationId})`);

  const validSlugs = slugs.filter(slug => typeof slug === 'string' && slug);
  // Each slug is two short git steps; 8 at a time keeps a ~50-project answer to
  // a few seconds without flooding the machine with git processes.
  const concurrency = 8;
  const results = new Array(validSlugs.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < validSlugs.length) {
      const index = nextIndex++;
      const slug = validSlugs[index];
      try {
        results[index] = await _gitInfoForSlug(slug, { includeAheadBehind: msg.includeAheadBehind === true });
      } catch (err) {
        results[index] = { slug, gitRemote: null, gitBranch: null, dirty: false, exists: false };
        log(`[relay] gitinfo for ${slug} failed: ${err && err.message ? err.message : err}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, validSlugs.length) }, worker));

  const delivered = sendRelayMessage({
    type: 'projects:gitinfo:result',
    target: replyTarget,
    targetNode: replyTarget,
    correlationId,
    results,
  });
  if (!delivered) {
    logDroppedRelayResponse('projects:gitinfo:result', replyTarget, correlationId);
  } else {
    log(`[relay] projects:gitinfo:result sent to ${replyTarget} for ${results.length} slug(s) (correlationId=${correlationId})`);
  }
}

function _scheduleReconnect(relayUrl, apiKey, nodeName, subdomain, { minDelayMs = 0, reason = null } = {}) {
  if (_destroyed) return false;
  const plan = _reconnectBackoff.plan({ minDelayMs });
  const totalDelay = plan.delayMs;
  const scheduled = _connectionLifecycle.scheduleRetry(
    () => _connect(relayUrl, apiKey, nodeName, subdomain),
    totalDelay,
  );
  if (!scheduled) {
    log('[relay] Reconnect request coalesced with the owned retry');
    return false;
  }
  _reconnectBackoff.record(plan.attempt);
  _reconnectAttempt = plan.attempt;
  _setRelayOwnership('unstable');
  log(`[relay] Reconnecting in ${Math.round(totalDelay / 1000)}s (attempt #${_reconnectAttempt}${reason ? `, ${reason}` : ''})`);
  journeyLog('relay', `reconnect attempt`, { attemptN: _reconnectAttempt, backoffMs: Math.round(totalDelay), ...(reason ? { reason } : {}) });
  _updateStatus({
    connected: false,
    nodes: [],
    lastError: _status.lastError,
    reconnecting: true,
    ...(reason ? { relayState: _status.relayState } : {}),
  });
  return true;
}

// AUTH_FAILED recovery: the same credential path startRelay runs, then a
// backed-off reconnect with whatever key that path produced.
async function _recoverFromAuthFailed({ relayUrl, apiKey, nodeName, subdomain }) {
  const generation = _authRecoveryGeneration;
  _updateStatus({ connected: false, nodes: [], lastError: 'Relay rejected credentials — re-checking sign-in', reconnecting: true, relayState: 'auth_revalidating' });
  let outcome;
  try {
    outcome = await revalidateRelayCredentials({
      readJwt: () => (isVaultInitialized() ? getSecret('sivants-jwt') : null),
      readApiKey: () => (isVaultInitialized() ? getSecret('sivants-api-key') : null),
      checkKey: (jwt, key) => checkRelayApiKey({ fetchImpl: fetch, apiBase: SIVANTS_API, jwt, apiKey: key }),
      regenerateKey: (jwt) => _regenerateApiKeyDetailed(jwt),
    }, { previousApiKey: apiKey });
  } catch (err) {
    outcome = { action: 'reconnect', apiKey, keyChanged: false, regenerated: false, verification: `error:${err?.message || err}` };
  }
  // startRelay/stopRelay ran while we awaited: that call owns the relay now.
  if (generation !== _authRecoveryGeneration || _destroyed) return;

  if (outcome.action === 'terminal') {
    log(`[relay] AUTH_FAILED and the Sivants sign-in is ${outcome.reason === 'jwt_missing' ? 'missing' : 'rejected'} — stopping relay until sign-in`);
    journeyLog('relay', 'auth failed terminal', { reason: outcome.reason });
    _reconnectBackoff.cancelStable();
    _setRelayOwnership('terminal_error', {
      ownershipError: { code: 'auth_failed', message: outcome.lastError },
    });
    _updateStatus({ connected: false, nodes: [], lastError: outcome.lastError, reconnecting: false, relayState: outcome.relayState });
    return;
  }

  const nextKey = outcome.apiKey || apiKey;
  log(`[relay] AUTH_FAILED re-validation: key=${outcome.verification}${outcome.regenerated ? ' (regenerated)' : ''}${outcome.keyChanged ? ' (vault key changed)' : ''}`);
  journeyLog('relay', 'auth failed revalidated', {
    verification: outcome.verification,
    regenerated: outcome.regenerated ? 'Y' : 'N',
    keyChanged: outcome.keyChanged ? 'Y' : 'N',
  });
  _updateStatus({ connected: false, nodes: [], lastError: 'Relay rejected credentials — retrying with re-checked key', reconnecting: true, relayState: 'auth_retry' });
  _scheduleReconnect(relayUrl, nextKey, nodeName, subdomain, {
    minDelayMs: AUTH_FAILED_MIN_RECONNECT_DELAY,
    reason: 'auth_failed',
  });
}

function _clearTimers() {
  if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
  _reconnectBackoff.cancelStable();
  _connectionLifecycle.cancelRetry();
}

function _updateStatus(newStatus) {
  _status = newStatus;
  if (_onStatusChange) {
    try { _onStatusChange(_status); } catch { /* ignore */ }
  }
  _notifyComputeConnection();
}

// #8622 — shared compute learns of each new relay connection (every queued job
// then asks for a fresh start grant) and of each loss of connection.
let _computeConnectedGeneration = null;
function _notifyComputeConnection() {
  const connected = _status?.connected === true;
  const generation = connected ? (_status.connectionGeneration ?? _connectionGeneration) : null;
  if (generation === _computeConnectedGeneration) return;
  const wasConnected = _computeConnectedGeneration !== null;
  _computeConnectedGeneration = generation;
  if (wasConnected) _deliverComputeMessage('relay:disconnected', {});
  if (connected) _deliverComputeMessage('relay:connected', { connectionGeneration: generation });
}

// ---------------------------------------------------------------------------
// Tunnel fetch helper
// ---------------------------------------------------------------------------

/**
 * Drop-in fetch wrapper that automatically adds X-Orbit-Secret when the
 * request URL targets this node's tunnel URL (config.tunnel.url).
 * Use this anywhere Orbit makes outbound requests to its own tunnel.
 */
export async function tunnelFetch(url, options = {}) {
  try {
    const config = loadConfig();
    const tunnelUrl = config.tunnel?.url;
    if (tunnelUrl && url.startsWith(tunnelUrl)) {
      const secret = getSecret('tunnel_secret');
      if (secret) {
        options = {
          ...options,
          headers: {
            ...(options.headers || {}),
            'X-Orbit-Secret': secret,
          },
        };
      }
    }
  } catch {
    // Non-fatal — proceed without header if config/vault unavailable
  }
  return fetch(url, options);
}
