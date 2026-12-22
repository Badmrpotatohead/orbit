import { Readable } from 'node:stream';
import { decodePrivateBuildSource } from './private-build-source.js';
import { privateBuildFrames, BUILD_REQUEST_TIMEOUT_MS } from './private-build-transfer.js';
import {
  getRelayStatus,
  onRelayEvents,
  sendRelayMessage,
  _relaySenderIdentity,
} from '../relay-client.js';
import {
  insertRelaySession,
  updateRelaySessionSeq,
  markRelaySessionComplete,
} from '../queue.js';
import { LOCAL_TYPED_COMMAND_CAPABILITIES } from '../command-capabilities.js';
import { relayOwnershipUnavailableError } from '../relay-ownership.js';
import { ARTIFACT_FETCH_CODES, artifactTransferFailure } from './fetched-artifact-availability.js';
import { remoteNodeCapabilityVersions } from '../node-capabilities.js';

import { supportsDispatchReadiness, dispatchReadinessUnsupported } from '../dispatch-readiness-capability.js';

const BUILD_HISTORY_TIMEOUT_MS = 15_000;
const BUILD_CAPABILITY_TIMEOUT_MS = 15_000;
const BUILD_PREFLIGHT_TIMEOUT_MS = 15_000;
const RELAY_SEQ_UNINITIALIZED = -1;

const pendingBuildRequests = new Map();
const pendingHistoryRequests = new Map();
const pendingCapabilityRequests = new Map();
const pendingPreflightRequests = new Map();
const pendingCancellationRequests = new Map();
const pendingArtifactTransfers = new Map();
const subscriptions = new Map();
// A retry after a lost acknowledgement must not upload twice.  This is only
// used for the constrained Mobile Builds actions; generic release callers keep
// their existing request semantics.
const mobileActionRequests = new Map();

function buildKey(nodeId, buildId) {
  return `${String(nodeId || '').trim()}:${String(buildId || '').trim()}`;
}

function buildRelaySessionId(nodeId, buildId) {
  return `build:${String(nodeId || '').trim()}:${String(buildId || '').trim()}`;
}

function mobileActionKey(nodeId, project, action) {
  return [String(nodeId || '').trim(), String(project || '').trim(), String(action || '').trim()].join(':');
}

function requestId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function getAccountId() {
  return 'self';
}

function relayNodes() {
  const relay = getRelayStatus();
  return Array.isArray(relay.nodes) ? relay.nodes : [];
}

export function getRemoteBuildOwnershipError(relay = getRelayStatus()) {
  return relayOwnershipUnavailableError(relay);
}

function findNode(nodeId) {
  const wanted = String(nodeId || '').trim();
  if (!wanted || wanted === 'local') return null;
  return relayNodes().map((node) => {
    const id = String(node?.nodeId || node?.node_id || node?.id || '').trim();
    const label = String(node?.nodeLabel || node?.node_label || node?.label || id || 'Remote node').trim();
    return { ...node, nodeId: id, nodeLabel: label, online: node?.online !== false };
  }).find(node => node.nodeId === wanted) || null;
}

function resolveNode(nodeId) {
  const node = findNode(nodeId);
  return node?.online ? node : null;
}

