import test from 'node:test';
import assert from 'node:assert/strict';
import { mountBridgeRoutes } from '../src/routes/bridge.js';

// Mock secret vault state
let secrets = {};
let vaultInitialized = true;

// Mock dependencies from vault.js
const mockVault = {
  getSecret: (key) => secrets[key] || null,
  setSecret: (key, val) => { secrets[key] = val; },
  isVaultInitialized: () => vaultInitialized,
};

// Override glob imports using ESM mock/vm or manual module setup.
// Since bridge.js imports vault.js directly, we can define a harness that intercepts fetch and mocks vault
// by utilizing node's VM or similar, or just mock the global context or import/rewire.
// Let's implement a unit test that mocks `fetch`, `getSecret`, `isVaultInitialized`, `setSecret` in global/module scope.

import * as vault from '../src/vault.js';

// We can monkeypatch vault.js exports since we run in ESM.
// Wait, ESM exports are read-only bindings.
// Instead of modifying vault.js, we can write a test that loads bridge.js source, replaces the import,
// or runs it in a vm context like update-action-single-flight-5244.test.mjs or relay-vault-list.test.mjs.
// Let's use the VM method to fully control dependencies.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const repoRoot = resolve(import.meta.dirname, '..');
const bridgeSource = readFileSync(resolve(repoRoot, 'src/routes/bridge.js'), 'utf8');

// Strip the imports from bridgeSource to run in VM
const cleanSource = bridgeSource
  .replace(/import\s+\{\s*deleteSecret,\s*getSecret,\s*isVaultInitialized,\s*setSecret\s*\}\s+from\s+'\.\.\/vault\.js';/, '')
  .replace(/export\s+function\s+mountBridgeRoutes/, 'function mountBridgeRoutes');

function makeHarness() {
  const routes = new Map();
  const app = {
    get(path, middleware, handler) {
      // If 3 args, middleware is 2nd, handler is 3rd
      const actualHandler = handler || middleware;
      routes.set(`GET ${path}`, actualHandler);
    },
    post(path, middleware, handler) {
      const actualHandler = handler || middleware;
      routes.set(`POST ${path}`, actualHandler);
    },
    delete(path, middleware, handler) {
      const actualHandler = handler || middleware;
      routes.set(`DELETE ${path}`, actualHandler);
    },
  };

  const fetchCalls = [];
  const globalFetch = async (url, opts) => {
    fetchCalls.push({ url, opts });
    if (typeof mockFetchResponse === 'function') return mockFetchResponse(url, opts);
    return mockFetchResponse;
  };

  let mockFetchResponse = {
    ok: true,
    status: 200,
    json: async () => ({}),
  };

  let vaultStore = {};
  let vaultInit = true;
  let vaultWriteFailure = false;

  const sandbox = {
    process: {
      env: {
        SIVANTS_API_BASE_URL: 'https://api.sivants.com',
      },
    },
    getSecret: (key) => vaultStore[key] || null,
    deleteSecret: (key) => {
      if (!(key in vaultStore)) return { ok: false };
      delete vaultStore[key];
      return { ok: true };
    },
    setSecret: (key, value) => {
      if (vaultWriteFailure) throw new Error('vault write failed');
      vaultStore[key] = value;
    },
    isVaultInitialized: () => vaultInit,
    fetch: globalFetch,
    URLSearchParams,
    TextDecoder,
    AbortController,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    console,
    Object,
    Array,
    String,
    JSON,
  };

  const context = vm.createContext(sandbox);
  // Execute cleanSource in context
  vm.runInContext(cleanSource, context);

  // Expose mountBridgeRoutes
  const mountBridgeRoutes = context.mountBridgeRoutes;

  // Mount
  const requireLocalhostOrTokenOrSivantsJwt = (req, res, next) => next();
  mountBridgeRoutes({ app, requireLocalhostOrTokenOrSivantsJwt });

  const invoke = async (method, path, { query = {}, params = {}, headers = {}, body } = {}) => {
    const handler = routes.get(`${method} ${path}`);
    if (!handler) {
      throw new Error(`Route not found: ${method} ${path}`);
    }

    const res = {
      statusCode: 200,
      payload: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        this.payload = data;
        return this;
      },
    };

    const req = {
      query,
      params,
      headers,
      body,
    };

    await handler(req, res);
    return res;
  };

  return {
    invoke,
    routes,
    fetchCalls,
    setMockFetchResponse: (resp) => { mockFetchResponse = resp; },
    setSecret: (key, val) => { vaultStore[key] = val; },
    getSecret: (key) => vaultStore[key] || null,
    setVaultInitialized: (init) => { vaultInit = init; },
    setVaultWriteFailure: (fail) => { vaultWriteFailure = fail; },
    clearFetchCalls: () => { fetchCalls.length = 0; },
  };
}

