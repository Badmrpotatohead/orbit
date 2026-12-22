import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import test from 'node:test';

import {
  BrowserControllerError,
  FixedWindowsBrowserAdapterV1,
  WindowsBrowserControllerV1,
  WindowsLocalForwardingRegistryV1,
  _browserControllerInternalsForTests,
  probeVerifiedBrowserUrl,
  validateBrowserAdapterUrl,
  verifiedLocalBrowserUrl,
} from '../src/browser-controller.js';

const AUTHORITY = '11111111-1111-4111-8111-111111111111';
const CONTROLLER = '22222222-2222-4222-8222-222222222222';
const PROJECT = 'project_33333333-3333-4333-8333-333333333333';
const REGISTRATION = 'registration_44444444-4444-4444-8444-444444444444';

function projection() {
  return {
    projectId: PROJECT,
    registrationId: REGISTRATION,
    registrationRevision: 4,
    routingGeneration: 7,
    authorityNodeId: AUTHORITY,
  };
}

function binding(overrides = {}) {
  return {
    projectId: PROJECT,
    authorityNodeId: AUTHORITY,
    online: true,
    capabilities: ['managed-server-v1', 'wsl-browser-forward-v1'],
    ...overrides,
  };
}

function endpoint(port, overrides = {}) {
  return {
    serverId: 'server_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'execution_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    processStartIdentity: 'c'.repeat(64),
    authorityNodeId: AUTHORITY,
    networkNamespaceId: 'linux-netns:12345678',
    protocol: 'http',
    authorityPort: port,
    bindClass: 'loopback',
    readiness: 'ready',
    endpointGeneration: 8,
    ...overrides,
  };
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return Number(server.address().port);
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

function controlledAdapter() {
  const opened = [];
  return {
    opened,
    status: () => ({
      available: true,
      browserId: 'controlled',
      browserName: 'Controlled acceptor',
      capability: 'controlled-browser-acceptor-v1',
    }),
    open: async (url) => {
      opened.push(url);
      return { accepted: true, browserId: 'controlled', browserName: 'Controlled acceptor' };
    },
  };
}

function resolverFor(current, calls = []) {
  return async (request) => {
    calls.push(request);
    return {
      status: 'completed',
      data: {
        reachability: {
          endpoint: current,
          nonceDigest: _browserControllerInternalsForTests.endpointNonceDigest(
            current,
            request.reachabilityNonce,
          ),
        },
      },
    };
  };
}

test('authenticated open refreshes exact endpoint, forwards through an automatic Windows-local port, and opens only localhost', async (t) => {
  const upstream = createHttpServer((req, res) => {
    assert.ok(req.headers.host);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('native-linux-server');
  });
  const authorityPort = await listen(upstream);
  t.after(() => close(upstream));
  const current = endpoint(authorityPort);
  const calls = [];
  const adapter = controlledAdapter();
  const controller = new WindowsBrowserControllerV1({
    controllerNodeId: CONTROLLER,
    resolveEndpoint: resolverFor(current, calls),
    browserAdapter: adapter,
  });
  t.after(() => controller.close());

  const result = await controller.open({
    projection: projection(),
    authorityBinding: binding(),
    serverName: 'development',
    endpoint: current,
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.data.browserReachable, true);
  assert.equal(result.data.endpoint.authorityPort, authorityPort);
  assert.ok(result.data.localForwardingPort > 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].projection.projectId, PROJECT);
  assert.equal(calls[0].projection.registrationId, REGISTRATION);
  assert.equal(calls[0].expectedEndpoint.executionId, current.executionId);
  assert.equal(calls[0].expectedEndpoint.endpointGeneration, 8);
  assert.match(adapter.opened[0], new RegExp(`^http://localhost:${result.data.localForwardingPort}/$`));
  assert.match(result.data.openedDisplay, /^Opened on this PC at localhost:\d+$/);
  assert.doesNotMatch(adapter.opened[0], /\\\\wsl|\/mnt\/|userinfo|@/i);
});

test('every open performs a fresh nonce resolution and a restart invalidates the old endpoint generation', async (t) => {
  const upstream = createHttpServer((_req, res) => res.end('ok'));
  const authorityPort = await listen(upstream);
  t.after(() => close(upstream));
  const original = endpoint(authorityPort);
  let current = original;
  let resolutions = 0;
  const adapter = controlledAdapter();
  const controller = new WindowsBrowserControllerV1({
    controllerNodeId: CONTROLLER,
    resolveEndpoint: async (request) => {
      resolutions += 1;
      return resolverFor(current)(request);
    },
    browserAdapter: adapter,
  });
  t.after(() => controller.close());

  assert.equal((await controller.open({
    projection: projection(),
    authorityBinding: binding(),
    serverName: 'development',
    endpoint: original,
  })).status, 'completed');
  current = endpoint(authorityPort, {
    executionId: 'execution_cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    processStartIdentity: 'd'.repeat(64),
    endpointGeneration: 9,
  });
  const stale = await controller.open({
    projection: projection(),
    authorityBinding: binding(),
    serverName: 'development',
    endpoint: original,
  });
  assert.equal(stale.code, 'generation_conflict');
  assert.equal(stale.reconcileRequired, true);
  assert.equal(adapter.opened.length, 1);
  assert.equal(resolutions, 2);
});

test('pinned local collision is typed and never signals, replaces, or disturbs its holder', async (t) => {
  let holderConnections = 0;
  const holder = createTcpServer((socket) => {
    holderConnections += 1;
    socket.end();
  });
  const pinnedPort = await listen(holder);
  t.after(() => close(holder));
  const registry = new WindowsLocalForwardingRegistryV1({ controllerNodeId: CONTROLLER });
  const existing = await registry.create({ endpoint: endpoint(9_999) });
  t.after(() => registry.close(existing.forwardingId, existing));
  await assert.rejects(
    registry.create({ endpoint: endpoint(9_999), localPort: pinnedPort }),
    (error) => error.code === 'port_collision' && error.localPort === pinnedPort,
  );
  assert.equal(registry.records.has(existing.forwardingId), true);
  await new Promise((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port: pinnedPort });
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('error', reject);
  });
  assert.equal(holderConnections, 1);
});

