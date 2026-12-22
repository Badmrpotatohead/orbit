import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const moduleSource = readFileSync(resolve(__dirname, '../src/modules/mobile-cli.js'), 'utf8');

function tick() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function makeHarness(opts = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="ob-mobile-shell"><div id="ob-content"></div></div></body></html>', {
    url: opts.url || 'https://orbit.example.test/mobile',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  const registrations = [];
  const toasts = [];
  window.requestAnimationFrame = cb => setTimeout(cb, 0);
  window.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  window.MobileShell = {
    registerTab(id, def) { registrations.push({ id, def }); },
    isActive() { return true; },
    getActiveTab() { return 'cli'; },
    Icon(name) { return `<i data-icon="${name}"></i>`; }
  };
  window.showToast = (msg, type, project) => toasts.push({ msg, type, project });
  window.projColor = slug => slug === 'orbit' ? '#0EA5E9' : '#6B7280';
  window.getStoredToken = () => Object.prototype.hasOwnProperty.call(opts, 'token') ? opts.token : 'tok';

  const terminalInstances = [];
  class MockTerminal {
    constructor() {
      this.cols = 101;
      this.rows = 31;
      this.writes = [];
      this.dataHandlers = [];
      this.keyHandlers = [];
      this.focused = false;
      terminalInstances.push(this);
    }
    open(el) { this.opened = el; }
    loadAddon(addon) { this.addon = addon; }
    write(data) { this.writes.push(data); }
    clear() { this.cleared = true; }
    focus() { this.focused = true; }
    onData(fn) { this.dataHandlers.push(fn); return { dispose() { this.disposed = true; } }; }
    onKey(fn) { this.keyHandlers.push(fn); return { dispose() { this.disposed = true; } }; }
  }
  class MockFitAddon {
    fit() { this.fitCalled = true; }
  }
  if (opts.withTerminal !== false) {
    window.Terminal = MockTerminal;
    window.FitAddon = { FitAddon: MockFitAddon };
  }

  const wsInstances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.readyState = 1;
      wsInstances.push(this);
    }
    send(data) { this.sent.push(data); }
    close() { this.closed = true; this.readyState = 3; if (this.onclose) this.onclose(); }
  }
  window.WebSocket = MockWebSocket;

  window.eval(moduleSource);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

  return { dom, window, registrations, toasts, terminalInstances, wsInstances };
}

async function mountCli(h) {
  const tab = h.registrations.find(r => r.id === 'cli');
  assert.ok(tab, 'CLI tab registered');
  h.window.document.getElementById('ob-content').innerHTML = tab.def.render();
  await tick();
  return tab;
}

test('Mobile CLI registers the cli tab with MobileShell', () => {
  const h = makeHarness();
  assert.equal(h.registrations.some(r => r.id === 'cli'), true);
});

test('_loadXterm appends stylesheet and script tags lazily', async () => {
  const h = makeHarness({ withTerminal: false });
  let cbErr = null;
  let cbCalled = false;
  h.window.MobileCLI.__test.loadXterm(err => { cbErr = err || null; cbCalled = true; });
  const links = [...h.window.document.head.querySelectorAll('link')].map(el => el.getAttribute('href'));
  const scripts = [...h.window.document.head.querySelectorAll('script')];
  assert.ok(links.includes('/vendor/xterm.css'));
  assert.equal(scripts[0].getAttribute('src'), '/vendor/xterm.js');
  scripts[0].onload();
  const fitScript = [...h.window.document.head.querySelectorAll('script')].at(-1);
  assert.equal(fitScript.getAttribute('src'), '/vendor/xterm-addon-fit.js');
  fitScript.onload();
  await tick();
  assert.equal(cbCalled, true);
  assert.equal(cbErr, null);
});

test('fresh shell connects to /terminal and sends resize on open', async () => {
  const h = makeHarness();
  await mountCli(h);
  const ws = h.wsInstances.at(-1);
  assert.ok(new URL(ws.url).pathname.includes('/terminal'));
  ws.onopen();
  assert.deepEqual(JSON.parse(ws.sent[0]), { type: 'resize', data: { cols: 101, rows: 31 } });
});

test('server data frames write to xterm and heartbeat frames do not', async () => {
  const h = makeHarness();
  await mountCli(h);
  const ws = h.wsInstances.at(-1);
  const term = h.terminalInstances.at(-1);
  ws.onmessage({ data: JSON.stringify({ type: 'data', data: 'hello' }) });
  ws.onmessage({ data: JSON.stringify({ type: 'heartbeat' }) });
  assert.deepEqual(term.writes, ['hello']);
});

