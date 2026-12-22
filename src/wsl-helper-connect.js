// ============================================================
// Orbit — WSL helper connect bundle
// ============================================================
// A headless Linux helper node has no browser sign-in and no account JWT. It
// therefore cannot provision itself: `/network/provision`, `/network/secret`
// and `/api-keys` all require the account token that only the desktop holds.
//
// This module owns the ONE artifact that crosses that gap: a short-lived,
// single-use "connect bundle" the desktop mints FOR a specific helper node id
// after provisioning against the Sivants API on that node's behalf. The helper
// refuses any bundle that is not addressed to its own node id and account, or
// that has expired.
//
// The provisioning itself is NOT duplicated here. `electron/main.js` keeps the
// single implementation (`_provisionTunnel`, `_provisionFreshNodeKey`); this
// module only shapes, validates and redacts the resulting hand-off, and both
// the desktop and the helper import THIS file so the contract cannot drift.
//
// Secrets discipline: `redactHelperConnectBundle` is the only representation
// that may be logged, printed, or written to an evidence file. The raw bundle
// is passed on stdin and never touches a shared filesystem except the operator
// fallback file, which is 0600 and expires with the bundle.

export const CONNECT_BUNDLE_VERSION = 1;
export const CONNECT_BUNDLE_TTL_MS = 10 * 60 * 1000;
export const HELPER_NODE_ID_PATH = '/var/lib/orbit-node/.orbit/node_id';
// World-readable copy the installer publishes beside the helper's tools; the
// state directory above is 0700. An id is an identifier, not a secret.
export const HELPER_NODE_ID_PUBLIC_PATH = '/usr/lib/orbit-node/node_id';
export const HELPER_ADMIN_SCRIPT = '/opt/orbit-node/current/admin/orbit-node-admin.sh';

/** Fields that carry secret material and must never be logged or persisted. */
export const HELPER_CONNECT_SECRET_FIELDS = Object.freeze([
  'apiKey',
  'tunnelSecret',
  'oauthJwtSecret',
]);

export class HelperConnectError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HelperConnectError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new HelperConnectError(code, message);
}

function requiredString(value, field) {
  const text = String(value ?? '').trim();
  if (!text) fail('bundle_invalid', `${field} is required`);
  return text;
}

/**
 * Normalise a helper node id read from `/var/lib/orbit-node/.orbit/node_id`.
 * The file is written by `orbit-node-admin.sh install` as a bare UUID.
 */
export function parseHelperNodeId(value) {
  const text = String(value ?? '').replace(/\0/g, '').trim();
  if (!/^[0-9a-fA-F-]{8,64}$/.test(text)) {
    fail('helper_node_id_unreadable', 'The helper did not report a usable node id.');
  }
  return text.toLowerCase();
}

function normalizeTunnel(tunnel, nodeId, accountId) {
  if (!tunnel || typeof tunnel !== 'object') fail('bundle_invalid', 'tunnel record is required');
  const record = {
    mode: String(tunnel.mode || 'sivants'),
    subdomain: requiredString(tunnel.subdomain, 'tunnel.subdomain'),
    url: requiredString(tunnel.url, 'tunnel.url'),
    status: String(tunnel.status || 'provisioned'),
    nodeId,
    accountId,
  };
  return Object.freeze(record);
}

/**
 * Build the connect bundle. Every secret argument is required — a bundle that
 * is missing one would leave the helper half-provisioned and unable to say why.
 */
export function buildHelperConnectBundle({
  nodeId,
  accountId,
  nodeLabel,
  tunnel,
  apiKey,
  tunnelSecret,
  oauthJwtSecret,
  agentSessions = false,
  issuedAt = Date.now(),
  ttlMs = CONNECT_BUNDLE_TTL_MS,
} = {}) {
  const resolvedNodeId = parseHelperNodeId(nodeId);
  const resolvedAccountId = requiredString(accountId, 'accountId');
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) fail('bundle_invalid', 'ttlMs must be a positive number');
  const issued = Number(issuedAt);
  if (!Number.isFinite(issued) || issued <= 0) fail('bundle_invalid', 'issuedAt must be a timestamp');
  return Object.freeze({
    bundleVersion: CONNECT_BUNDLE_VERSION,
    action: 'connect',
    nodeId: resolvedNodeId,
    accountId: resolvedAccountId,
    nodeLabel: String(nodeLabel || '').trim() || `Ubuntu helper ${resolvedNodeId.slice(0, 8)}`,
    issuedAt: issued,
    expiresAt: issued + ttl,
    agentSessions: agentSessions === true,
    tunnel: normalizeTunnel(tunnel, resolvedNodeId, resolvedAccountId),
    apiKey: requiredString(apiKey, 'apiKey'),
    tunnelSecret: requiredString(tunnelSecret, 'tunnelSecret'),
    oauthJwtSecret: requiredString(oauthJwtSecret, 'oauthJwtSecret'),
  });
}

/**
 * Build the disconnect bundle. It carries no secrets — clearing relay state on
 * the helper needs only the identity assertion so the helper can refuse a
 * bundle aimed at some other node.
 */
