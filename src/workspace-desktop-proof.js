import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

// Reuse the existing node delegation lifetime (mintFindingsRelayDelegation).
// This proof replaces treating loopback transport as operator authentication.
const DELEGATION_SECONDS = 60;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]),
  );
  return value;
}
export function workspaceDesktopRequestDigest(request) {
  const binding = request.binding ? {
    slug: request.binding.slug, projectId: request.binding.projectId,
    registrationId: request.binding.registrationId,
    registrationRevision: Number(request.binding.registrationRevision),
  } : null;
  const payload = {
    nodeId: String(request.nodeId || '').toLowerCase(),
    method: String(request.method || 'GET').toUpperCase(),
    path: String(request.path || ''),
    query: Object.fromEntries(Object.entries(request.query || {}).map(([key, value]) => [key, String(value)])),
    idempotencyKey: String(request.idempotencyKey || ''),
    body: request.body == null || (typeof request.body === 'object' && Object.keys(request.body).length === 0)
      ? null : request.body, binding,
  };
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}
export function createWorkspaceDesktopProof(request, {
  readOwnership, readSecret, scope = 'workspace-desktop', now = () => Math.floor(Date.now() / 1000),
} = {}) {
  const ownership = readOwnership();
  const secret = readSecret();
  if (!ownership?.nodeId || !ownership?.accountId || !secret) throw new Error('Desktop workspace authentication is unavailable. Sign in on this computer.');
  const iat = now();
  return jwt.sign({
    iss: 'orbit-desktop', sub: ownership.nodeId, aud: ownership.nodeId,
    act: ownership.accountId, scope,
    request: workspaceDesktopRequestDigest(request), jti: randomUUID(),
    iat, exp: iat + DELEGATION_SECONDS,
  }, secret, { algorithm: 'HS256' });
}
export function createWorkspaceDesktopProofVerifier({
  readOwnership, readSecret, now = () => Math.floor(Date.now() / 1000),
} = {}) {
  const consumed = new Map();
  return (token, request, scope = 'workspace-desktop') => {
    if (typeof token !== 'string' || !token) return false;
    const ownership = readOwnership();
    const secret = readSecret();
    if (!ownership?.nodeId || !ownership?.accountId || !secret) return false;
    const current = now();
    let claims;
    try {
      claims = jwt.verify(token, secret, {
        algorithms: ['HS256'], issuer: 'orbit-desktop', audience: ownership.nodeId,
        clockTimestamp: current,
      });
    } catch { return false; }
    for (const [id, expiry] of consumed) if (expiry <= current) consumed.delete(id);
    if (claims.sub !== ownership.nodeId || claims.act !== ownership.accountId
      || claims.scope !== scope
      || claims.request !== workspaceDesktopRequestDigest(request)
      || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
      || claims.iat > current || claims.exp > claims.iat + DELEGATION_SECONDS
      || typeof claims.jti !== 'string' || !claims.jti || consumed.has(claims.jti)) return false;
    consumed.set(claims.jti, claims.exp);
    return true;
  };
}
