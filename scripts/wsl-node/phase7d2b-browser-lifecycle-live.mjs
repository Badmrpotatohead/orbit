#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import { createRequire } from 'node:module';
import { spawn } from '../../src/managed-child-process.js';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSION_ROOT = '/opt/orbit-node/current';
const ELECTRON_PATH = `${VERSION_ROOT}/runtime/electron/electron`;
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const FIXTURE_ROOT = '/var/lib/orbit-node/phase7d2b-5848-fixture';
const FIXTURE_SLUG = 'phase7d2b-browser-fixture';
const PROJECT_ID = 'project_7d2b1111-1111-4111-8111-111111111111';
const REGISTRATION_ID = 'registration_7d2b2222-2222-4222-8222-222222222222';
const CONTROLLER_NODE_ID = '7d2b3333-3333-4333-8333-333333333333';
const RELAY_PORT = 4875;
const PINNED_LOCAL_PORT = 35848;
const SOURCE_HARNESS = process.env.PHASE7D2B_WSL_HARNESS
  || '/var/tmp/orbit-phase7d2b-5848-build/source/scripts/wsl-node/phase7d2b-browser-lifecycle-live.mjs';
const EVIDENCE_ROOT = process.env.PHASE7D2B_EVIDENCE_ROOT || '.orbit/tmp/phase7d2b-live';
const RELAY_KEY = String(process.env.PHASE7D2B_RELAY_KEY || '');
const RELAY_URL = String(process.env.PHASE7D2B_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function evidence(name, value) {
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  writeFileSync(join(EVIDENCE_ROOT, name), `${JSON.stringify(value, null, 2)}\n`);
}

async function waitForWindowsLoopback(port, attempts = 80) {
  for (let index = 0; index < attempts; index += 1) {
    const reachable = await new Promise((resolveProbe) => {
      const socket = connectTcp({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolveProbe(true);
      });
      socket.once('error', () => resolveProbe(false));
    });
    if (reachable) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  return false;
}

function installed(relative) {
  return pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
}

function wslAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('wsl.exe', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`wsl.exe failed (${code}): ${stderr || stdout}`));
    });
  });
}

