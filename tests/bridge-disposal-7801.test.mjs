import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { parseExpressionAt } from 'acorn';

const source = readFileSync(new URL('../src/modules/bridge-panel.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settle = async () => { await new Promise(setImmediate); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const response = data => ({ ok: true, status: 200, json: async () => data });
const channel = id => ({ id, topic: id, messages: [], participants: [], budget: { used: 0, total: 20 }, counterpart: { name: 'Peer' } });

function harness() {
  const dom = new JSDOM('<button id="rp-btn-bridge"></button><span id="rp-bridge-unread-badge"></span><section id="bridge-panel-root"></section>');
  const { document } = dom.window;
  const root = document.getElementById('bridge-panel-root');
  const timers = new Map(), intervals = new Map(), listeners = new Set();
  const calls = [], streams = [], toasts = [], frames = [], controllers = [], sent = [];
  let timerId = 0;
  let route = () => response({ channels: [], unreadNotes: 0 });
  let clipboard = async () => {};
  const add = document.addEventListener.bind(document);
  const remove = document.removeEventListener.bind(document);
  document.addEventListener = (name, fn, ...rest) => { if (name === 'keydown') listeners.add(fn); add(name, fn, ...rest); };
  document.removeEventListener = (name, fn, ...rest) => { if (name === 'keydown') listeners.delete(fn); remove(name, fn, ...rest); };
  const context = vm.createContext({
    document, console, URL,
    AbortController: class extends AbortController { constructor() { super(); controllers.push(this); } },
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: { clipboard: { writeText: value => clipboard(value) } },
    setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => { const id = ++timerId; intervals.set(id, { fn, delay }); return id; },
    clearInterval: id => intervals.delete(id),
    fetch: async (url, options) => { calls.push({ url, options }); return route(url, options); },
    EventSource: class {
      constructor(url) { this.url = url; this.events = new Map(); this.closeCount = 0; streams.push(this); }
      addEventListener(name, fn) { this.events.set(name, fn); }
      removeEventListener(name, fn) { assert.equal(this.events.get(name), fn); this.events.delete(name); }
      close() { this.closeCount++; }
    },
    showToast: (...args) => toasts.push(args),
    orbit: { send: (...args) => sent.push(args) },
    _rightPanels: [], _rpPanelCache: {},
    _invalidateTaskCaptureLoads() {},
    _pipelineOpenAllowedNow: name => name !== 'pipeline',
    requestAnimationFrame: fn => frames.push(fn), startRpPipelinePolling() {},
    renderRightPanels() {
      if (context._rightPanels.includes('bridge')) document.body.appendChild(root);
      else root.remove();
    },
  });
  context.window = context;
  vm.runInContext(source.replace('g.bridgePanel = bridgePanel;', `g.bridgePanel = bridgePanel;
    g.controls = { ui: _ui, store: _store, fetchChannels: _fetchChannels, fetchNodeChannel: _fetchNodeChannel,
      fetchMessages: _fetchMessages, fetchParticipants: _fetchParticipants, fetchBrief: _fetchBrief,
      fetchVaultToken: _fetchVaultToken, refreshSummary: _refreshNodeSummary, handleSSE: _handleSSEEvent, requests: _requests };`), context);
  for (const name of ['toggleRightPanel', 'closeRightPanel', '_redirectHiddenUiModeSurfaces']) {
    const start = dashboard.indexOf(`function ${name}(`);
    const node = parseExpressionAt(dashboard, start, { ecmaVersion: 'latest' });
    vm.runInContext(dashboard.slice(start, node.end), context);
  }
  return {
    context, root, document, timers, intervals, listeners, calls, streams, toasts, sent, controllers,
    panel: context.bridgePanel, controls: context.controls,
    route: fn => { route = fn; }, clipboard: fn => { clipboard = fn; },
    frames: () => { for (const fn of frames.splice(0)) fn(); },
    open() { context.toggleRightPanel('bridge'); this.frames(); },
  };
}

test('generic close, rail toggle, and basic-mode unmount dispose before detaching', async () => {
  for (const close of [h => h.context.closeRightPanel('bridge'), h => h.context.toggleRightPanel('bridge'), h => h.context._redirectHiddenUiModeSurfaces()]) {
    const h = harness();
    h.open();
    await settle();
    h.controls.store.channels = [channel('a')];
    h.panel.openChannel('a');
    const es = h.streams.at(-1);
    const lateError = es.onerror, lateMessage = es.onmessage, lateOpen = es.onopen;
    const latePending = es.events.get('pending_message');
    const ownedControllers = [...h.controls.requests.keys()];
    close(h);
    assert.equal(h.root.isConnected, false);
    assert.equal(es.closeCount, 1);
    assert.equal(es.events.size, 0);
    assert.equal(es.onerror, null);
    assert.equal(h.listeners.size, 0);
    assert.equal(h.timers.size, 0);
    assert.equal(h.intervals.size, 0);
    assert.ok(ownedControllers.every(controller => controller.signal.aborted));
    assert.equal(h.controls.requests.size, 0);
    const html = h.root.innerHTML, count = h.calls.length;
    h.panel.dispose();
    lateError(); lateOpen();
    lateMessage({ data: JSON.stringify({ type: 'message', message: { id: 'late', content: 'late' } }) });
    latePending({ data: JSON.stringify({ body: 'late draft' }) });
    await settle();
    assert.equal(es.closeCount, 1);
    assert.equal(h.calls.length, count);
    assert.equal(h.root.innerHTML, html);
    assert.equal(h.controls.store.channels.length, 0);
    assert.equal(h.toasts.length, 0);
  }
});

test('dispose before init cancels boot work; queued init after close cannot resurrect the panel', async () => {
  const h = harness();
  const boot = [...h.timers.values()][0].fn;
  h.panel.dispose(); h.panel.dispose(); boot();
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.length, 0);
  h.context.toggleRightPanel('bridge');
  h.context.closeRightPanel('bridge');
  h.frames();
  assert.equal(h.calls.length, 0);
  h.open(); await settle();
  assert.equal(h.listeners.size, 1);
  assert.equal(h.calls.filter(c => c.url === '/api/bridge/channels').length, 1);
  h.panel.init();
  assert.equal(h.calls.length, 2);
  h.panel.dispose();
});

test('pending fetches and JSON bodies cannot mutate a reopened session, including catch/finally paths', async () => {
  const loaders = ['fetchChannels', 'fetchNodeChannel', 'fetchMessages', 'fetchParticipants', 'fetchBrief', 'fetchVaultToken', 'refreshSummary'];
  for (const loader of loaders) for (const phase of ['headers', 'body', 'reject']) {
    const h = harness();
    h.open(); await settle();
    h.controls.store.channels = [channel('a')];
    const pending = deferred();
    h.route(() => phase === 'body' ? { ...response({}), json: () => pending.promise } : pending.promise);
    const callStart = h.calls.length;
    const loading = h.controls[loader]('a');
    await settle();
    const owned = h.calls.slice(callStart);
    h.context.closeRightPanel('bridge');
    assert.ok(owned.every(c => c.options.signal.aborted), `${loader}: abort ${phase}`);
    h.route(() => response({ channels: [channel('new')], messages: [], participants: [], unreadNotes: 2 }));
    h.open(); await settle();
    const html = h.root.innerHTML, state = JSON.stringify(h.controls.ui), store = JSON.stringify(h.controls.store);
    if (phase === 'reject') pending.reject(new Error('late failure'));
    else pending.resolve(phase === 'body' ? { channels: [channel('old')], token: 'old', unreadNotes: 99 } : response({ channels: [channel('old')] }));
    await loading; await settle();
    assert.equal(h.root.innerHTML, html, `${loader}: DOM ${phase}`);
    assert.equal(JSON.stringify(h.controls.ui), state, `${loader}: state ${phase}`);
    assert.equal(JSON.stringify(h.controls.store), store, `${loader}: store ${phase}`);
    h.panel.dispose();
  }
});

test('poll/reconnect, copy, focus, revoke-animation and toast timers are cleared and fenced', async () => {
  const h = harness();
  h.open(); await settle();
  h.controls.store.channels = [channel('a')];
  h.panel.openChannel('a');
  h.streams.at(-1).onerror();
  assert.equal(h.intervals.size, 1);
  assert.ok([...h.timers.values()].some(t => t.delay === 30000));
  h.controls.store.channels[0].vaultToken = 'token';
  for (const id of ['br-copy-link-label', 'br-copy-token-label', 'br-participant-peer']) {
    const el = h.document.createElement('span'); el.id = id; h.document.body.appendChild(el);
  }
  h.panel.copyInviteLink(); h.panel.copyInviteToken();
  h.panel.confirmRevoke('peer', 'Peer'); h.panel.confirmYes();
  h.panel.newChannel(); h.panel.joinChannel();
  h.context.showToast = undefined;
  h.panel.notImpl('Example');
  assert.ok([...h.timers.values()].some(t => t.delay === 240));
  assert.ok([...h.timers.values()].some(t => t.delay === 2400));
  assert.equal([...h.timers.values()].filter(t => t.delay === 2000).length, 2);
  assert.equal([...h.timers.values()].filter(t => t.delay === 50).length, 2);
  const callbacks = [...h.timers.values(), ...h.intervals.values()].map(t => t.fn);
  const ownedControllers = [...h.controls.requests.keys()];
  h.panel.dispose();
  assert.equal(h.timers.size, 0); assert.equal(h.intervals.size, 0);
  assert.ok(ownedControllers.every(c => c.signal.aborted));
  const calls = h.calls.length, html = h.root.innerHTML;
  for (const callback of callbacks) callback();
  await settle();
  assert.equal(h.calls.length, calls); assert.equal(h.root.innerHTML, html);
});

test('an inbound message keeps the Bridge badge and toast active after the drawer closes', async () => {
  const h = harness();
  h.document.hasFocus = () => false;
  h.open(); await settle();
  h.controls.store.channels = [channel('a')];
  h.context.closeRightPanel('bridge');

  const backgroundStream = h.streams.at(-1);
  backgroundStream.onmessage({ data: JSON.stringify({
    type: 'message', message: { id: 'closed-panel-message', side: 'them', content: 'Hello' },
  }) });

  const badge = h.document.getElementById('rp-bridge-unread-badge');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '1');
  assert.match(h.toasts.at(-1)?.[0] || '', /New Bridge message/);
  const alertTimer = [...h.timers.entries()].find(([, timer]) => timer.delay === 250);
  assert.ok(alertTimer);
  h.timers.delete(alertTimer[0]);
  alertTimer[1].fn();
  const notification = h.sent.find(([name]) => name === 'notify:os');
  assert.equal(notification?.[1]?.title, 'Bridge - a');
  assert.equal(notification?.[1]?.body, 'them: Hello');
  assert.equal(notification?.[1]?.bridgeChannelId, 'a');
  h.panel.dispose();
});

