import { createHash } from 'node:crypto';
import { isStableNodeId } from './project-authority.js';
import { normalizeNodeSyncStatus } from './node-sync-status.js';

const VAULT_REFERENCE_RE = /^\[VAULT:([^\]]+)\]$/i;

export function isVaultReference(value) {
  return typeof value === 'string' && VAULT_REFERENCE_RE.test(value.trim());
}

function vaultReferenceService(value) {
  const match = typeof value === 'string' ? value.trim().match(VAULT_REFERENCE_RE) : null;
  return match ? match[1].trim() : null;
}

function safeValue(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim();
  return normalized && !isVaultReference(normalized) ? normalized : null;
}

function resolveValue(value, resolveVaultReference) {
  const reference = vaultReferenceService(value);
  if (!reference || typeof resolveVaultReference !== 'function') return null;
  try {
    return safeValue(resolveVaultReference(reference));
  } catch {
    return null;
  }
}

export function fingerprintNodeValue(value) {
  const input = String(value || 'unresolved-node').trim() || 'unresolved-node';
  return `node-${createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 12)}`;
}

function firstSafe(values) {
  for (const value of values) {
    const normalized = safeValue(value);
    if (normalized) return normalized;
  }
  return null;
}

function sanitizeRosterValue(value) {
  if (typeof value === 'string') return isVaultReference(value) ? fingerprintNodeValue(value) : value;
  if (Array.isArray(value)) return value.map(sanitizeRosterValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitizeRosterValue(entry)]));
  }
  return value;
}

function normalizeNodeEntry(node, { resolveVaultReference, fallbackHostname }) {
  const source = node && typeof node === 'object' ? node : {};
  const rawNodeId = source.node_id ?? source.nodeId ?? source.id;
  const rawNodeLabel = source.node_label ?? source.nodeLabel ?? source.label;
  const nodeId = safeValue(rawNodeId) || resolveValue(rawNodeId, resolveVaultReference);
  const nodeLabel = safeValue(rawNodeLabel) || resolveValue(rawNodeLabel, resolveVaultReference);
  const hostnameFallback = firstSafe([
    source.hostname,
    source.host,
    source.node_hostname,
    source.nodeName,
    source.name,
    fallbackHostname,
  ]);
  const environment = safeValue(source.environment || source.node_environment)
    || (source.node_kind === 'wsl-node' ? 'wsl2' : null);
  const wsl = environment === 'wsl2';
  const safeNodeId = wsl
    ? (isStableNodeId(nodeId) ? nodeId.toLowerCase() : null)
    : (nodeId || hostnameFallback || fingerprintNodeValue(rawNodeId || rawNodeLabel));
  const safeNodeLabel = nodeLabel || hostnameFallback || fingerprintNodeValue(rawNodeId || rawNodeLabel || safeNodeId);
  const capabilities = Array.isArray(source.capabilities)
    ? [...new Set(source.capabilities.filter((entry) => typeof entry === 'string' && entry.length <= 128))].slice(0, 128)
    : [];
  const rawSyncStatus = source.nodeSyncStatus ?? source.node_sync_status;
  const nodeSyncStatus = rawSyncStatus && typeof rawSyncStatus === 'object'
    ? normalizeNodeSyncStatus(rawSyncStatus)
    : null;
  const invalidWslIdentity = wsl && !safeNodeId;
  const normalized = {
    ...sanitizeRosterValue(source),
    node_id: safeNodeId,
    node_label: safeNodeLabel,
  };
  if (nodeSyncStatus) normalized.nodeSyncStatus = nodeSyncStatus;
  const hasPhase7Metadata = wsl || [
    'schemaVersion',
    'applicationVersion',
    'protocolMin',
    'protocolMax',
    'negotiatedProtocol',
    'environment',
    'capabilities',
    'connectionGeneration',
    'setupState',
    'credentialState',
    'compatibilityState',
    'updateState',
  ].some((key) => Object.hasOwn(source, key));
  if (!hasPhase7Metadata) return normalized;

  return {
    ...normalized,
    nodeId: safeNodeId,
    nodeLabel: safeNodeLabel,
    applicationVersion: safeValue(source.applicationVersion || source.application_version),
    protocolMin: Number.isInteger(Number(source.protocolMin)) ? Number(source.protocolMin) : null,
    protocolMax: Number.isInteger(Number(source.protocolMax)) ? Number(source.protocolMax) : null,
    negotiatedProtocol: Number.isInteger(Number(source.negotiatedProtocol)) ? Number(source.negotiatedProtocol) : null,
    platform: safeValue(source.platform),
    environment,
    distroMetadataId: safeValue(source.distroMetadataId),
    distribution: safeValue(source.distribution),
    distributionVersion: safeValue(source.distributionVersion),
    architecture: safeValue(source.architecture),
    systemd: source.systemd && typeof source.systemd === 'object'
      ? sanitizeRosterValue(source.systemd)
      : null,
    capabilities,
    connectionGeneration: Math.max(0, Number(source.connectionGeneration) || 0),
    nodeSyncStatus,
    setupState: safeValue(source.setupState) || 'unknown',
    credentialState: safeValue(source.credentialState) || 'unknown',
    compatibilityState: invalidWslIdentity
      ? 'invalid'
      : (safeValue(source.compatibilityState) || 'unknown'),
    updateState: safeValue(source.updateState) || 'unknown',
    operationResult: invalidWslIdentity ? {
      resultVersion: 1,
      status: 'failed',
      code: 'cloned_node_state',
      error: {
        code: 'cloned_node_state',
        message: 'The Linux environment does not have a valid stable identity.',
      },
      retryable: false,
      reconcileRequired: true,
    } : (source.operationResult || null),
  };
}

