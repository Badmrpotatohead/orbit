// Pinned producer: sivants-api@7f9b73b74a12aa8d765f33d319a3cbdfaead5788 src/lib/mcpDelegation.js
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ISSUER = 'https://api.sivants.com';
const SHARED_RESOURCE = `${ISSUER}/node-mcp-v2`;

// Nodes receive only the public JWK. Never share the OAuth HMAC secret with nodes.
function signingKey() {
  const pem = process.env.MCP_DELEGATION_PRIVATE_KEY;
  if (!pem) throw new Error('MCP_DELEGATION_NOT_CONFIGURED');
  const key = crypto.createPrivateKey(pem.replace(/\\n/g, '\n'));
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('MCP_DELEGATION_INVALID_KEY');
  }
  return key;
}

function publicJwk(key = signingKey()) {
  const jwk = crypto.createPublicKey(key).export({ format: 'jwk' });
  const kid = crypto.createHash('sha256').update(JSON.stringify(jwk)).digest('base64url');
  return { ...jwk, kid, alg: 'RS256', use: 'sig' };
}

function issueDelegation({ accountId, nodeId, sessionId, requestId, method, tool, params, expiresAt }) {
  const key = signingKey();
  // A delegation authorizes only this relay operation, for no longer than the
  // existing 30s call deadline, and never beyond the caller's access token.
  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(now + 30, Math.floor(expiresAt / 1000));
  if (exp <= now) throw new Error('MCP_TOKEN_EXPIRED');
  const operationHash = crypto.createHash('sha256')
    .update(JSON.stringify({ method, tool: tool ?? null, params })).digest('hex');
  return jwt.sign({
    iss: ISSUER, sub: accountId, aud: `urn:orbit:node:${nodeId}`,
    resource: SHARED_RESOURCE, node_id: nodeId, session_id: sessionId,
    jti: requestId, method, operation_hash: operationHash,
    scope: 'mcp:orbit', human_approved: false, iat: now, exp,
  }, key, { algorithm: 'RS256', keyid: publicJwk(key).kid });
}

module.exports = { ISSUER, SHARED_RESOURCE, publicJwk, issueDelegation };
