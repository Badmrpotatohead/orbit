import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { escapeHtml as sharedEscapeHtml } from '../src/utils/html.js';

const uiSource = readFileSync(new URL('../src/modules/browser-controller-ui.js', import.meta.url), 'utf8')
  .replace(/^import \{ escapeHtml \} from '\.\.\/utils\/html\.js';\s*/, '');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const PROJECT = 'project_33333333-3333-4333-8333-333333333333';
const AUTHORITY = '11111111-1111-4111-8111-111111111111';

function endpoint() {
  return {
    serverId: 'server_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'execution_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    processStartIdentity: 'c'.repeat(64),
    authorityNodeId: AUTHORITY,
    networkNamespaceId: 'linux-netns:12345678',
    protocol: 'http',
    authorityPort: 3_000,
    bindClass: 'loopback',
    readiness: 'ready',
    endpointGeneration: 8,
  };
}

function response(body, ok = true) {
  return { ok, json: async () => structuredClone(body) };
}

function readyStatus() {
  return {
    status: 'completed',
    data: {
      available: true,
      browserId: 'edge',
      browserName: 'Microsoft Edge',
      browserCapability: 'edge-structured-open-v1',
      controllerCapability: 'browser-controller-v1',
      forwardingCapability: 'wsl-browser-forward-v1',
    },
  };
}

function fixture(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main id="root"></main></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.fetch = fetchImpl;
  dom.window.escapeHtml = sharedEscapeHtml;
  dom.window.eval(uiSource);
  return {
    dom,
    root: dom.window.document.getElementById('root'),
    ui: dom.window.BrowserControllerUI,
  };
}

test('Preview enables only for a ready endpoint and compatible controller, showing selected browser', async () => {
  const calls = [];
  const view = fixture(async (url) => {
    calls.push(url);
    return response(readyStatus());
  });
  view.root.innerHTML = view.ui.actionHtml({
    projectId: PROJECT,
    serverName: 'development',
    endpoint: endpoint(),
  });
  const button = view.root.querySelector('button');
  assert.equal(button.disabled, true);
  await view.ui.hydrate(view.root);
  assert.equal(button.disabled, false);
  assert.equal(button.querySelector('[data-browser-label]').textContent, 'Preview in Microsoft Edge');
  assert.equal(calls[0], `/api/browser-controller/v1/status?projectId=${encodeURIComponent(PROJECT)}`);
  assert.doesNotMatch(view.root.textContent, /token|argv|\\\\wsl|\/mnt\/|credential/i);
  view.dom.window.close();
});

test('typed stopped, offline, unreachable, collision, stale, redirect, and interrupted errors have exact copy', () => {
  const view = fixture(async () => response({}));
  const required = [
    'browser_unavailable',
    'controller_unavailable',
    'node_offline',
    'capability_unsupported',
    'routing_conflict',
    'generation_conflict',
    'server_stopped',
    'server_unreachable',
    'port_collision',
    'redirect_blocked',
    'operation_interrupted',
    'authentication_failed',
    'protocol_incompatible',
  ];
  for (const code of required) {
    const copy = view.ui.typedMessage({ status: 'failed', code, error: { code } });
    assert.ok(copy.length > 10, code);
    assert.doesNotMatch(copy, /something went wrong|unknown error|generic/i, code);
  }
  assert.deepEqual(Object.keys(view.ui.ERROR_COPY).sort(), required.sort());
  view.dom.window.close();
});

test('duplicate activation is suppressed and keyboard focus returns after a non-visible adapter accepts', async () => {
  let openCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const view = fixture(async (url) => {
    if (url.startsWith('/api/browser-controller/v1/status')) return response(readyStatus());
    openCalls += 1;
    await gate;
    return response({
      status: 'completed',
      data: {
        accepted: true,
        openedDisplay: 'Opened on this PC at localhost:49152',
        localForwardingPort: 49_152,
        endpoint: endpoint(),
      },
    });
  });
  view.root.innerHTML = view.ui.actionHtml({
    projectId: PROJECT,
    serverName: 'development',
    endpoint: endpoint(),
  });
  await view.ui.hydrate(view.root);
  const button = view.root.querySelector('button');
  button.focus();
  const first = view.ui.openFromElement(button);
  const duplicate = view.ui.openFromElement(button);
  assert.equal(await duplicate, null);
  assert.equal(openCalls, 1);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  release();
  const result = await first;
  assert.equal(result.status, 'completed');
  assert.match(view.root.textContent, /Opened on this PC at localhost:49152/);
  assert.equal(view.dom.window.document.activeElement, button);
  assert.equal(button.disabled, false);
  view.dom.window.close();
});