export function normalizeNodeRoster(nodes, { resolveVaultReference, fallbackHostname = null } = {}) {
  const source = Array.isArray(nodes) ? nodes : [];
  const normalized = source.map(node => normalizeNodeEntry(node, {
    resolveVaultReference,
    fallbackHostname,
  }));
  const counts = new Map();
  for (const node of normalized) {
    if (!node.node_id) continue;
    counts.set(node.node_id, (counts.get(node.node_id) || 0) + 1);
  }
  return normalized.map((node) => {
    if (!node.node_id || counts.get(node.node_id) < 2) return node;
    return {
      ...node,
      compatibilityState: 'cloned',
      operationResult: {
        resultVersion: 1,
        status: 'failed',
        code: 'cloned_node_state',
        error: {
          code: 'cloned_node_state',
          message: 'Two authenticated connections claim the same stable node identity.',
        },
        retryable: false,
        reconcileRequired: true,
      },
    };
  });
}

/**
 * Merge a new authoritative roster snapshot with the previous snapshot by
 * stable node identity. The incoming list remains authoritative for
 * membership, while unchanged fields survive partial metadata broadcasts and
 * refreshed nodeSyncStatus replaces the prior snapshot in place.
 */
export function mergeNodeRosterUpdate(previousNodes, nodes, options = {}) {
  const previous = normalizeNodeRoster(previousNodes, options);
  const incomingSource = Array.isArray(nodes) ? nodes : [];
  const incoming = normalizeNodeRoster(incomingSource, options);
  const previousById = new Map(previous
    .map((node) => [safeValue(node?.nodeId || node?.node_id)?.toLowerCase(), node])
    .filter(([nodeId]) => nodeId));
  const merged = incoming.map((node, index) => {
    const nodeId = safeValue(node?.nodeId || node?.node_id)?.toLowerCase();
    const existing = nodeId ? previousById.get(nodeId) : null;
    // Merge the raw incoming entry so normalization-generated fallbacks do not
    // overwrite a known label or other durable metadata on a partial update.
    return existing ? { ...existing, ...incomingSource[index] } : incomingSource[index];
  });
  return normalizeNodeRoster(merged, options);
}

const REACHABLE_CONNECTION_STATES = new Set(['connected', 'online', 'ready', 'active']);

/**
 * Return whether a normalized roster entry is currently usable as an authority.
 * Unknown is deliberately not treated as reachable: callers must fail open to a
 * provisional project lease instead of waiting on stale roster data.
 */
export function isRosterNodeReachable(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.compatibilityState === 'invalid' || node.compatibilityState === 'cloned') return false;
  if (node.online === true || node.connected === true) return true;
  if (node.online === false || node.connected === false) return false;
  const state = safeValue(
    node.connectionState
    || node.connection_state
    || node.relayState
    || node.relay_state
    || node.status,
  );
  return REACHABLE_CONNECTION_STATES.has(String(state || '').toLowerCase());
}

/**
 * Resolve authority reachability from fleet membership. The local node uses the
 * same result shape as a remote node, but is intrinsically reachable in its own
 * process and does not need a synthetic roster entry.
 */
export function resolveProjectAuthorityReachability(nodes, {
  authorityNodeId,
  localNodeId = null,
} = {}) {
  const authorityId = safeValue(authorityNodeId)?.toLowerCase() || null;
  const localId = safeValue(localNodeId)?.toLowerCase() || null;
  if (!authorityId) return { reachable: false, reason: 'authority_unknown', node: null };
  if (localId && authorityId === localId) {
    return { reachable: true, reason: 'local_authority', node: null };
  }
  const normalized = normalizeNodeRoster(nodes);
  const node = normalized.find((entry) => {
    const candidate = safeValue(entry?.nodeId || entry?.node_id)?.toLowerCase();
    return candidate === authorityId;
  }) || null;
  if (!node) return { reachable: false, reason: 'authority_absent', node: null };
  return {
    reachable: isRosterNodeReachable(node),
    reason: isRosterNodeReachable(node) ? 'roster_connected' : 'authority_unreachable',
    node,
  };
}