test('URL policy rejects schemes, arbitrary hosts, credentials, fragments, and unowned ports', () => {
  const owned = {
    localPort: 48_321,
    endpoint: endpoint(3_000),
  };
  const rejected = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://example.com:48321/',
    'http://user:pass@localhost:48321/',
    'http://localhost:48321/#secret',
    'http://localhost:48322/',
    'http://127.0.0.2:48321/',
  ];
  for (const value of rejected) {
    assert.throws(() => validateBrowserAdapterUrl(value, owned), { code: 'protocol_incompatible' }, value);
  }
  assert.equal(
    validateBrowserAdapterUrl('http://localhost:48321/', owned),
    'http://localhost:48321/',
  );
  assert.equal(verifiedLocalBrowserUrl({ protocol: 'https', localPort: 48_321 }), 'https://localhost:48321/');
});

test('redirect outside the verified scheme, localhost host, and owned port is a distinct failure', async (t) => {
  const upstream = createHttpServer((_req, res) => {
    res.writeHead(302, { location: 'https://attacker.example/steal' });
    res.end();
  });
  const authorityPort = await listen(upstream);
  t.after(() => close(upstream));
  const current = endpoint(authorityPort);
  const registry = new WindowsLocalForwardingRegistryV1({ controllerNodeId: CONTROLLER });
  const forwarding = await registry.create({ endpoint: current });
  t.after(() => registry.closeController());
  const url = verifiedLocalBrowserUrl({ protocol: 'http', localPort: forwarding.localPort });
  await assert.rejects(
    probeVerifiedBrowserUrl(url, forwarding),
    (error) => error.code === 'redirect_blocked',
  );
});

