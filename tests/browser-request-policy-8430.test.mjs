import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import express from 'express';
import bcrypt from 'bcryptjs';
import { createAuthMiddleware } from '../src/middleware/auth.js';
import { mountBrowserRequestPolicy } from '../src/middleware/browser-request-policy.js';
import { createRequestPipeline } from '../src/middleware/request-pipeline.js';
import { getTokenPrefix } from '../src/auth-token-store.js';
import { attachTerminalWebSocketServer } from '../src/server.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const foreign = 'https://attacker.example';
const tunnel = 'https://fixture.orbit.sivants.com';

// Exercise the production vault guard and POST registration without starting
// createApp, its background workers, the production queue, or the actual vault.
function mountVaultFixture(app, auth, writes) {
  const guardStart = serverSource.indexOf('  const requireVaultLocalOrigin =');
  const guardEnd = serverSource.indexOf('\n  // #3313 (DELTA-MED-001)', guardStart);
  const requireVaultLocalOrigin = new Function('isLocalhost', 'log',
    `${serverSource.slice(guardStart, guardEnd)}; return requireVaultLocalOrigin;`)(auth.isLocalhost, () => {});
  const requireLocalhostOrTokenOrSivantsJwt = (req, res, next) => {
    if (auth.isLocalhost(req) || req.tokenEntry || req.sivantsJwt) return next();
    return auth.requireLocalhostOrToken(req, res, next);
  };
  const start = serverSource.indexOf("  app.post('/vault/:service',");
  const end = serverSource.indexOf("  app.patch('/vault/:service',", start);
  assert.ok(guardStart > 0 && guardEnd > guardStart && start > 0 && end > start);
  const bindings = {
    app, requireVaultLocalOrigin, requireLocalhostOrTokenOrSivantsJwt,
    vaultWriteLimiter(req, res, next) { next(); },
    ensureVaultRouteReady: async () => true,
    validateVaultProjectId: async () => ({ ok: true, projectId: null }),
    setVaultSecretOffThread: async (service, key) => { writes.push({ service, key }); return { readiness: { ok: true } }; },
    clearVaultRuntimeCache() {}, log() {}, broadcastDeployEvent() {},
    getServiceConfig: () => null, syncSavedVaultEntry: async () => null,
  };
  new Function(...Object.keys(bindings), serverSource.slice(start, end))(...Object.values(bindings));
  app.get('/vault', requireVaultLocalOrigin, requireLocalhostOrTokenOrSivantsJwt, (_req, res) => res.json({ fixture: true }));
  app.get('/api/provider-key-aliases', requireLocalhostOrTokenOrSivantsJwt, (_req, res) => res.json({ fixture: true }));
}

