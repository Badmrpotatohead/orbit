import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createAuthMiddleware } from '../src/middleware/auth.js';

function hashCliToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

function makeReq({
  method = 'GET',
  path = '/api/onboarding/state',
  headers = {},
  ip = '203.0.113.10',
  remoteAddress = ip,
  tokenEntry = undefined,
} = {}) {
  return {
    method,
    path,
    headers: { ...headers },
    ip,
    connection: { remoteAddress },
    tokenEntry,
  };
}

function makeRes() {
  return {
    statusCode: null,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

function invoke(middleware, req) {
  const res = makeRes();
  let nextCalls = 0;
  middleware(req, res, () => {
    nextCalls += 1;
  });
  return { req, res, nextCalls };
}

test('requireLocalhostOrToken allows validated req.tokenEntry on a non-CLI route', () => {
  const { requireLocalhostOrToken } = createAuthMiddleware({
    config: { token: null, cliTokens: [] },
    loadConfig: () => null,
    saveConfig: () => {},
    log: () => {},
  });

  const { res, nextCalls } = invoke(requireLocalhostOrToken, makeReq({
    headers: {
      'x-orbit-tunneled': '1',
      authorization: 'Bearer not-the-legacy-token',
    },
    tokenEntry: { source: 'validated-multi-token' },
  }));

  assert.equal(nextCalls, 1);
  assert.equal(res.statusCode, null);
  assert.equal(res.payload, null);
});

test('requireLocalhostOrToken still rejects tunneled non-CLI requests without any token entry', () => {
  const { requireLocalhostOrToken } = createAuthMiddleware({
    config: { token: null, cliTokens: [] },
    loadConfig: () => null,
    saveConfig: () => {},
    log: () => {},
  });

  const { res, nextCalls } = invoke(requireLocalhostOrToken, makeReq({
    headers: {
      'x-orbit-tunneled': '1',
    },
  }));

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.payload, { error: 'Remote token access is not allowed for this endpoint.' });
});

test('requireLocalhostOrToken keeps CLI token access limited to allowed routes', () => {
  const cliToken = 'cli-token-123';
  const cliHash = hashCliToken(cliToken);
  const config = {
    token: null,
    cliTokens: [{ hash: cliHash, label: 'cli-token-1' }],
  };
  let savedConfig = null;

  const { requireLocalhostOrToken } = createAuthMiddleware({
    config,
    loadConfig: () => ({
      cliTokens: [{ hash: cliHash, label: 'cli-token-1' }],
    }),
    saveConfig: (nextConfig) => {
      savedConfig = nextConfig;
    },
    log: () => {},
  });

  const allowed = invoke(requireLocalhostOrToken, makeReq({
    path: '/queue/all',
    headers: {
      'x-orbit-tunneled': '1',
      authorization: `Bearer ${cliToken}`,
    },
  }));

  assert.equal(allowed.nextCalls, 1);
  assert.equal(allowed.res.statusCode, null);
  assert.equal(allowed.req.cliTokenEntry?.label, 'cli-token-1');
  assert.equal(savedConfig?.cliTokens?.[0]?.lastUsedIp, '203.0.113.10');
  assert.match(savedConfig?.cliTokens?.[0]?.lastUsedAt, /^\d{4}-\d{2}-\d{2}T/);

  const denied = invoke(requireLocalhostOrToken, makeReq({
    path: '/api/onboarding/state',
    headers: {
      'x-orbit-tunneled': '1',
      authorization: `Bearer ${cliToken}`,
    },
  }));

  assert.equal(denied.nextCalls, 0);
  assert.equal(denied.res.statusCode, 403);
  assert.deepEqual(denied.res.payload, { error: 'Remote token access is not allowed for this endpoint.' });
  assert.equal(denied.req.cliTokenEntry, undefined);
});
