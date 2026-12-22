#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { spawn } from '../../src/managed-child-process.js';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSION_ROOT = '/opt/orbit-node/current';
const ELECTRON_PATH = `${VERSION_ROOT}/runtime/electron/electron`;
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const WSL_HARNESS_PATH = process.env.PHASE7D1_WSL_HARNESS
  || '/var/tmp/orbit-phase7b2-5815b-build/source/scripts/wsl-node/phase7d1-editor-controller-live.mjs';
const FIXTURE_ROOT = '/var/lib/orbit-node/phase7d1-5829-fixture';
const OUTSIDE_FILE = '/var/lib/orbit-node/phase7d1-5829-outside.txt';
const FIXTURE_SLUG = 'phase7d1-editor-fixture';
const PROJECT_ID = 'project_71111111-1111-4111-8111-111111111111';
const REGISTRATION_ID = 'registration_72222222-2222-4222-8222-222222222222';
const CONTROLLER_NODE_ID = '73333333-3333-4333-8333-333333333333';
const WRONG_CONTROLLER_NODE_ID = '74444444-4444-4444-8444-444444444444';
const RELAY_PORT = 4873;
const EVIDENCE_ROOT = process.env.PHASE7D1_EVIDENCE_ROOT || '.tmp/phase7d1-live';
const RELAY_KEY = String(process.env.PHASE7D1_RELAY_KEY || '');
const RELAY_URL = String(process.env.PHASE7D1_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`);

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

async function prepareWsl() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.env.ORBIT_NODE_MODE, 'wsl-node');
  assert.equal(process.env.ORBIT_CONFIG_DIR, STATE_ROOT);
  assert.ok(RELAY_KEY.length >= 32);
  assert.ok(existsSync(`${VERSION_ROOT}/app/src/editor-controller.js`));
  assert.equal(process.execPath.startsWith('/mnt/'), false);
  const config = await import(installed('src/config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  await vaultKey.primeMasterPasswordCache();
  if (!vault.isVaultInitialized()) await vault.initVault(randomBytes(48).toString('base64url'));
  await vault.setSecret('sivants-api-key', RELAY_KEY, 'Phase 7D1 authenticated local relay');

  rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  rmSync(OUTSIDE_FILE, { force: true });
  mkdirSync(`${FIXTURE_ROOT}/src`, { recursive: true });
  writeFileSync(`${FIXTURE_ROOT}/README.md`, 'phase7d1 native Linux authority fixture\n');
  writeFileSync(`${FIXTURE_ROOT}/src/app.js`, 'export const authority = "linux";\n');
  writeFileSync(OUTSIDE_FILE, 'outside the registered project\n');
  symlinkSync(OUTSIDE_FILE, `${FIXTURE_ROOT}/escape.txt`);
  const nodeId = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl: RELAY_URL,
    };
    draft.editorAuthorization = { ttlSeconds: 2 };
    draft.projects ||= {};
    draft.projects[FIXTURE_SLUG] = {
      path: FIXTURE_ROOT,
      display_name: 'Phase 7D1 editor authority fixture',
      status: 'active',
      source: 'phase7d1-5829',
      authority: {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        registrationId: REGISTRATION_ID,
        registrationRevision: 1,
        authorityNodeId: nodeId,
        canonicalPath: FIXTURE_ROOT,
        displayName: 'Phase 7D1 editor authority fixture',
        slug: FIXTURE_SLUG,
        availability: 'available',
        capabilities: ['project-snapshot-v1', 'project-routing-v1', 'editor-authorize-v1'],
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
    };
  });
  process.stdout.write(`${JSON.stringify({
    status: 'prepared',
    nodeId,
    projectId: PROJECT_ID,
    registrationId: REGISTRATION_ID,
    fixtureRoot: FIXTURE_ROOT,
  })}\n`);
}

async function setRouting(state) {
  assert.equal(process.platform, 'linux');
  const config = await import(installed('src/config.js'));
  config.mutateConfig((draft) => {
    const record = draft.projects?.[FIXTURE_SLUG]?.authority;
    assert.ok(record);
    record.routing = {
      ...record.routing,
      state,
      transactionId: state === 'active' ? null : 'phase7d1-live-reroute',
    };
  });
  process.stdout.write(`${JSON.stringify({ status: 'routing-updated', routingState: state })}\n`);
}

async function inspectWsl() {
  assert.equal(process.platform, 'linux');
  const config = await import(installed('src/config.js'));
  const project = config.loadConfig().projects?.[FIXTURE_SLUG];
  process.stdout.write(`${JSON.stringify({
    status: 'inspected',
    exists: !!project,
    projectId: project?.authority?.projectId || null,
    registrationId: project?.authority?.registrationId || null,
    authorityNodeId: project?.authority?.authorityNodeId || null,
    routingState: project?.authority?.routing?.state || null,
    fixtureDigest: existsSync(`${FIXTURE_ROOT}/README.md`)
      ? sha256(readFileSync(`${FIXTURE_ROOT}/README.md`))
      : null,
  })}\n`);
}

function wslAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('wsl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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

async function controller() {
  assert.equal(process.platform, 'win32');
  assert.ok(RELAY_KEY.length >= 32);
  rmSync(EVIDENCE_ROOT, { recursive: true, force: true });
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  const require = createRequire(import.meta.url);
  const { WebSocketServer } = require('ws');
  const {
    EDITOR_AUTHORITY_CAPABILITY,
    VSCODE_WSL_OPEN_CAPABILITY,
    WindowsEditorControllerV1,
    createEditorOpenRequestV1,
    editorFailure,
  } = await import('../../src/editor-controller.js');
  const { createProjectRoutingRequestV1 } = await import('../../src/project-routing.js');

  let socket = null;
  let authorityNodeId = null;
  let connectionCount = 0;
  let identifyWaiter = null;
  const pending = new Map();
  const invocations = [];

  const server = new WebSocketServer({
    host: '0.0.0.0',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => done(
      req.headers.authorization === `Bearer ${RELAY_KEY}`,
      401,
      'Unauthorized',
    ),
  });
  server.on('connection', (connected) => {
    socket = connected;
    connectionCount += 1;
    connected.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'identify') {
        authorityNodeId = message.nodeId;
        const advertised = new Set(message.capabilities || []);
        assert.ok(advertised.has(EDITOR_AUTHORITY_CAPABILITY));
        identifyWaiter?.();
        identifyWaiter = null;
        return;
      }
      if (message.type === 'project:editor-authority:response') {
        const waiting = pending.get(message.correlationId);
        if (!waiting) return;
        clearTimeout(waiting.timer);
        pending.delete(message.correlationId);
        waiting.resolve(message.result);
        return;
      }
      if (message.type === 'project:routing:response') {
        const waiting = pending.get(message.correlationKey);
        if (!waiting) return;
        clearTimeout(waiting.timer);
        pending.delete(message.correlationKey);
        waiting.resolve(message.result);
      }
    });
  });

  const waitForIdentify = () => new Promise((resolve, reject) => {
    if (authorityNodeId && socket?.readyState === 1) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('authenticated WSL identify timeout')), 60_000);
    identifyWaiter = () => {
      clearTimeout(timer);
      resolve();
    };
  });

  const sendAuthority = (action, request, {
    sourceNodeId = CONTROLLER_NODE_ID,
    timeoutMs = 10_000,
  } = {}) => {
    if (!socket || socket.readyState !== 1) {
      return Promise.resolve(editorFailure(Object.assign(new Error('The project’s environment is offline.'), {
        code: 'node_offline',
        retryable: true,
      }), {
        requestId: request?.requestId || null,
        projectId: request?.projectId || null,
        authorityNodeId,
        controllerNodeId: sourceNodeId,
      }));
    }
    const correlationId = `phase7d1_${randomUUID()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(correlationId);
        resolve(editorFailure(Object.assign(new Error('The project’s environment is offline.'), {
          code: 'node_offline',
          retryable: true,
        }), {
          requestId: request?.requestId || null,
          projectId: request?.projectId || null,
          authorityNodeId,
          controllerNodeId: sourceNodeId,
        }));
      }, timeoutMs);
      pending.set(correlationId, { resolve, timer });
      socket.send(JSON.stringify({
        type: 'project:editor-authority:request',
        sourceNode: sourceNodeId,
        sourceNodeId,
        target: authorityNodeId,
        relayAuthenticated: true,
        correlationId,
        action,
        request,
      }));
    });
  };

  const sendRouting = (request, timeoutMs = 10_000) => {
    const correlationKey = `${request.transactionId}:${request.action}:${request.role}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(correlationKey);
        resolve({ status: 'failed', code: 'node_offline' });
      }, timeoutMs);
      pending.set(correlationKey, { resolve, timer });
      socket.send(JSON.stringify({
        type: 'project:routing:request',
        target: authorityNodeId,
        sourceNode: CONTROLLER_NODE_ID,
        relayAuthenticated: true,
        correlationKey,
        request,
      }));
    });
  };

  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'start', 'orbit-node.service']);
  await waitForIdentify();

  const projection = {
    projectId: PROJECT_ID,
    registrationId: REGISTRATION_ID,
    registrationRevision: 1,
    routingGeneration: 1,
    authorityNodeId,
    platform: 'linux',
    environment: 'wsl2',
    capabilities: [EDITOR_AUTHORITY_CAPABILITY],
  };
  const authorityBinding = {
    projectId: PROJECT_ID,
    authorityNodeId,
    authorityLabel: 'Ubuntu-22.04 production authority',
    distribution: 'Ubuntu-22.04',
    remoteProjectRoot: FIXTURE_ROOT,
    online: true,
    capabilities: [EDITOR_AUTHORITY_CAPABILITY],
  };
  const acceptorExecutable = 'C:\\Users\\Fixture\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
  const spawnImpl = (executable, argv, options) => {
    invocations.push({ executable, argv: [...argv], options: { ...options } });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const editor = new WindowsEditorControllerV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    selectedEditorId: 'vscode',
    configuredExecutable: acceptorExecutable,
    env: { LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local' },
    exists: (value) => value === acceptorExecutable,
    spawnImpl,
    audit: { record() {} },
    authorizeRemote: (request) => sendAuthority('authorize', request),
    consumeRemote: (request) => sendAuthority('consume', request),
    finalizeRemote: (request) => sendAuthority('finalize', request),
  });

  const rootOpen = await editor.open({
    projection,
    authorityBinding,
    relativePath: 'README.md',
    line: 1,
    column: 1,
  });
  const nestedOpen = await editor.open({
    projection,
    authorityBinding,
    relativePath: 'src/app.js',
    line: 19,
    column: 6,
  });
  assert.equal(rootOpen.status, 'completed', JSON.stringify(rootOpen));
  assert.equal(nestedOpen.status, 'completed', JSON.stringify(nestedOpen));

  const rawRequest = (relativePath, overrides = {}) => createEditorOpenRequestV1({
    requestId: `phase7d1-${randomUUID()}`,
    projectId: PROJECT_ID,
    registrationId: REGISTRATION_ID,
    expectedRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
    intendedAuthorityNodeId: authorityNodeId,
    controllerNodeId: CONTROLLER_NODE_ID,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath,
    line: 5,
    column: 2,
    ...overrides,
  });
  const traversal = await sendAuthority('authorize', rawRequest('../outside.txt'));
  const symlinkEscape = await sendAuthority('authorize', rawRequest('escape.txt'));
  assert.equal(traversal.code, 'path_outside_project');
  assert.equal(symlinkEscape.code, 'path_outside_project');

  const replayIssued = await sendAuthority('authorize', rawRequest('README.md'));
  const replayConsume = {
    requestId: `phase7d1-consume-${randomUUID()}`,
    authorization: replayIssued.data.authorization,
    authorizationId: replayIssued.data.authorizationId,
    controllerNodeId: CONTROLLER_NODE_ID,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: replayIssued.data.relativePath,
  };
  const firstConsume = await sendAuthority('consume', replayConsume);
  const replay = await sendAuthority('consume', replayConsume);
  assert.equal(firstConsume.status, 'completed');
  assert.equal(replay.code, 'authorization_consumed');
  await sendAuthority('finalize', {
    requestId: `phase7d1-finalize-${randomUUID()}`,
    authorization: replayIssued.data.authorization,
    authorizationId: replayIssued.data.authorizationId,
    controllerNodeId: CONTROLLER_NODE_ID,
    outcome: 'adapter_accepted',
  });

  const expiring = await sendAuthority('authorize', rawRequest('README.md'));
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  const expired = await sendAuthority('consume', {
    requestId: `phase7d1-expired-${randomUUID()}`,
    authorization: expiring.data.authorization,
    authorizationId: expiring.data.authorizationId,
    controllerNodeId: CONTROLLER_NODE_ID,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: expiring.data.relativePath,
  });
  assert.equal(expired.code, 'authorization_expired');

  const wrongController = await sendAuthority('authorize', rawRequest('README.md'), {
    sourceNodeId: WRONG_CONTROLLER_NODE_ID,
  });
  assert.equal(wrongController.code, 'authorization_invalid');

  const rerouteIssued = await sendAuthority('authorize', rawRequest('README.md'));
  const rerouted = await sendRouting(createProjectRoutingRequestV1({
    action: 'prepare',
    role: 'source',
    projectId: PROJECT_ID,
    sourceNodeId: authorityNodeId,
    targetNodeId: WRONG_CONTROLLER_NODE_ID,
    sourceRegistrationId: REGISTRATION_ID,
    sourceRegistrationRevision: 1,
    targetRegistrationId: 'registration_75555555-5555-4555-8555-555555555555',
    targetRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
    controllerNodeId: CONTROLLER_NODE_ID,
    requiredCapabilities: [],
  }));
  assert.equal(rerouted.code, 'routing_active_work');
  await sendAuthority('consume', {
    requestId: `phase7d1-reroute-consume-${randomUUID()}`,
    authorization: rerouteIssued.data.authorization,
    authorizationId: rerouteIssued.data.authorizationId,
    controllerNodeId: CONTROLLER_NODE_ID,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: rerouteIssued.data.relativePath,
  });
  await sendAuthority('finalize', {
    requestId: `phase7d1-reroute-finalize-${randomUUID()}`,
    authorization: rerouteIssued.data.authorization,
    authorizationId: rerouteIssued.data.authorizationId,
    controllerNodeId: CONTROLLER_NODE_ID,
    outcome: 'failed',
  });

  const beforeClose = JSON.parse(await wslAsync([
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    'runuser', '-u', 'orbit-node', '--', 'env', 'ELECTRON_RUN_AS_NODE=1',
    ELECTRON_PATH,
    WSL_HARNESS_PATH, 'inspect-wsl',
  ]));
  const priorConnections = connectionCount;
  socket.close();
  socket = null;
  authorityNodeId = null;
  await waitForIdentify();
  assert.ok(connectionCount > priorConnections);
  const afterReconnect = JSON.parse(await wslAsync([
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    'runuser', '-u', 'orbit-node', '--', 'env', 'ELECTRON_RUN_AS_NODE=1',
    ELECTRON_PATH,
    WSL_HARNESS_PATH, 'inspect-wsl',
  ]));
  assert.deepEqual(afterReconnect, beforeClose);
  const reconnectOpen = await editor.open({
    projection: { ...projection, authorityNodeId },
    authorityBinding: { ...authorityBinding, authorityNodeId },
    relativePath: 'README.md',
    line: 3,
    column: 1,
  });
  assert.equal(reconnectOpen.status, 'completed');

  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'stop', 'orbit-node.service']);
  socket = null;
  const offline = await sendAuthority('authorize', rawRequest('README.md'), { timeoutMs: 500 });
  assert.equal(offline.code, 'node_offline');

  const serializedInvocations = JSON.stringify(invocations);
  assert.equal(invocations.length, 3);
  assert.ok(invocations.every((entry) => entry.options.shell === false));
  assert.ok(invocations.every((entry) => entry.executable === acceptorExecutable));
  assert.doesNotMatch(serializedInvocations, /\\\\wsl|\/mnt\/|drvfs|9p|cmd\.exe|powershell|shell":true/i);
  assert.deepEqual(invocations[1].argv, [
    '--reuse-window',
    '--remote',
    'wsl+Ubuntu-22.04',
    '--goto',
    '/var/lib/orbit-node/phase7d1-5829-fixture/src/app.js:19:6',
  ]);
  const output = {
    schemaVersion: 1,
    prompt: '5829',
    phase: '7D1',
    status: 'pass',
    authenticated: true,
    authorityNodeId: projection.authorityNodeId,
    controllerNodeId: CONTROLLER_NODE_ID,
    editorCapability: VSCODE_WSL_OPEN_CAPABILITY,
    opens: {
      root: rootOpen.status,
      nested: nestedOpen.status,
      reconnect: reconnectOpen.status,
      invocationCount: invocations.length,
      invocationDigest: sha256(serializedInvocations),
      structuredArgv: invocations.map((entry) => entry.argv),
      shellFalse: invocations.every((entry) => entry.options.shell === false),
      nonVisibleControlledAcceptor: true,
    },
    negatives: {
      replay: replay.code,
      expiry: expired.code,
      traversal: traversal.code,
      symlinkEscape: symlinkEscape.code,
      wrongController: wrongController.code,
      offline: offline.code,
      reroute: rerouted.code,
    },
    lifecycle: {
      controllerReconnect: true,
      linuxStateUnchanged: JSON.stringify(afterReconnect) === JSON.stringify(beforeClose),
      linuxWorkCancelled: false,
    },
    prohibited: {
      uncRead: false,
      copiedProject: false,
      localAuthorityFallback: false,
      visibleEditorWindow: false,
      shellLaunch: false,
    },
  };
  evidence('phase7d1-live-evidence.json', output);
  evidence('controlled-editor-invocations.json', {
    schemaVersion: 1,
    executableKind: 'fixed-allowlisted-controlled-acceptor',
    invocations,
  });
  server.close();
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const mode = process.argv[2];
if (mode === 'prepare-wsl') await prepareWsl();
else if (mode === 'set-routing') await setRouting(process.argv[3]);
else if (mode === 'inspect-wsl') await inspectWsl();
else if (mode === 'controller') await controller();
else throw new Error('prepare-wsl, set-routing, inspect-wsl, or controller mode required');
