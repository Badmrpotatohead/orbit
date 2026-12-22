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
      if (url === '/api/bridge/channels' && options.method === 'POST') {
        const payload = JSON.parse(options.body);
        return response(200, {
          channel: {
            id: 'budget-channel',
            ...payload,
            session_exchanges_used: 0,
          },
          participant: {
            id: 'owner-participant',
            display_name: 'Owner',
            is_owner: true,
          },
        });
      }
      if (url === '/api/bridge/channels') {
        return response(200, { channels: [] });
      }
      if (url.endsWith('/messages')) return response(200, { messages: [] });
      if (url.endsWith('/participants')) return response(200, { participants: [] });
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
    clearInterval,
    clearTimeout,
    console: { warn() {}, info() {}, error() {} },
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: { clipboard: { writeText() {} } },
    setInterval,
    setTimeout,
  });
  vm.runInContext(bridgePanelSource, context, { filename: 'bridge-panel.js' });

  return { bridgePanel: window.bridgePanel, elements, fetchCalls, root, toasts };
}

function setNewChannelFields(harness, budget) {
  harness.elements.set('br-nc-topic', { value: 'Budget verification', focus() {} });
  harness.elements.set('br-nc-purpose', { value: 'Confirm non-default session budgets' });
  harness.elements.set('br-nc-ground-rules', { value: 'Keep the existing fields intact' });
  harness.elements.set('br-nc-name', { value: 'Counterpart' });
  harness.elements.set('br-nc-org', { value: 'Example Org' });
  harness.elements.set('br-nc-budget', { value: budget });
  harness.elements.set('br-nc-error', { textContent: '', style: { display: 'none' } });
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

test('new-channel dialog visibly exposes an editable default session budget', () => {
  const h = createHarness();

  h.bridgePanel.newChannel();

  assert.match(h.root.innerHTML, />Session budget</);
  assert.match(
    h.root.innerHTML,
    /id="br-nc-budget" type="number" min="1" step="1" value="20"/,
  );
});

test('new-channel creation sends a non-default budget with all existing fields', async () => {
  const h = createHarness();
  setNewChannelFields(h, '47');
  h.bridgePanel.newChannel();
  setNewChannelFields(h, '47');
  let openedChannelId = null;
  h.bridgePanel.openChannel = channelId => { openedChannelId = channelId; };

  h.bridgePanel.modalSubmit();
  await settle();

  const createCall = h.fetchCalls.find(
    call => call.url === '/api/bridge/channels' && call.options.method === 'POST',
  );
  assert.ok(createCall);
  assert.deepEqual(JSON.parse(createCall.options.body), {
    topic: 'Budget verification',
    session_budget: 47,
    purpose: 'Confirm non-default session budgets',
    ground_rules: 'Keep the existing fields intact',
    counterpart: { name: 'Counterpart', org: 'Example Org' },
  });
  assert.equal(openedChannelId, 'budget-channel');
  assert.equal(h.toasts.at(-1)?.message, 'Channel created');
});

test('new-channel creation refuses invalid session budgets before fetch', () => {
  const h = createHarness();
  h.bridgePanel.newChannel();
  setNewChannelFields(h, '0');

  h.bridgePanel.modalSubmit();

  assert.equal(h.fetchCalls.length, 0);
  assert.match(
    h.elements.get('br-nc-error').textContent,
    /whole number of at least 1/i,
  );
});