test('/mine proxies to /bridge/channels/mine with owner auth', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');

  h.setMockFetchResponse({
    ok: true,
    status: 200,
    json: async () => [{ id: 'chan1' }],
  });

  const res = await h.invoke('GET', '/api/bridge/channels/mine');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, [{ id: 'chan1' }]);

  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].url, 'https://api.sivants.com/bridge/channels/mine');
  assert.equal(h.fetchCalls[0].opts.headers.Authorization, 'Bearer owner-jwt-token');
});

test('channel creation forwards and caches a non-default session budget', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  h.setMockFetchResponse({
    ok: true,
    status: 200,
    json: async () => ({ id: 'budget-channel', topic: 'Budget verification' }),
  });

  const res = await h.invoke('POST', '/api/bridge/channels', {
    body: { topic: 'Budget verification', session_budget: 47 },
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(
    JSON.parse(h.fetchCalls[0].opts.body),
    { topic: 'Budget verification', session_budget: 47 },
  );
  const cached = JSON.parse(h.getSecret('bridge_channels'));
  assert.equal(cached[0].budget.total, 47);
});

test('/mine is not swallowed by an :id route', async () => {
  const h = makeHarness();
  // Ensure "mine" matches GET /api/bridge/channels/mine, not GET /api/bridge/channels/:id/brief or similar.
  // We can inspect the order of routes in express mock
  const routeKeys = Array.from(h.routes.keys());
  const mineIndex = routeKeys.indexOf('GET /api/bridge/channels/mine');
  const idIndex = routeKeys.findIndex(k => k.startsWith('GET /api/bridge/channels/:id'));
  assert.ok(mineIndex !== -1);
  assert.ok(idIndex !== -1);
  assert.ok(mineIndex < idIndex, '/mine route must be registered before standard /:id routes');
});

test('/poll proxies to /bridge/channels/:id/poll with participant-token precedence', async () => {
  const h = makeHarness();
  // Participant token exists:
  await h.setSecret('bridge_token_chan123', 'participant-token');
  await h.setSecret('sivants-jwt', 'owner-jwt-token');

  h.setMockFetchResponse({
    ok: true,
    status: 200,
    json: async () => ({ messages: ['hello'] }),
  });

  const res = await h.invoke('GET', '/api/bridge/channels/:id/poll', {
    params: { id: 'chan123' },
    query: { limit: 10 },
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, { messages: ['hello'] });

  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].url, 'https://api.sivants.com/bridge/channels/chan123/poll?limit=10');
  assert.equal(h.fetchCalls[0].opts.headers.Authorization, 'Bearer participant-token');
});

test('owner channels use the account JWT and discard the obsolete owner-row token', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_owned', 'obsolete-owner-token');
  h.setMockFetchResponse({
    ok: true,
    status: 200,
    json: async () => ({ channels: [{ id: 'owned', role: 'owner', name: 'Owned channel' }] }),
  });

  const listed = await h.invoke('GET', '/api/bridge/channels');
  assert.equal(listed.statusCode, 200);
  assert.equal(h.fetchCalls[0].opts.headers.Authorization, 'Bearer owner-jwt-token');
  assert.equal(h.getSecret('bridge_token_owned'), null);

  h.clearFetchCalls();
  h.setMockFetchResponse({ ok: true, status: 200, json: async () => ({ messages: [] }) });
  const polled = await h.invoke('GET', '/api/bridge/channels/:id/poll', { params: { id: 'owned' } });
  assert.equal(polled.statusCode, 200);
  assert.equal(h.fetchCalls[0].opts.headers.Authorization, 'Bearer owner-jwt-token');
});

