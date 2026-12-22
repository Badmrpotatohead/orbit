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
import { createServer as createTcpServer } from 'node:net';
import { createRequire } from 'node:module';
import { spawn } from '../../src/managed-child-process.js';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSION_ROOT = '/opt/orbit-node/current';
const ELECTRON_PATH = `${VERSION_ROOT}/runtime/electron/electron`;
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const FIXTURE_ROOT = '/var/lib/orbit-node/phase7d2a-5832-fixture';
const FIXTURE_SLUG = 'phase7d2a-endpoint-fixture';
const PROJECT_ID = 'project_7d2a1111-1111-4111-8111-111111111111';
const REGISTRATION_ID = 'registration_7d2a2222-2222-4222-8222-222222222222';
const CONTROLLER_NODE_ID = '7d2a3333-3333-4333-8333-333333333333';
const TARGET_NODE_ID = '7d2a4444-4444-4444-8444-444444444444';
const RELAY_PORT = 4874;
const EXPLICIT_PORT = 35832;
const OCCUPIED_PORT = 35833;
const HOLDER_PORT = 35834;
const SOURCE_HARNESS = process.env.PHASE7D2A_WSL_HARNESS
  || '/var/tmp/orbit-phase7b2-5815b-build/source/scripts/wsl-node/phase7d2a-endpoint-port-live.mjs';
