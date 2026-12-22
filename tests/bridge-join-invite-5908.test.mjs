import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const bridgePanelSource = await readFile(
  new URL('../src/modules/bridge-panel.js', import.meta.url),
  'utf8',
);

function response(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
  };
}

function createHarness() {
  const root = { innerHTML: '', style: {}, appendChild() {} };
  const elements = new Map([['bridge-panel-root', root]]);
  const fetchCalls = [];
  const clipboardWrites = [];
  const toasts = [];
  const document = {
    hidden: false,
    head: { appendChild() {} },
    getElementById(id) { return elements.get(id) || null; },
    createElement() {
      return {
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
      if (url === '/api/bridge/channels/channel-1/join') {
        return response(200, {
          topic: 'Joined channel',
          session_budget: 20,
          session_exchanges_used: 0,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    EventSource: class { close() {} },
    AbortController,
    Date,
    JSON,
    Math,
    Number,
    Promise,
    Set,
    String,
    URL,
    clearInterval,
    clearTimeout,
    console: { warn() {}, info() {}, error() {} },
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: {
      clipboard: {
        writeText(value) { clipboardWrites.push(value); },
      },
    },
    setInterval,
    setTimeout,
  });
  const instrumented = bridgePanelSource.replace(
    'g.bridgePanel = bridgePanel;',
    `g.bridgePanel = bridgePanel;
     g.__bridgeJoin5908 = {
       render,
       store: _store,
       ui: _ui,
     };`,
  );
  vm.runInContext(instrumented, context, { filename: 'bridge-panel.js' });

  return {
    bridgePanel: window.bridgePanel,
    clipboardWrites,
    controls: window.__bridgeJoin5908,
    elements,
    fetchCalls,
    root,
    toasts,
  };
}

function setJoinFields(harness, { channelId = 'channel-1', token = '' } = {}) {
  harness.elements.set('br-join-id', { value: channelId });
  harness.elements.set('br-join-token', { value: token, focus() {} });
  harness.elements.set('br-join-error', { textContent: '', style: { display: 'none' } });
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

test('join dialog retains separate fields and advertises full-link paste', () => {
  const h = createHarness();

  h.bridgePanel.joinChannel();

  assert.match(h.root.innerHTML, /id="br-join-id"/);
  assert.match(h.root.innerHTML, /id="br-join-token"/);
  assert.match(h.root.innerHTML, /full invite link/);
  assert.match(h.root.innerHTML, /Orbit extracts the token for you/);
});

test('join submission extracts the token from a full invite link', async () => {
  const h = createHarness();
  h.controls.ui.modal = { type: 'join' };
  setJoinFields(h, {
    token: 'https://bridge.sivants.com/join/test-invite-token',
  });

  h.bridgePanel.modalSubmit();
  await settle();

  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].url, '/api/bridge/channels/channel-1/join');
  assert.deepEqual(
    JSON.parse(h.fetchCalls[0].options.body),
    { token: 'test-invite-token' },
  );
  assert.equal(h.toasts.at(-1)?.message, 'Joined channel');
});

test('join submission keeps the raw-token path working', async () => {
  const h = createHarness();
  h.controls.ui.modal = { type: 'join' };
  setJoinFields(h, { token: 'test-invite-token' });

  h.bridgePanel.modalSubmit();
  await settle();

  assert.deepEqual(
    JSON.parse(h.fetchCalls[0].options.body),
    { token: 'test-invite-token' },
  );
});

test('join submission explains that the full link does not contain a channel id', () => {
  const h = createHarness();
  h.controls.ui.modal = { type: 'join' };
  setJoinFields(h, {
    channelId: '',
    token: 'https://bridge.sivants.com/join/test-invite-token',
  });

  h.bridgePanel.modalSubmit();

  assert.equal(h.fetchCalls.length, 0);
  assert.match(h.elements.get('br-join-error').textContent, /link contains only the token/i);
});

test('participants view exposes a standalone token copy without changing link copy', () => {
  const h = createHarness();
  h.controls.store.channels.push({
    id: 'channel-1',
    topic: 'Invite verification',
    counterpart: { name: 'Counterpart', org: '', initial: 'C' },
    health: 'connected',
    budget: { used: 0, total: 20 },
    messages: [],
    participants: [],
    vaultToken: 'test-invite-token',
  });
  h.controls.ui.activeChannelId = 'channel-1';
  h.controls.ui.state = 'participants';

  h.controls.render();

  assert.match(h.root.innerHTML, /id="br-invite-token-display"/);
  assert.match(h.root.innerHTML, />Invite Token</);
  h.bridgePanel.copyInviteToken();
  h.bridgePanel.copyInviteLink();
  assert.deepEqual(h.clipboardWrites, [
    'test-invite-token',
    'https://bridge.sivants.com/join/test-invite-token',
  ]);
});