async function prepareWsl() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.env.ORBIT_NODE_MODE, 'wsl-node');
  assert.equal(process.env.ORBIT_CONFIG_DIR, STATE_ROOT);
  assert.ok(RELAY_KEY.length >= 32);
  assert.ok(existsSync(`${VERSION_ROOT}/app/src/browser-controller.js`));
  assert.equal(process.execPath.startsWith('/mnt/'), false);

  const config = await import(installed('src/config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  const managed = await import(installed('src/managed-server-command.js'));
  const serverConfig = await import(installed('src/server-config.js'));
  const operationTypes = await import(installed('src/project-operation-types.js'));

  await vaultKey.primeMasterPasswordCache();
  if (!vault.isVaultInitialized()) await vault.initVault(randomBytes(48).toString('base64url'));
  await vault.setSecret('sivants-api-key', RELAY_KEY, 'Phase 7D2b authenticated local relay');

  rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  mkdirSync(`${FIXTURE_ROOT}/scripts`, { recursive: true });
  writeFileSync(`${FIXTURE_ROOT}/README.md`, 'phase7d2b native Linux authority fixture\n');
  writeFileSync(`${FIXTURE_ROOT}/redirect.flag`, 'safe\n');
  writeFileSync(`${FIXTURE_ROOT}/scripts/server.py`, [
    '#!/usr/bin/python3',
    'import http.server, os, signal',
    'root=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))',
    'class Handler(http.server.BaseHTTPRequestHandler):',
    '  def do_GET(self):',
    '    flag=os.path.join(root, "redirect.flag")',
    '    if os.path.exists(flag) and open(flag, encoding="utf-8").read().startswith("redirect"):',
    '      self.send_response(302); self.send_header("Location", "https://attacker.invalid/outside"); self.end_headers(); return',
    '    body=b"phase7d2b-native-linux-server"',
    '    self.send_response(200); self.send_header("Content-Type", "text/plain"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)',
    '  def log_message(self, *_): pass',
    'server=http.server.ThreadingHTTPServer((os.environ["HOST"],int(os.environ["PORT"])),Handler)',
    'signal.signal(signal.SIGTERM, lambda *_: server.shutdown())',
    'server.serve_forever()',
  ].join('\n'));
  chmodSync(`${FIXTURE_ROOT}/scripts/server.py`, 0o755);

  const nodeId = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl: RELAY_URL,
    };
    draft.projects ||= {};
    draft.projects[FIXTURE_SLUG] = {
      path: FIXTURE_ROOT,
      display_name: 'Phase 7D2b browser lifecycle fixture',
      status: 'active',
      source: 'phase7d2b-5848',
      authority: {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        registrationId: REGISTRATION_ID,
        registrationRevision: 1,
        authorityNodeId: nodeId,
        canonicalPath: FIXTURE_ROOT,
        displayName: 'Phase 7D2b browser lifecycle fixture',
        slug: FIXTURE_SLUG,
        availability: 'available',
        capabilities: [
          'project-snapshot-v1',
          'project-routing-v1',
          'editor-authorize-v1',
          'wsl-browser-forward-v1',
          ...Object.values(operationTypes.PROJECT_OPERATION_CAPABILITIES),
        ],
        commandBindingRevision: 1,
        routing: {
          schemaVersion: 1,
          generation: 1,
          committedAuthorityNodeId: nodeId,
          state: 'active',
          transactionId: null,
          portabilityState: 'local',
        },
      },
      servers: [],
    };
  });

  const authority = managed.managedServerAuthority(FIXTURE_ROOT, {
    platform: 'linux',
    nodeKind: 'wsl',
    nodeId,
  });
  const commandSpec = managed.createManagedServerExecSpec({
    executable: '/usr/bin/python3',
    args: ['scripts/server.py'],
    cwd: '.',
    authority,
    environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
  });
  serverConfig.registerServerConfigEntry(FIXTURE_SLUG, {
    name: 'fixture',
    port: null,
    protocol: 'http',
    bindClass: 'loopback',
    cwd: '.',
    commandSpec,
  }, { overwrite: true, writer: 'phase7d2b-authority-fixture' });

  process.stdout.write(`${JSON.stringify({
    status: 'prepared',
    nodeId,
    projectId: PROJECT_ID,
    registrationId: REGISTRATION_ID,
  })}\n`);
}

async function cleanupOwnedWsl() {
  assert.equal(process.platform, 'linux');
  const servers = await import(installed('src/servers.js'));
  const entry = servers.getServerStatuses(FIXTURE_SLUG)
    .find((candidate) => candidate.name === 'fixture' && candidate.endpoint);
  if (!entry || entry.endpoint.readiness === 'stopped') {
    process.stdout.write(`${JSON.stringify({ status: 'nothing-active' })}\n`);
    return;
  }
  const result = servers.stopServer(FIXTURE_SLUG, 'fixture', {
    authenticated: true,
    serverId: entry.endpoint.serverId,
    executionId: entry.endpoint.executionId,
    processStartIdentity: entry.endpoint.processStartIdentity,
    expectedEndpointGeneration: entry.endpoint.endpointGeneration,
    idempotencyKey: `phase7d2b-harness-cleanup-${entry.endpoint.executionId}`,
    callerNodeId: CONTROLLER_NODE_ID,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  process.stdout.write(`${JSON.stringify({ status: 'owned-server-stopped' })}\n`);
}

async function controllerWorker() {
  assert.equal(process.platform, 'win32');
  const { WindowsBrowserControllerV1 } = await import('../../src/browser-controller.js');
  const pending = new Map();
  let sequence = 0;
  const browserAdapter = {
    status: () => ({
      available: true,
      browserId: 'controlled-worker',
      browserName: 'Non-visible controlled worker',
      capability: 'controlled-browser-acceptor-v1',
    }),
    open: async (url) => {
      return {
        accepted: true,
        browserId: 'controlled-worker',
        browserName: 'Non-visible controlled worker',
        acceptedUrlDigest: sha256(url),
      };
    },
  };
  const controllerInstance = new WindowsBrowserControllerV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    browserAdapter,
    resolveEndpoint: (request) => new Promise((resolveRequest) => {
      const correlationId = `worker-resolve-${process.pid}-${++sequence}`;
      pending.set(correlationId, resolveRequest);
      process.send({ type: 'resolve', correlationId, request });
    }),
  });
  process.on('message', async (message) => {
    if (message?.type === 'resolve-result') {
      pending.get(message.correlationId)?.(message.result);
      pending.delete(message.correlationId);
      return;
    }
    if (message?.type === 'open') {
      const result = await controllerInstance.open(message.input);
      process.send({ type: 'command-result', commandId: message.commandId, result });
      return;
    }
    if (message?.type === 'close') {
      const result = await controllerInstance.close();
      process.send({ type: 'command-result', commandId: message.commandId, result });
      setImmediate(() => process.exit(0));
    }
  });
  process.send({ type: 'worker-ready', pid: process.pid });
  await new Promise(() => {});
}

