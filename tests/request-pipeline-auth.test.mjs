import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import bcrypt from 'bcryptjs';
import express from 'express';

import { createRequestPipeline } from '../src/middleware/request-pipeline.js';
import { getTokenPrefix } from '../src/auth-token-store.js';

function makeReq({ ip = '127.0.0.1', remoteAddress = ip, tunneled = false } = {}) {
  return {
    headers: tunneled ? { 'x-orbit-tunneled': '1' } : {},
    ip,
    socket: { remoteAddress },
    connection: { remoteAddress },
  };
}

function makePipeline(config) {
  const app = express();
  return createRequestPipeline({
    app,
    config,
    loadConfig: () => config,
    saveConfig: () => {},
    isLocalhost: req => {
      if (req.headers && req.headers['x-orbit-tunneled'] === '1') return false;
      const ip = req.ip || req.connection?.remoteAddress || '';
      return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost';
    },
    resolveSivantsJwt: () => null,
  });
}

async function requestApp(app, { headers = {}, path = '/protected', method = 'GET' } = {}) {
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    return await fetch(`http://127.0.0.1:${port}${path}`, { headers, method });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('CORS permits the Board acceptance header and every Board mutation method', async () => {
  const config = { tokens: [], browserAccess: { allowedOrigins: ['https://phone.example'] } };
  const app = express();
  createRequestPipeline({
    app,
    config,
    loadConfig: () => config,
    saveConfig: () => {},
    isLocalhost: () => true,
    resolveSivantsJwt: () => null,
  });

  const response = await requestApp(app, { path: '/boards/example/document', method: 'OPTIONS',
    headers: { Origin: 'https://phone.example' } });
  assert.equal(response.status, 204);
  assert.match(response.headers.get('access-control-allow-methods'), /\bPUT\b/);
  assert.match(response.headers.get('access-control-allow-headers'), /\bX-Orbit-Board-Acceptance\b/i);
});

test('validateIncomingToken leaves empty-token localhost fallback open', async () => {
  const { validateIncomingToken } = makePipeline({ tokens: [] });

  const result = await validateIncomingToken(null, {
    req: makeReq({ ip: '127.0.0.1', remoteAddress: '127.0.0.1' }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'open');
});

test('validateIncomingToken denies empty-token tunneled requests', async () => {
  const { validateIncomingToken } = makePipeline({ tokens: [] });

  const result = await validateIncomingToken(null, {
    req: makeReq({ ip: '127.0.0.1', remoteAddress: '127.0.0.1', tunneled: true }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing');
  assert.notEqual(result.mode, 'open');
});

test('validateIncomingToken denies empty-token remote requests after spoofed tunnel header is stripped', async () => {
  const { validateIncomingToken } = makePipeline({ tokens: [] });
  const req = makeReq({ ip: '203.0.113.10', remoteAddress: '203.0.113.10', tunneled: true });
  delete req.headers['x-orbit-tunneled'];

  const result = await validateIncomingToken(null, { req });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing');
  assert.notEqual(result.mode, 'open');
});

test('empty-token middleware keeps localhost open and denies tunneled protected routes', async () => {
  const config = { tokens: [] };
  const app = express();
  createRequestPipeline({
    app,
    config,
    loadConfig: () => config,
    saveConfig: () => {},
    isLocalhost: req => {
      if (req.headers && req.headers['x-orbit-tunneled'] === '1') return false;
      const ip = req.ip || req.connection?.remoteAddress || '';
      return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost';
    },
    resolveSivantsJwt: () => null,
  });
  app.get('/protected', (_req, res) => res.json({ ok: true }));

  const local = await requestApp(app);
  const tunneled = await requestApp(app, { headers: { 'X-Orbit-Tunneled': '1' } });

  assert.equal(local.status, 200);
  assert.equal(tunneled.status, 401);
});

test('validateIncomingToken still accepts valid bearer tokens and denies invalid ones', async () => {
  const token = 'orbit-test-token-4866';
  const config = {
    tokens: [{
      id: 'tok_4866',
      prefix: getTokenPrefix(token),
      hash: await bcrypt.hash(token, 4),
      scope: 'full',
    }],
  };
  const { validateIncomingToken } = makePipeline(config);
  const req = makeReq({ ip: '203.0.113.10', remoteAddress: '203.0.113.10' });

  const valid = await validateIncomingToken(token, { recordUsage: false, req });
  const invalid = await validateIncomingToken('wrong-token', { recordUsage: false, req });

  assert.equal(valid.ok, true);
  assert.equal(valid.entry.id, 'tok_4866');
  assert.equal(invalid.ok, false);
});

test('multi-token middleware validates orbit-token cookies', async () => {
  const token = 'orbit-cookie-token-5331';
  const config = {
    tokens: [{
      id: 'tok_5331',
      prefix: getTokenPrefix(token),
      hash: await bcrypt.hash(token, 4),
      scope: 'full',
    }],
  };
  const app = express();
  createRequestPipeline({
    app,
    config,
    loadConfig: () => config,
    saveConfig: () => {},
    isLocalhost: () => false,
    resolveSivantsJwt: () => null,
  });
  app.get('/protected', (_req, res) => res.json({ ok: true }));

  const valid = await requestApp(app, {
    headers: { Cookie: `orbit-token=${encodeURIComponent(token)}` },
  });
  const invalid = await requestApp(app, {
    headers: { Cookie: 'orbit-token=garbage' },
  });
  const bearer = await requestApp(app, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const query = await requestApp(app, { path: `/protected?token=${encodeURIComponent(token)}` });

  assert.equal(valid.status, 200);
  assert.equal(invalid.status, 401);
  assert.equal(bearer.status, 200);
  assert.equal(query.status, 200);
});
