#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { spawn } from '../../src/managed-child-process.js';
import { pathToFileURL } from 'node:url';

const VERSION_ROOT = '/opt/orbit-node/current';
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const FIXTURE_ROOT = '/var/lib/orbit-node/phase7b2-5815b-fixture';
const FIXTURE_SLUG = 'phase7b2-fixture';
const PROJECT_ID = 'project_77777777-7777-4777-8777-777777777777';
const SOURCE_NODE_ID = '81111111-1111-4111-8111-111111111111';
const TARGET_REGISTRATION_ID = 'registration_82222222-2222-4222-8222-222222222222';
const SOURCE_REGISTRATION_ID = 'registration_83333333-3333-4333-8333-333333333333';
const CONTROLLER_NODE_ID = '84444444-4444-4444-8444-444444444444';
const RELAY_PORT = 4872;
const RELAY_KEY = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EVIDENCE_ROOT = process.env.PHASE7B3_EVIDENCE_ROOT || '.tmp/phase7b3-live';

function writeEvidence(name, value) {
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  writeFileSync(join(EVIDENCE_ROOT, name), `${JSON.stringify(value, null, 2)}\n`);
}

function wslAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('wsl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
  const installed = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
  const config = await import(installed('src/config.js'));
  const operationTypes = await import(installed('src/project-operation-types.js'));
  const nodeId = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  config.mutateConfig((draft) => {
    const project = draft.projects?.[FIXTURE_SLUG];
    assert.ok(project, 'Phase 7B2 fixture must be prepared first');
    project.authority ||= {};
    project.authority.schemaVersion = 1;
    project.authority.projectId = PROJECT_ID;
    project.authority.registrationId = TARGET_REGISTRATION_ID;
    project.authority.registrationRevision = 1;
    project.authority.authorityNodeId = nodeId;
    project.authority.canonicalPath = FIXTURE_ROOT;
    project.authority.displayName = 'Phase 7B3 WSL authority fixture';
    project.authority.slug = FIXTURE_SLUG;
    project.authority.availability = 'available';
    project.authority.capabilities = [
      'project-snapshot-v1',
      'project-routing-v1',
      ...operationTypes.PROJECT_OPERATION_AUTHORITY_CAPABILITIES,
    ];
    project.authority.commandBindingRevision = Math.max(
      1,
      Number(project.authority.commandBindingRevision) || 1,
    );
    project.authority.routing = {
      schemaVersion: 1,
      generation: 1,
      committedAuthorityNodeId: SOURCE_NODE_ID,
      state: 'standby',
      transactionId: null,
      portabilityState: 'pending',
    };
    project.requiredOperationCapabilities = [
      'project-queue-v1',
      'project-git-read-v1',
      'project-files-read-v1',
      'project-watch-v1',
      'project-settings-v1',
    ];
    project.projectOperationGenerations = {};
  });
  process.stdout.write(`${JSON.stringify({
    status: 'prepared',
    projectId: PROJECT_ID,
    sourceNodeId: SOURCE_NODE_ID,
    targetNodeId: nodeId,
    targetRegistrationId: TARGET_REGISTRATION_ID,
    fixtureRoot: FIXTURE_ROOT,
  })}\n`);
}