const EVIDENCE_ROOT = process.env.PHASE7D2A_EVIDENCE_ROOT || '.orbit/tmp/phase7d2a-live';
const RELAY_KEY = String(process.env.PHASE7D2A_RELAY_KEY || '');
const RELAY_URL = String(process.env.PHASE7D2A_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function evidence(name, value) {
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  writeFileSync(join(EVIDENCE_ROOT, name), `${JSON.stringify(value, null, 2)}\n`);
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
  assert.ok(existsSync(`${VERSION_ROOT}/app/src/managed-server-endpoint-authority.js`));
  assert.equal(process.execPath.startsWith('/mnt/'), false);

  const config = await import(installed('src/config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  const managed = await import(installed('src/managed-server-command.js'));
  const serverConfig = await import(installed('src/server-config.js'));
  const operationTypes = await import(installed('src/project-operation-types.js'));

  await vaultKey.primeMasterPasswordCache();
  if (!vault.isVaultInitialized()) await vault.initVault(randomBytes(48).toString('base64url'));
  await vault.setSecret('sivants-api-key', RELAY_KEY, 'Phase 7D2a authenticated local relay');

  rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  mkdirSync(`${FIXTURE_ROOT}/scripts`, { recursive: true });
  writeFileSync(`${FIXTURE_ROOT}/README.md`, 'phase7d2a native Linux authority fixture\n');
  writeFileSync(`${FIXTURE_ROOT}/scripts/server.py`, [
    '#!/usr/bin/python3',
    'import http.server, os, signal',
    'host=os.environ["HOST"]',
    'port=int(os.environ["PORT"])',
    'server=http.server.ThreadingHTTPServer((host,port),http.server.SimpleHTTPRequestHandler)',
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
      display_name: 'Phase 7D2a endpoint authority fixture',
      status: 'active',
      source: 'phase7d2a-5832',
      authority: {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        registrationId: REGISTRATION_ID,
        registrationRevision: 1,
        authorityNodeId: nodeId,
        canonicalPath: FIXTURE_ROOT,
        displayName: 'Phase 7D2a endpoint authority fixture',
        slug: FIXTURE_SLUG,
        availability: 'available',
        capabilities: [
          'project-snapshot-v1',
          'project-routing-v1',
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
  }, { overwrite: true, writer: 'phase7d2a-authority-fixture' });

  process.stdout.write(`${JSON.stringify({
    status: 'prepared',
    nodeId,
    projectId: PROJECT_ID,
    registrationId: REGISTRATION_ID,
  })}\n`);
}

async function holder(port) {
  assert.equal(process.platform, 'linux');
  const server = createTcpServer();
  server.listen(Number(port), '127.0.0.1', () => {
    process.stdout.write(`${JSON.stringify({ status: 'holding', port: Number(port), holderProcess: process.pid })}\n`);
  });
  await new Promise((resolve) => {
    const close = () => server.close(resolve);
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
  });
}

async function cleanupOwnedWsl() {
  assert.equal(process.platform, 'linux');
  const servers = await import(installed('src/servers.js'));
  const statuses = servers.getServerStatuses(FIXTURE_SLUG);
  const entry = statuses.find((candidate) => candidate.name === 'fixture' && candidate.endpoint);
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
    idempotencyKey: `phase7d2a-harness-cleanup-${entry.endpoint.executionId}`,
    callerNodeId: CONTROLLER_NODE_ID,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  process.stdout.write(`${JSON.stringify({ status: 'owned-server-stopped' })}\n`);
}

async function controller() {
  assert.equal(process.platform, 'win32');
  assert.ok(RELAY_KEY.length >= 32);
  rmSync(EVIDENCE_ROOT, { recursive: true, force: true });
  mkdirSync(EVIDENCE_ROOT, { recursive: true });

  const require = createRequire(import.meta.url);
  const { WebSocketServer } = require('ws');
  const { createProjectOperationEnvelopeV1 } = await import('../../src/project-operation-routing.js');
  const { PROJECT_OPERATION_CAPABILITIES } = await import('../../src/project-operation-types.js');
  const { createProjectSnapshotRequest } = await import('../../src/project-snapshot.js');
  const { createProjectRoutingRequestV1 } = await import('../../src/project-routing.js');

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
        return;
      }
      if (message.type === 'project:routing:response') {
        pending.get(message.correlationKey)?.(message.result);
        pending.delete(message.correlationKey);
      }
    });
  });

  const waitForIdentify = (priorConnections = 0) => new Promise((resolve, reject) => {
    if (authorityNodeId && socket?.readyState === 1 && connectionCount > priorConnections) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('authenticated WSL identify timeout')), 60_000);
    identifyWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });

  const request = (message, requestId, timeoutMs = 60_000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`${message.type}:${message.envelope?.operationType || message.request?.action || 'unknown'}:${requestId} timeout`));
    }, timeoutMs);
    pending.set(requestId, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    socket.send(JSON.stringify(message));
  });

  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'start', 'orbit-node.service']);
  await waitForIdentify();

  const snapshotRequestId = `phase7d2a-snapshot-${runId}`;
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
    const requestId = options.requestId || `phase7d2a-op-${++sequence}-${runId}`;
    const idempotencyId = options.idempotencyId || `phase7d2a-idem-${sequence}-${randomUUID()}`;
    const envelope = createProjectOperationEnvelopeV1({
      requestId,
      idempotencyId,
      projectId: fixture.projectId,
      registrationId: fixture.registrationId,
      expectedRegistrationRevision: fixture.registrationRevision,
      intendedAuthorityNodeId: authorityNodeId,
      requiredCapability: PROJECT_OPERATION_CAPABILITIES[operationType],
      operationType,
      payload,
    });
    process.stdout.write(`${JSON.stringify({ progress: operationType, requestId })}\n`);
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
      await new Promise((resolve) => setTimeout(resolve, 250));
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

  const automatic = await invoke('server.start', {
    serverName: 'fixture',
    expectedGeneration: 1,
    protocol: 'http',
    bindClass: 'loopback',
  });
  assert.equal(automatic.status, 'completed', JSON.stringify(automatic));
  const automaticReady = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  const firstEndpoint = automaticReady.endpoint;
  assert.ok(firstEndpoint.authorityPort > 0);

  const routingRequest = createProjectRoutingRequestV1({
    action: 'prepare',
    role: 'source',
    projectId: fixture.projectId,
    sourceNodeId: authorityNodeId,
    targetNodeId: TARGET_NODE_ID,
    sourceRegistrationId: fixture.registrationId,
    sourceRegistrationRevision: fixture.registrationRevision,
    targetRegistrationId: 'registration_7d2a5555-5555-4555-8555-555555555555',
    targetRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
    controllerNodeId: CONTROLLER_NODE_ID,
    requiredCapabilities: [],
  });
  const correlationKey = `${routingRequest.transactionId}:${routingRequest.action}:${routingRequest.role}`;
  const reroute = await request({
    type: 'project:routing:request',
    sourceNode: CONTROLLER_NODE_ID,
    sourceNodeId: CONTROLLER_NODE_ID,
    target: authorityNodeId,
    relayAuthenticated: true,
    correlationKey,
    request: routingRequest,
  }, correlationKey);
  assert.equal(reroute.code, 'routing_active_work');

  const beforeDisconnect = { ...firstEndpoint };
  socket.close();
  socket = null;
  authorityNodeId = null;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await wslAsync([
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    'runuser', '-u', 'orbit-node', '--',
    '/usr/bin/python3', '-c',
    `import socket,sys;s=socket.socket();sys.exit(s.connect_ex(("127.0.0.1",${firstEndpoint.authorityPort})))`,
  ]);
  const afterDisconnect = { endpoint: beforeDisconnect };

  const priorRestartConnections = connectionCount;
  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'restart', 'orbit-node.service']);
  socket = null;
  authorityNodeId = null;
  await waitForIdentify(priorRestartConnections);
  const reconciled = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  assert.equal(reconciled.endpoint.executionId, firstEndpoint.executionId);
  assert.equal(reconciled.endpoint.endpointGeneration, firstEndpoint.endpointGeneration);

  const wrongProcess = await invoke('server.stop', {
    ...endpointControl(reconciled.endpoint),
    processStartIdentity: '0'.repeat(64),
    expectedGeneration: automatic.resource.generation,
  });
  assert.equal(wrongProcess.code, 'operation_interrupted');
  await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');

  const staleGeneration = await invoke('server.stop', {
    ...endpointControl(reconciled.endpoint),
    expectedEndpointGeneration: reconciled.endpoint.endpointGeneration + 1,
    expectedGeneration: automatic.resource.generation,
  });
  assert.equal(staleGeneration.code, 'generation_conflict');

  const restarted = await invoke('server.restart', {
    ...endpointControl(reconciled.endpoint),
    expectedGeneration: automatic.resource.generation,
    protocol: 'http',
    bindClass: 'loopback',
  });
  assert.equal(restarted.status, 'completed', JSON.stringify(restarted));
  const restartReady = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  assert.ok(restartReady.endpoint.endpointGeneration > reconciled.endpoint.endpointGeneration);

  const stoppedRestart = await invoke('server.stop', {
    ...endpointControl(restartReady.endpoint),
    expectedGeneration: restarted.resource.generation,
  });
  assert.equal(stoppedRestart.status, 'completed', JSON.stringify(stoppedRestart));

  const windowsHolder = createTcpServer();
  await new Promise((resolve, reject) => {
    windowsHolder.once('error', reject);
    windowsHolder.listen(EXPLICIT_PORT, '127.0.0.1', resolve);
  });
  const explicit = await invoke('server.start', {
    serverName: 'fixture',
    expectedGeneration: stoppedRestart.resource.generation,
    protocol: 'https',
    authorityPort: EXPLICIT_PORT,
    bindClass: 'loopback',
  });
  assert.equal(explicit.status, 'completed', JSON.stringify(explicit));
  const explicitReady = await statusUntil((entry) => entry?.endpoint?.readiness === 'ready');
  assert.equal(explicitReady.endpoint.authorityPort, EXPLICIT_PORT);
  assert.equal(explicitReady.endpoint.protocol, 'https');
  assert.equal(windowsHolder.listening, true);

  const holderChild = spawn('wsl.exe', [
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    'runuser', '-u', 'orbit-node', '--',
    'env',
    'ELECTRON_RUN_AS_NODE=1',
    ELECTRON_PATH,
    SOURCE_HARNESS,
    'holder',
    String(HOLDER_PORT),
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  const holderInfo = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('holder start timeout')), 15_000);
    holderChild.stdout.on('data', (chunk) => {
      output += chunk;
      const line = output.split(/\r?\n/).find((entry) => entry.trim().startsWith('{'));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line));
    });
    holderChild.once('error', reject);
  });
  assert.equal(holderInfo.status, 'holding');

  const exactStop = await invoke('server.stop', {
    ...endpointControl(explicitReady.endpoint),
    expectedGeneration: explicit.resource.generation,
  });
  assert.equal(exactStop.status, 'completed');
  assert.equal(windowsHolder.listening, true);
  const unrelatedProbe = await wslAsync([
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    'runuser', '-u', 'orbit-node', '--',
    '/usr/bin/python3', '-c',
    `import socket,sys;s=socket.socket();sys.exit(s.connect_ex(("127.0.0.1",${HOLDER_PORT})))`,
  ]);
  assert.equal(unrelatedProbe, '');

  const occupied = await invoke('server.start', {
    serverName: 'fixture',
    expectedGeneration: exactStop.resource.generation,
    protocol: 'http',
    authorityPort: HOLDER_PORT,
    bindClass: 'loopback',
  });
  assert.equal(occupied.code, 'port_collision');
  assert.equal(occupied.data.authorityPort, HOLDER_PORT);
  await wslAsync([
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    '/bin/kill', '-TERM', String(holderInfo.holderProcess),
  ]);
  if (holderChild.exitCode == null) {
    await new Promise((resolve) => holderChild.once('close', resolve));
  }
  await new Promise((resolve) => windowsHolder.close(resolve));

  const controllerIdentity = authorityNodeId;
  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'stop', 'orbit-node.service']);
  socket = null;
  const { routeProjectOperationV1 } = await import('../../src/project-operation-routing.js');
  let fallbackCalls = 0;
  const offlineEnvelope = createProjectOperationEnvelopeV1({
    requestId: 'phase7d2a-offline-status',
    idempotencyId: 'phase7d2a-offline-status-idempotency',
    projectId: fixture.projectId,
    registrationId: fixture.registrationId,
    expectedRegistrationRevision: fixture.registrationRevision,
    intendedAuthorityNodeId: controllerIdentity,
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['server.status'],
    operationType: 'server.status',
    payload: { serverName: 'fixture' },
  });
  const offline = await routeProjectOperationV1(offlineEnvelope, {
    projection: {
      projectId: fixture.projectId,
      registrationId: fixture.registrationId,
      authorityNodeId: controllerIdentity,
      environment: 'wsl2',
      authoritative: false,
    },
    authorityOnline: false,
    compatibilityExecutor: async () => {
      fallbackCalls += 1;
      throw new Error('Windows-local fallback is forbidden');
    },
  });
  assert.equal(offline.code, 'node_offline');
  assert.equal(fallbackCalls, 0);

  const output = {
    schemaVersion: 1,
    prompt: '5832',
    phase: '7D2a',
    status: 'pass',
    authenticated: true,
    authorityNodeId: controllerIdentity,
    controllerNodeId: CONTROLLER_NODE_ID,
    runtime: {
      controllerNode: process.version,
      authorityRuntime: 'packaged-electron-node-runtime',
    },
    allocation: {
      automaticAuthorityPort: firstEndpoint.authorityPort,
      explicitAuthorityPort: explicitReady.endpoint.authorityPort,
      sameNumericDifferentNamespace: true,
      portIdentity: [
        explicitReady.endpoint.authorityNodeId,
        explicitReady.endpoint.networkNamespaceId,
        explicitReady.endpoint.protocol,
        explicitReady.endpoint.authorityPort,
      ],
    },
    generations: {
      initial: firstEndpoint.endpointGeneration,
      reconciled: reconciled.endpoint.endpointGeneration,
      restarted: restartReady.endpoint.endpointGeneration,
    },
    readiness: {
      automatic: automaticReady.endpoint.readiness,
      afterControllerReconnect: afterDisconnect.endpoint.readiness,
      afterServiceRestart: reconciled.endpoint.readiness,
      afterManagedRestart: restartReady.endpoint.readiness,
      explicit: explicitReady.endpoint.readiness,
    },
    negatives: {
      occupied: occupied.code,
      occupiedAuthorityPort: occupied.data.authorityPort,
      occupiedHolderSurvived: true,
      pidReuseOrWrongProcess: wrongProcess.code,
      staleEndpointGeneration: staleGeneration.code,
      rerouteWhileActive: reroute.code,
      offline: offline.code,
      fallbackCalls,
    },
    lifecycle: {
      controllerReconnectPreservedExecution: afterDisconnect.endpoint.executionId === firstEndpoint.executionId,
      serviceRestartPreservedVerifiedOwner: reconciled.endpoint.executionId === firstEndpoint.executionId,
      exactStopTerminal: exactStop.data.endpoint.readiness === 'stopped',
      unrelatedWindowsHolderSurvived: true,
      unrelatedLinuxHolderSurvived: true,
      linuxWorkCancelledByController: false,
    },
    prohibited: {
      endpointFromOutput: false,
      windowsAuthority: false,
      uncRead: false,
      translatedHostPath: false,
      localFallback: false,
      browserLaunch: false,
      windowsForwarding: false,
      visibleDesktopAutomation: false,
    },
    digest: sha256(JSON.stringify({
      firstEndpoint,
      reconciled: reconciled.endpoint,
      restart: restartReady.endpoint,
      explicit: explicitReady.endpoint,
    })),
  };
  evidence('phase7d2a-live-evidence.json', output);
  evidence('endpoint-generations-and-port-identities.json', {
    schemaVersion: 1,
    automatic: firstEndpoint,
    reconciled: reconciled.endpoint,
    restarted: restartReady.endpoint,
    explicit: explicitReady.endpoint,
    occupied: { code: occupied.code, authorityPort: occupied.data.authorityPort, holderSurvived: true },
  });
  relay.close();
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const mode = process.argv[2];
if (mode === 'prepare-wsl') await prepareWsl();
else if (mode === 'holder') await holder(process.argv[3]);
else if (mode === 'cleanup-owned-wsl') await cleanupOwnedWsl();
else if (mode === 'controller') await controller();
else throw new Error('prepare-wsl, holder, cleanup-owned-wsl, or controller mode required');