test('stopped, offline, unreachable, incompatible, and interrupted states remain typed and distinct', async () => {
  const adapter = controlledAdapter();
  const controller = new WindowsBrowserControllerV1({
    controllerNodeId: CONTROLLER,
    resolveEndpoint: async () => ({
      status: 'failed',
      code: 'server_unreachable',
      error: { code: 'server_unreachable', message: 'unreachable' },
    }),
    browserAdapter: adapter,
  });
  assert.equal(controller.status({ authorityBinding: binding({ online: false }) }).code, 'node_offline');
  assert.equal(controller.status({ authorityBinding: binding({ capabilities: [] }) }).code, 'capability_unsupported');
  assert.throws(() => _browserControllerInternalsForTests.validateEndpoint(
    endpoint(3_000, { readiness: 'stopped' }),
  ), { code: 'server_stopped' });
  assert.throws(() => _browserControllerInternalsForTests.validateEndpoint(
    endpoint(3_000, { readiness: 'interrupted' }),
  ), { code: 'operation_interrupted' });
  const unreachable = await controller.open({
    projection: projection(),
    authorityBinding: binding(),
    serverName: 'development',
    endpoint: endpoint(3_000),
  });
  assert.equal(unreachable.code, 'server_unreachable');
});

test('forwarder cleanup rejects PID-style or wrong-owner identity and controller close leaves the authority server running', async (t) => {
  const upstream = createHttpServer((_req, res) => res.end('still-running'));
  const authorityPort = await listen(upstream);
  t.after(() => close(upstream));
  const registry = new WindowsLocalForwardingRegistryV1({ controllerNodeId: CONTROLLER });
  const record = await registry.create({ endpoint: endpoint(authorityPort) });
  const wrong = await registry.close(record.forwardingId, {
    ...record,
    forwardingProcessStartIdentity: 'e'.repeat(64),
  });
  assert.equal(wrong.closed, false);
  assert.equal(wrong.code, 'operation_interrupted');
  assert.ok(registry.get(record.forwardingId));
  assert.equal((await registry.closeController()).closed, 1);
  const response = await fetch(`http://127.0.0.1:${authorityPort}/`);
  assert.equal(await response.text(), 'still-running');
});

test('fixed browser adapter resolves only an allowlisted executable and uses structured argv with shell:false', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.unref = () => {};
  const adapter = new FixedWindowsBrowserAdapterV1({
    selectedBrowserId: 'edge',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    exists: () => true,
    spawn: (executable, argv, options) => {
      calls.push({ executable, argv, options });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  const status = adapter.status();
  assert.equal(status.available, true);
  await adapter.open('http://localhost:49152/');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv, ['http://localhost:49152/']);
  assert.equal(calls[0].options.shell, false);
  assert.match(calls[0].executable, /Microsoft[\\/]Edge[\\/]Application[\\/]msedge\.exe$/i);
});

test('duplicate browser activation is suppressed while endpoint authorization and adapter launch are active', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let resolutions = 0;
  const current = endpoint(3_000);
  const controller = new WindowsBrowserControllerV1({
    controllerNodeId: CONTROLLER,
    resolveEndpoint: async (request) => {
      resolutions += 1;
      await gate;
      return resolverFor(current)(request);
    },
    browserAdapter: controlledAdapter(),
    forwardingRegistry: {
      create: async () => { throw new Error('not reached'); },
      closeController: async () => ({ closed: 0 }),
    },
  });
  const input = {
    projection: projection(),
    authorityBinding: binding(),
    serverName: 'development',
    endpoint: current,
  };
  const first = controller.open(input);
  const duplicate = await controller.open(input);
  assert.equal(duplicate.code, 'routing_conflict');
  assert.equal(resolutions, 1);
  release();
  const result = await first;
  assert.equal(result.code, 'server_unreachable');
});

test('malicious request text cannot select a browser executable or provide a URL', async () => {
  const controller = new WindowsBrowserControllerV1({
    controllerNodeId: CONTROLLER,
    resolveEndpoint: resolverFor(endpoint(3_000)),
    browserAdapter: controlledAdapter(),
  });
  const result = await controller.open({
    projection: projection(),
    authorityBinding: binding(),
    serverName: 'development',
    endpoint: {
      ...endpoint(3_000),
      url: 'https://attacker.example',
    },
    executable: 'C:\\attacker.exe',
  });
  assert.equal(result.code, 'protocol_incompatible');
});
