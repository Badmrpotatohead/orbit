import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const bridgePanelPath = new URL('../src/modules/bridge-panel.js', import.meta.url);
const bridgePanelSource = await readFile(bridgePanelPath, 'utf8');

function jsonResponse(status, data = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
  };
}

function createHarness(routeResponse) {
  const root = { innerHTML: '', style: {}, appendChild() {} };
  const elements = new Map([['bridge-panel-root', root]]);
  const fetchCalls = [];
  const toasts = [];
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
  const window = {
    showToast(message, type) { toasts.push({ message, type }); },
  };
  const context = vm.createContext({
    window,
    document,
    fetch: async (url, options = {}) => {
      fetchCalls.push({ url, options });
      return routeResponse(url, options);
    },
    EventSource: class {
      close() {}
    },
    AbortController,
    Date,
    JSON,
    Math,
    Promise,
    Set,
    String,
    clearInterval,
    clearTimeout,
    console: { warn() {}, info() {}, error() {} },
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: { clipboard: { writeText() {} } },
    setInterval,
    setTimeout,
  });
  const instrumented = bridgePanelSource.replace(
    'g.bridgePanel = bridgePanel;',
    `g.bridgePanel = bridgePanel;
     g.__bridgePanel5904 = {
     fetchChannels: _fetchChannels,
      channelCardHtml: _channelCardHtml,
       normalizeChannel: _normalizeChannel,
       logHtml: _logHtml,
       store: _store,
       ui: _ui,
     };`,
  );
  vm.runInContext(instrumented, context, { filename: 'bridge-panel.js' });

  return {
    bridgePanel: window.bridgePanel,
    controls: window.__bridgePanel5904,
    elements,
    fetchCalls,
    root,
    toasts,
  };
}

function channel(id) {
  return {
    id,
    topic: `Topic ${id}`,
    counterpart: { name: `Counterpart ${id}`, org: 'Example', initial: id[0] },
    session_budget: 20,
    session_exchanges_used: 0,
  };
}

async function settlePromises() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

test('per-channel 401s keep the panel list usable and render unavailable channels', async () => {
  const channels = [channel('healthy-a'), channel('stale-a'), channel('healthy-b'), channel('stale-b')];
  const h = createHarness((url) => {
    if (url === '/api/bridge/channels') return jsonResponse(200, { channels });
    if (/\/channels\/stale-[ab]\/(?:messages|participants)$/.test(url)) {
      return jsonResponse(401, { error: 'stale_participation' });
    }
    if (url.endsWith('/messages')) return jsonResponse(200, { messages: [] });
    if (url.endsWith('/participants')) return jsonResponse(200, { participants: [] });
    throw new Error(`Unexpected Bridge request: ${url}`);
  });

  const result = await h.controls.fetchChannels();

  assert.equal(result, true);
  assert.equal(h.controls.ui.state, 'list');
  assert.equal(h.controls.ui.connStatus, 'connecting');
  assert.equal(h.controls.store.channels.length, 4);
  assert.deepEqual(
    h.controls.store.channels.filter(item => item.unavailable).map(item => item.id),
    ['stale-a', 'stale-b'],
  );
  assert.deepEqual(
    h.controls.store.channels.filter(item => !item.unavailable).map(item => item.id),
    ['healthy-a', 'healthy-b'],
  );
  assert.equal((h.root.innerHTML.match(/data-bridge-channel-id=/g) || []).length, 4);
  assert.equal((h.root.innerHTML.match(/data-bridge-unavailable="true"/g) || []).length, 2);
  assert.match(h.root.innerHTML, /Participation expired/);
  assert.match(h.root.innerHTML, />Re-invite<\/button>/);
  assert.match(h.root.innerHTML, />Delete<\/button>/);
});

test('401 on the channels list expires the Bridge panel session', async () => {
  const h = createHarness((url) => {
    assert.equal(url, '/api/bridge/channels');
    return jsonResponse(401, { error: 'bridge_session_expired' });
  });

  const result = await h.controls.fetchChannels();

  assert.equal(result, undefined);
  assert.equal(h.controls.ui.state, 'invalid-token');
  assert.equal(h.controls.ui.connStatus, 'invalid-token');
  assert.equal(h.fetchCalls.length, 1);
  assert.match(h.root.innerHTML, /Session expired/);
});

test('openChannel rejects missing ids before lookup and issues no fetches', () => {
  const h = createHarness(() => {
    throw new Error('openChannel with no id must not fetch');
  });

  h.bridgePanel.openChannel(undefined);
  h.bridgePanel.openChannel('');

  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.controls.ui.state, 'list');
  assert.equal(h.controls.ui.activeChannelId, null);
});

test('create response without an id stays on the list and opens no phantom channel', async () => {
  const h = createHarness((url, options) => {
    assert.equal(url, '/api/bridge/channels');
    assert.equal(options.method, 'POST');
    return jsonResponse(200, { topic: 'Missing server id' });
  });
  h.elements.set('br-nc-topic', { value: 'Missing server id' });
  h.elements.set('br-nc-purpose', { value: '' });
  h.elements.set('br-nc-ground-rules', { value: '' });
  h.elements.set('br-nc-name', { value: '' });
  h.elements.set('br-nc-org', { value: '' });
  h.elements.set('br-nc-budget', { value: '20' });
  h.controls.ui.modal = { type: 'new-channel' };
  let openCalls = 0;
  h.bridgePanel.openChannel = () => { openCalls += 1; };

  h.bridgePanel.modalSubmit();
  await settlePromises();

  assert.equal(h.controls.store.channels.length, 0);
  assert.equal(openCalls, 0);
  assert.equal(h.controls.ui.state, 'list');
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls.some(call => call.url.includes('/undefined/')), false);
  assert.equal(h.toasts.at(-1)?.type, 'error');
  assert.match(h.toasts.at(-1)?.message || '', /no channel ID/i);
});

test('re-invite creates a guest invite and renders link and channel copy actions', async () => {
  const h = createHarness((url, options) => {
    assert.equal(url, '/api/bridge/channels/legacy/invites');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), {});
    return jsonResponse(201, {
      channel_id: 'legacy',
      guest_invite_link: 'https://bridge.sivants.com/join/fresh-guest-token',
    });
  });
  h.controls.store.channels = [{
    ...channel('legacy'),
    unavailable: true,
    health: 'unavailable',
    budget: { used: 0, total: 20 },
    invite: { token: '(loading)', expires: '', grant: 'read-only' },
    unread: 0,
    messages: [],
    participants: [],
  }];

  await h.bridgePanel.reInvite('legacy');

  assert.equal(h.fetchCalls.length, 1);
  assert.match(h.root.innerHTML, /https:\/\/bridge\.sivants\.com\/join\/fresh-guest-token/);
  assert.match(h.root.innerHTML, /Channel ID: <code>legacy<\/code>/);
  assert.match(h.root.innerHTML, /Copy guest link/);
  assert.match(h.root.innerHTML, /Copy channel ID/);
});

test('legacy shared-invite channels disclose the historical Owner attribution', () => {
  const h = createHarness(() => jsonResponse(200));
  const legacy = h.controls.normalizeChannel({
    ...channel('legacy-attribution'),
    legacy_shared_invite: true,
    legacy_attribution_before: '2026-10-08T00:00:00.000Z',
    messages: [],
    participants: [],
  }, {});

  assert.match(
    h.controls.logHtml(legacy, false),
    /Messages before 2026-10-08 may show the guest as Owner - this channel used a shared invite\./,
  );
});