test('guest channels retain their participant token and never use the account JWT', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_guest', 'guest-participant-token');
  h.setMockFetchResponse({
    ok: true,
    status: 200,
    json: async () => ({ channels: [{ id: 'guest', role: 'participant', name: 'Guest channel' }] }),
  });
  await h.invoke('GET', '/api/bridge/channels');

  h.clearFetchCalls();
  h.setMockFetchResponse({ ok: true, status: 200, json: async () => ({ messages: [] }) });
  const polled = await h.invoke('GET', '/api/bridge/channels/:id/poll', { params: { id: 'guest' } });
  assert.equal(polled.statusCode, 200);
  assert.equal(h.fetchCalls[0].opts.headers.Authorization.slice(7), 'guest-participant-token');
  assert.equal(h.getSecret('bridge_token_guest'), 'guest-participant-token');
});

test('an invalid guest token records a terminal card without retrying it as the owner', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_guest', 'expired-guest-token');
  h.setMockFetchResponse({
    ok: true,
    status: 200,
    json: async () => ({ channels: [{ id: 'guest', role: 'participant', name: 'Guest channel' }] }),
  });
  await h.invoke('GET', '/api/bridge/channels', {});

  h.clearFetchCalls();
  h.setMockFetchResponse({ ok: false, status: 401, json: async () => ({ error: 'Token revoked' }) });
  const response = await h.invoke('GET', '/api/bridge/channels/:id/messages', { params: { id: 'guest' } });
  assert.equal(response.statusCode, 401);
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].opts.headers.Authorization.slice(7), 'expired-guest-token');
  assert.equal(h.getSecret('bridge_token_guest'), 'expired-guest-token');
  assert.equal(JSON.parse(h.getSecret('bridge_channels'))[0].participant_terminal_status, 'revoked');
});

test('an invalid legacy channel token is deleted and retried once with the account JWT', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_legacy', 'stale-owner-token');
  let calls = 0;
  h.setMockFetchResponse((url, opts) => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 401, json: async () => ({ error: 'Invalid token' }) };
    return { ok: true, status: 200, json: async () => ({ messages: [] }) };
  });

  const response = await h.invoke('GET', '/api/bridge/channels/:id/messages', { params: { id: 'legacy' } });
  assert.equal(response.statusCode, 200);
  assert.equal(h.fetchCalls.length, 2);
  assert.equal(h.fetchCalls[0].opts.headers.Authorization.slice(7), 'stale-owner-token');
  assert.equal(h.fetchCalls[1].opts.headers.Authorization, 'Bearer owner-jwt-token');
  assert.equal(h.getSecret('bridge_token_legacy'), null);
});

test('guest invite proxy is owner-authenticated and forwards only invite display fields', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  h.setMockFetchResponse({
    ok: true,
    status: 201,
    json: async () => ({ channel_id: 'owned', guest_invite_link: 'https://bridge.sivants.com/join/fresh-guest-token' }),
  });

  const response = await h.invoke('POST', '/api/bridge/channels/:id/invites', {
    params: { id: 'owned' },
    body: { display_name: '  Guest  ', org_label: ' Example ', ignored: 'not forwarded' },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(h.fetchCalls[0].url, 'https://api.sivants.com/bridge/channels/owned/invites');
  assert.equal(h.fetchCalls[0].opts.headers.Authorization, 'Bearer owner-jwt-token');
  assert.deepEqual(JSON.parse(h.fetchCalls[0].opts.body), { display_name: 'Guest', org_label: 'Example' });
  assert.equal(response.payload.guest_invite_link, 'https://bridge.sivants.com/join/fresh-guest-token');
});

test('/mine and /poll return _authMissingResponse when no auth is resolvable', async () => {
  const h = makeHarness();
  h.setVaultInitialized(true);

  // /mine
  const resMine = await h.invoke('GET', '/api/bridge/channels/mine');
  assert.equal(resMine.statusCode, 401);
  assert.equal(resMine.payload.code, 'bridge_session_expired');

  // /poll
  const resPoll = await h.invoke('GET', '/api/bridge/channels/:id/poll', { params: { id: 'chan123' } });
  assert.equal(resPoll.statusCode, 401);
  assert.equal(resPoll.payload.code, 'bridge_session_expired');
});

test('/mine and /poll forward upstream non-2xx status and body unchanged', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_chan123', 'participant-token');

  h.setMockFetchResponse({
    ok: false,
    status: 403,
    json: async () => ({ error: 'forbidden_upstream', details: 'no access' }),
  });

  const resMine = await h.invoke('GET', '/api/bridge/channels/mine');
  assert.equal(resMine.statusCode, 403);
  assert.deepEqual(resMine.payload, { error: 'forbidden_upstream', details: 'no access' });

  h.clearFetchCalls();

  const resPoll = await h.invoke('GET', '/api/bridge/channels/:id/poll', { params: { id: 'chan123' } });
  assert.equal(resPoll.statusCode, 403);
  assert.deepEqual(resPoll.payload, { error: 'forbidden_upstream', details: 'no access' });
});

