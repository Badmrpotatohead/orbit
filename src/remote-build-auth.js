import { timingSafeEqual } from 'node:crypto';

const DEFAULT_SIVANTS_API = 'https://api.sivants.com';

function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function accountIdFromConfig(config) {
  const sivants = config?.sivants || {};
  return sivants.accountId || sivants.account_id || sivants.userId || null;
}

function accountIdFromResponse(data) {
  return data?.accountId || data?.account_id || data?.account?.id || data?.account?.accountId || null;
}

function responseNodes(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.nodes)) return data.nodes;
  return [];
}

function nodeIdentity(node) {
  return String(node?.nodeId || node?.node_id || node?.id || '').trim();
}

function nodeName(node) {
  return String(node?.nodeName || node?.node_name || node?.name || node?.label || '').trim().toLowerCase();
}

/**
 * Prove that a per-node Sivants API key belongs to the receiver's account.
 * GET /nodes is intentionally API-key authenticated and returns only that
 * key's account roster, so finding this receiver's stable node identity in the
 * response binds different per-node keys to the same account without copying a
 * secret between machines.
 */
export async function validateRelayAccountApiKey(token, {
  config = {},
  localNodeId = null,
  localNodeName = null,
  fetchImpl = globalThis.fetch,
  apiBase = process.env.SIVANTS_API || DEFAULT_SIVANTS_API,
} = {}) {
  if (!token || typeof fetchImpl !== 'function') return { ok: false, reason: 'invalid' };

  let response;
  try {
    response = await fetchImpl(`${String(apiBase).replace(/\/+$/, '')}/nodes`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    return { ok: false, reason: 'validation_unavailable', detail: error?.message || String(error) };
  }

  if (!response?.ok) {
    return {
      ok: false,
      reason: response?.status === 401 || response?.status === 403 ? 'invalid' : 'validation_unavailable',
      status: response?.status || null,
    };
  }

  let data;
  try {
    data = await response.json();
  } catch {
    return { ok: false, reason: 'validation_unavailable' };
  }

  const localAccountId = accountIdFromConfig(config);
  const remoteAccountId = accountIdFromResponse(data);
  if (localAccountId && remoteAccountId) {
    return constantTimeEqual(localAccountId, remoteAccountId)
      ? { ok: true, mode: 'account-api-key' }
      : { ok: false, reason: 'not_authorized' };
  }

  const nodes = responseNodes(data);
  const normalizedNodeId = String(localNodeId || '').trim();
  if (normalizedNodeId && nodes.some(node => constantTimeEqual(nodeIdentity(node), normalizedNodeId))) {
    return { ok: true, mode: 'account-api-key' };
  }

  const normalizedNodeName = String(localNodeName || '').trim().toLowerCase();
  if (!normalizedNodeId && normalizedNodeName && nodes.some(node => nodeName(node) === normalizedNodeName)) {
    return { ok: true, mode: 'account-api-key' };
  }

  return { ok: false, reason: 'not_authorized' };
}

function authError(res, status, error, message) {
  return res.status(status).json({ error, message, gate: 'build-relay' });
}

export function createRemoteBuildAuth({
  config,
  loadConfig,
  isLocalhost,
  validateIncomingToken,
  validateAccountApiKey,
  log = () => {},
}) {
  function currentConfig() {
    try {
      const disk = loadConfig?.();
      if (disk && typeof disk === 'object') return disk;
    } catch (error) {
      log(`[build-relay-auth] gate=build-relay config_reload=failed reason=${error?.message || error}`);
    }
    return config || {};
  }

  function reject(req, res, status, reason, error, message) {
    log(`[build-relay-auth] gate=build-relay outcome=reject reason=${reason} method=${req.method || 'unknown'} path=${req.path || req.url || 'unknown'}`);
    return authError(res, status, error, message);
  }

  async function requireRelayBearer(req, res, next) {
    if (isLocalhost(req)) return next();

    const auth = req.headers?.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    const presented = match ? match[1].trim() : '';
    if (!presented) {
      return reject(req, res, 401, 'missing_bearer', 'build_relay_missing_bearer', 'Missing bearer token for builds.');
    }

    const snapshot = currentConfig();
    const explicit = snapshot?.mobile?.relay_token || snapshot?.relay_token || null;
    if (explicit) {
      if (!constantTimeEqual(presented, explicit)) {
        return reject(req, res, 401, 'invalid_override', 'build_relay_invalid_bearer', 'Invalid bearer token for builds.');
      }
      req.tokenEntry = { id: 'build-relay-override', scope: 'full' };
      req.relayAuth = { mode: 'explicit-override' };
      log(`[build-relay-auth] gate=build-relay outcome=allow mode=explicit-override path=${req.path || req.url || 'unknown'}`);
      return next();
    }

    let tokenResult = { ok: false, reason: 'invalid' };
    try {
      tokenResult = await validateIncomingToken(presented, {
        req,
        recordUsage: true,
        configSnapshot: snapshot,
      });
    } catch (error) {
      log(`[build-relay-auth] gate=build-relay local_token_validation=failed reason=${error?.message || error}`);
    }

    if (tokenResult?.ok) {
      const scope = tokenResult.entry?.scope || 'full';
      if (scope !== 'full') {
        return reject(req, res, 403, `scope_${scope}`, 'build_relay_not_authorized', 'Bearer token is not authorized for builds.');
      }
      req.tokenEntry = tokenResult.entry || { id: 'build-relay-local-token', scope: 'full' };
      req.relayAuth = { mode: 'full-scope-token' };
      log(`[build-relay-auth] gate=build-relay outcome=allow mode=full-scope-token path=${req.path || req.url || 'unknown'}`);
      return next();
    }

    let accountResult = { ok: false, reason: 'invalid' };
    try {
      accountResult = await validateAccountApiKey(presented, { config: snapshot, req });
    } catch (error) {
      accountResult = { ok: false, reason: 'validation_unavailable' };
      log(`[build-relay-auth] gate=build-relay account_validation=failed reason=${error?.message || error}`);
    }

    if (!accountResult?.ok) {
      if (accountResult?.reason === 'not_authorized') {
        return reject(req, res, 403, 'account_mismatch', 'build_relay_not_authorized', 'Bearer token is not authorized for builds.');
      }
      return reject(req, res, 401, accountResult?.reason || 'invalid_bearer', 'build_relay_invalid_bearer', 'Invalid bearer token for builds.');
    }

    req.tokenEntry = { id: 'build-relay-account-key', scope: 'full' };
    req.relayAuth = { mode: accountResult.mode || 'account-api-key' };
    log(`[build-relay-auth] gate=build-relay outcome=allow mode=${req.relayAuth.mode} path=${req.path || req.url || 'unknown'}`);
    return next();
  }

  return { requireRelayBearer };
}