test('Bridge alerts dedupe SSE and polling arrivals, throttle bursts, and honor the persisted toggle', async () => {
  const h = harness();
  h.document.hasFocus = () => false;
  h.context.state = { settings: { bridgeAlertsEnabled: true } };
  h.open(); await settle();
  h.controls.store.channels = [channel('a')];
  h.panel.openChannel('a');

  h.controls.handleSSE('a', { type: 'message', message: { id: 'remote-1', side: 'them', content: 'First' } });
  h.controls.handleSSE('a', { type: 'message', message: { id: 'remote-2', side: 'them', content: 'Burst' } });
  const firstTimer = [...h.timers.entries()].find(([, timer]) => timer.delay === 250);
  assert.ok(firstTimer);
  h.timers.delete(firstTimer[0]);
  firstTimer[1].fn();
  assert.equal(h.sent.filter(([name]) => name === 'notify:os').length, 1);
  assert.match(h.sent.find(([name]) => name === 'notify:os')?.[1]?.body || '', /\(\+1 more\)$/);

  h.controls.handleSSE('a', { type: 'message', message: { id: 'remote-1', side: 'them', content: 'First' } });
  h.controls.handleSSE('a', { type: 'message', message: { id: 'own-1', side: 'us', content: 'Draft delivery' } });
  h.controls.handleSSE('a', { type: 'message', message: { id: 'remote-3', side: 'them', content: 'Throttled' } });
  assert.equal(h.sent.filter(([name]) => name === 'notify:os').length, 1);
  assert.equal([...h.timers.values()].filter(timer => timer.delay === 250).length, 0);

  h.context.state.settings.bridgeAlertsEnabled = false;
  h.controls.handleSSE('a', { type: 'message', message: { id: 'remote-muted', side: 'them', content: 'Muted' } });
  assert.equal(h.sent.filter(([name]) => name === 'notify:os').length, 1);
  h.panel.dispose();
});

