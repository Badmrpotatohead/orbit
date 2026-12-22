import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

import { createHashedTokenEntry } from '../src/auth-token-store.js';
import { resolveRestRequestAuthority } from '../src/rest-request-authority.js';

function localRequest(headers = {}) {
  return {
    headers,
    params: { project: 'orbit' },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

test('REST authority resolves a full-scope bearer as operator', async () => {
  const issued = await createHashedTokenEntry({ label: 'test operator', scope: 'full' });
  const authority = await resolveRestRequestAuthority(
    localRequest({ authorization: `Bearer ${issued.token}` }),
    { config: { tokens: [issued.entry] } },
  );

  assert.equal(authority.authority, 'operator');
  assert.equal(authority.credentialKind, 'operator-token');
});

test('REST authority follows the MCP OAuth-JWT path and binds the account to this node', async () => {
  const token = jwt.sign({
    iss: 'https://api.sivants.com', aud: 'http://orbit.test', sub: 'acct-owner', scope: 'full',
  }, 'oauth-secret', { algorithm: 'HS256', expiresIn: 60 });
  const authority = await resolveRestRequestAuthority(
    localRequest({ authorization: `Bearer ${token}` }),
    {
      config: { tokens: [] },
      readOauthSecret: () => 'oauth-secret',
      getOnboardingUrls: () => ({ orbitUrl: 'http://orbit.test' }),
      ownership: { accountId: 'acct-owner', nodeId: 'node-a' },
    },
  );

  assert.equal(authority.authority, 'operator');
  assert.equal(authority.credentialKind, 'operator-jwt');
});

test('REST authority preserves the renderer’s already-validated operator identity', async () => {
  const authority = await resolveRestRequestAuthority({
    ...localRequest(),
    tokenEntry: { scope: 'full' },
  }, { config: { tokens: [] } });

  assert.equal(authority.authority, 'operator');
  assert.equal(authority.credentialKind, 'operator-token');
});

test('bare localhost REST requests remain loopback-anonymous', async () => {
  const authority = await resolveRestRequestAuthority(localRequest(), { config: { tokens: [] } });

  assert.equal(authority.authority, 'loopback-anonymous');
  assert.equal(authority.credentialKind, 'none');
});
