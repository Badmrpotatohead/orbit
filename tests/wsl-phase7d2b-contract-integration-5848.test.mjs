import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { productionProjectOperationPayloadFields } from '../src/project-operation-adapters.js';
import {
  BROWSER_CONTROLLER_CAPABILITY,
  WSL_BROWSER_FORWARD_CAPABILITY,
} from '../src/browser-controller.js';
import { PROJECT_AUTHORITY_CAPABILITIES } from '../src/project-authority.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('server.status carries a nonce and complete endpoint identity but accepts no URL, host, output, or log text', () => {
  const fields = productionProjectOperationPayloadFields()['server.status'];
  for (const field of [
    'serverName',
    'expectedEndpointGeneration',
    'reachabilityNonce',
    'serverId',
    'executionId',
    'processStartIdentity',
    'authorityNodeId',
    'networkNamespaceId',
    'protocol',
    'authorityPort',
    'bindClass',
    'readiness',
    'endpointGeneration',
  ]) assert.ok(fields.includes(field), field);
  for (const forbidden of ['url', 'host', 'command', 'output', 'logs', 'projectPath']) {
    assert.equal(fields.includes(forbidden), false, forbidden);
  }
});

test('authority advertises forwarding support while browser-controller negotiation remains Windows-owned', () => {
  assert.equal(BROWSER_CONTROLLER_CAPABILITY, 'browser-controller-v1');
  assert.equal(WSL_BROWSER_FORWARD_CAPABILITY, 'wsl-browser-forward-v1');
  assert.ok(PROJECT_AUTHORITY_CAPABILITIES.includes('wsl-browser-forward-v1'));
  const browser = source('src/browser-controller.js');
  assert.match(browser, /capabilities\.includes\('managed-server-v1'\)/);
  assert.match(browser, /capabilities\.includes\(WSL_BROWSER_FORWARD_CAPABILITY\)/);
  assert.match(browser, /browserCapability/);
});

test('localhost controller routes accept only structured endpoint fields and have no URL or executable request field', () => {
  const server = source('src/server.js');
  const start = server.indexOf("app.get('/api/browser-controller/v1/status'");
  const end = server.indexOf('// â”€â”€ Request pipeline', start);
  const routes = server.slice(start, end);
  assert.ok(start > 0);
  assert.match(routes, /requireLocalhost/);
  assert.match(routes, /new Set\(\['projectId', 'serverName', 'endpoint', 'localPort'\]\)/);
  assert.doesNotMatch(routes, /req\.body\.(?:url|host|scheme|executable|browserId|command|argv)/);
  assert.match(routes, /process\.platform !== 'win32'/);
  assert.match(routes, /windowsBrowserController\.open/);
  assert.match(routes, /windowsBrowserController\.close/);
});

test('WSL server inventory refreshes through authenticated server.status while desktop inventory remains local', () => {
  const server = source('src/server.js');
  const start = server.indexOf("app.get('/servers/:project', async");
  const end = server.indexOf("app.get('/servers/:project/tool-suggestions'", start);
  const route = server.slice(start, end);
  assert.ok(start > 0);
  assert.match(route, /platform === 'linux'/);
  assert.match(route, /environment === 'wsl2'/);
  assert.match(route, /createProjectOperationEnvelopeV1/);
  assert.match(route, /operationType: 'server\.status'/);
  assert.match(route, /app\.locals\.routeProjectOperation/);
  assert.match(route, /getServerStatuses\(slug\)/);
  assert.doesNotMatch(route, /compatibilityExecutor|\\\\wsl|uncPath|translatedHostPath/i);
});