test('stale generation remains typed and requests an endpoint refresh without silently retrying', async () => {
  let opens = 0;
  const view = fixture(async (url) => {
    if (url.startsWith('/api/browser-controller/v1/status')) return response(readyStatus());
    opens += 1;
    return response({
      status: 'failed',
      code: 'generation_conflict',
      error: { code: 'generation_conflict' },
      reconcileRequired: true,
    }, false);
  });
  view.root.innerHTML = view.ui.actionHtml({
    projectId: PROJECT,
    serverName: 'development',
    endpoint: endpoint(),
  });
  await view.ui.hydrate(view.root);
  let staleEvent = null;
  view.dom.window.document.addEventListener('orbit:browser-endpoint-stale', (event) => {
    staleEvent = event.detail;
  });
  const result = await view.ui.openFromElement(view.root.querySelector('button'));
  assert.equal(result.code, 'generation_conflict');
  assert.equal(opens, 1);
  assert.equal(staleEvent.serverName, 'development');
  assert.match(view.root.textContent, /server restarted/i);
  view.dom.window.close();
});

test('unavailable controller stays disabled and narrow layout preserves accessible native-button behavior', async () => {
  const view = fixture(async () => response({
    status: 'failed',
    code: 'node_offline',
    error: { code: 'node_offline' },
  }, false));
  view.root.innerHTML = view.ui.actionHtml({
    projectId: PROJECT,
    serverName: 'development',
    endpoint: endpoint(),
  });
  await view.ui.hydrate(view.root);
  const button = view.root.querySelector('button');
  assert.equal(button.disabled, true);
  assert.equal(button.type, 'button');
  assert.ok(button.getAttribute('aria-describedby'));
  assert.match(view.root.textContent, /offline/i);
  const style = view.dom.window.document.getElementById('browser-controller-ui-styles').textContent;
  assert.match(style, /@media \(max-width:600px\)/);
  assert.match(style, /focus-visible/);
  view.dom.window.close();
});

test('WSL server cards use the controller action while Windows and Mac local previews remain unchanged', () => {
  assert.match(dashboardSource, /window\.BrowserControllerUI\?\.actionHtml/);
  assert.match(dashboardSource, /authorityEndpoint \? \(window\.BrowserControllerUI/);
  assert.match(dashboardSource, /authorityEndpoint \?[\s\S]*:_srvOpenPreview|authorityEndpoint \?[\s\S]*: `<button onclick="_srvOpenPreview/);
  assert.match(dashboardSource, /modules\/browser-controller-ui\.js/);
  assert.match(dashboardSource, /_srvPreviewUrl\(preview\.port/);
  assert.doesNotMatch(uiSource, /shell\.openExternal|window\.open|\\\\wsl|\/mnt\//);
});

test('window close and quit clean only browser-controller resources and never call a Linux server stop or cancel', () => {
  const helperStart = mainSource.indexOf('async function _closeBrowserControllerResources');
  const helperEnd = mainSource.indexOf('const BLANK_DOCUMENT_PROBE', helperStart);
  const helper = mainSource.slice(helperStart, helperEnd);
  assert.match(helper, /\/api\/browser-controller\/v1\/close/);
  assert.doesNotMatch(helper, /server\/stop|server:stop|cancel|wsl\.exe|terminate/i);
  const closeStart = mainSource.indexOf("win.on('close'");
  const closeEnd = mainSource.indexOf("win.on('closed'", closeStart);
  assert.match(mainSource.slice(closeStart, closeEnd), /_closeBrowserControllerResources/);
  assert.doesNotMatch(mainSource.slice(closeStart, closeEnd), /server:stop|cancel|wsl.*terminate/i);
});
