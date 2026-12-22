/**
 * Compute job tokens (prompt #8622).
 *
 * The relay signs the submit envelope, the start grant and every lease renewal
 * with RS256 from the same JWKS as gateway delegation tokens. The two token
 * kinds must not be interchangeable, so a compute token is accepted only with
 * purpose "compute-job" and an audience equal to this node's bare id, while a
 * gateway delegation token is accepted only with audience
 * "urn:orbit:node:<id>" and the gateway's resource and scope (relay-client.js
 * createGatewayDelegationVerifier). Neither shape satisfies the other.
 *
 * A start grant's lease is the token's own exp: the lease is signed, so it
 * cannot be stretched by an unsigned field in the frame.
 */
import { createPublicKey } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { getSivantsNodeId } from '../multi-node.js';

export const COMPUTE_TOKEN_PURPOSE = 'compute-job';
export const COMPUTE_TOKEN_ISSUER = 'https://api.sivants.com';
const JWKS_URL = 'https://api.sivants.com/.well-known/orbit-mcp-jwks.json';
/** A lease longer than this is refused outright (spec default is 5 min). */
export const MAX_LEASE_SECONDS = 15 * 60;

export class ComputeTokenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ComputeTokenError';
    this.code = 'invalid_compute_token';
  }
}

async function defaultFetchJwks() {
  const response = await fetch(JWKS_URL, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Compute signing keys unavailable.');
  return response.json();
}

/**
 * @returns {(token: string, expected: {jobId: string, definitionDigest: string}) => Promise<object>}
 *          resolves the verified claims; rejects with ComputeTokenError.
 */
export function createComputeTokenVerifier({
  fetchJwks = defaultFetchJwks,
  readNodeId = getSivantsNodeId,
  now = () => Date.now(),
} = {}) {
  let keys = [];
  return async (token, { jobId, definitionDigest } = {}) => {
    const reject = (why) => { throw new ComputeTokenError(`Compute job token refused: ${why}.`); };
    if (typeof token !== 'string' || !token) reject('no token');
    const decoded = jwt.decode(token, { complete: true });
    if (decoded?.header?.alg !== 'RS256' || typeof decoded.header.kid !== 'string') reject('not an RS256 token');
    let matches = keys.filter(key => key.kid === decoded.header.kid);
    if (matches.length !== 1) {
      keys = (await fetchJwks())?.keys || [];
      matches = keys.filter(key => key.kid === decoded.header.kid);
    }
    const key = matches[0];
    if (matches.length !== 1 || key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig' || key.d) reject('unknown signing key');
    const publicKey = createPublicKey({ key, format: 'jwk' });
    if (publicKey.asymmetricKeyDetails.modulusLength < 2048) reject('weak signing key');
    const nodeId = String(readNodeId() || '').trim();
    if (!nodeId) reject('this node has no id');
    let claims;
    try {
      claims = jwt.verify(token, publicKey, {
        algorithms: ['RS256'], issuer: COMPUTE_TOKEN_ISSUER, audience: nodeId, clockTimestamp: Math.floor(now() / 1000),
      });
    } catch (error) {
      reject(error?.message || 'signature');
    }
    const seconds = Math.floor(now() / 1000);
    if (claims.purpose !== COMPUTE_TOKEN_PURPOSE) reject('wrong purpose');
    if (claims.aud !== nodeId) reject('wrong audience');
    if (claims.jobId !== jobId || typeof jobId !== 'string' || !jobId) reject('wrong job');
    if (claims.definition_digest !== definitionDigest || !/^[0-9a-f]{64}$/.test(String(definitionDigest))) reject('wrong definition');
    if (!Object.hasOwn(claims, 'grantRevision') || !(claims.grantRevision === null || Number.isInteger(claims.grantRevision))) reject('no grant revision');
    if (!Number.isInteger(claims.exp) || !Number.isInteger(claims.iat) || claims.exp <= seconds || claims.iat > seconds + 30
      || claims.exp - claims.iat > MAX_LEASE_SECONDS) reject('bad lifetime');
    // Gateway-only claims never appear on a compute token.
    if (claims.resource !== undefined || claims.scope !== undefined || claims.operation_hash !== undefined) reject('gateway claims present');
    return claims;
  };
}