test('Bridge polling only alerts messages newer than its initial synchronized backfill', async () => {
  const h = harness();
  h.document.hasFocus = () => false;
  h.context.state = { settings: { bridgeAlertsEnabled: true } };
  h.open(); await settle();
  h.controls.store.channels = [channel('a')];
  h.controls.ui.initialPollSynced = false;
  h.route(url => url.includes('/messages')
    ? response({ messages: [{ id: 'old-backfill', side: 'them', content: 'Old' }] })
    : response({ channels: [], unreadNotes: 0 }));
  await h.controls.fetchMessages('a');
  assert.equal(h.sent.filter(([name]) => name === 'notify:os').length, 0);

  h.route(url => url.includes('/messages')
    ? response({ messages: [
      { id: 'old-backfill', side: 'them', content: 'Old' },
      { id: 'new-poll', side: 'them', content: 'New through polling' },
    ] })
    : response({ channels: [], unreadNotes: 0 }));
  await h.controls.fetchMessages('a');
  const alertTimer = [...h.timers.entries()].find(([, timer]) => timer.delay === 250);
  assert.ok(alertTimer);
  h.timers.delete(alertTimer[0]);
  alertTimer[1].fn();
  assert.equal(h.sent.filter(([name]) => name === 'notify:os').length, 1);

  h.controls.handleSSE('a', { type: 'message', message: { id: 'new-poll', side: 'them', content: 'New through polling' } });
  assert.equal(h.controls.store.channels[0].unread, 2);
  h.panel.dispose();
});

