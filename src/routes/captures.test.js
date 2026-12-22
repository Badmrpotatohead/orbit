// Run: node --test src/routes/captures.test.js
// Tests for POST /api/mobile/regenerate-token (#3948):
//   1. Core logic generates a fresh 32-byte token, persists it via setSecret,
//      and returns the desktop tunnel URL.
//   2. The route is guarded by requireLocalhost (auth/CSRF parity with
//      /api/mobile-setup-data) — unauthenticated/remote callers are rejected
//      before the handler runs.

import test from 'node:test';
import assert from 'node:assert/strict';

import { regenerateMobileUploadToken, mountCapturesRoutes } from './captures.js';

test('regenerateMobileUploadToken issues a 64-char hex token and persists it', async () => {
  const calls = [];
  const result = await regenerateMobileUploadToken({
    loadConfig: () => ({ tunnel: { url: 'https://abc123.orbit.sivants.com/' } }),
    setSecret: (...args) => { calls.push(args); return { ok: true }; },
    getLocalIP: () => '192.168.1.50',
  });

  // 32 bytes hex = 64 chars
  assert.match(result.token, /^[0-9a-f]{64}$/);
  // Tunnel present → desktopUrl is the trimmed tunnel base
  assert.equal(result.desktopUrl, 'https://abc123.orbit.sivants.com');
  // Stored under the canonical vault service name with the generated token
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'ORBIT_MOBILE_UPLOAD_TOKEN');
  assert.equal(calls[0][1], result.token);
});

test('regenerateMobileUploadToken returns empty desktopUrl when no tunnel', async () => {
  const result = await regenerateMobileUploadToken({
    loadConfig: () => ({ port: 4853 }),
    setSecret: () => ({ ok: true }),
    getLocalIP: () => '10.0.0.2',
  });
  assert.equal(result.desktopUrl, '');
  assert.match(result.token, /^[0-9a-f]{64}$/);
});

test('regenerate-token route is guarded by requireLocalhost and rejects remote callers', async () => {
  // Mock Express app that records (path, ...middleware) per HTTP verb.
  const routes = { get: [], post: [], patch: [], delete: [] };
  const app = {
    get:    (path, ...mw) => routes.get.push({ path, mw }),
    post:   (path, ...mw) => routes.post.push({ path, mw }),
    patch:  (path, ...mw) => routes.patch.push({ path, mw }),
    delete: (path, ...mw) => routes.delete.push({ path, mw }),
  };

  // Sentinel guard standing in for the real requireLocalhost. It simulates a
  // remote/unauthenticated request by rejecting with 403 and NOT calling next().
  let guardInvoked = false;
  const requireLocalhost = (req, res, _next) => {
    guardInvoked = true;
    res.statusCode = 403;
    res.body = { error: 'Remote token access is not allowed for this endpoint.' };
  };

  mountCapturesRoutes({ app, config: {}, requireLocalhost, broadcastDeployEvent: () => {} });

  const route = routes.post.find(r => r.path === '/api/mobile/regenerate-token');
  assert.ok(route, 'POST /api/mobile/regenerate-token must be registered');

  // The exact requireLocalhost reference must be wired in ahead of the handler.
  assert.ok(route.mw.includes(requireLocalhost), 'route must be guarded by requireLocalhost');
  assert.equal(route.mw[0], requireLocalhost, 'guard must run before the handler');

  // Drive the middleware chain for a remote request. The guard must short-circuit:
  // the final handler must never run, so no token is ever returned.
  let handlerRan = false;
  const res = {
    statusCode: 200,
    body: null,
    json(payload) { this.body = payload; handlerRan = true; },
    status(code) { this.statusCode = code; return this; },
  };
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  route.mw[0]({ headers: {} }, res, next);
  assert.equal(guardInvoked, true, 'guard should have been invoked');
  assert.equal(nextCalled, false, 'guard should not pass remote request through');
  assert.equal(handlerRan, false, 'handler must not run for rejected request');
  assert.equal(res.statusCode, 403, 'remote request must be rejected with 403');
});