test('successful channel deletion removes its managed Bridge token only after upstream success', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_chan123', 'participant-token');
  await h.setSecret('bridge_token_other', 'other-token');
  h.setMockFetchResponse({ ok: true, status: 204, json: async () => ({}) });

  const res = await h.invoke('DELETE', '/api/bridge/channels/:id', { params: { id: 'chan123' } });

  assert.equal(res.statusCode, 200);
  assert.equal(h.getSecret('bridge_token_chan123'), null);
  assert.equal(h.getSecret('bridge_token_other'), 'other-token');
});

test('rejected channel deletion preserves its Bridge token', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_chan123', 'participant-token');
  h.setMockFetchResponse({ ok: false, status: 409, json: async () => ({ error: 'channel_active' }) });

  const res = await h.invoke('DELETE', '/api/bridge/channels/:id', { params: { id: 'chan123' } });

  assert.equal(res.statusCode, 409);
  assert.equal(h.getSecret('bridge_token_chan123'), 'participant-token');
});

test('channel deletion preserves its Bridge token when local channel-state persistence fails', async () => {
  const h = makeHarness();
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_token_chan123', 'participant-token');
  h.setVaultWriteFailure(true);
  h.setMockFetchResponse({ ok: true, status: 204, json: async () => ({}) });

  const res = await h.invoke('DELETE', '/api/bridge/channels/:id', { params: { id: 'chan123' } });

  assert.equal(res.statusCode, 200);
  assert.equal(h.getSecret('bridge_token_chan123'), 'participant-token');
});

