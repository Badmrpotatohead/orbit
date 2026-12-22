/**
 * sivants-api compute grant endpoints (prompt #8623, client half of
 * sivants-api #300). Every call is authenticated as this Orbit's signed-in
 * account (the vault's sivants-jwt), never with an MCP token or node key.
 *
 * mintConfirmation is the one call that turns an owner's "yes" into the
 * trusted confirmation token the server requires for an invite, an expansion
 * or standing approval. It is not exported to tools: only grant-actions.js
 * calls it, and only after the native Orbit dialog returned "yes".
 */
import { getSecret, isVaultInitialized } from '../vault.js';

export const SIVANTS_API_BASE = () => (process.env.SIVANTS_API_BASE_URL || 'https://api.sivants.com').replace(/\/+$/, '');
export const NATIVE_CONFIRMATION_SURFACE = 'orbit-native-dialog';
const TIMEOUT_MS = 20_000;
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVITE_TOKEN_RX = /^[A-Za-z0-9_-]{43}$/;

export class ComputeGrantsError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'ComputeGrantsError';
    this.code = code;
    this.status = status;
  }
}

function defaultAccountToken() {
  try {
    if (!isVaultInitialized()) return null;
    return getSecret('sivants-jwt') || null;
  } catch {
    return null;
  }
}

export function validGrantId(id) {
  return UUID_RX.test(String(id || ''));
}

export function validInviteToken(token) {
  return INVITE_TOKEN_RX.test(String(token || ''));
}

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => string|null} [options.accountToken]
 * @param {() => string} [options.baseUrl]
 */
export function createComputeGrantsClient({ fetchImpl = globalThis.fetch, accountToken = defaultAccountToken, baseUrl = SIVANTS_API_BASE } = {}) {
  async function call(method, path, { body, headers = {} } = {}) {
    const token = accountToken();
    if (!token) throw new ComputeGrantsError('not_signed_in', 'Sign in to your Sivants account in Orbit first.', 401);
    let response;
    try {
      response = await fetchImpl(`${baseUrl()}/compute${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new ComputeGrantsError('sivants_unreachable', `Could not reach Sivants: ${error?.message || error}`);
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new ComputeGrantsError(String(data?.error || `http_${response.status}`), String(data?.message || `Sivants answered ${response.status}.`), response.status);
    }
    return data || {};
  }

  const grantPath = (grantId) => {
    if (!validGrantId(grantId)) throw new ComputeGrantsError('grant_not_found', 'No such shared computer.', 404);
    return `/grants/${encodeURIComponent(grantId)}`;
  };
  const invitePath = (token, verb) => {
    if (!validInviteToken(token)) throw new ComputeGrantsError('invite_not_found', 'That invite code is not valid.', 404);
    return `/grants/invites/${encodeURIComponent(token)}/${verb}`;
  };

  return {
    listGrants: (role) => call('GET', `/grants?role=${role === 'owner' ? 'owner' : 'grantee'}`),
    listJobs: (grantId = null) => call('GET', `/jobs${grantId ? `?grant_id=${encodeURIComponent(grantId)}` : ''}`),
    acceptInvite: (token) => call('POST', invitePath(token, 'accept'), { body: {} }),
    declineInvite: (token) => call('POST', invitePath(token, 'decline'), { body: {} }),
    /** Narrowing only; an expansion needs confirmationToken from mintConfirmation. */
    patchGrant: (grantId, terms, confirmationToken = undefined) => call('PATCH', grantPath(grantId), {
      body: { terms, ...(confirmationToken ? { confirmationToken } : {}) },
    }),
    revokeGrant: (grantId) => call('DELETE', grantPath(grantId)),
    createInvite: ({ nodeId, email, terms, confirmationToken }) => call('POST', '/grants/invites', {
      body: { nodeId, email, terms, confirmationToken },
    }),
    mintConfirmation: (request) => call('POST', '/grants/confirmations', {
      body: request,
      headers: { 'X-Orbit-Confirmation-Surface': NATIVE_CONFIRMATION_SURFACE },
    }),
  };
}