test('late clipboard and action continuations produce no toasts or duplicate reopen activity', async () => {
  const h = harness();
  h.open(); await settle();
  const clip = deferred(), handoff = deferred(), approval = deferred();
  h.clipboard(() => clip.promise);
  h.panel.copyInboxWatcherCommand();
  h.route(url => url.includes('/handoffs/open') ? handoff.promise : approval.promise);
  h.panel.openHandoff('node', 'file');
  h.controls.store.channels = [{ ...channel('a'), draft: { body: 'hello' } }];
  const sending = h.panel.approveSend();
  h.context.closeRightPanel('bridge');
  h.route(() => response({ channels: [], unreadNotes: 0 }));
  h.open(); h.panel.init(); await settle();
  const calls = h.calls.length, html = h.root.innerHTML;
  clip.resolve(); handoff.resolve(response({ file: 'old' })); approval.resolve(response({ pending_id: 'old' }));
  await sending; await settle();
  assert.equal(h.calls.length, calls); assert.equal(h.root.innerHTML, html);
  assert.equal(h.toasts.length, 0); assert.equal(h.listeners.size, 1);
  h.controls.store.channels = [channel('new')];
  h.panel.openChannel('new'); h.streams.at(-1).onerror();
  assert.equal(h.intervals.size, 1);
  assert.equal([...h.timers.values()].filter(t => t.delay === 30000).length, 1);
  h.panel.dispose();
});