test('forwarding allocation is race-safe, pinned collision never kills a holder, and cleanup needs stronger identity than PID', () => {
  const browser = source('src/browser-controller.js');
  assert.match(browser, /server\.listen\(\{ host: '127\.0\.0\.1', port, exclusive: true \}/);
  assert.match(browser, /requestedPort \|\| 0/);
  assert.match(browser, /error\?\.code === 'EADDRINUSE' && requestedPort/);
  assert.match(browser, /forwardingProcessStartIdentity/);
  assert.match(browser, /reservationGeneration/);
  assert.match(browser, /identityFields = \[/);
  assert.doesNotMatch(
    browser.slice(
      browser.indexOf('async close(forwardingId'),
      browser.indexOf('async closeController', browser.indexOf('async close(forwardingId')),
    ),
    /kill|taskkill|Stop-Process|process\.kill|signal/i,
  );
});

test('browser launch is fixed, structured, shell:false, and receives only the verified owned localhost URL', () => {
  const browser = source('src/browser-controller.js');
  assert.match(browser, /this\.spawn\(status\.executable, \[url\], \{/);
  assert.match(browser, /shell: false/);
  assert.match(browser, /validateBrowserAdapterUrl\(url, forwarding\)/);
  assert.match(browser, /LOCALHOST_HOSTS/);
  assert.match(browser, /url\.username \|\| url\.password \|\| url\.hash/);
  assert.doesNotMatch(browser, /shell:\s*true|cmd\.exe|powershell|\\\\wsl|\/mnt\/|uncPath/i);
});

test('endpoint refresh occurs before every launch and stale generations never reach the adapter', () => {
  const browser = source('src/browser-controller.js');
  const openStart = browser.indexOf('  async open({');
  const openEnd = browser.indexOf('  async close()', openStart);
  const open = browser.slice(openStart, openEnd);
  const resolveAt = open.indexOf('await this.resolveEndpoint');
  const forwardAt = open.indexOf('await this.forwarding.create');
  const adapterAt = open.indexOf('await this.browserAdapter.open');
  assert.ok(resolveAt > 0 && resolveAt < forwardAt && forwardAt < adapterAt);
  assert.match(open, /if \(!sameEndpoint\(expected, current\)\)/);
  assert.match(open, /'generation_conflict'/);
  assert.match(open, /endpointNonceDigest\(current, nonce\)/);
});

test('controller close is forwarding-only and helper reconnect does not auto-retry interrupted work', () => {
  const main = source('electron/main.js');
  const closeStart = main.indexOf('async function _closeBrowserControllerResources');
  const closeEnd = main.indexOf('const BLANK_DOCUMENT_PROBE', closeStart);
  const close = main.slice(closeStart, closeEnd);
  assert.match(close, /api\/browser-controller\/v1\/close/);
  assert.doesNotMatch(close, /stopServer|server:stop|queue.*cancel|agent.*cancel|wsl.*terminate/i);

  const routing = source('src/project-operation-routing.js');
  assert.match(routing, /operation_interrupted/);
  assert.doesNotMatch(
    routing.slice(
      routing.indexOf('operation_interrupted') - 300,
      routing.indexOf('operation_interrupted') + 600,
    ),
    /retry\s*\(|setTimeout|execute\(/i,
  );
});

test('Phase 7D2b introduces no updater, package activation, or distribution shutdown path', () => {
  const browser = source('src/browser-controller.js');
  const ui = source('src/modules/browser-controller-ui.js');
  for (const text of [browser, ui]) {
    assert.doesNotMatch(text, /updater|signed manifest|atomic activation|wsl --shutdown|terminate distribution/i);
  }
});

test('bounded live harness uses authenticated relay operations, real controller subprocess restart, and no visible automation', () => {
  const harness = source('scripts/wsl-node/phase7d2b-browser-lifecycle-live.mjs');
  assert.match(harness, /verifyClient:[\s\S]*Bearer \$\{RELAY_KEY\}/);
  assert.match(harness, /project:operation:request/);
  assert.match(harness, /controller-worker/);
  assert.match(harness, /forwardingProcessStartIdentity/);
  assert.match(harness, /Non-visible controlled/);
  assert.match(harness, /redirect_blocked/);
  assert.match(harness, /port_collision/);
  assert.match(harness, /operation_interrupted/);
  assert.match(harness, /fallbackCalls/);
  assert.doesNotMatch(harness, /Start-Process|mouse|keyboard|click\(|shell:\s*true/i);
});
