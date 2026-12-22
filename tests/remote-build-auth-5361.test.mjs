import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRequestPipeline } from '../src/middleware/request-pipeline.js';
import { createRemoteBuildAuth, validateRelayAccountApiKey } from '../src/remote-build-auth.js';
import { composeServerAppConfig } from '../src/server-app-config.js';

function request(headers = {}) {
  return {
    method: 'POST',
    path: '/api/builds/start',
    headers,
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function makeAuth({ diskConfig, tokenResult, accountResult, isLocalhost = false }) {
  const logs = [];
  const auth = createRemoteBuildAuth({
    config: {},
    loadConfig: () => diskConfig(),
    isLocalhost: () => isLocalhost,
    validateIncomingToken: async () => tokenResult || { ok: false, reason: 'invalid' },
    validateAccountApiKey: async () => accountResult || { ok: false, reason: 'invalid' },
    log: line => logs.push(line),
  });
  return { ...auth, logs };
}

async function invoke(auth, req) {
  const res = response();
  let nextCalled = false;
  await auth.requireRelayBearer(req, res, () => { nextCalled = true; });
  return { res, nextCalled };
}

test('server config composition preserves full disk config in dev and packaged paths', () => {
  const disk = {
    mobile: { relay_token: 'shared' },
    tokens: [{ id: 'one' }],
    tunnel: { subdomain: 'mac' },
    cliTokens: [{ id: 'cli' }],
    settings: { queuePaused: true },
  };
  const result = composeServerAppConfig(disk, { projects: { orbit: {} }, globalContextDir: 'global' });
  assert.deepEqual(result.mobile, disk.mobile);
  assert.deepEqual(result.tokens, disk.tokens);
  assert.deepEqual(result.tunnel, disk.tunnel);
  assert.deepEqual(result.cliTokens, disk.cliTokens);
  assert.deepEqual(result.settings, disk.settings);
  assert.deepEqual(result.projects, { orbit: {} });
});

test('explicit relay override is exclusive and hot reloads without recreating auth middleware', async () => {
  let relayToken = 'first';
  const auth = makeAuth({ diskConfig: () => ({ mobile: { relay_token: relayToken } }) });

  let result = await invoke(auth, request({ authorization: 'Bearer first' }));
  assert.equal(result.nextCalled, true);
  assert.equal(result.res.statusCode, 200);

  relayToken = 'second';
  result = await invoke(auth, request({ authorization: 'Bearer first' }));
  assert.equal(result.nextCalled, false);
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.res.body.error, 'build_relay_invalid_bearer');

  result = await invoke(auth, request({ authorization: 'Bearer second' }));
  assert.equal(result.nextCalled, true);
});

test('missing, garbage, and readonly build credentials have distinct failures', async () => {
  const missingAuth = makeAuth({ diskConfig: () => ({}) });
  let result = await invoke(missingAuth, request());
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.res.body.error, 'build_relay_missing_bearer');
  assert.match(missingAuth.logs.at(-1), /gate=build-relay outcome=reject reason=missing_bearer/);

  const invalidAuth = makeAuth({ diskConfig: () => ({}) });
  result = await invoke(invalidAuth, request({ authorization: 'Bearer garbage' }));
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.res.body.error, 'build_relay_invalid_bearer');

  const readonlyAuth = makeAuth({
    diskConfig: () => ({ tokens: [{}] }),
    tokenResult: { ok: true, entry: { id: 'readonly', scope: 'readonly' } },
  });
  result = await invoke(readonlyAuth, request({ authorization: 'Bearer readonly' }));
  assert.equal(result.res.statusCode, 403);
  assert.equal(result.res.body.error, 'build_relay_not_authorized');
});

test('full-scope tokens and same-account per-node API keys authorize builds', async () => {
  const fullAuth = makeAuth({
    diskConfig: () => ({ tokens: [{}] }),
    tokenResult: { ok: true, entry: { id: 'full', scope: 'full' } },
  });
  let result = await invoke(fullAuth, request({ authorization: 'Bearer full' }));
  assert.equal(result.nextCalled, true);

  const accountAuth = makeAuth({
    diskConfig: () => ({}),
    accountResult: { ok: true, mode: 'account-api-key' },
  });
  result = await invoke(accountAuth, request({ authorization: 'Bearer per-node-key' }));
  assert.equal(result.nextCalled, true);
});

test('account API key validation requires the receiver in the authenticated account roster', async () => {
  const accepted = await validateRelayAccountApiKey('sender-node-key', {
    localNodeId: 'receiver-node-id',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ nodes: [{ nodeId: 'receiver-node-id' }] }) }),
  });
  assert.equal(accepted.ok, true);

  const rejected = await validateRelayAccountApiKey('other-account-key', {
    localNodeId: 'receiver-node-id',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ nodes: [{ nodeId: 'different-node-id' }] }) }),
  });
  assert.deepEqual(rejected, { ok: false, reason: 'not_authorized' });
});

test('global request pipeline delegates /api/builds auth to the route gate exactly once', async t => {
  const app = express();
  createRequestPipeline({
    app,
    config: { tokens: [{ id: 'configured' }] },
    loadConfig: () => ({ tokens: [{ id: 'configured' }] }),
    saveConfig: () => {},
    isLocalhost: () => false,
    resolveSivantsJwt: () => null,
  });
  app.post('/api/builds/start', (_req, res) => res.json({ reachedRouteGate: true }));

  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const address = server.address();
  const res = await fetch(`http://127.0.0.1:${address.port}/api/builds/start`, { method: 'POST' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { reachedRouteGate: true });
});
