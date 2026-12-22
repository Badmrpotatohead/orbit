import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const bridgeRouteSource = await readFile(new URL('../src/routes/bridge.js', import.meta.url), 'utf8');
const bridgePanelSource = await readFile(new URL('../src/modules/bridge-panel.js', import.meta.url), 'utf8');

function jsonResponse(status, data = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function createRouteHarness(fetchImpl, timers = {}) {
  const routes = new Map();
  const vaultStore = new Map();
  const writes = [];
  const reads = [];
  const app = {
    get(path, middleware, handler) {
      routes.set(`GET ${path}`, handler || middleware);
    },
    post(path, middleware, handler) {
      routes.set(`POST ${path}`, handler || middleware);
    },
    delete(path, middleware, handler) {
      routes.set(`DELETE ${path}`, handler || middleware);
    },
  };
  const source = bridgeRouteSource
    .replace(/import\s+\{\s*deleteSecret,\s*getSecret,\s*isVaultInitialized,\s*setSecret\s*\}\s+from\s+'\.\.\/vault\.js';/, '')
    .replace(/export\s+function\s+mountBridgeRoutes/, 'function mountBridgeRoutes');
  const deletes = [];
  const context = vm.createContext({
    AbortController,
    Array,
    JSON,
    Map,
    Math,
    Object,
    String,
    TextDecoder,
    URLSearchParams,
    clearInterval,
    clearTimeout,
    console: { warn() {}, info() {}, error() {} },
    deleteSecret(key) {
      if (!vaultStore.has(key)) return { ok: false };
      vaultStore.delete(key);
      deletes.push(key);
      return { ok: true };
    },
    fetch: fetchImpl,
    getSecret(key) { reads.push(key); return vaultStore.get(key) || null; },
    isVaultInitialized() { return true; },
    process: { env: { SIVANTS_API_BASE_URL: 'https://api.sivants.test' } },
    setInterval,
    setSecret(key, value) {
      vaultStore.set(key, value);
      writes.push({ key, value });
    },
    setTimeout: timers.setTimeout || setTimeout,
  });
  vm.runInContext(source, context, { filename: 'bridge.js' });
  context.mountBridgeRoutes({
    app,
    requireLocalhostOrTokenOrSivantsJwt(req, res, next) { next(); },
  });

  return {
    getSecret(key) { return vaultStore.get(key) || null; },
    setSecret(key, value) { vaultStore.set(key, value); },
    deletes,
    reads,
    writes,
    async settleChecks() { await vm.runInContext('Promise.all([..._participantChecks.values()])', context); },
    async invoke(method, path, request = {}) {
      const handler = routes.get(`${method} ${path}`);
      assert.ok(handler, `missing route ${method} ${path}`);
      const response = {
        statusCode: 200,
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
      await handler({
        body: request.body || {},
        headers: request.headers || {},
        params: request.params || {},
        query: request.query || {},
      }, response);
      return response;
    },
  };
}

function relayChannel(index) {
  return {
    id: `channel-${index}`,
    name: `Relay channel ${index}`,
    purpose: `Relay purpose ${index}`,
    role: index % 2 ? 'owner' : 'participant',
    participant_status: 'joined',
    exchanges_remaining: 20 - index,
  };
}

test('invite join survives repeated panel refreshes when mine omits the guest', async () => {
  const calls = [];
  const h = createRouteHarness(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/join')) return jsonResponse(200, { topic: 'Invited review' });
    if (url.endsWith('/mine')) return jsonResponse(200, []);
    assert.ok(url.endsWith('/guest/brief'));
    assert.equal(options.headers.Authorization, 'Bearer invite-token');
    assert.ok(options.signal);
    return jsonResponse(200, { brief: { purpose: 'Review' }, status: 'active' });
  });
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.invoke('POST', '/api/bridge/channels/:id/join', { params: { id: 'guest' }, body: { token: 'invite-token' } });
  for (let refresh = 0; refresh < 3; refresh++) {
    const response = await h.invoke('GET', '/api/bridge/channels');
    assert.equal(response.payload.channels[0].id, 'guest');
    assert.equal(response.payload.channels[0].needs_reconnect, false);
    await h.settleChecks();
    assert.equal(h.getSecret('bridge_token_guest'), 'invite-token');
    assert.equal(JSON.parse(h.getSecret('bridge_channels'))[0].role, 'participant');
  }
  assert.equal(calls.filter(call => call.url.endsWith('/brief')).length, 3);
  assert.deepEqual(h.deletes, []);
});

for (const [name, status, data, terminal] of [
  ['closed channel', 200, { status: 'closed' }, 'closed'],
  ['closed brief', 200, { brief: { status: 'closed' } }, 'closed'],
  ['gone channel', 410, {}, 'closed'],
  ['revoked token', 401, { error: 'Token revoked' }, 'revoked'],
  ['expired token', 403, { code: 'token_expired' }, 'expired'],
  ['revoked participation', 200, { status: 'active', participant_status: 'revoked' }, 'revoked'],
  ['invalid token', 401, { error: 'Invalid token' }, 'revoked'],
]) {
  test(`participant ${name} is shown before its row and token are removed`, async () => {
    const h = createRouteHarness(async url => url.endsWith('/mine')
      ? jsonResponse(200, []) : jsonResponse(status, data));
    await h.setSecret('sivants-jwt', 'owner-jwt');
    await h.setSecret('bridge_token_guest', 'guest-token');
    await h.setSecret('bridge_channels', JSON.stringify([{ id: 'guest', role: 'participant', health: 'connected' }]));
    const first = await h.invoke('GET', '/api/bridge/channels');
    assert.equal(first.payload.channels[0].health, 'connected');
    await h.settleChecks();
    assert.equal(h.getSecret('bridge_token_guest'), 'guest-token');
    const terminalResponse = await h.invoke('GET', '/api/bridge/channels');
    assert.equal(terminalResponse.payload.channels[0].status, terminal);
    assert.equal(terminalResponse.payload.channels[0].participant_terminal_status, terminal);
    assert.equal(h.getSecret('bridge_token_guest'), 'guest-token');
    const removed = await h.invoke('GET', '/api/bridge/channels');
    assert.equal(removed.payload.channels.length, 0);
    assert.equal(JSON.parse(h.getSecret('bridge_channels')).length, 0);
    assert.equal(h.getSecret('bridge_token_guest'), null);
  });
}

test('participant validation is nonblocking, deduplicated and bounded; timeout retains the token', async () => {
  const aborts = [];
  let checks = 0;
  const h = createRouteHarness(async (url, options) => {
    if (url.endsWith('/mine')) return jsonResponse(200, []);
    checks++;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  }, { setTimeout(callback, delay) {
    assert.equal(delay, 4000);
    aborts.push(callback);
    return { unref() {} };
  } });
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.setSecret('bridge_token_guest', 'guest-token');
  await h.setSecret('bridge_channels', JSON.stringify([{ id: 'guest', role: 'participant' }]));
  assert.equal((await h.invoke('GET', '/api/bridge/channels')).payload.channels.length, 1);
  assert.equal((await h.invoke('GET', '/api/bridge/channels')).payload.channels.length, 1);
  assert.equal(checks, 1);
  aborts.forEach(abort => abort());
  await h.settleChecks();
  assert.equal(h.getSecret('bridge_token_guest'), 'guest-token');
  assert.equal(JSON.parse(h.getSecret('bridge_channels'))[0].participant_terminal_status, undefined);
});

test('transient and ambiguous relay errors never remove participant membership', async () => {
  for (const response of [jsonResponse(500, { error: 'closed' }), jsonResponse(401, { error: 'Unauthorized' }),
    jsonResponse(404, { error: 'Not found' }), { async json() { throw new Error('bad JSON'); } }]) {
    const h = createRouteHarness(async url => url.endsWith('/mine') ? jsonResponse(200, []) : response);
    await h.setSecret('sivants-jwt', 'owner-jwt');
    await h.setSecret('bridge_token_guest', 'guest-token');
    await h.setSecret('bridge_channels', JSON.stringify([{ id: 'guest', role: 'participant' }]));
    await h.invoke('GET', '/api/bridge/channels');
    await h.settleChecks();
    assert.equal(h.getSecret('bridge_token_guest'), 'guest-token');
    assert.equal(JSON.parse(h.getSecret('bridge_channels'))[0].participant_terminal_status, undefined);
  }
});

test('a validation result for an old token cannot invalidate a rejoined guest', async () => {
  let finish;
  const h = createRouteHarness(async url => {
    if (url.endsWith('/mine')) return jsonResponse(200, []);
    if (url.endsWith('/join')) return jsonResponse(200, {});
    return new Promise(resolve => { finish = resolve; });
  });
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.setSecret('bridge_token_guest', 'old-token');
  await h.setSecret('bridge_channels', JSON.stringify([{ id: 'guest', role: 'participant' }]));
  await h.invoke('GET', '/api/bridge/channels');
  await h.invoke('POST', '/api/bridge/channels/:id/join', { params: { id: 'guest' }, body: { token: 'new-token' } });
  finish(jsonResponse(401, { error: 'Token revoked' }));
  await h.settleChecks();
  assert.equal(h.getSecret('bridge_token_guest'), 'new-token');
  assert.equal(JSON.parse(h.getSecret('bridge_channels'))[0].participant_terminal_status, undefined);
});

test('terminal participant cards display the relay state and skip live detail requests', async () => {
  for (const terminal of ['closed', 'revoked', 'expired']) {
    const h = createPanelHarness(url => {
      assert.equal(url, '/api/bridge/channels');
      return jsonResponse(200, { channels: [{ id: 'guest', role: 'participant',
        status: terminal, participant_terminal_status: terminal, health: 'revoked' }], stale: false });
    });
    await h.controls.fetchChannels();
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(h.controls.store.channels[0].health, terminal);
    assert.match(h.root.innerHTML, /relay confirmed this connection has ended/);
    assert.match(h.root.innerHTML, new RegExp(terminal === 'closed' ? 'Channel closed' : `Participation ${terminal}`));
    assert.doesNotMatch(h.root.innerHTML, /onclick="bridgePanel.openChannel/);
  }
});

test('expired credentials from a message read follow the terminal-card lifecycle', async () => {
  const h = createRouteHarness(async url => url.endsWith('/mine') ? jsonResponse(200, [])
    : jsonResponse(403, { error: 'Token expired' }));
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.setSecret('bridge_token_guest', 'guest-token');
  await h.setSecret('bridge_channels', JSON.stringify([{ id: 'guest', role: 'participant' }]));
  const rejected = await h.invoke('GET', '/api/bridge/channels/:id/messages', { params: { id: 'guest' } });
  assert.equal(rejected.statusCode, 403);
  assert.equal(h.getSecret('bridge_token_guest'), 'guest-token');
  assert.equal((await h.invoke('GET', '/api/bridge/channels')).payload.channels[0].participant_terminal_status, 'expired');
  assert.equal((await h.invoke('GET', '/api/bridge/channels')).payload.channels.length, 0);
  assert.equal(h.getSecret('bridge_token_guest'), null);
});

test('joining again clears a previously displayed terminal state', async () => {
  const h = createRouteHarness(async url => url.endsWith('/mine') ? jsonResponse(200, []) : jsonResponse(200, {}));
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.setSecret('bridge_token_guest', 'old-token');
  await h.setSecret('bridge_channels', JSON.stringify([{ id: 'guest', role: 'participant', status: 'expired',
    participant_terminal_status: 'expired', participant_terminal_delivered: true }]));
  await h.invoke('POST', '/api/bridge/channels/:id/join', { params: { id: 'guest' }, body: { token: 'new-token' } });
  const response = await h.invoke('GET', '/api/bridge/channels');
  await h.settleChecks();
  assert.equal(response.payload.channels[0].health, 'connected');
  assert.equal(response.payload.channels[0].participant_terminal_status, undefined);
  assert.equal(h.getSecret('bridge_token_guest'), 'new-token');
});

test('relay list expands a four-channel cache to eleven and preserves device-local state', async () => {
  const relay = Array.from({ length: 11 }, (_, index) => relayChannel(index + 1));
  const h = createRouteHarness(async (url, options) => {
    assert.equal(url, 'https://api.sivants.test/bridge/channels/mine');
    assert.equal(options.headers.Authorization, 'Bearer owner-jwt');
    return jsonResponse(200, relay);
  });
  const cached = Array.from({ length: 4 }, (_, index) => ({
    id: `channel-${index + 1}`,
    topic: `Cached topic ${index + 1}`,
    purpose: `Cached purpose ${index + 1}`,
    draft: index < 2 ? { body: `Draft ${index + 1}` } : null,
    messages: index < 2 ? [{ id: `message-${index + 1}`, content: 'cached' }] : [],
    seen_ids: index < 2 ? [`message-${index + 1}`] : [],
    participants: [{ id: `participant-${index + 1}` }],
  }));
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.setSecret('bridge_channels', JSON.stringify(cached));
  for (let index = 1; index <= 4; index += 1) {
    await h.setSecret(`bridge_token_channel-${index}`, `token-${index}`);
  }

  const response = await h.invoke('GET', '/api/bridge/channels');
  const payload = plain(response.payload);

  assert.equal(response.statusCode, 200);
  assert.equal(payload.stale, false);
  assert.equal(payload.channels.length, 11);
  assert.deepEqual(payload.channels.map(channel => channel.id), relay.map(channel => channel.id));
  assert.equal(payload.channels[0].topic, 'Relay channel 1');
  assert.equal(payload.channels[0].purpose, 'Relay purpose 1');
  assert.equal(payload.channels[0].draft.body, 'Draft 1');
  assert.equal(payload.channels[0].messages[0].id, 'message-1');
  assert.deepEqual(payload.channels[0].seen_ids, ['message-1']);
  assert.equal(payload.channels[0].status, 'joined');
  assert.equal(payload.channels[0].health, 'connected');
  assert.equal(payload.channels[0].session_exchanges_used, 1);
  assert.equal(payload.channels.filter(channel => channel.needs_reconnect).length, 3);
  assert.equal(h.getSecret('bridge_token_channel-1'), null);
  assert.equal(h.getSecret('bridge_token_channel-5'), null);
  assert.equal(h.writes.every(write => write.key === 'bridge_channels'), true);

  const persisted = JSON.parse(h.getSecret('bridge_channels'));
  assert.equal(persisted.length, 11);
  assert.equal(persisted[1].draft.body, 'Draft 2');
  assert.equal(persisted[1].messages[0].id, 'message-2');
  assert.equal(persisted.some(channel => 'needs_reconnect' in channel), false);
});

test('a successful relay response drops cached channels omitted by the relay', async () => {
  const h = createRouteHarness(async () => jsonResponse(200, [relayChannel(1)]));
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.setSecret('bridge_channels', JSON.stringify([
    { id: 'channel-1', draft: { body: 'keep' } },
    { id: 'channel-gone', draft: { body: 'must not resurrect' } },
  ]));
  await h.setSecret('bridge_token_channel-1', 'token-1');
  await h.setSecret('bridge_token_channel-gone', 'token-gone');

  const response = await h.invoke('GET', '/api/bridge/channels');
  const payload = plain(response.payload);
  const persisted = JSON.parse(h.getSecret('bridge_channels'));

  assert.deepEqual(payload.channels.map(channel => channel.id), ['channel-1']);
  assert.deepEqual(persisted.map(channel => channel.id), ['channel-1']);
  assert.equal(payload.channels[0].draft.body, 'keep');
  assert.equal(h.getSecret('bridge_token_channel-1'), null);
  assert.equal(h.getSecret('bridge_token_channel-gone'), null);
  assert.deepEqual(h.deletes, ['bridge_token_channel-1', 'bridge_token_channel-gone']);
});

test('relay failure returns the untouched cached list with an explicit stale flag', async () => {
  const h = createRouteHarness(async () => {
    throw new Error('relay unavailable');
  });
  const cached = [
    { id: 'cached-a', topic: 'Saved A', draft: { body: 'still here' } },
    { id: 'cached-b', topic: 'Saved B', messages: [{ id: 'saved-message' }] },
  ];
  const originalCache = JSON.stringify(cached);
  await h.setSecret('sivants-jwt', 'owner-jwt');
  await h.setSecret('bridge_channels', originalCache);
  await h.setSecret('bridge_token_cached-a', 'token-a');

  const response = await h.invoke('GET', '/api/bridge/channels');
  const payload = plain(response.payload);

  assert.equal(response.statusCode, 200);
  assert.equal(payload.stale, true);
  assert.equal(payload.stale_reason, 'relay_unavailable');
  assert.deepEqual(payload.channels.map(channel => channel.id), ['cached-a', 'cached-b']);
  assert.equal(payload.channels[0].draft.body, 'still here');
  assert.equal(payload.channels[1].messages[0].id, 'saved-message');
  assert.equal(payload.channels[1].needs_reconnect, true);
  assert.equal(h.getSecret('bridge_channels'), originalCache);
  assert.equal(h.writes.length, 0);
});

test('missing or rejected owner credentials still report a genuine session expiry', async () => {
  const noAuth = createRouteHarness(async () => {
    throw new Error('fetch must not run without owner auth');
  });
  await noAuth.setSecret('bridge_channels', JSON.stringify([{ id: 'cached-a' }]));

  const missingResponse = await noAuth.invoke('GET', '/api/bridge/channels');
  assert.equal(missingResponse.statusCode, 401);
  assert.equal(missingResponse.payload.code, 'bridge_session_expired');

  const rejected = createRouteHarness(async () => jsonResponse(403, { error: 'invalid_owner_token' }));
  await rejected.setSecret('sivants-jwt', 'rejected-owner-jwt');
  const rejectedResponse = await rejected.invoke('GET', '/api/bridge/channels');
  assert.equal(rejectedResponse.statusCode, 403);
  assert.equal(rejectedResponse.payload.error, 'invalid_owner_token');
});

function createPanelHarness(routeResponse) {
  const root = { innerHTML: '', style: {}, appendChild() {} };
  const elements = new Map([['bridge-panel-root', root]]);
  const fetchCalls = [];
  const document = {
    hidden: false,
    head: { appendChild() {} },
    getElementById(id) { return elements.get(id) || null; },
    createElement(tagName) {
      return {
        tagName,
        id: '',
        style: {},
        textContent: '',
        innerHTML: '',
        appendChild() {},
      };
    },
  };
  const window = { showToast() {} };
  const context = vm.createContext({
    AbortController,
    Date,
    EventSource: class { close() {} },
    JSON,
    Math,
    Promise,
    Set,
    String,
    clearInterval,
    clearTimeout,
    console: { warn() {}, info() {}, error() {} },
    document,
    fetch: async (url, options = {}) => {
      fetchCalls.push({ url, options });
      return routeResponse(url, options);
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: { clipboard: { writeText() {} } },
    setInterval,
    setTimeout,
    window,
  });
  const instrumented = bridgePanelSource.replace(
    'g.bridgePanel = bridgePanel;',
    `g.bridgePanel = bridgePanel;
     g.__bridgePanel5905 = {
       fetchChannels: _fetchChannels,
       channelCardHtml: _channelCardHtml,
       store: _store,
       ui: _ui,
     };`,
  );
  vm.runInContext(instrumented, context, { filename: 'bridge-panel.js' });
  return {
    controls: window.__bridgePanel5905,
    fetchCalls,
    root,
  };
}

test('the panel renders stale-cache status and skips calls for channels needing reconnect', async () => {
  const channels = [
    { ...relayChannel(1), needs_reconnect: false },
    { ...relayChannel(2), needs_reconnect: true },
  ];
  const h = createPanelHarness((url) => {
    assert.equal(url, '/api/bridge/channels');
    return jsonResponse(200, { channels, stale: true });
  });

  const result = await h.controls.fetchChannels();

  assert.equal(result, true);
  assert.equal(h.controls.ui.state, 'list');
  assert.equal(h.controls.ui.channelListStale, true);
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.controls.store.channels.length, 2);
  assert.equal(h.controls.store.channels[0].needsReconnect, false);
  assert.equal(h.controls.store.channels[1].needsReconnect, true);
  assert.match(h.root.innerHTML, /data-bridge-list-stale="true"/);
  assert.match(h.root.innerHTML, /Channel list may be out of date/);
  assert.equal((h.root.innerHTML.match(/data-bridge-needs-reconnect="true"/g) || []).length, 1);
  assert.match(h.root.innerHTML, /Reconnect on this device/);
  assert.match(h.root.innerHTML, />Re-invite<\/button>/);
  assert.match(h.root.innerHTML, />Delete<\/button>/);
});

test('the panel fetches live details only for channels with a local connection', async () => {
  const channels = [
    { ...relayChannel(1), needs_reconnect: false },
    { ...relayChannel(2), needs_reconnect: true },
  ];
  const h = createPanelHarness((url) => {
    if (url === '/api/bridge/channels') return jsonResponse(200, { channels, stale: false });
    if (url === '/api/bridge/channels/channel-1/messages') return jsonResponse(200, { messages: [] });
    if (url === '/api/bridge/channels/channel-1/participants') return jsonResponse(200, { participants: [] });
    throw new Error(`unexpected per-channel request: ${url}`);
  });

  const result = await h.controls.fetchChannels();

  assert.equal(result, true);
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.fetchCalls.some(call => call.url.includes('/channel-2/')), false);
  assert.equal(h.controls.store.channels.length, 2);
  assert.equal(h.controls.store.channels[1].needsReconnect, true);
  assert.equal(h.controls.ui.channelListStale, false);
  assert.doesNotMatch(h.root.innerHTML, /data-bridge-list-stale="true"/);
});

test('an unchanged relay list does not rewrite the encrypted channel list and reuses its channel token', async () => {
  const h = createRouteHarness(async (url) => {
    if (url.endsWith('/mine')) return jsonResponse(200, [relayChannel(1)]);
    if (url.endsWith('/messages')) return jsonResponse(200, { messages: [] });
    if (url.endsWith('/participants')) return jsonResponse(200, { participants: [] });
    throw new Error(`unexpected Bridge request: ${url}`);
  });
  await h.setSecret('sivants-jwt', 'owner-jwt');

  await h.invoke('GET', '/api/bridge/channels');
  const writesAfterFirstList = h.writes.length;
  await h.invoke('GET', '/api/bridge/channels');
  assert.equal(h.writes.length, writesAfterFirstList, 'unchanged reconciliation must not re-save the vault');

  const tokenHarness = createRouteHarness(async () => jsonResponse(200, { messages: [], participants: [] }));
  await tokenHarness.setSecret('bridge_token_channel-1', 'participant-token');
  await tokenHarness.invoke('GET', '/api/bridge/channels/:id/messages', { params: { id: 'channel-1' } });
  await tokenHarness.invoke('GET', '/api/bridge/channels/:id/participants', { params: { id: 'channel-1' } });
  assert.equal(tokenHarness.reads.filter(key => key === 'bridge_token_channel-1').length, 1);
});

test('channel cards use the channel name and the joined participant display name', async () => {
  const h = createPanelHarness((url) => {
    if (url === '/api/bridge/channels') return jsonResponse(200, {
      channels: [{ id: 'invite', name: 'Design review', participant_status: 'invited', health: 'invite-pending' }],
      stale: false,
    });
    if (url.endsWith('/messages')) return jsonResponse(200, { messages: [] });
    if (url.endsWith('/participants')) return jsonResponse(200, {
      participants: [
        { id: 'owner', role: 'owner', display_name: 'Orbit owner' },
        { id: 'mira', role: 'participant', display_name: 'Mira Santos', org_label: 'Northstar' },
      ],
    });
    throw new Error(`unexpected Bridge request: ${url}`);
  });

  await h.controls.fetchChannels();

  assert.match(h.root.innerHTML, /Design review/);
  assert.match(h.root.innerHTML, /Mira Santos/);
  assert.match(h.root.innerHTML, /Northstar/);
  assert.match(h.root.innerHTML, /invite pending/);
  assert.doesNotMatch(h.root.innerHTML, /Counterpart Claude|Claude Claude/);
  assert.doesNotMatch(h.root.innerHTML, /reply waiting/);
});

test('reply waiting requires an unread latest message from the other participant', async () => {
  const h = createPanelHarness((url) => {
    if (url === '/api/bridge/channels') return jsonResponse(200, {
      channels: [{ id: 'quiet', name: 'Quiet channel', health: 'waiting' }], stale: false,
    });
    if (url.endsWith('/messages')) return jsonResponse(200, { messages: [] });
    if (url.endsWith('/participants')) return jsonResponse(200, { participants: [] });
    throw new Error(`unexpected Bridge request: ${url}`);
  });

  await h.controls.fetchChannels();

  assert.doesNotMatch(h.root.innerHTML, /reply waiting/);
  assert.match(h.root.innerHTML, /connected/);
  assert.match(h.root.innerHTML, /Invite pending - no one has joined yet/);
});

test('reply waiting is shown for a latest unread message from the other participant', async () => {
  const h = createPanelHarness((url) => {
    if (url === '/api/bridge/channels') return jsonResponse(200, {
      channels: [{ id: 'reply', name: 'Reply channel', health: 'waiting' }], stale: false,
    });
    if (url.endsWith('/messages')) return jsonResponse(200, {
      messages: [{ id: 'incoming', side: 'them', content: 'Please review this.' }],
    });
    if (url.endsWith('/participants')) return jsonResponse(200, { participants: [] });
    throw new Error(`unexpected Bridge request: ${url}`);
  });

  await h.controls.fetchChannels();

  assert.match(h.root.innerHTML, /reply waiting/);
});
