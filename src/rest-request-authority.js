import jwt from 'jsonwebtoken';

import { isSocketLoopback } from './utils/network.js';
import {
  resolveMcpRequestAuthorization,
  validateMcpV2HashedBearer,
} from './mcp-project-auth.js';

function bearerFromRequest(req) {
  const raw = req?.headers?.authorization || req?.headers?.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  return match?.[1] || null;
}

function normalizeUrl(value) {
  return String(value || '').replace(/\/+$/, '').toLowerCase();
}

function oauthJwtClaims(token, secret, expectedAud) {
  if (!secret || !expectedAud) return null;
  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'], clockTolerance: 30 });
    const rawAud = Array.isArray(payload?.aud) ? payload.aud[0] : payload?.aud;
    const aud = normalizeUrl(rawAud);
    const expected = normalizeUrl(expectedAud);
    const audAccepted = aud === expected || aud === `${expected}/mcp-v2`;
    if (payload?.iss !== 'https://api.sivants.com' || !audAccepted) return null;
    return { accountId: payload.sub, scope: payload.scope, authMethod: 'oauth_jwt' };
  } catch {
    return null;
  }
}

/**
 * Resolve the canonical MCP authority for a localhost Express request.
 *
 * Localhost is only a transport fact: a request without validated credential
 * evidence is deliberately returned as loopback-anonymous. The bearer and
 * OAuth-JWT branches mirror the MCP v2 token-store and JWT checks so the
 * findings relay never mints delegation from loopback alone.
 */
export async function resolveRestRequestAuthority(req, {
  config = {},
  loadConfig = null,
  readOauthSecret = () => null,
  getOnboardingUrls = () => ({ orbitUrl: null }),
  ownership = undefined,
  readOwnership = undefined,
} = {}) {
  const token = bearerFromRequest(req);
  const requestedProject = req?.params?.project || null;
  let tokenEntry = token ? null : (req?.orbitMcpTokenEntry || req?.tokenEntry || null);
  let jwtClaims = token ? null : (req?.authContext || null);
  let bearerValidated = Boolean(tokenEntry || jwtClaims);

  if (token) {
    let hashed = await validateMcpV2HashedBearer(config, token);
    if (!hashed.ok && typeof loadConfig === 'function') {
      try {
        const persisted = loadConfig();
        hashed = await validateMcpV2HashedBearer(persisted, token);
      } catch {
        // Preserve the original failed token-store result.
      }
    }
    if (hashed.ok) {
      tokenEntry = hashed.entry;
      bearerValidated = true;
    } else {
      jwtClaims = oauthJwtClaims(token, readOauthSecret(), getOnboardingUrls()?.orbitUrl);
      bearerValidated = Boolean(jwtClaims);
    }
  }

  return resolveMcpRequestAuthorization({
    tokenEntry,
    bearerPresented: Boolean(token || tokenEntry || jwtClaims),
    bearerValidated,
    jwtClaims,
    headers: req?.headers || {},
    isSocketLocal: isSocketLoopback(req),
    isTunneled: req?.headers?.['x-orbit-tunneled'] === '1',
    requestedProject,
    ...(ownership === undefined ? {} : { ownership }),
    ...(readOwnership === undefined ? {} : { readOwnership }),
  });
}