export function redactRemoteBuildText(value, maxLength = 16_000) {
  return String(value || '')
    .replace(/(bearer|token|api[_-]?key|authorization|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://[redacted]@')
    .replace(/\b(?:gh[opsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted-token]')
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-token]')
    .slice(-Math.max(256, Number(maxLength) || 16_000));
}

const REMOTE_BUILD_FAILURE_MESSAGES = {
  missing_node: 'The selected build machine is no longer in the node roster. Refresh node state and choose an available machine.',
  node_offline: 'The selected build machine is offline.',
  relay_send_failed: 'Orbit could not send the build request through the relay. Check the relay connection and retry.',
  node_timeout: 'The build machine did not respond before the request timed out.',
  release_tag_required: 'The remote build request did not include a published release tag.',
  release_tag_fetch_failed: 'The build machine could not fetch the published release tag.',
  intent_claimed: 'Another build worker already owns this release intent.',
  remote_start_failed: 'The selected build machine could not start this build.',
  local_build_start_failed: 'This machine could not start the build.',
};

export function remoteBuildStartFailure(code, diagnostic = '') {
  const normalizedCode = REMOTE_BUILD_FAILURE_MESSAGES[code] ? code : 'remote_start_failed';
  const safeDiagnostic = redactRemoteBuildText(diagnostic);
  const actionableDiagnostic = ['release_tag_fetch_failed', 'intent_claimed', 'remote_start_failed'].includes(normalizedCode)
    ? safeDiagnostic
    : '';
  const error = new Error(actionableDiagnostic || REMOTE_BUILD_FAILURE_MESSAGES[normalizedCode]);
  error.code = normalizedCode;
  error.userMessage = error.message;
  error.diagnostic = safeDiagnostic;
  return error;
}

function normalizeRemoteBuildPlatform(node) {
  const reported = String(node?.platform || node?.os || '').trim().toLowerCase();
  if (reported === 'darwin' || reported === 'mac' || reported === 'macos') return 'darwin';
  return reported;
}

export function getRemoteBuildNodes() {
  return relayNodes().map((node) => {
    const id = String(node?.nodeId || node?.node_id || node?.id || '').trim();
    const platform = normalizeRemoteBuildPlatform(node);
    return { applicationVersion: node.applicationVersion, capabilityVersions: remoteNodeCapabilityVersions(node), nodeId: id, nodeLabel: String(node?.nodeLabel || node?.node_label || node?.label || id).trim(), platform, online: node?.online !== false };
  }).filter(node => node.nodeId);
}

function ensureSubscription(nodeId, buildId) {
  const key = buildKey(nodeId, buildId);
  let sub = subscriptions.get(key);
  if (!sub) {
    sub = {
      nodeId: String(nodeId || '').trim(),
      buildId: String(buildId || '').trim(),
      highestSeq: RELAY_SEQ_UNINITIALIZED,
      callbacks: new Set(),
      complete: null,
    };
    subscriptions.set(key, sub);
  }
  return sub;
}

function emitTo(sub, kind, payload) {
  for (const callbacks of sub.callbacks) {
    try {
      if (kind === 'chunk' && typeof callbacks.onChunk === 'function') callbacks.onChunk(payload);
      if (kind === 'complete' && typeof callbacks.onComplete === 'function') callbacks.onComplete(payload);
      if (kind === 'error' && typeof callbacks.onError === 'function') callbacks.onError(payload);
    } catch {}
  }
}

function sendBuildSync(nodeId, buildId, highestSeq) {
  const targetNodeId = String(nodeId || '').trim();
  const targetBuildId = String(buildId || '').trim();
  if (!targetNodeId || !targetBuildId) return false;
  return sendRelayMessage({
    type: 'build:sync:request',
    ..._relaySenderIdentity(),
    target: targetNodeId,
    targetNode: targetNodeId,
    targetNodeId,
    buildId: targetBuildId,
    lastSeq: Number.isFinite(highestSeq) ? highestSeq : RELAY_SEQ_UNINITIALIZED,
  });
}

function settleBuildRequest(msg) {
  const requestIdValue = msg.requestId || null;
  const pending = requestIdValue ? pendingBuildRequests.get(requestIdValue) : null;
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingBuildRequests.delete(requestIdValue);
  if (msg.type === 'build:accepted') {
    const buildId = String(msg.buildId || '').trim();
    if (!buildId) {
      pending.reject(new Error('Build failed to start.'));
      return;
    }
    insertRelaySession(buildRelaySessionId(pending.nodeId, buildId), getAccountId(), pending.nodeId, new Date().toISOString());
    ensureSubscription(pending.nodeId, buildId);
    pending.resolve({
      buildId,
      nodeId: pending.nodeId,
      reused: msg.reused === true,
      releaseTag: msg.releaseTag || null,
      intentId: msg.intentId || null,
      status: msg.status || null,
      statusMessage: msg.statusMessage || null,
    });
    return;
  }
  const typedCode = typeof msg.errorCode === 'string' ? msg.errorCode : null;
  const code = String(typedCode || (typeof msg.code === 'string' ? msg.code : '') || 'remote_start_failed').trim().toLowerCase();
  const error = remoteBuildStartFailure(code, msg.error || msg.message || 'Build failed to start.');
  const statusCode = msg.statusCode ?? (typeof msg.code === 'number' ? msg.code : null);
  if (Number.isFinite(Number(statusCode))) error.statusCode = Number(statusCode);
  pending.reject(error);
}

function handleBuildChunk(msg) {
  const nodeId = String(msg.targetNodeId || msg.sourceNode || msg.nodeId || '').trim();
  const buildId = String(msg.buildId || '').trim();
  if (!nodeId || !buildId) return;
  const sub = ensureSubscription(nodeId, buildId);
  const seq = Number(msg.seq);
  if (Number.isFinite(seq)) {
    if (seq <= sub.highestSeq) return;
    if (seq > sub.highestSeq + 1) {
      sendBuildSync(nodeId, buildId, sub.highestSeq);
      return;
    }
    sub.highestSeq = seq;
    updateRelaySessionSeq(buildRelaySessionId(nodeId, buildId), sub.highestSeq, new Date().toISOString());
  }
  emitTo(sub, 'chunk', {
    nodeId,
    buildId,
    seq: Number.isFinite(seq) ? seq : null,
    data: redactRemoteBuildText(msg.data || ''),
    replay: msg.replay === true,
  });
}

function handleBuildComplete(msg) {
  const nodeId = String(msg.targetNodeId || msg.sourceNode || msg.nodeId || '').trim();
  const buildId = String(msg.buildId || msg.id || '').trim();
  if (!nodeId || !buildId) return;
  const sub = ensureSubscription(nodeId, buildId);
  if (sub.complete) return;
  const complete = {
    ...msg,
    error: redactRemoteBuildText(msg.error || ''),
    verify_output: redactRemoteBuildText(msg.verify_output || ''),
    terminal_failure_reason: redactRemoteBuildText(msg.terminal_failure_reason || ''),
    source: 'remote',
    sourceNodeId: nodeId,
  };
  sub.complete = complete;
  markRelaySessionComplete(buildRelaySessionId(nodeId, buildId), new Date().toISOString());
  emitTo(sub, 'complete', complete);
}

function handleSyncMiss(msg) {
  const nodeId = String(msg.targetNodeId || msg.sourceNode || msg.nodeId || '').trim();
  const buildId = String(msg.buildId || '').trim();
  if (!nodeId || !buildId) return;
  const sub = ensureSubscription(nodeId, buildId);
  const reason = msg.reason || 'buffer_expired';
  if (msg.complete && typeof msg.complete === 'object') {
    handleBuildComplete({ targetNodeId: nodeId, buildId, ...msg.complete });
    return;
  }
  const firstSeq = Number(msg.firstSeq);
  if (reason === 'buffer_overflow' && Number.isFinite(firstSeq)) {
    sub.highestSeq = firstSeq - 1;
    updateRelaySessionSeq(buildRelaySessionId(nodeId, buildId), sub.highestSeq, new Date().toISOString());
    sendBuildSync(nodeId, buildId, sub.highestSeq);
    return;
  }
  const error = new Error(reason);
  error.retryable = true;
  emitTo(sub, 'error', error);
}

function handleSyncComplete(msg) {
  const nodeId = String(msg.targetNodeId || msg.sourceNode || msg.nodeId || '').trim();
  const buildId = String(msg.buildId || '').trim();
  if (!nodeId || !buildId) return;
  const chunks = Array.isArray(msg.chunks) ? msg.chunks : [];
  for (const chunk of chunks) {
    handleBuildChunk({
      type: 'build:chunk',
      targetNodeId: nodeId,
      buildId,
      seq: chunk.seq,
      data: chunk.data,
      replay: true,
    });
  }
  if (msg.complete && typeof msg.complete === 'object') {
    handleBuildComplete({ targetNodeId: nodeId, buildId, ...msg.complete });
  }
}

function handleHistoryResponse(msg) {
  const requestIdValue = msg.requestId || null;
  const pending = requestIdValue ? pendingHistoryRequests.get(requestIdValue) : null;
  if (!pending) {
    console.warn(`[relay] build:history:response for unknown request=${requestIdValue || 'none'}`);
    return;
  }
  const responseNodeId = String(msg.targetNodeId || msg.nodeId || msg.sourceNodeId || msg.sourceNode || '').trim();
  if (responseNodeId && responseNodeId !== pending.nodeId) {
    console.warn(`[relay] build:history:response from wrong node=${responseNodeId} expected=${pending.nodeId} request=${requestIdValue}`);
    return;
  }
  clearTimeout(pending.timer);
  pendingHistoryRequests.delete(requestIdValue);
  if (msg.error || msg.errorCode) {
    const error = new Error(msg.error || 'The build machine could not load build history.');
    if (msg.errorCode) error.code = String(msg.errorCode);
    pending.reject(error);
    return;
  }
  const builds = Array.isArray(msg.builds) ? msg.builds.map(row => ({
    ...row,
    source: 'remote',
    sourceNodeId: msg.targetNodeId || pending.nodeId,
    sourceNodeLabel: pending.node?.nodeLabel || pending.nodeId,
    remoteBuildKey: buildKey(msg.targetNodeId || pending.nodeId, row?.id || row?.buildId),
  })) : [];
  pending.resolve({
    node: {
      nodeId: pending.nodeId,
      nodeLabel: pending.node?.nodeLabel || pending.nodeId,
      platform: pending.node?.platform || null,
    },
    project: msg.project || pending.project,
    builds,
  });
}

function handleCapabilityResponse(msg) {
  const pending = msg.requestId ? pendingCapabilityRequests.get(msg.requestId) : null;
  if (!pending) return;
  const responseNodeId = String(msg.targetNodeId || msg.nodeId || '').trim();
  if (responseNodeId && responseNodeId !== pending.nodeId) return;
  clearTimeout(pending.timer);
  pendingCapabilityRequests.delete(msg.requestId);
  pending.resolve({
    ...msg,
    nodeId: pending.nodeId,
    nodeLabel: pending.node?.nodeLabel || pending.nodeId,
    online: true,
  });
}

function handlePreflightResponse(msg) {
  const pending = msg.requestId ? pendingPreflightRequests.get(msg.requestId) : null;
  if (!pending) return;
  const responseNodeId = String(msg.targetNodeId || msg.nodeId || '').trim();
  if (responseNodeId && responseNodeId !== pending.nodeId) return;
  clearTimeout(pending.timer);
  pendingPreflightRequests.delete(msg.requestId);
  pending.resolve({
    ...msg,
    nodeId: pending.nodeId,
    nodeLabel: pending.node?.nodeLabel || pending.nodeId,
    reachable: true,
  });
}

function handleBuildEvent(type, msg) {
  if (type === 'build:cancelled' || type === 'build:cancel:rejected') {
    const pending = msg.requestId ? pendingCancellationRequests.get(msg.requestId) : null;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingCancellationRequests.delete(msg.requestId);
    if (type === 'build:cancelled') pending.resolve(msg);
    else pending.reject(Object.assign(new Error(msg.error || 'Remote build cancellation failed.'), {
      statusCode: Number(msg.code) || 409,
      cancellationStatus: msg.status || null,
      cancellationCode: msg.resultCode || null,
    }));
    return;
  }
  if (type === 'build:accepted' || type === 'build:rejected') {
    settleBuildRequest({ ...msg, type });
    return;
  }
  if (type === 'build:chunk') {
    handleBuildChunk(msg);
    return;
  }
  if (type === 'build:complete') {
    handleBuildComplete(msg);
    return;
  }
  if (type === 'build:sync:miss') {
    handleSyncMiss(msg);
    return;
  }
  if (type === 'build:sync:complete') {
    handleSyncComplete(msg);
    return;
  }
  if (type === 'build:history:response') {
    handleHistoryResponse(msg);
    return;
  }
  if (type === 'build:capability:response') {
    handleCapabilityResponse(msg);
    return;
  }
  if (type === 'build:preflight:response') {
    handlePreflightResponse(msg);
    return;
  }
  if (type === 'build:artifact:chunk' || type === 'build:artifact:complete' || type === 'build:artifact:error') {
    handleArtifactTransferEvent(type, msg);
  }
}

onRelayEvents({ onBuildEvent: handleBuildEvent });

// ── Fetching a remote build's artifacts ─────────────────────────────────────
// The receiving side of src/modules/remote-artifact-source.js. A request names a
// build id, an index into that build's manifest, and the size/sha512 we expect;
// it never names a path, so the source node resolves the file from its own row.
// Delivery is in-order over the relay socket: a sequence gap is reported as a
// partial answer rather than silently healed, because the whole fetch is cheap
// to retry and a wrong byte must never reach the publish path.

const ARTIFACT_TRANSFER_IDLE_TIMEOUT_MS = 120_000;

function handleArtifactTransferEvent(type, msg) {
  const transfer = pendingArtifactTransfers.get(String(msg.requestId || '').trim());
  if (!transfer) return;
  const responseNodeId = String(msg.targetNodeId || msg.sourceNodeId || msg.sourceNode || '').trim();
  if (responseNodeId && responseNodeId !== transfer.nodeId) return;
  transfer.touch();
  if (type === 'build:artifact:error') {
    const code = ARTIFACT_FETCH_CODES[String(msg.errorCode || '').toUpperCase()] ? msg.errorCode : ARTIFACT_FETCH_CODES.TRANSFER_FAILED;
    transfer.fail(artifactTransferFailure(code, redactRemoteBuildText(msg.error || 'The build machine refused the artifact transfer.', 2_000)));
    return;
  }
  if (type === 'build:artifact:complete') {
    const expected = Number(msg.chunks);
    if (Number.isInteger(expected) && expected !== transfer.received) {
      transfer.fail(artifactTransferFailure(
        ARTIFACT_FETCH_CODES.PARTIAL_SOURCE_RESPONSE,
        `${transfer.nodeLabel} reported ${expected} chunk(s) for this artifact but ${transfer.received} arrived.`,
      ));
      return;
    }
    transfer.end();
    return;
  }
  const seq = Number(msg.seq);
  if (!Number.isInteger(seq)) return;
  if (seq < transfer.received) return; // a duplicate replay of a chunk already written
  if (seq > transfer.received) {
    transfer.fail(artifactTransferFailure(
      ARTIFACT_FETCH_CODES.PARTIAL_SOURCE_RESPONSE,
      `${transfer.nodeLabel} sent artifact chunk ${seq} while ${transfer.received} was expected, so the transfer is incomplete.`,
    ));
    return;
  }
  let buffer;
  try {
    buffer = Buffer.from(String(msg.data || ''), 'base64');
  } catch {
    transfer.fail(artifactTransferFailure(ARTIFACT_FETCH_CODES.TRANSFER_FAILED, 'An artifact chunk could not be decoded.'));
    return;
  }
  transfer.received += 1;
  transfer.push(buffer);
  sendRelayMessage({
    type: 'build:artifact:ack',
    ..._relaySenderIdentity(),
    target: transfer.nodeId,
    targetNode: transfer.nodeId,
    targetNodeId: transfer.nodeId,
    requestId: transfer.requestId,
    buildId: transfer.buildId,
    seq,
  });
}

/**
 * A transfer adapter for fetchAndVerifyArtifacts(). Nothing here decides whether
 * a build may be published; it only moves bytes the caller has already authorized.
 */
export function createRelayArtifactTransfer(nodeId, { nodeLabel = null } = {}) {
  const targetNodeId = String(nodeId || '').trim();
  return {
    sourceNodeId: targetNodeId,
    describeSource() {
      const node = findNode(targetNodeId);
      if (!node) {
        return { online: false, reason: `${targetNodeId || 'The build machine'} is not in the node roster, so its build files cannot be fetched.` };
      }
      if (node.online === false) {
        return { online: false, reason: `${node.nodeLabel || targetNodeId} is offline, so its build files cannot be fetched.` };
      }
      const ownershipError = getRemoteBuildOwnershipError();
      if (ownershipError) return { online: false, reason: ownershipError.message };
      return { online: true, reason: null, nodeLabel: node.nodeLabel || targetNodeId };
    },
    fetchArtifact({ buildId, project, index, entry } = {}) {
      const node = resolveNode(targetNodeId);
      if (!node) {
        throw artifactTransferFailure(ARTIFACT_FETCH_CODES.SOURCE_OFFLINE, `${nodeLabel || targetNodeId} is not connected right now.`);
      }
      const requestIdValue = requestId('build-artifact');
      const stream = new Readable({ read() {} });
      const transfer = {
        requestId: requestIdValue,
        nodeId: node.nodeId,
        nodeLabel: nodeLabel || node.nodeLabel || node.nodeId,
        buildId: String(buildId || '').trim(),
        received: 0,
        settled: false,
        timer: null,
        push: chunk => stream.push(chunk),
        end() {
          if (this.settled) return;
          this.settled = true;
          clearTimeout(this.timer);
          pendingArtifactTransfers.delete(requestIdValue);
          stream.push(null);
        },
        fail(error) {
          if (this.settled) return;
          this.settled = true;
          clearTimeout(this.timer);
          pendingArtifactTransfers.delete(requestIdValue);
          stream.destroy(error);
        },
        touch() {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            this.fail(artifactTransferFailure(
              ARTIFACT_FETCH_CODES.PARTIAL_SOURCE_RESPONSE,
              `${this.nodeLabel} stopped sending build files before the transfer finished.`,
            ));
          }, ARTIFACT_TRANSFER_IDLE_TIMEOUT_MS);
          this.timer.unref?.();
        },
      };
      pendingArtifactTransfers.set(requestIdValue, transfer);
      transfer.touch();

      const ok = sendRelayMessage({
        type: 'build:artifact:request',
        ..._relaySenderIdentity(),
        target: node.nodeId,
        targetNode: node.nodeId,
        targetNodeId: node.nodeId,
        intendedAuthority: node.nodeId,
        requestId: requestIdValue,
        buildId: transfer.buildId,
        project: String(project || '').trim(),
        index: Number(index),
        relativePath: entry?.relativePath || '',
        expectedSize: Number(entry?.size),
        expectedSha512: String(entry?.sha512 || ''),
        commandCapabilities: [...LOCAL_TYPED_COMMAND_CAPABILITIES],
      });
      if (!ok) {
        transfer.fail(artifactTransferFailure(ARTIFACT_FETCH_CODES.SOURCE_OFFLINE, `Orbit could not reach ${transfer.nodeLabel} to request the build files.`));
      }
      return stream;
    },
  };
}

export function requestRemoteBuild(nodeId, project, target, {
  platform = null,
  version = null,
  buildNumber = null,
  action = null,
  uploadIntent = null,
  tag = null,
  pendingRef = null,
  versionCommit = null,
  releaseGroupId = null,
  releaseIntent = null,
  idempotencyKey = null,
  privateSource = null,
} = {}) {
  const normalizedAction = action === 'ios-build' || action === 'ios-ship' ? action : null;
  const dedupeKey = normalizedAction ? mobileActionKey(nodeId, project, normalizedAction) : null;
  if (dedupeKey && mobileActionRequests.has(dedupeKey)) return mobileActionRequests.get(dedupeKey);
  const request = new Promise((resolve, reject) => {
    const exactTag = String(tag || '').trim();
    const exactPendingRef = String(pendingRef || '').trim();
    const grouped = /^[A-Za-z0-9._-]{6,200}$/.test(String(releaseGroupId || '').trim())
      && /^refs\/orbit\/release-pending\/[A-Za-z0-9._-]{6,200}$/.test(exactPendingRef)
      && /^[0-9a-f]{40}$/i.test(String(versionCommit || '').trim());
    if (privateSource) {
      decodePrivateBuildSource(privateSource);
      if (grouped || exactTag || version != null || uploadIntent && uploadIntent !== 'build_only'
          || releaseIntent?.tag !== `snapshot:${privateSource.digest}`) throw new Error('Invalid private build request.');
    }
    if ((!privateSource && !grouped && !/^v\d+\.\d+\.\d+$/.test(exactTag)) || !releaseIntent?.id) {
      reject(remoteBuildStartFailure('release_tag_required', 'Remote release builds require staged group provenance or a published vX.Y.Z tag, plus durable intent identity.'));
      return;
    }
    const ownershipError = getRemoteBuildOwnershipError();
    if (ownershipError) {
      reject(ownershipError);
      return;
    }
    const rosterNode = findNode(nodeId);
    if (!rosterNode) {
      reject(remoteBuildStartFailure('missing_node', `Requested node ${String(nodeId || '').trim() || '[empty]'} was not present in the relay roster.`));
      return;
    }
    if (rosterNode.online === false) {
      reject(remoteBuildStartFailure('node_offline', `Requested node ${rosterNode.nodeId} is marked offline by the relay.`));
      return;
    }
    const node = rosterNode;
    const requestIdValue = requestId('build');
    const requestIdentity = String(idempotencyKey || requestIdValue).trim();
    const timer = setTimeout(() => {
      pendingBuildRequests.delete(requestIdValue);
      reject(remoteBuildStartFailure('node_timeout', `No build acknowledgement from ${node.nodeId} within ${BUILD_REQUEST_TIMEOUT_MS}ms.`));
    }, BUILD_REQUEST_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingBuildRequests.set(requestIdValue, {
      resolve: (value) => resolve(value), reject, timer, nodeId: node.nodeId,
    });

    const frames = privateBuildFrames({
      type: 'build:send',
      ..._relaySenderIdentity(),
      target: node.nodeId,
      targetNode: node.nodeId,
      targetNodeId: node.nodeId,
      requestId: requestIdValue,
      idempotencyKey: requestIdentity,
      project,
      buildTarget: target,
      platform,
      version,
      buildNumber,
      action: normalizedAction,
      uploadIntent,
      privateSource,
      releaseTag: exactTag,
      releasePendingRef: grouped ? exactPendingRef : null,
      releaseVersionCommit: grouped ? String(versionCommit).trim().toLowerCase() : null,
      releaseGroupId: grouped ? String(releaseGroupId).trim() : null,
      releaseIntent: {
        id: releaseIntent.id,
        project: releaseIntent.project || project,
        tag: privateSource ? `snapshot:${privateSource.digest}` : exactTag,
        target: releaseIntent.target || target,
        platform: releaseIntent.platform || platform,
        assignedNodeId: releaseIntent.assigned_node_id || node.nodeId,
        sourceNodeId: releaseIntent.source_node_id || _relaySenderIdentity().sourceNodeId,
        groupId: releaseIntent.group_id || releaseIntent.groupId || (grouped ? String(releaseGroupId).trim() : null),
      },
      intendedAuthority: node.nodeId,
      commandCapabilities: [...LOCAL_TYPED_COMMAND_CAPABILITIES],
    });
    const ok = frames.every(frame => sendRelayMessage(frame));
    if (!ok) {
      clearTimeout(timer);
      pendingBuildRequests.delete(requestIdValue);
      reject(remoteBuildStartFailure('relay_send_failed', `sendRelayMessage returned false for build request to ${node.nodeId}.`));
    }
  });
  if (!dedupeKey) return request;
  const retained = request.then((value) => {
    // Keep the successful build id until its terminal stream event arrives.
    // The UI cannot start a second TestFlight upload while this key is active.
    return value;
  }).finally(() => {
    // A rejected or timed-out start can be retried. Successful builds are
    // released by the caller when it receives a terminal event.
  });
  mobileActionRequests.set(dedupeKey, retained);
  request.catch(() => { if (mobileActionRequests.get(dedupeKey) === retained) mobileActionRequests.delete(dedupeKey); });
  return retained;
}

export function requestRemoteBuildCancellation(nodeId, buildId, { idempotencyKey = null } = {}) {
  return new Promise((resolve, reject) => {
    const node = resolveNode(nodeId);
    if (!node || node.online === false) {
      reject(new Error('That build machine is not connected right now.'));
      return;
    }
    const requestIdValue = requestId('build-cancel');
    const timer = setTimeout(() => {
      pendingCancellationRequests.delete(requestIdValue);
      reject(new Error('The build machine did not confirm cancellation.'));
    }, BUILD_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    pendingCancellationRequests.set(requestIdValue, { resolve, reject, timer, nodeId: node.nodeId });
    const ok = sendRelayMessage({
      type: 'build:cancel',
      ..._relaySenderIdentity(),
      target: node.nodeId,
      targetNode: node.nodeId,
      targetNodeId: node.nodeId,
      intendedAuthority: node.nodeId,
      requestId: requestIdValue,
      idempotencyKey: String(idempotencyKey || requestIdValue),
      buildId: String(buildId || '').trim(),
      commandCapabilities: [...LOCAL_TYPED_COMMAND_CAPABILITIES],
    });
    if (!ok) {
      clearTimeout(timer);
      pendingCancellationRequests.delete(requestIdValue);
      reject(new Error('That build machine is not connected right now.'));
    }
  });
}

export function releaseMobileAction(nodeId, project, action) {
  const key = mobileActionKey(nodeId, project, action);
  mobileActionRequests.delete(key);
}

export function subscribeBuild(nodeId, buildId, { onChunk, onComplete, onError } = {}) {
  const sub = ensureSubscription(nodeId, buildId);
  const callbacks = { onChunk, onComplete, onError };
  sub.callbacks.add(callbacks);
  sendBuildSync(sub.nodeId, sub.buildId, sub.highestSeq);
  if (sub.complete && typeof onComplete === 'function') {
    try { onComplete(sub.complete); } catch {}
  }
  return {
    unsubscribe() {
      sub.callbacks.delete(callbacks);
      if (sub.callbacks.size === 0 && sub.complete) subscriptions.delete(buildKey(sub.nodeId, sub.buildId));
    },
  };
}

export function fetchRemoteHistory(nodeId, project) {
  return new Promise((resolve, reject) => {
    const node = resolveNode(nodeId);
    if (!node || node.online === false) {
      reject(new Error('That build machine is not connected right now.'));
      return;
    }
    const requestIdValue = requestId('build-history');
    const timer = setTimeout(() => {
      pendingHistoryRequests.delete(requestIdValue);
      reject(new Error('The build machine did not respond.'));
    }, BUILD_HISTORY_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingHistoryRequests.set(requestIdValue, { resolve, reject, timer, nodeId: node.nodeId, node, project });

    const ok = sendRelayMessage({
      type: 'build:history:request',
      ..._relaySenderIdentity(),
      target: node.nodeId,
      targetNode: node.nodeId,
      targetNodeId: node.nodeId,
      requestId: requestIdValue,
      project,
    });
    if (!ok) {
      clearTimeout(timer);
      pendingHistoryRequests.delete(requestIdValue);
      // A roster entry proves the peer was recently visible; it does not prove
      // this process still owns an open relay socket. Calling this node-offline
      // hid the actual relay-send race and made a healthy Mac look disconnected.
      reject(Object.assign(new Error('Orbit could not send the build-history request through the relay. Retry this status lookup.'), { code: 'relay_send_failed' }));
    }
  });
}

// Test-only seam for the request/response correlation path. The production
// relay invokes handleBuildEvent through onRelayEvents; tests use this seam to
// deliver a response without opening a WebSocket.
export function __handleRemoteBuildMessageForTests(type, msg = {}) {
  handleBuildEvent(type, msg);
}

export function fetchRemoteBuildCapability(nodeId, project) {
  return new Promise((resolve, reject) => {
    const node = resolveNode(nodeId);
    if (!node || node.online === false) {
      resolve({ nodeId: String(nodeId || '').trim(), online: false, projectAvailable: false, iosBuildAvailable: false, iosShipAvailable: false, reason: 'No Mac connected.' });
      return;
    }
    const requestIdValue = requestId('build-capability');
    const timer = setTimeout(() => {
      pendingCapabilityRequests.delete(requestIdValue);
      reject(new Error('The build machine did not respond.'));
    }, BUILD_CAPABILITY_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingCapabilityRequests.set(requestIdValue, { resolve, reject, timer, nodeId: node.nodeId, node });
    const ok = sendRelayMessage({ type: 'build:capability:request', ..._relaySenderIdentity(), target: node.nodeId, targetNode: node.nodeId, targetNodeId: node.nodeId, requestId: requestIdValue, project });
    if (!ok) {
      clearTimeout(timer);
      pendingCapabilityRequests.delete(requestIdValue);
      resolve({ nodeId: node.nodeId, online: false, projectAvailable: false, iosBuildAvailable: false, iosShipAvailable: false, reason: 'No Mac connected.' });
    }
  });
}

export function requestRemoteReleasePreflight(nodeId, project, {
  operation = null,
  target,
  intendedVersion,
  versionCommit,
  releaseTag,
  pendingRef = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const node = resolveNode(nodeId);
    if (!node || node.online === false) {
      reject(new Error('The build machine is offline or absent from the relay roster.'));
      return;
    }
    if (['readiness', 'release-tests'].includes(operation) && !supportsDispatchReadiness(node)) {
      reject(new Error(dispatchReadinessUnsupported(node)));
      return;
    }
    const requestIdValue = requestId('build-preflight');
    const timer = setTimeout(() => {
      pendingPreflightRequests.delete(requestIdValue);
      reject(new Error(`No ${operation || 'native version preflight'} response from ${node.nodeLabel || node.nodeId} before the request timed out.`));
    }, BUILD_PREFLIGHT_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingPreflightRequests.set(requestIdValue, { resolve, reject, timer, nodeId: node.nodeId, node });
    const ok = sendRelayMessage({
      type: 'build:preflight:request',
      ..._relaySenderIdentity(),
      target: node.nodeId,
      targetNode: node.nodeId,
      targetNodeId: node.nodeId,
      intendedAuthority: node.nodeId,
      requestId: requestIdValue,
      project,
      buildTarget: target,
      operation,
      intendedVersion,
      versionCommit,
      releaseTag,
      pendingRef,
    });
    if (!ok) {
      clearTimeout(timer);
      pendingPreflightRequests.delete(requestIdValue);
      reject(new Error(`Orbit could not send the native version preflight to ${node.nodeLabel || node.nodeId}.`));
    }
  });
}

export function __getRemoteBuildClientStateForTests() {
  return {
    pendingBuildRequests: pendingBuildRequests.size,
    pendingHistoryRequests: pendingHistoryRequests.size,
    pendingCapabilityRequests: pendingCapabilityRequests.size,
    pendingPreflightRequests: pendingPreflightRequests.size,
    pendingCancellationRequests: pendingCancellationRequests.size,
    pendingArtifactTransfers: pendingArtifactTransfers.size,
    mobileActionRequests: mobileActionRequests.size,
    subscriptions: subscriptions.size,
  };
}