export function buildHelperDisconnectBundle({
  nodeId,
  accountId,
  issuedAt = Date.now(),
  ttlMs = CONNECT_BUNDLE_TTL_MS,
} = {}) {
  const resolvedNodeId = parseHelperNodeId(nodeId);
  const resolvedAccountId = requiredString(accountId, 'accountId');
  const issued = Number(issuedAt);
  if (!Number.isFinite(issued) || issued <= 0) fail('bundle_invalid', 'issuedAt must be a timestamp');
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) fail('bundle_invalid', 'ttlMs must be a positive number');
  return Object.freeze({
    bundleVersion: CONNECT_BUNDLE_VERSION,
    action: 'disconnect',
    nodeId: resolvedNodeId,
    accountId: resolvedAccountId,
    issuedAt: issued,
    expiresAt: issued + ttl,
  });
}

/** Structural validation — shape only, no identity or expiry judgement. */
export function assertHelperConnectBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') fail('bundle_invalid', 'bundle must be an object');
  if (bundle.bundleVersion !== CONNECT_BUNDLE_VERSION) {
    fail('bundle_version_unsupported', `unsupported bundle version ${bundle.bundleVersion}`);
  }
  if (bundle.action !== 'connect' && bundle.action !== 'disconnect') {
    fail('bundle_invalid', 'bundle action must be connect or disconnect');
  }
  parseHelperNodeId(bundle.nodeId);
  requiredString(bundle.accountId, 'accountId');
  if (!Number.isFinite(Number(bundle.issuedAt)) || !Number.isFinite(Number(bundle.expiresAt))) {
    fail('bundle_invalid', 'bundle must carry issuedAt and expiresAt');
  }
  if (Number(bundle.expiresAt) <= Number(bundle.issuedAt)) {
    fail('bundle_invalid', 'bundle expiry must be after issue');
  }
  if (bundle.action === 'connect') {
    normalizeTunnel(bundle.tunnel, parseHelperNodeId(bundle.nodeId), String(bundle.accountId).trim());
    for (const field of HELPER_CONNECT_SECRET_FIELDS) requiredString(bundle[field], field);
  }
  return bundle;
}

export function isHelperConnectBundleExpired(bundle, now = Date.now()) {
  return Number(now) >= Number(bundle?.expiresAt ?? 0);
}

/**
 * The helper-side gate. Refuses a bundle minted for a different node id, a
 * different account, or one whose ten-minute window has closed.
 */
export function assertBundleMatchesNode(bundle, { nodeId, accountId = null, now = Date.now() } = {}) {
  assertHelperConnectBundle(bundle);
  const localNodeId = parseHelperNodeId(nodeId);
  if (parseHelperNodeId(bundle.nodeId) !== localNodeId) {
    fail('helper_node_mismatch', 'This connect bundle was issued for a different node.');
  }
  const expectedAccount = String(accountId ?? '').trim();
  if (expectedAccount && expectedAccount !== String(bundle.accountId).trim()) {
    fail('helper_account_mismatch', 'This connect bundle belongs to a different Sivants account.');
  }
  if (isHelperConnectBundleExpired(bundle, now)) {
    fail('bundle_expired', 'This connect bundle has expired. Run Connect helper again.');
  }
  return bundle;
}

/** The ONLY representation of a bundle that may be logged or written to disk. */
export function redactHelperConnectBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') return { bundle: 'invalid' };
  return Object.freeze({
    bundleVersion: bundle.bundleVersion ?? null,
    action: bundle.action ?? null,
    nodeId: bundle.nodeId ?? null,
    accountId: bundle.accountId ?? null,
    nodeLabel: bundle.nodeLabel ?? null,
    issuedAt: bundle.issuedAt ?? null,
    expiresAt: bundle.expiresAt ?? null,
    agentSessions: bundle.agentSessions === true,
    tunnelSubdomain: bundle.tunnel?.subdomain ?? null,
    secrets: bundle.action === 'connect' ? 'redacted' : 'none',
  });
}

/** The single command an operator runs when `sudo -n` is not available. */
export function buildHelperConnectCommand(bundleFilePath, { action = 'connect', adminScript = HELPER_ADMIN_SCRIPT } = {}) {
  const path = requiredString(bundleFilePath, 'bundleFilePath');
  if (action !== 'connect' && action !== 'disconnect') fail('bundle_invalid', 'unsupported admin action');
  return `sudo bash -c '${adminScript} ${action} - < ${path}'`;
}

/** Convert a Windows temp path to the /mnt/<drive> path WSL can read. */
export function windowsPathToWslPath(windowsPath) {
  const text = requiredString(windowsPath, 'windowsPath').replaceAll('\\', '/');
  const match = text.match(/^([A-Za-z]):\/(.*)$/);
  if (!match) fail('bundle_invalid', 'bundle path must be an absolute Windows path');
  return `/mnt/${match[1].toLowerCase()}/${match[2]}`;
}