test('server error and exit frames show banners', async () => {
  const h = makeHarness();
  await mountCli(h);
  const ws = h.wsInstances.at(-1);
  ws.onmessage({ data: JSON.stringify({ type: 'error', data: 'Session not available' }) });
  assert.match(h.window.document.body.textContent, /Session not available/);
  ws.onmessage({ data: JSON.stringify({ type: 'exit' }) });
  assert.match(h.window.document.body.textContent, /Session ended/);
});

test('xterm input sends JSON input frame, not raw text', async () => {
  const h = makeHarness();
  await mountCli(h);
  const ws = h.wsInstances.at(-1);
  const term = h.terminalInstances.at(-1);
  term.dataHandlers.at(-1)('x');
  assert.equal(ws.sent.at(-1), JSON.stringify({ type: 'input', data: 'x' }));
});

test('agent attach connects to /agent/terminal with session param, not sessionId', async () => {
  const h = makeHarness();
  await mountCli(h);
  h.window.MobileCLI.__test.connect('abc123');
  const ws = h.wsInstances.at(-1);
  const url = new URL(ws.url);
  assert.ok(url.pathname.includes('/agent/terminal'));
  assert.equal(url.searchParams.get('session'), 'abc123');
  assert.equal(url.searchParams.has('sessionId'), false);
});

test('token is included when getStoredToken returns a value', () => {
  const h = makeHarness({ token: 'secret' });
  const url = new URL(h.window.MobileCLI.__test.buildShellWsUrl());
  assert.equal(url.searchParams.get('token'), 'secret');
});

test('token is omitted when getStoredToken returns null', () => {
  const h = makeHarness({ token: null });
  const url = new URL(h.window.MobileCLI.__test.buildShellWsUrl());
  assert.equal(url.searchParams.has('token'), false);
});

test('agent error falls back to a fresh shell and shows toast', async () => {
  const h = makeHarness();
  await mountCli(h);
  h.window.MobileCLI.__test.connect('agent-1');
  const agentWs = h.wsInstances.at(-1);
  agentWs.onmessage({ data: JSON.stringify({ type: 'error', data: 'not pty' }) });
  assert.ok(h.toasts.some(t => /Agent not PTY-backed/.test(t.msg)));
  assert.ok(new URL(h.wsInstances.at(-1).url).pathname.includes('/terminal'));
});

test('empty pipeline attach sheet shows No agents running', async () => {
  const h = makeHarness();
  await mountCli(h);
  h.window._rpPipelineData = [];
  h.window.MobileCLI.__test.showAttachSheet();
  assert.match(h.window.document.body.textContent, /No agents running/);
});

test('attach sheet uses running entry sessionId field', async () => {
  const h = makeHarness();
  await mountCli(h);
  h.window._rpPipelineData = [{ status: 'running', sessionId: 'sid-9', project: 'orbit', promptNumber: 2865, description: 'Run me' }];
  h.window.MobileCLI.__test.showAttachSheet();
  h.window.document.querySelector('[data-ob-cli-agent]').click();
  assert.equal(new URL(h.wsInstances.at(-1).url).searchParams.get('session'), 'sid-9');
});

test('tap overlay focuses terminal and then disappears', async () => {
  const h = makeHarness();
  await mountCli(h);
  h.window.document.querySelector('[data-ob-cli-tap]').click();
  assert.equal(h.terminalInstances.at(-1).focused, true);
  assert.equal(h.window.document.querySelector('[data-ob-cli-tap]'), null);
});

test('Retry, Reconnect, and New Shell banner buttons call fresh shell connect', async () => {
  const h = makeHarness();
  await mountCli(h);
  const api = h.window.MobileCLI.__test;
  api.connect(null);
  h.wsInstances.at(-1).onerror();
  h.window.document.querySelector('[data-ob-cli-retry]').click();
  assert.ok(new URL(h.wsInstances.at(-1).url).pathname.includes('/terminal'));

  api.connect(null);
  h.wsInstances.at(-1).onclose();
  h.window.document.querySelector('[data-ob-cli-retry]').click();
  assert.ok(new URL(h.wsInstances.at(-1).url).pathname.includes('/terminal'));

  api.connect(null);
  h.wsInstances.at(-1).onmessage({ data: JSON.stringify({ type: 'exit' }) });
  h.window.document.querySelector('[data-ob-cli-retry]').click();
  assert.ok(new URL(h.wsInstances.at(-1).url).pathname.includes('/terminal'));
});

test('manual running entry session id can be inferred from running-* id', () => {
  const h = makeHarness();
  assert.equal(h.window.MobileCLI.__test.sessionIdFor({ id: 'running-orbit--agent-q7' }), 'orbit--agent-q7');
});