test('pending and confirm proxies use participant auth and persist only the reviewable draft', async () => {
  const h = makeHarness();
  await h.setSecret('bridge_token_chan123', 'participant-token');
  await h.setSecret('sivants-jwt', 'owner-jwt-token');
  await h.setSecret('bridge_channels', JSON.stringify([{
    id: 'chan123',
    topic: 'Two-step review',
    note: null,
    draft: null,
  }]));
  h.setMockFetchResponse({
    ok: true,
    status: 201,
    json: async () => ({
      pending_id: 'pending-7036',
      content: 'Exact outbound text',
      artifact_type: 'finding',
      expires_at: '2030-01-01T00:00:00.000Z',
    }),
  });

  const pending = await h.invoke('POST', '/api/bridge/channels/:id/messages/pending', {
    params: { id: 'chan123' },
    body: { content: 'Exact outbound text', artifact_type: 'finding' },
  });

  assert.equal(pending.statusCode, 201);
  assert.equal(h.fetchCalls[0].url, 'https://api.sivants.com/bridge/channels/chan123/messages/pending');
  assert.equal(h.fetchCalls[0].opts.headers.Authorization, 'Bearer participant-token');
  assert.deepEqual(JSON.parse(h.fetchCalls[0].opts.body), {
    content: 'Exact outbound text', artifact_type: 'finding',
  });
  const cachedAfterPending = JSON.parse(h.getSecret('bridge_channels'))[0];
  assert.deepEqual(cachedAfterPending.draft, {
    pending_id: 'pending-7036',
    body: 'Exact outbound text',
    artifact_type: 'finding',
    expires_at: '2030-01-01T00:00:00.000Z',
    judge_verdict: null,
    judge_reason: null,
  });
  assert.equal(cachedAfterPending.note, 'reply drafted');
  assert.doesNotMatch(h.getSecret('bridge_channels'), /participant-token|owner-jwt-token/);

  h.clearFetchCalls();
  h.setMockFetchResponse({
    ok: true,
    status: 201,
    json: async () => ({ message: { id: 'message-7036', content: 'Exact outbound text' } }),
  });
  const confirmed = await h.invoke('POST', '/api/bridge/channels/:id/messages/:pending_id/confirm', {
    params: { id: 'chan123', pending_id: 'pending-7036' },
    body: { user_confirmed: true },
  });

  assert.equal(confirmed.statusCode, 201);
  assert.equal(h.fetchCalls[0].url, 'https://api.sivants.com/bridge/channels/chan123/messages/pending-7036/confirm');
  assert.equal(h.fetchCalls[0].opts.headers.Authorization, 'Bearer participant-token');
  assert.deepEqual(JSON.parse(h.fetchCalls[0].opts.body), { user_confirmed: true });
  const cachedAfterConfirm = JSON.parse(h.getSecret('bridge_channels'))[0];
  assert.equal(cachedAfterConfirm.draft, null);
  assert.equal(cachedAfterConfirm.note, null);
});

test('confirm rejects anything except literal user_confirmed true before contacting the relay', async () => {
  const h = makeHarness();
  await h.setSecret('bridge_token_chan123', 'participant-token');

  for (const user_confirmed of [undefined, false, 'true', 1]) {
    const response = await h.invoke('POST', '/api/bridge/channels/:id/messages/:pending_id/confirm', {
      params: { id: 'chan123', pending_id: 'pending-7036' },
      body: user_confirmed === undefined ? {} : { user_confirmed },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.payload.error, 'user_confirmed must be true');
  }
  assert.equal(h.fetchCalls.length, 0);
});

test('blocked confirmation keeps the draft and its judge reason available for inline review', async () => {
  const h = makeHarness();
  await h.setSecret('bridge_token_chan123', 'participant-token');
  await h.setSecret('bridge_channels', JSON.stringify([{
    id: 'chan123',
    note: 'reply drafted',
    draft: { pending_id: 'pending-7036', body: 'Blocked text', artifact_type: 'response' },
  }]));
  h.setMockFetchResponse({
    ok: false,
    status: 403,
    json: async () => ({
      error: 'Message blocked by channel safety judge',
      reason: 'Requests access outside the channel.',
      judge_verdict: 'blocked',
    }),
  });

  const response = await h.invoke('POST', '/api/bridge/channels/:id/messages/:pending_id/confirm', {
    params: { id: 'chan123', pending_id: 'pending-7036' },
    body: { user_confirmed: true },
  });

  assert.equal(response.statusCode, 403);
  const cached = JSON.parse(h.getSecret('bridge_channels'))[0];
  assert.equal(cached.draft.judge_verdict, 'blocked');
  assert.equal(cached.draft.judge_reason, 'Requests access outside the channel.');
});

test('discard forgets the local pending draft without sending it', async () => {
  const h = makeHarness();
  await h.setSecret('bridge_token_chan123', 'participant-token');
  await h.setSecret('bridge_channels', JSON.stringify([{
    id: 'chan123',
    note: 'reply drafted',
    draft: { pending_id: 'pending-7036', body: 'Discard me', artifact_type: 'response' },
  }]));

  const response = await h.invoke('DELETE', '/api/bridge/channels/:id/messages/:pending_id/pending', {
    params: { id: 'chan123', pending_id: 'pending-7036' },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.payload.discarded, true);
  assert.equal(response.payload.pending_id, 'pending-7036');
  assert.equal(h.fetchCalls.length, 0);
  const cached = JSON.parse(h.getSecret('bridge_channels'))[0];
  assert.equal(cached.draft, null);
  assert.equal(cached.note, null);
});