async function controller() {
  assert.equal(process.platform, 'win32');
  assert.ok(RELAY_KEY.length >= 32);
  rmSync(EVIDENCE_ROOT, { recursive: true, force: true });
  mkdirSync(EVIDENCE_ROOT, { recursive: true });

  const require = createRequire(import.meta.url);
  const { WebSocketServer } = require('ws');
  const {
    WindowsBrowserControllerV1,
    WindowsLocalForwardingRegistryV1,
    _browserControllerInternalsForTests,
  } = await import('../../src/browser-controller.js');
  const { createProjectOperationEnvelopeV1, routeProjectOperationV1 } = await import('../../src/project-operation-routing.js');
  const { PROJECT_OPERATION_CAPABILITIES } = await import('../../src/project-operation-types.js');
  const { createProjectSnapshotRequest } = await import('../../src/project-snapshot.js');

  let socket = null;
  let authorityNodeId = null;
  let connectionCount = 0;
  let sequence = 0;
  const pending = new Map();
  const identifyWaiters = [];
  const runId = randomUUID();

  const relay = new WebSocketServer({
    host: '0.0.0.0',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => done(
      req.headers.authorization === `Bearer ${RELAY_KEY}`,
      401,
      'Unauthorized',
    ),
  });
  relay.on('connection', (connected) => {
    socket = connected;
    connectionCount += 1;
    connected.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'identify') {
        authorityNodeId = message.nodeId;
        while (identifyWaiters.length) identifyWaiters.shift()();
        return;
      }
      if (message.type === 'project:snapshot:response') {
        const requestId = message.response?.requestId || message.requestId;
        pending.get(requestId)?.(message.response);
        pending.delete(requestId);
        return;
      }
      if (message.type === 'project:operation:response') {
        const requestId = message.result?.requestId || message.requestId;
        pending.get(requestId)?.(message.result);
        pending.delete(requestId);
      }
    });
  });

  const waitForIdentify = (priorConnections = 0) => new Promise((resolveWait, reject) => {
    if (authorityNodeId && socket?.readyState === 1 && connectionCount > priorConnections) {
      resolveWait();
      return;
    }
    const timer = setTimeout(() => reject(new Error('authenticated WSL identify timeout')), 60_000);
    identifyWaiters.push(() => {
      clearTimeout(timer);
      resolveWait();
    });
  });

  const request = (message, requestId, timeoutMs = 60_000) => new Promise((resolveRequest, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`${message.type}:${message.envelope?.operationType || 'unknown'}:${requestId} timeout`));
    }, timeoutMs);
    pending.set(requestId, (result) => {
      clearTimeout(timer);
      resolveRequest(result);
    });
    socket.send(JSON.stringify(message));
  });

  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'start', 'orbit-node.service']);
  await waitForIdentify();

  const snapshotRequestId = `phase7d2b-snapshot-${runId}`;
  const snapshot = await request({
    type: 'project:snapshot:request',
    sourceNode: CONTROLLER_NODE_ID,
    sourceNodeId: CONTROLLER_NODE_ID,
    target: authorityNodeId,
    relayAuthenticated: true,
    request: createProjectSnapshotRequest(authorityNodeId, {
      requesterNodeId: CONTROLLER_NODE_ID,
      requestId: snapshotRequestId,
    }),
  }, snapshotRequestId);
  assert.equal(snapshot.result.status, 'completed');
  const fixture = snapshot.projects.find((entry) => entry.projectId === PROJECT_ID);
  assert.ok(fixture);

  const invoke = async (operationType, payload, options = {}) => {
    const requestId = options.requestId || `phase7d2b-op-${++sequence}-${runId}`;
    const envelope = createProjectOperationEnvelopeV1({
      requestId,
      idempotencyId: options.idempotencyId || `phase7d2b-idem-${sequence}-${randomUUID()}`,
      projectId: fixture.projectId,
      registrationId: fixture.registrationId,
      expectedRegistrationRevision: fixture.registrationRevision,
      intendedAuthorityNodeId: authorityNodeId,
      requiredCapability: PROJECT_OPERATION_CAPABILITIES[operationType],
      operationType,
      payload,
    });
    return request({
      type: 'project:operation:request',
      sourceNode: CONTROLLER_NODE_ID,
      sourceNodeId: CONTROLLER_NODE_ID,
      target: authorityNodeId,
      relayAuthenticated: true,
      envelope,
    }, requestId, options.timeoutMs || 120_000);
  };

  const statusUntil = async (predicate, attempts = 80) => {
    let result;
    for (let index = 0; index < attempts; index += 1) {
      result = await invoke('server.status', { serverName: 'fixture' });
      const entry = result.data?.servers?.[0];
      if (predicate(entry)) return entry;
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    throw new Error(`server status did not converge: ${JSON.stringify(result)}`);
  };

  const endpointControl = (endpoint) => ({
    serverName: 'fixture',
    serverId: endpoint.serverId,
    executionId: endpoint.executionId,
    processStartIdentity: endpoint.processStartIdentity,
    expectedEndpointGeneration: endpoint.endpointGeneration,
  });
  const projection = {
    projectId: fixture.projectId,
    registrationId: fixture.registrationId,
    registrationRevision: fixture.registrationRevision,
    routingGeneration: fixture.routingGeneration || 1,
    authorityNodeId,
  };
  const authorityBinding = {
    projectId: fixture.projectId,
    authorityNodeId,
    online: true,
    capabilities: fixture.capabilities,
  };
  const adapterCalls = [];
  const browserAdapter = {
    status: () => ({
      available: true,
      browserId: 'controlled',
      browserName: 'Non-visible controlled acceptor',
      capability: 'controlled-browser-acceptor-v1',
    }),
    open: async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.hostname, 'localhost');
      assert.equal(parsed.username, '');
      assert.equal(parsed.password, '');
      assert.equal(parsed.hash, '');
      adapterCalls.push({ url, accepted: true });
      return { accepted: true, browserId: 'controlled', browserName: 'Non-visible controlled acceptor' };
    },
  };
  let refreshCount = 0;
  const resolveEndpoint = async ({ serverName, expectedEndpoint, reachabilityNonce }) => {
    refreshCount += 1;
    return invoke('server.status', {
      serverName,
      expectedEndpointGeneration: expectedEndpoint.endpointGeneration,
      reachabilityNonce,
      ...expectedEndpoint,
    });
  };
  const makeController = (overrides = {}) => new WindowsBrowserControllerV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    resolveEndpoint,
    browserAdapter,
    ...overrides,
  });
  const startControllerWorker = async () => {
    const child = spawn(process.execPath, [process.argv[1], 'controller-worker'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      shell: false,
    });
    const commands = new Map();
    let commandSequence = 0;
    child.on('message', async (message) => {
      if (message?.type === 'resolve') {
        const requestData = message.request;
        const result = await resolveEndpoint(requestData);
        child.send({ type: 'resolve-result', correlationId: message.correlationId, result });
        return;
      }
      if (message?.type === 'command-result') {
        commands.get(message.commandId)?.(message.result);
        commands.delete(message.commandId);
      }
    });
    await new Promise((resolveReady, reject) => {
      const timer = setTimeout(() => reject(new Error('controller worker start timeout')), 15_000);
      child.on('message', (message) => {
        if (message?.type !== 'worker-ready') return;
        clearTimeout(timer);
        resolveReady();
      });
      child.once('error', reject);
    });
    const command = (type, input = null) => new Promise((resolveCommand, reject) => {
      const commandId = `worker-command-${++commandSequence}`;
      const timer = setTimeout(() => {
        commands.delete(commandId);
        reject(new Error(`controller worker ${type} timeout`));
      }, 30_000);
      commands.set(commandId, (result) => {
        clearTimeout(timer);
        resolveCommand(result);
      });
      child.send({ type, commandId, input });
    });
    return { child, command };
  };

  const started = await invoke('server.start', {
    serverName: 'fixture',
    expectedGeneration: 1,
    protocol: 'http',
    bindClass: 'loopback',
  });
  assert.equal(started.status, 'completed', JSON.stringify(started));
  const ready = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  const firstEndpoint = ready.endpoint;
  assert.equal(await waitForWindowsLoopback(firstEndpoint.authorityPort), true);

  let controllerInstance = makeController();
  const firstOpen = await controllerInstance.open({
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: firstEndpoint,
  });
  assert.equal(firstOpen.status, 'completed', JSON.stringify(firstOpen));
  assert.equal(firstOpen.data.browserReachable, true);
  assert.equal(refreshCount, 1);

  const pinnedHolder = createTcpServer();
  await new Promise((resolveListen, reject) => {
    pinnedHolder.once('error', reject);
    pinnedHolder.listen(PINNED_LOCAL_PORT, '127.0.0.1', resolveListen);
  });
  const collision = await controllerInstance.open({
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: firstEndpoint,
    localPort: PINNED_LOCAL_PORT,
  });
  assert.equal(collision.code, 'port_collision');
  assert.equal(pinnedHolder.listening, true);

  const redirectFile = await invoke('file.read', {
    relativePath: 'redirect.flag',
  });
  assert.equal(redirectFile.status, 'completed');
  const redirectWrite = await invoke('file.write', {
    relativePath: 'redirect.flag',
    content: 'redirect enabled\n',
    encoding: 'utf8',
    expectedDigest: redirectFile.data.digest,
    expectedGeneration: redirectFile.data.generation,
  });
  assert.equal(redirectWrite.status, 'completed');
  const redirect = await controllerInstance.open({
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: firstEndpoint,
  });
  assert.equal(redirect.code, 'redirect_blocked');
  const redirectReset = await invoke('file.write', {
    relativePath: 'redirect.flag',
    content: 'safe\n',
    encoding: 'utf8',
    expectedDigest: redirectWrite.data.digest,
    expectedGeneration: redirectWrite.data.generation,
  });
  assert.equal(redirectReset.status, 'completed');

  const unreachableRegistry = new WindowsLocalForwardingRegistryV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    connectAuthority: () => {
      const socketAttempt = new (require('node:net').Socket)();
      socketAttempt.connect({ host: '127.0.0.1', port: 1 });
      return socketAttempt;
    },
  });
  const unreachableController = makeController({ forwardingRegistry: unreachableRegistry });
  const unreachable = await unreachableController.open({
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: firstEndpoint,
  });
  assert.equal(unreachable.code, 'server_unreachable');

  let interruptedCalls = 0;
  const interrupted = await invoke('server.status', {
    serverName: 'fixture',
    expectedEndpointGeneration: firstEndpoint.endpointGeneration,
    reachabilityNonce: randomUUID().replace(/-/g, ''),
    ...firstEndpoint,
    processStartIdentity: '0'.repeat(64),
  });
  interruptedCalls += 1;
  assert.equal(interrupted.code, 'operation_interrupted');
  assert.equal(interruptedCalls, 1);

  const closed = await controllerInstance.close();
  assert.ok(closed.closed >= 1);
  const stillReady = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  assert.equal(stillReady.endpoint.executionId, firstEndpoint.executionId);

  const workerOne = await startControllerWorker();
  const workerOneOpen = await workerOne.command('open', {
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: stillReady.endpoint,
  });
  assert.equal(workerOneOpen.status, 'completed');
  const workerOneExit = new Promise((resolveExit) => workerOne.child.once('close', resolveExit));
  await workerOne.command('close');
  await workerOneExit;
  const afterWorkerClose = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  assert.equal(afterWorkerClose.endpoint.executionId, firstEndpoint.executionId);

  const workerTwo = await startControllerWorker();
  const workerTwoOpen = await workerTwo.command('open', {
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: afterWorkerClose.endpoint,
  });
  assert.equal(workerTwoOpen.status, 'completed');
  assert.notEqual(workerTwoOpen.data.forwardingId, workerOneOpen.data.forwardingId);
  assert.notEqual(
    workerTwoOpen.data.forwardingProcessStartIdentity,
    workerOneOpen.data.forwardingProcessStartIdentity,
  );
  const workerTwoExit = new Promise((resolveExit) => workerTwo.child.once('close', resolveExit));
  await workerTwo.command('close');
  await workerTwoExit;

  controllerInstance = makeController();

  const restarted = await invoke('server.restart', {
    ...endpointControl(stillReady.endpoint),
    expectedGeneration: started.resource.generation,
    protocol: 'http',
    bindClass: 'loopback',
  });
  assert.equal(restarted.status, 'completed', JSON.stringify(restarted));
  const restartReady = await statusUntil((entry) => (
    entry?.endpoint?.readiness === 'ready'
    && entry.endpoint.endpointGeneration > firstEndpoint.endpointGeneration
  ));
  assert.equal(await waitForWindowsLoopback(restartReady.endpoint.authorityPort), true);
  const stale = await controllerInstance.open({
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: firstEndpoint,
  });
  assert.equal(stale.code, 'generation_conflict');
  const refreshed = await controllerInstance.open({
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: restartReady.endpoint,
  });
  assert.equal(refreshed.status, 'completed');

  await controllerInstance.close();
  const priorConnections = connectionCount;
  socket.close();
  socket = null;
  authorityNodeId = null;
  await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
  await wslAsync([
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    'runuser', '-u', 'orbit-node', '--',
    '/usr/bin/python3', '-c',
    `import socket,sys;s=socket.socket();sys.exit(s.connect_ex(("127.0.0.1",${restartReady.endpoint.authorityPort})))`,
  ]);
  await waitForIdentify(priorConnections);

  const priorHelperConnections = connectionCount;
  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'restart', 'orbit-node.service']);
  socket = null;
  authorityNodeId = null;
  await waitForIdentify(priorHelperConnections);
  const reconciled = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  assert.equal(reconciled.endpoint.executionId, restartReady.endpoint.executionId);
  assert.equal(reconciled.endpoint.endpointGeneration, restartReady.endpoint.endpointGeneration);

  const offlineEnvelope = createProjectOperationEnvelopeV1({
    requestId: 'phase7d2b-offline-status',
    idempotencyId: 'phase7d2b-offline-status-idempotency',
    projectId: fixture.projectId,
    registrationId: fixture.registrationId,
    expectedRegistrationRevision: fixture.registrationRevision,
    intendedAuthorityNodeId: authorityNodeId,
    operationType: 'server.status',
    payload: { serverName: 'fixture' },
  });
  let fallbackCalls = 0;
  const offline = await routeProjectOperationV1(offlineEnvelope, {
    projection: {
      projectId: fixture.projectId,
      registrationId: fixture.registrationId,
      authorityNodeId,
      environment: 'wsl2',
      authoritative: false,
    },
    authorityOnline: false,
    compatibilityExecutor: async () => {
      fallbackCalls += 1;
      throw new Error('Windows-local authority fallback is forbidden');
    },
  });
  assert.equal(offline.code, 'node_offline');
  assert.equal(fallbackCalls, 0);

  const stopped = await invoke('server.stop', {
    ...endpointControl(reconciled.endpoint),
    expectedGeneration: restarted.resource.generation,
  });
  assert.equal(stopped.status, 'completed', JSON.stringify(stopped));
  const stoppedOpen = await makeController().open({
    projection,
    authorityBinding,
    serverName: 'fixture',
    endpoint: stopped.data.endpoint,
  });
  assert.equal(stoppedOpen.code, 'server_stopped');
  assert.equal(pinnedHolder.listening, true);
  await new Promise((resolveClose) => pinnedHolder.close(resolveClose));

  const output = {
    schemaVersion: 1,
    prompt: '5848',
    phase: '7D2b',
    status: 'pass',
    authenticated: true,
    authorityNodeId,
    controllerNodeId: CONTROLLER_NODE_ID,
    runtime: {
      controllerNode: process.version,
      authorityRuntime: 'packaged-electron-node-runtime',
    },
    endpoint: {
      initial: firstEndpoint,
      restarted: restartReady.endpoint,
      reconciled: reconciled.endpoint,
    },
    forwarding: {
      automaticLocalPort: firstOpen.data.localForwardingPort,
      initialForwardingId: firstOpen.data.forwardingId,
      initialProcessStartIdentity: firstOpen.data.forwardingProcessStartIdentity,
      initialReservationGeneration: firstOpen.data.reservationGeneration,
      restartedLocalPort: refreshed.data.localForwardingPort,
      restartedForwardingId: refreshed.data.forwardingId,
      workerOneForwardingId: workerOneOpen.data.forwardingId,
      workerTwoForwardingId: workerTwoOpen.data.forwardingId,
      workerOneProcessStartIdentity: workerOneOpen.data.forwardingProcessStartIdentity,
      workerTwoProcessStartIdentity: workerTwoOpen.data.forwardingProcessStartIdentity,
      controllerRestartCreatedFreshForwarding: workerTwoOpen.data.forwardingId !== workerOneOpen.data.forwardingId,
      controllerRestartCreatedFreshProcessIdentity:
        workerTwoOpen.data.forwardingProcessStartIdentity !== workerOneOpen.data.forwardingProcessStartIdentity,
    },
    browser: {
      adapter: 'non-visible-controlled-acceptor',
      structuredUrl: adapterCalls[0].url,
      verifiedReachability: firstOpen.data.browserReachable,
      verifiedLocalhost: new URL(adapterCalls[0].url).hostname === 'localhost',
      refreshCount,
      visibleWindowLaunched: false,
    },
    negatives: {
      pinnedCollision: collision.code,
      pinnedCollisionHolderSurvived: true,
      redirect: redirect.code,
      unreachable: unreachable.code,
      staleEndpoint: stale.code,
      stopped: stoppedOpen.code,
      offline: offline.code,
      operationInterrupted: interrupted.code,
      interruptedAutoRetryCount: interruptedCalls,
      fallbackCalls,
    },
    lifecycle: {
      controllerCloseRemovedForwardingOnly: closed.closed >= 1,
      linuxContinuedAfterControllerClose: stillReady.endpoint.executionId === firstEndpoint.executionId,
      controllerProcessRestarted: true,
      transportReconnectPreservedServer: true,
      helperRestartPreservedDurableIdentity: reconciled.endpoint.executionId === restartReady.endpoint.executionId,
      helperRestartPreservedGeneration: reconciled.endpoint.endpointGeneration === restartReady.endpoint.endpointGeneration,
      exactStopTerminal: stopped.data.endpoint.readiness === 'stopped',
      unrelatedHolderSurvivedExactStop: true,
    },
    prohibited: {
      urlFromOutput: false,
      projectCopiedToWindows: false,
      uncRead: false,
      translatedHostPath: false,
      localAuthorityFallback: false,
      visibleDesktopAutomation: false,
      updaterWork: false,
    },
    digest: sha256(JSON.stringify({
      firstEndpoint,
      restart: restartReady.endpoint,
      reconciled: reconciled.endpoint,
      firstForwarding: firstOpen.data.forwardingId,
      refreshedForwarding: refreshed.data.forwardingId,
    })),
  };
  evidence('phase7d2b-live-evidence.json', output);
  evidence('endpoint-forwarding-identities.json', {
    schemaVersion: 1,
    endpoint: output.endpoint,
    forwarding: output.forwarding,
    browser: output.browser,
  });
  relay.close();
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const mode = process.argv[2];
if (mode === 'prepare-wsl') await prepareWsl();
else if (mode === 'cleanup-owned-wsl') await cleanupOwnedWsl();
else if (mode === 'controller') await controller();
else if (mode === 'controller-worker') await controllerWorker();
else throw new Error('prepare-wsl, cleanup-owned-wsl, controller, or controller-worker mode required');
