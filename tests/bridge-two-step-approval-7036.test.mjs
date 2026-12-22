import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const mcpSource = await readFile(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
const panelSource = await readFile(new URL('../src/modules/bridge-panel.js', import.meta.url), 'utf8');

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
  };
}

function makePanelHarness(routeResponse) {
  const rootElement = { innerHTML: '', style: {}, appendChild() {} };
  const fetchCalls = [];
  const listeners = new Map();
  class FakeEventSource {
    constructor(url) {
      this.url = url;
    }
    addEventListener(name, listener) { listeners.set(name, listener); }
    close() {}
  }
  const document = {
    hidden: false,
    head: { appendChild() {} },
    addEventListener() {},
    getElementById(id) { return id === 'bridge-panel-root' ? rootElement : null; },
    createElement() { return { id: '', style: {}, textContent: '', innerHTML: '', appendChild() {} }; },
  };
  const toasts = [];
  const window = { showToast(message, type) { toasts.push({ message, type }); } };
  const context = vm.createContext({
    AbortController,
    Date,
    EventSource: FakeEventSource,
    JSON,
    Math,
    Promise,
    Set,
    String,
    URL,
    clearInterval() {},
    clearTimeout() {},
    console: { warn() {}, info() {}, error() {} },
    document,
    encodeURIComponent,
    fetch: async (url, options = {}) => {
      fetchCalls.push({ url, options });
      return routeResponse(url, options);
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: { clipboard: { writeText() {} } },
    setInterval() { return 1; },
    setTimeout() { return 1; },
    window,
  });
  const instrumented = panelSource.replace(
    'g.bridgePanel = bridgePanel;',
    `g.bridgePanel = bridgePanel;
     g.__bridgeTwoStep7036 = {
       connectSSE: _connectSSE,
       fetchMessages: _fetchMessages,
       handlePendingDraft: _handlePendingDraft,
       logEntryHtml: _logEntryHtml,
       normalizeChannel: _normalizeChannel,
       outboxHtml: _outboxHtml,
       render,
       store: _store,
       ui: _ui,
     };`,
  );
  vm.runInContext(instrumented, context, { filename: 'bridge-panel.js' });
  return {
    bridgePanel: window.bridgePanel,
    controls: window.__bridgeTwoStep7036,
    fetchCalls,
    listeners,
    rootElement,
    toasts,
  };
}

function panelChannel(h) {
  const channel = h.controls.normalizeChannel({
    id: 'channel-7036',
    topic: 'Approval contract',
    counterpart: { name: 'Counterpart', org: 'Sivants' },
    session_budget: 20,
    session_exchanges_used: 0,
    messages: [],
  }, {});
  h.controls.store.channels = [channel];
  h.controls.ui.activeChannelId = channel.id;
  h.controls.ui.state = 'stream';
  h.controls.ui.connStatus = 'sse';
  return channel;
}

test('relay tools expose and enforce the two-step approval contract', () => {
  const toolNames = extractBuiltInMcpToolNames(repoRoot);
  assert.ok(toolNames.includes('relay_confirm'));
  assert.ok(MCP_WRITE_TOOL_NAMES.has('relay_post'));
  assert.ok(MCP_WRITE_TOOL_NAMES.has('relay_confirm'));

  const postHandler = mcpSource.slice(
    mcpSource.indexOf("if (name === 'relay_post')"),
    mcpSource.indexOf("if (name === 'relay_confirm')"),
  );
  assert.match(postHandler, /\/messages\/pending`/);
  assert.doesNotMatch(postHandler, /\/messages`/);
  assert.match(postHandler, /pending_id:\s*pendingId[\s\S]*content:[\s\S]*artifact_type:[\s\S]*status:\s*'pending_approval'/);

  const confirmHandler = mcpSource.slice(
    mcpSource.indexOf("if (name === 'relay_confirm')"),
    mcpSource.indexOf("if (name === 'relay_history')"),
  );
  assert.match(confirmHandler, /args\.user_confirmed !== true/);
  assert.match(confirmHandler, /messages\/\$\{encodeURIComponent\(pendingId\)\}\/confirm/);
  assert.match(confirmHandler, /body:\s*\{ user_confirmed: true \}/);
  assert.match(mcpSource, /show the returned content exactly to the user and receive an explicit yes/);
});

test('the panel receives named pending events and renders Approve and Discard controls', () => {
  const h = makePanelHarness(() => jsonResponse(200, {}));
  const channel = panelChannel(h);

  h.controls.connectSSE(channel.id);
  assert.ok(h.listeners.has('pending_message'));
  h.listeners.get('pending_message')({
    data: JSON.stringify({
      id: 'pending-7036',
      content: 'Show this exact draft',
      artifact_type: 'proposal',
    }),
  });

  assert.equal(h.controls.ui.state, 'draft');
  assert.equal(channel.draft.pending_id, 'pending-7036');
  assert.equal(channel.draft.body, 'Show this exact draft');
  assert.match(h.rootElement.innerHTML, /Show this exact draft/);
  assert.match(h.rootElement.innerHTML, /Approve &amp; send/);
  assert.match(h.rootElement.innerHTML, /Discard/);
});

test('panel approval confirms the pending id and surfaces flagged delivered messages', async () => {
  const h = makePanelHarness((url, options) => {
    if (url.endsWith('/messages/pending-7036/confirm')) {
      return jsonResponse(201, {
        message: {
          id: 'message-7036',
          content: 'Reviewable finding',
          artifact_type: 'finding',
          judge_verdict: 'flagged',
          judge_reason: 'Contains an uncertain claim.',
        },
        session_exchanges_used: 1,
        session_budget: 20,
      });
    }
    if (url.endsWith('/messages') && (!options.method || options.method === 'GET')) {
      return jsonResponse(200, { messages: [] });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const channel = panelChannel(h);
  h.controls.handlePendingDraft(channel.id, {
    id: 'pending-7036', content: 'Reviewable finding', artifact_type: 'finding',
  });

  await h.bridgePanel.approveSend();
  await Promise.resolve();

  const confirmCall = h.fetchCalls.find(call => call.url.endsWith('/messages/pending-7036/confirm'));
  assert.ok(confirmCall);
  assert.deepEqual(JSON.parse(confirmCall.options.body), { user_confirmed: true });
  assert.equal(channel.draft, null);
  assert.equal(channel.messages[0].judge_verdict, 'flagged');
  assert.match(h.rootElement.innerHTML, /Flagged: Contains an uncertain claim\./);
});

test('panel keeps a blocked draft visible with the safety judge reason', async () => {
  const h = makePanelHarness((url) => {
    assert.match(url, /\/messages\/pending-blocked\/confirm$/);
    return jsonResponse(403, {
      error: 'Message blocked by channel safety judge',
      reason: 'Requests filesystem access from the other participant.',
      judge_verdict: 'blocked',
    });
  });
  const channel = panelChannel(h);
  h.controls.handlePendingDraft(channel.id, {
    id: 'pending-blocked', content: 'Unsafe draft', artifact_type: 'response',
  });

  await h.bridgePanel.approveSend();

  assert.equal(h.controls.ui.state, 'send-blocked');
  assert.equal(channel.draft.judge_verdict, 'blocked');
  assert.match(h.rootElement.innerHTML, /Message blocked: Requests filesystem access from the other participant\./);
  assert.match(h.rootElement.innerHTML, /Unsafe draft/);
  assert.doesNotMatch(h.rootElement.innerHTML, /Participation expired/);
});

test('polling fallback clears a draft when its delivered message appears', async () => {
  const h = makePanelHarness((url) => {
    assert.match(url, /\/messages$/);
    return jsonResponse(200, {
      messages: [{
        id: 'message-from-poll',
        content: 'Delivered while SSE was down',
        artifact_type: 'response',
        judge_verdict: 'flagged',
        judge_reason: 'Review this wording.',
      }],
    });
  });
  const channel = panelChannel(h);
  h.controls.handlePendingDraft(channel.id, {
    id: 'pending-poll', content: 'Delivered while SSE was down', artifact_type: 'response',
  });

  await h.controls.fetchMessages(channel.id);

  assert.equal(channel.draft, null);
  assert.equal(channel.messages[0].side, 'us');
  assert.equal(channel.messages[0].judge_verdict, 'flagged');
  assert.match(h.rootElement.innerHTML, /Flagged: Review this wording\./);
});

test('panel discard drops the cached pending draft without confirming it', async () => {
  const h = makePanelHarness((url, options) => {
    assert.match(url, /\/messages\/pending-discard\/pending$/);
    assert.equal(options.method, 'DELETE');
    return jsonResponse(200, { discarded: true });
  });
  const channel = panelChannel(h);
  h.controls.handlePendingDraft(channel.id, {
    id: 'pending-discard', content: 'Discard this', artifact_type: 'response',
  });

  h.bridgePanel.confirmDiscard();
  h.bridgePanel.confirmYes();
  await Promise.resolve();

  assert.equal(channel.draft, null);
  assert.equal(h.fetchCalls.length, 1);
  assert.doesNotMatch(h.fetchCalls[0].url, /\/confirm$/);
});