async function fixture(t, initialConfig = { tokens: [], token: 'legacy-configured', tunnel: { url: tunnel } }) {
  const app = express();
  let config = initialConfig;
  const loadConfig = () => { if (config instanceof Error) throw config; return config; };
  const writes = [];
  const auth = createAuthMiddleware({ config, loadConfig, saveConfig() {}, log() {} });
  // Mirror createApp: protection must also cover routes before the token pipeline.
  mountBrowserRequestPolicy({ app, config, loadConfig });
  app.post('/early-controller', express.json(), (_req, res) => { writes.push('early'); res.json({ ok: true }); });
  createRequestPipeline({ app, config, loadConfig, saveConfig() {}, isLocalhost: auth.isLocalhost, resolveSivantsJwt: () => null });
  mountVaultFixture(app, auth, writes);
  app.get('/', (_req, res) => res.send('dashboard'));
  app.get('/mobile/', (_req, res) => res.send('mobile'));
  app.post('/api/reference-curation/propose', auth.requireLocalhost, (req, res) => res.json(req.body));
  app.post('/mcp-v2', (req, res) => res.json({ reachedMcpAuth: true, method: req.body.method }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const port = server.address().port;
  // node:http allows exact wire Host/Origin values, including empty/malformed
  // authorities that fetch would normalize. Every response body is consumed.
  const send = ({ path = '/vault', method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers,
      setHost: !Object.hasOwn(headers, 'Host') }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { send, writes, port, setConfig(value) { config = value; } };
}

test('foreign Origin refuses vault, aliases, preflight and actual JSON write before handlers', async t => {
  const { send, writes } = await fixture(t);
  for (const path of ['/vault', '/api/provider-key-aliases']) {
    const res = await send({ path, headers: { Origin: foreign } });
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  const preflight = await send({ path: '/vault/fixture', method: 'OPTIONS', headers: {
    Origin: foreign, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type',
  } });
  assert.equal(preflight.status, 403);
  for (const path of ['/vault/fixture', '/early-controller']) {
    for (const type of ['application/json', 'text/plain', 'application/x-www-form-urlencoded']) {
      const res = await send({ path, method: 'POST', headers: { Origin: foreign, 'Content-Type': type }, body: '{"key":"fixture"}' });
      assert.equal(res.status, 403);
      assert.equal(JSON.parse(res.body).code, 'ORIGIN_NOT_ALLOWED');
    }
  }
  assert.deepEqual(writes, []);
});

test('Host validation blocks DNS rebinding, forged forwarded headers and malformed authorities', async t => {
  const { send, writes } = await fixture(t);
  for (const host of ['attacker.example', 'other.orbit.sivants.com', 'localhost.attacker.example',
    '127.0.0.1.attacker.example', 'localhost@attacker.example', 'localhost:99999', '', 'localhost/evil']) {
    for (const method of ['GET', 'OPTIONS', 'POST']) {
      const res = await send({ method, path: '/early-controller', headers: {
        Host: host, 'X-Forwarded-Host': 'localhost', 'X-Forwarded-Proto': 'http',
      } });
      assert.equal(res.status, 403, `${method} ${host}`);
      assert.equal(JSON.parse(res.body).code, 'HOST_NOT_ALLOWED');
    }
  }
  assert.deepEqual(writes, []);
});

test('no-Origin local CLI/curl GET and actual vault POST retain token-free access', async t => {
  const { send, writes } = await fixture(t);
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const res = await send({ headers: { Host: host } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  const post = await send({ path: '/vault/fixture', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"in-memory"}' });
  assert.equal(post.status, 200);
  assert.deepEqual(writes, [{ service: 'fixture', key: 'in-memory' }]);
  const proposal = { project: 'fixture', proposals: [] };
  const curl = await send({ path: '/api/reference-curation/propose', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(proposal) });
  assert.equal(curl.status, 200);
  assert.deepEqual(JSON.parse(curl.body), proposal);
  const mcp = await send({ path: '/mcp-v2', method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'fixture' }, body: '{"method":"initialize"}' });
  assert.equal(mcp.status, 200);
  assert.equal(JSON.parse(mcp.body).reachedMcpAuth, true);
  assert.ok(mcp.headers['x-mcp-schema-version']);
});

test('dashboard and Apollo same-origin POSTs need no CORS; unrelated local pages are denied', async t => {
  const { send, port } = await fixture(t);
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
    for (const path of ['/', '/vault', '/api/provider-key-aliases']) {
      assert.equal((await send({ path, headers: { Host: host } })).status, 200);
    }
    const res = await send({ path: '/vault/fixture', method: 'POST', headers: {
      Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json',
    }, body: '{"key":"same-origin"}' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.match(res.headers.vary, /Origin/);
  }
  for (const origin of ['null', '', 'file://', 'https://attacker.example/', `${tunnel}.attacker.example`,
    `http://localhost:${port + 1}`, 'https://attacker.example http://localhost', `http://fixture.orbit.sivants.com`]) {
    const res = await send({ headers: { Origin: origin } });
    assert.equal(res.status, 403, origin);
  }
});

test('allowlisted tunnel PWA CORS reflects exact origin, allows auth/Board/MCP headers, preserves tunnel auth', async t => {
  const token = 'fixture-browser-token';
  const config = { tunnel: { url: `${tunnel}/` }, tokens: [{ id: 'fixture', prefix: getTokenPrefix(token), hash: await bcrypt.hash(token, 4), scope: 'full' }] };
  const { send } = await fixture(t, config);
  const preflight = await send({ path: '/mcp-v2', method: 'OPTIONS', headers: {
    Origin: tunnel, Host: 'fixture.orbit.sivants.com', 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'authorization,content-type,mcp-session-id,x-orbit-board-acceptance',
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], tunnel);
  assert.match(preflight.headers.vary, /Origin/);
  assert.match(preflight.headers['access-control-allow-headers'], /Authorization.*Content-Type.*Mcp-Session-Id.*X-Orbit-Board-Acceptance/);
  assert.match(preflight.headers['access-control-allow-methods'], /PUT, PATCH, DELETE/);
  assert.equal(preflight.headers['access-control-expose-headers'], 'X-MCP-Schema-Version');
  assert.ok(preflight.headers['x-mcp-schema-version']);
  assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
  // Relay preserves the public Origin/Host while connecting to local TCP.
  for (const host of ['fixture.orbit.sivants.com', '127.0.0.1']) {
    const headers = { Host: host, Origin: tunnel, 'X-Orbit-Tunneled': '1' };
    assert.equal((await send({ path: '/api/provider-key-aliases', headers })).status, 401);
    const allowed = await send({ path: '/api/provider-key-aliases', headers: { ...headers, Authorization: `Bearer ${token}` } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers['access-control-allow-origin'], tunnel);
    assert.equal((await send({ path: '/mobile/', headers })).status, 200);
    const post = await send({ path: '/api/reference-curation/propose', method: 'POST', headers: {
      ...headers, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
    }, body: '{"project":"fixture","proposals":[]}' });
    assert.equal(post.status, 200);
    assert.equal(post.headers['access-control-allow-origin'], tunnel);
    // Vault's existing local-only restriction still applies to approved origins.
    assert.equal((await send({ headers: { ...headers, Authorization: `Bearer ${token}` } })).status, 403);
  }
  assert.equal((await send({ headers: { Origin: foreign, Authorization: `Bearer ${token}` } })).status, 403);
});

test('configuration failure fails closed for cross-origin traffic and preserves local clients', async t => {
  const { send, setConfig, port } = await fixture(t);
  setConfig(new Error('fixture config unavailable'));
  assert.equal((await send()).status, 200);
  assert.equal((await send({ headers: { Origin: `http://127.0.0.1:${port}` } })).status, 200);
  assert.equal((await send({ headers: { Origin: tunnel } })).status, 503);
  assert.equal((await send({ headers: { Host: 'fixture.orbit.sivants.com' } })).status, 503);
});

test('configuration refresh accepts only exact configured origins and tunnel hosts', async t => {
  const { send, setConfig } = await fixture(t);
  setConfig({ tokens: [], publicUrl: 'https://custom.example', browserAccess: { allowedOrigins: ['https://independent.example', '*', 'null', 'https://bad.example/path'] } });
  assert.equal((await send({ headers: { Origin: tunnel } })).status, 403);
  for (const origin of ['https://custom.example', 'https://independent.example']) {
    const res = await send({ headers: { Origin: origin } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], origin);
  }
  assert.equal((await send({ headers: { Host: 'custom.example' } })).status, 200);
  assert.equal((await send({ headers: { Host: 'independent.example' } })).status, 403);
  assert.equal((await send({ headers: { Origin: 'https://bad.example' } })).status, 403);
  setConfig({ tokens: [], tunnel: { subdomain: 'assigned' } });
  assert.equal((await send({ headers: { Host: 'assigned.orbit.sivants.com', Origin: 'https://assigned.orbit.sivants.com' } })).status, 200);
});

test('production mounts browser guard before all route registrations; PWA transport stays same-origin', () => {
  const appStart = serverSource.indexOf('  const app = express();');
  const mount = serverSource.indexOf('  mountBrowserRequestPolicy({ app, config, loadConfig });', appStart);
  assert.ok(mount > appStart && mount < serverSource.indexOf('app.use(', appStart));
  const mobile = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');
  assert.match(mobile, /const BASE_URL = window.location.origin;/);
  const pipeline = readFileSync(new URL('../src/middleware/request-pipeline.js', import.meta.url), 'utf8');
  assert.doesNotMatch(pipeline, /Access-Control-Allow-Origin['"],\s*['"]\*/);
});

test('real terminal upgrade boundary rejects foreign Origin/Host before loopback exemptions', async t => {
  const server = createServer();
  let authCalls = 0;
  const sockets = attachTerminalWebSocketServer({ httpServer: server,
    loadBrowserConfig: () => ({ tunnel: { url: tunnel } }),
    validateIncomingToken: async () => { authCalls++; return { ok: true }; },
    nodePtyImpl: {}, logFn() {},
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await Promise.all(Object.values(sockets).map(socketServer => new Promise(resolve => socketServer.close(resolve))));
    await new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const upgrade = (path = '/ws', headers = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers,
    } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  for (const path of ['/ws', '/terminal', '/agent/terminal', '/agent-sessions/terminal', '/api/mobile/agent-sessions/attach']) {
    assert.equal(await upgrade(path, { Origin: foreign, Authorization: 'Bearer otherwise-valid' }), 403);
    assert.equal(await upgrade(path, { Host: 'attacker.example' }), 403);
  }
  assert.equal(authCalls, 0, 'refuse before auth or any terminal handler');
  assert.equal(await upgrade(), 101, 'no-Origin local client');
  assert.equal(await upgrade('/ws', { Origin: `http://127.0.0.1:${port}` }), 101, 'same-origin desktop');
  assert.equal(await upgrade('/ws', { Origin: tunnel, Host: 'fixture.orbit.sivants.com', 'X-Orbit-Tunneled': '1' }), 101, 'approved tunnel browser');
  assert.equal(authCalls, 1, 'tunnel token authentication still runs');
});