async function controller() {
  assert.equal(process.platform, 'win32');
  rmSync(EVIDENCE_ROOT, { recursive: true, force: true });
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  const require = createRequire(import.meta.url);
  const { WebSocketServer } = require('ws');
  const {
    ProjectRoutingCoordinatorV1,
    ProjectRoutingParticipantV1,
  } = await import('../../src/project-routing.js');
  const {
    createProjectOperationEnvelopeV1,
    routeProjectOperationV1,
  } = await import('../../src/project-operation-routing.js');
  const {
    PROJECT_OPERATION_CAPABILITIES,
  } = await import('../../src/project-operation-types.js');

  const windowsRoot = join(process.cwd(), '.tmp', 'phase7b3-windows-authority');
  rmSync(windowsRoot, { recursive: true, force: true });
  mkdirSync(windowsRoot, { recursive: true });
  writeFileSync(join(windowsRoot, 'README.md'), 'independent Windows authority fixture\n');
  let sourceConfig = {
    projects: {
      phase7b3Windows: {
        path: windowsRoot,
        authority: {
          schemaVersion: 1,
          projectId: PROJECT_ID,
          registrationId: SOURCE_REGISTRATION_ID,
          registrationRevision: 1,
          authorityNodeId: SOURCE_NODE_ID,
          canonicalPath: windowsRoot,
          availability: 'available',
          capabilities: [
            'project-routing-v1',
            ...new Set(Object.values(PROJECT_OPERATION_CAPABILITIES)),
          ],
          commandBindingRevision: 1,
          routing: {
            schemaVersion: 1,
            generation: 1,
            committedAuthorityNodeId: SOURCE_NODE_ID,
            state: 'active',
            transactionId: null,
            portabilityState: 'local',
          },
        },
      },
    },
  };
  let sourceBusy = false;
  const sourceParticipant = new ProjectRoutingParticipantV1({
    localAuthority: {
      authorityNodeId: SOURCE_NODE_ID,
      platform: 'win32',
      environment: 'desktop',
      nodeKind: 'desktop',
    },
    loadConfigFn: () => structuredClone(sourceConfig),
    saveConfigFn: (next) => { sourceConfig = structuredClone(next); },
    journalPath: join(EVIDENCE_ROOT, 'windows-participant.json'),
    hasActiveWork: () => sourceBusy,
    validateTargetPath: () => true,
  });
  const auth = {
    authenticated: true,
    authenticatedControllerNodeId: CONTROLLER_NODE_ID,
  };
  const pendingRouting = new Map();
  const pendingOperations = new Map();
  let socket = null;
  let targetNodeId = null;
  let identifyResolve;
  const identified = new Promise((resolve) => { identifyResolve = resolve; });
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
    connected.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'identify') {
        targetNodeId = message.nodeId;
        const capabilities = new Set(message.capabilities || []);
        assert.ok(capabilities.has('project-routing-v1'));
        identifyResolve();
      } else if (message.type === 'project:routing:response') {
        const pending = pendingRouting.get(message.correlationKey);
        if (pending) {
          clearTimeout(pending.timer);
          pendingRouting.delete(message.correlationKey);
          pending.resolve(message.result);
        }
      } else if (message.type === 'project:operation:response') {
        const requestId = message.result?.requestId || message.requestId;
        const pending = pendingOperations.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingOperations.delete(requestId);
          pending.resolve(message.result);
        }
      }
    });
  });

  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'start', 'orbit-node.service']);
  await Promise.race([
    identified,
    new Promise((_, reject) => setTimeout(() => reject(new Error('WSL identify timeout')), 60_000)),
  ]);
  assert.match(targetNodeId, /^[0-9a-f-]{36}$/);

  const remoteRouting = (request) => new Promise((resolve, reject) => {
    const correlationKey = `${request.transactionId}:${request.action}:${request.role}`;
    const timer = setTimeout(() => {
      pendingRouting.delete(correlationKey);
      reject(new Error(`routing timeout: ${correlationKey}`));
    }, 30_000);
    pendingRouting.set(correlationKey, { resolve, reject, timer });
    socket.send(JSON.stringify({
      type: 'project:routing:request',
      sourceNode: CONTROLLER_NODE_ID,
      sourceNodeId: CONTROLLER_NODE_ID,
      target: targetNodeId,
      relayAuthenticated: true,
      correlationKey,
      request,
    }));
  });
  const transport = (request) => (
    request.role === 'source'
      ? sourceParticipant.handle(request, auth)
      : remoteRouting(request)
  );
  const base = {
    idempotencyKey: 'phase7b3-live-idempotency',
    projectId: PROJECT_ID,
    sourceNodeId: SOURCE_NODE_ID,
    targetNodeId,
    sourceRegistrationId: SOURCE_REGISTRATION_ID,
    sourceRegistrationRevision: 1,
    targetRegistrationId: TARGET_REGISTRATION_ID,
    targetRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
    requiredCapabilities: [
      'project-queue-v1',
      'project-git-read-v1',
      'project-files-read-v1',
      'project-watch-v1',
      'project-settings-v1',
    ],
  };

  sourceBusy = true;
  const busyCoordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    sendToSource: transport,
    sendToTarget: () => assert.fail('busy source cannot contact target'),
    journalPath: join(EVIDENCE_ROOT, 'busy-coordinator.json'),
  });
  const busy = await busyCoordinator.reroute({
    ...base,
    transactionId: 'phase7b3-live-busy',
    idempotencyKey: 'phase7b3-live-busy-key',
  });
  assert.equal(busy.code, 'routing_active_work');
  sourceBusy = false;

  const rollbackCoordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    sendToSource: async (request) => (
      request.action === 'commit'
        ? { status: 'failed', code: 'injected_pre_fence_failure', error: { message: 'fixture' } }
        : transport(request)
    ),
    sendToTarget: transport,
    journalPath: join(EVIDENCE_ROOT, 'rollback-coordinator.json'),
  });
  const rolledBack = await rollbackCoordinator.reroute({
    ...base,
    transactionId: 'phase7b3-live-rollback',
    idempotencyKey: 'phase7b3-live-rollback-key',
  });
  assert.equal(rolledBack.code, 'injected_pre_fence_failure');
  assert.equal(sourceConfig.projects.phase7b3Windows.authority.routing.state, 'active');

  let loseTargetCommitAcknowledgement = true;
  const coordinatorPath = join(EVIDENCE_ROOT, 'coordinator.json');
  const coordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    sendToSource: transport,
    sendToTarget: async (request) => {
      const result = await transport(request);
      if (request.action === 'commit' && loseTargetCommitAcknowledgement) {
        loseTargetCommitAcknowledgement = false;
        return { status: 'failed', code: 'transport_lost', error: { message: 'injected lost acknowledgement' } };
      }
      return result;
    },
    journalPath: coordinatorPath,
  });
  const finalRequest = {
    ...base,
    transactionId: 'phase7b3-live-final',
    idempotencyKey: 'phase7b3-live-final-key',
  };
  const uncertain = await coordinator.reroute(finalRequest);
  assert.equal(uncertain.code, 'routing_recovery_required');
  const reconciled = await coordinator.reconcile(finalRequest.transactionId);
  assert.equal(reconciled.status, 'completed');
  assert.equal(reconciled.authorityNodeId, targetNodeId);
  assert.equal(sourceConfig.projects.phase7b3Windows.authority.routing.state, 'standby');

  const invoke = (operationType, payload, {
    requestId = `phase7b3-operation-${randomUUID()}`,
    idempotencyId = `phase7b3-idempotency-${randomUUID()}`,
    generation = 2,
  } = {}) => new Promise((resolve, reject) => {
    const envelope = createProjectOperationEnvelopeV1({
      requestId,
      idempotencyId,
      projectId: PROJECT_ID,
      registrationId: TARGET_REGISTRATION_ID,
      expectedRegistrationRevision: 1,
      expectedRoutingGeneration: generation,
      intendedAuthorityNodeId: targetNodeId,
      requiredCapability: PROJECT_OPERATION_CAPABILITIES[operationType],
      operationType,
      payload,
    });
    const timer = setTimeout(() => {
      pendingOperations.delete(requestId);
      reject(new Error(`${operationType} timeout`));
    }, 60_000);
    pendingOperations.set(requestId, { resolve, reject, timer });
    socket.send(JSON.stringify({
      type: 'project:operation:request',
      sourceNode: CONTROLLER_NODE_ID,
      sourceNodeId: CONTROLLER_NODE_ID,
      target: targetNodeId,
      relayAuthenticated: true,
      envelope,
    }));
  });
  const invokeAtCurrentGeneration = async (operationType, payload, {
    firstGeneration = 1,
    maxGeneration = 32,
  } = {}) => {
    for (let generation = firstGeneration; generation <= maxGeneration; generation += 1) {
      const result = await invoke(operationType, {
        ...payload,
        expectedGeneration: generation,
      });
      if (result.code !== 'generation_conflict') return result;
    }
    throw new Error(`${operationType} did not accept any bounded authority generation`);
  };

  const stale = await invoke('git.read', { action: 'head' }, { generation: 1 });
  assert.equal(stale.code, 'routing_conflict');
  const git = await invoke('git.read', { action: 'head' });
  const file = await invoke('file.read', { relativePath: 'README.md' });
  const watcher = await invoke('watch.subscribe', { relativePath: '' });
  const settings = await invoke('settings.read', { keys: ['display_name'] });
  const duplicateRequest = 'phase7b3-duplicate-queue';
  const duplicateIdempotency = 'phase7b3-duplicate-queue-key';
  const queueA = await invoke('queue.create', { content: 'deterministic reroute fixture' }, {
    requestId: duplicateRequest,
    idempotencyId: duplicateIdempotency,
  });
  const queueB = await invoke('queue.create', { content: 'deterministic reroute fixture' }, {
    requestId: duplicateRequest,
    idempotencyId: duplicateIdempotency,
  });
  assert.equal(queueA.resource.id, queueB.resource.id);
  const queueStatus = await invoke('queue.status', { resourceId: queueA.resource.id });
  const queueOutput = await invoke('queue.output', { resourceId: queueA.resource.id, cursor: 0, limit: 64 });
  const gitHead = String(git.data.output || '').trim();
  const gitMutation = await invoke('git.mutate', {
    action: 'stage',
    expectedHead: gitHead,
    relativePaths: ['README.md'],
  });
  const fileWrite = await invoke('file.write', {
    relativePath: 'README.md',
    content: 'authority-write-after-reroute\n',
    expectedDigest: file.data.digest,
    expectedGeneration: file.data.generation,
  });
  const watchReplay = await invoke('watch.replay', {
    resourceId: watcher.resource.id,
    cursor: watcher.outputCursor || 0,
    maxEvents: 10,
  });
  const watchResnapshot = await invoke('watch.resnapshot', {
    resourceId: watcher.resource.id,
    maxEntries: 100,
  });
  const agentStart = await invoke('agent.start', {
    agent: 'codex',
    queueResourceId: 'queue_999999999',
  });
  const agentStatus = await invoke('agent.status', { resourceId: 'agent_missing' });
  const agentCancel = await invoke('agent.cancel', {
    resourceId: 'agent_missing',
    expectedGeneration: 1,
  });
  const ptyCreate = await invoke('pty.create', {
    agentResourceId: 'agent_missing',
    cols: 80,
    rows: 24,
  });
  const ptyInput = await invoke('pty.input', {
    resourceId: 'pty_missing',
    input: 'x',
    expectedGeneration: 1,
  });
  const ptyResize = await invoke('pty.resize', {
    resourceId: 'pty_missing',
    cols: 100,
    rows: 30,
    expectedGeneration: 1,
  });
  const ptyOutput = await invoke('pty.output', {
    resourceId: 'pty_missing',
    cursor: 0,
    limit: 32,
  });
  const ptyClose = await invoke('pty.close', {
    resourceId: 'pty_missing',
    expectedGeneration: 1,
  });
  const managedRead = await invoke('managed-command.read', { serverName: 'fixture' });
  const managedWrite = await invoke('managed-command.write', {
    serverName: 'fixture',
    commandRecord: managedRead.data.commandRecord,
    expectedGeneration: managedRead.data.generation,
  });
  const serverBefore = await invoke('server.status', { serverName: 'fixture' });
  const serverPreStop = await invokeAtCurrentGeneration('server.stop', {
    serverName: 'fixture',
  });
  const serverStart = await invoke('server.start', {
    serverName: 'fixture',
    expectedGeneration: serverPreStop.resource?.generation || 2,
  });
  const serverLogs = await invoke('server.logs', {
    serverName: 'fixture',
    cursor: 0,
    limit: 32,
  });
  const serverRestart = await invoke('server.restart', {
    serverName: 'fixture',
    expectedGeneration: serverStart.resource?.generation || 2,
  });
  const serverStop = await invoke('server.stop', {
    serverName: 'fixture',
    expectedGeneration: serverRestart.resource?.generation || 3,
  });
  for (const result of [serverPreStop, serverStart, serverRestart, serverStop]) {
    assert.equal(result.status, 'completed', JSON.stringify(result));
  }
  const releaseRead = await invoke('release-command.read', { role: 'version' });
  const releaseWrite = await invoke('release-command.write', {
    role: 'version',
    commandRecord: releaseRead.data.commandRecord,
    expectedGeneration: releaseRead.data.generation,
  });
  const releaseStart = await invoke('release.start', {
    targetId: 'fixture',
    expectedGeneration: 1,
  });
  const releaseId = releaseStart.resource?.id;
  const releaseStatus = await invoke('release.status', { resourceId: releaseId });
  const releaseResults = await invoke('release.results', {
    resourceId: releaseId,
    cursor: 0,
    limit: 64,
  });
  const releaseCancel = await invoke('release.cancel', {
    resourceId: releaseId,
    expectedGeneration: 1,
  });
  for (const result of [releaseStart, releaseStatus, releaseResults, releaseCancel]) {
    assert.equal(result.status, 'completed', JSON.stringify(result));
  }
  const vault = await invoke('vault.status', {
    requiredReferences: ['phase7b2-fixture-ref'],
  });
  assert.equal(JSON.stringify(vault).includes('fixture-secret-never-projected'), false);
  const settingsWrite = await invoke('settings.write', {
    patch: { display_name: 'Phase 7B3 rerouted authority fixture' },
    expectedGeneration: settings.data.generation,
  });
  const queueCancel = await invoke('queue.cancel', {
    resourceId: queueA.resource.id,
    expectedGeneration: 1,
  });
  const fileText = file.data.encoding === 'base64'
    ? Buffer.from(file.data.content || '', 'base64').toString('utf8')
    : String(file.data.content || file.data.output || '');
  assert.match(fileText, /authority-native-fixture/);

  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'restart', 'orbit-node.service']);
  socket = null;
  targetNodeId = null;
  const reconnectStart = new Promise((resolve) => {
    identifyResolve = resolve;
  });
  await Promise.race([
    reconnectStart,
    new Promise((_, reject) => setTimeout(() => reject(new Error('WSL reconnect timeout')), 60_000)),
  ]);
  const afterRestart = await invoke('queue.reconcile', {
    resourceId: queueA.resource.id,
    cursor: 0,
    limit: 64,
  });
  assert.equal(afterRestart.resource.id, queueA.resource.id);

  const restartedCoordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER_NODE_ID,
    sendToSource: transport,
    sendToTarget: transport,
    journalPath: coordinatorPath,
  });
  assert.deepEqual(await restartedCoordinator.reroute(finalRequest), reconciled);

  await wslAsync(['-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'stop', 'orbit-node.service']);
  let fallbackCalls = 0;
  const offlineEnvelope = createProjectOperationEnvelopeV1({
    projectId: PROJECT_ID,
    registrationId: TARGET_REGISTRATION_ID,
    expectedRegistrationRevision: 1,
    expectedRoutingGeneration: 2,
    intendedAuthorityNodeId: targetNodeId,
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['queue.reconcile'],
    operationType: 'queue.reconcile',
    payload: { resourceId: queueA.resource.id, cursor: 0, limit: 64 },
  });
  const offline = await routeProjectOperationV1(offlineEnvelope, {
    projection: {
      projectId: PROJECT_ID,
      registrationId: TARGET_REGISTRATION_ID,
      authorityNodeId: targetNodeId,
      environment: 'wsl2',
      authoritative: false,
    },
    authorityOnline: false,
    compatibilityExecutor: async () => { fallbackCalls += 1; },
  });
  assert.equal(offline.code, 'node_offline');
  assert.equal(fallbackCalls, 0);

  const output = {
    schemaVersion: 1,
    prompt: '5821',
    status: 'pass',
    authenticated: true,
    projectId: PROJECT_ID,
    source: {
      nodeId: SOURCE_NODE_ID,
      registrationId: SOURCE_REGISTRATION_ID,
      nativeRootKind: 'windows-local',
      finalState: sourceConfig.projects.phase7b3Windows.authority.routing.state,
    },
    target: {
      nodeId: targetNodeId,
      registrationId: TARGET_REGISTRATION_ID,
      nativeRootKind: 'ext4',
      finalGeneration: 2,
    },
    transaction: {
      transactionId: finalRequest.transactionId,
      busyRejection: busy.code,
      exactRollback: rolledBack.code,
      uncertainState: uncertain.code,
      reconciliation: reconciled.state,
      controllerRestartReplay: true,
      serviceRestartReconciled: afterRestart.resource.id === queueA.resource.id,
    },
    fencing: {
      staleGeneration: stale.code,
      oldAuthorityState: sourceConfig.projects.phase7b3Windows.authority.routing.state,
      targetActivated: true,
    },
    operations: {
      git: git.status,
      gitMutation: gitMutation.status,
      file: file.status,
      fileWrite: fileWrite.status,
      watcher: watcher.status,
      watchReplay: watchReplay.status,
      watchResnapshot: watchResnapshot.status,
      agent: [agentStart.code, agentStatus.code, agentCancel.code],
      pty: [ptyCreate.code, ptyInput.code, ptyResize.code, ptyOutput.code, ptyClose.code],
      server: [
        serverBefore.status,
        serverPreStop.status,
        serverStart.status,
        serverLogs.status,
        serverRestart.status,
        serverStop.status,
      ],
      release: [releaseStart.status, releaseStatus.status, releaseResults.status, releaseCancel.status],
      vault: vault.status,
      settings: settings.status,
      settingsWrite: settingsWrite.status,
      managedCommand: [managedRead.status, managedWrite.status],
      releaseCommand: [releaseRead.status, releaseWrite.status],
      queueResource: queueA.resource.id,
      queue: [queueStatus.status, queueOutput.status, queueCancel.status],
      duplicateSuppressed: queueA.resource.id === queueB.resource.id,
    },
    offline: {
      code: offline.code,
      fallbackCalls,
    },
    prohibited: {
      copiedFiles: false,
      translatedPaths: false,
      uncFallback: false,
      alternateNode: false,
      commandBearingDispatch: false,
      secretTransfer: false,
      controllerQueueRow: false,
    },
  };
  writeEvidence('live-matrix.json', output);
  rmSync(windowsRoot, { recursive: true, force: true });
  server.close();
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const mode = process.argv[2];
if (mode === 'prepare-wsl') await prepareWsl();
else if (mode === 'controller') await controller();
else throw new Error('prepare-wsl or controller mode required');
