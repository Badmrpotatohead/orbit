/**
 * MCP bearer validation shared by every Orbit-owned configuration writer.
 *
 * Opaque `tok_` credentials are validated by Orbit's hashed-token store. JWT
 * credentials are only accepted for a write when their local `exp` claim is
 * comfortably in the future. This keeps a config rewrite from preserving a
 * credential that is already dead or about to die.
 */
export const MCP_TOKEN_NEAR_EXPIRY_SKEW_MS = 5 * 60 * 1000;

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function decodeJwtPayload(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

function expiryStatus(expiresAt, { now = Date.now(), skewMs = MCP_TOKEN_NEAR_EXPIRY_SKEW_MS } = {}) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') {
    return { ok: true, reason: 'no-expiry', expiresAt: null };
  }
  const expiry = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
  if (!Number.isFinite(expiry)) return { ok: false, reason: 'invalid-expiry', expiresAt: null };
  if (expiry <= now) return { ok: false, reason: 'expired', expiresAt: expiry };
  if (expiry <= now + Math.max(0, Number(skewMs) || 0)) {
    return { ok: false, reason: 'near-expiry', expiresAt: expiry };
  }
  return { ok: true, reason: 'fresh', expiresAt: expiry };
}

export function inspectMcpTokenForWrite(token, options = {}) {
  const value = String(token || '').trim();
  if (!value) return { ok: false, reason: 'missing-credential', expiresAt: null };

  if (!JWT_SHAPE.test(value)) {
    return expiryStatus(options.expiresAt, options);
  }

  const payload = decodeJwtPayload(value);
  const expSeconds = Number(payload?.exp);
  if (!Number.isFinite(expSeconds) || expSeconds <= 0) {
    return { ok: false, reason: 'jwt-expiry-unavailable', expiresAt: null };
  }
  return expiryStatus(expSeconds * 1000, options);
}

export function assertMcpTokenFreshForWrite(token, options = {}) {
  const result = inspectMcpTokenForWrite(token, options);
  if (result.ok) return result;
  const error = new Error(`MCP credential is ${result.reason}; a fresh credential is required before writing configuration.`);
  error.code = 'ORBIT_MCP_CREDENTIAL_NOT_FRESH';
  error.mcpTokenValidation = result;
  throw error;
}

export function isMcpTokenEntryFreshForWrite(entry, options = {}) {
  if (!entry || typeof entry !== 'object') return false;
  return inspectMcpTokenForWrite(entry.token || '', {
    ...options,
    expiresAt: entry.expiresAt ?? options.expiresAt,
  }).ok;
}
