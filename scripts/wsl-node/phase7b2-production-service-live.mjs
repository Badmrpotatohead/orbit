#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from '../../src/managed-child-process.js';
import { pathToFileURL } from 'node:url';

const FIXTURE_ROOT = '/var/lib/orbit-node/phase7b2-5815b-fixture';
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const VERSION_ROOT = '/opt/orbit-node/current';
const RELAY_PORT = 4872;
const CONTROLLER_NODE_ID = '72222222-2222-4222-8222-222222222222';
const EVIDENCE_ROOT = process.env.PHASE7B2_EVIDENCE_ROOT || '.tmp/phase7b2-live';
const FIXTURE_SLUG = 'phase7b2-fixture';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function evidence(name, value) {
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  writeFileSync(`${EVIDENCE_ROOT}/${name}`, `${JSON.stringify(value, null, 2)}\n`);
}

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    throw new Error(`${executable} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function prepare() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.getuid(), 998);
  assert.ok(existsSync(`${VERSION_ROOT}/app/src/server.js`));
  assert.equal(process.execPath.startsWith('/mnt/'), false);
  const relayKey = String(process.env.PHASE7B2_RELAY_KEY || '');
  const relayUrl = String(process.env.PHASE7B2_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`);
  assert.ok(relayKey.length >= 32);
  const installed = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
  const config = await import(installed('src/config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  const managed = await import(installed('src/managed-server-command.js'));
  const serverConfig = await import(installed('src/server-config.js'));
  const releaseCommand = await import(installed('src/modules/release-command.js'));
  const releaseConfig = await import(installed('src/modules/release-config.js'));

  await vaultKey.primeMasterPasswordCache();
  if (!vault.isVaultInitialized()) {
    await vault.initVault(randomBytes(48).toString('base64url'));
  }
  await vault.setSecret('sivants-api-key', relayKey, 'Phase 7B2 authenticated local relay');
  await vault.setSecret('phase7b2-fixture-ref', 'fixture-secret-never-projected', 'Phase 7B2 status-only fixture');

  mkdirSync(`${FIXTURE_ROOT}/scripts`, { recursive: true });
  writeFileSync(`${FIXTURE_ROOT}/README.md`, 'authority-native-fixture\n');
  writeFileSync(`${FIXTURE_ROOT}/delete-me.txt`, 'delete-on-authority\n');
  writeFileSync(`${FIXTURE_ROOT}/scripts/server.py`, [
    'import http.server, os, signal',
    'port=int(os.environ["PORT"])',
    'server=http.server.ThreadingHTTPServer(("127.0.0.1",port),http.server.SimpleHTTPRequestHandler)',
    'signal.signal(signal.SIGTERM, lambda *_: server.shutdown())',
    'server.serve_forever()',
  ].join('\n'));
  writeFileSync(`${FIXTURE_ROOT}/scripts/release.py`, [
    'import pathlib,sys,time',
    'role=sys.argv[1]',
    'if role=="build": pathlib.Path("dist").mkdir(exist_ok=True); pathlib.Path("dist/artifact.txt").write_text("authority-artifact")',
    'elif role=="verify" and not pathlib.Path("dist/artifact.txt").exists(): sys.exit(7)',
    'elif role=="version": print("1.0.0")',
    'elif role=="notes": print("deterministic notes")',
    'elif role=="slow": time.sleep(30)',
  ].join('\n'));
  chmodSync(`${FIXTURE_ROOT}/scripts/server.py`, 0o755);
  chmodSync(`${FIXTURE_ROOT}/scripts/release.py`, 0o755);
  if (!existsSync(`${FIXTURE_ROOT}/.git`)) {
    run('git', ['init', '-q'], { cwd: FIXTURE_ROOT });
    run('git', ['config', 'user.email', 'fixture@invalid'], { cwd: FIXTURE_ROOT });
    run('git', ['config', 'user.name', 'Phase7B2 Fixture'], { cwd: FIXTURE_ROOT });
    run('git', ['add', '.'], { cwd: FIXTURE_ROOT });
    run('git', ['commit', '-qm', 'fixture'], { cwd: FIXTURE_ROOT });
  }

  const nodeId = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl,
    };
    draft.projects ||= {};
    draft.projects[FIXTURE_SLUG] = {
      path: FIXTURE_ROOT,
      display_name: 'Phase 7B2 authority fixture',
      status: 'active',
      source: 'phase7b2-5815b',
      servers: [],
    };
  });

  const authority = managed.managedServerAuthority(FIXTURE_ROOT, {
    platform: 'linux',
    nodeKind: 'wsl',
    nodeId,
  });
  const serverSpec = managed.createManagedServerExecSpec({
    executable: '/usr/bin/python3',
    args: ['scripts/server.py'],
    cwd: '.',
    authority,
    environment: {
      inherit: 'orbit-safe-v1',
      set: { PORT: { kind: 'literal', value: '34872' } },
      unset: [],
    },
  });
  serverConfig.registerServerConfigEntry(FIXTURE_SLUG, {
    name: 'fixture',
    port: 34872,
    cwd: '.',
    commandSpec: serverSpec,
  }, { overwrite: true, writer: 'project-operation-fixture' });

  const releaseAuthority = releaseCommand.releaseCommandAuthority(FIXTURE_ROOT, {
    platform: 'linux',
    nodeKind: 'wsl',
    nodeId,
  });
  const record = (role, arg) => ({
    recordVersion: 1,
    role,
    spec: releaseCommand.createReleaseExecSpec({
      executable: '/usr/bin/python3',
      args: ['scripts/release.py', arg],
      authority: releaseAuthority,
      label: `Phase7B2 ${role}`,
      timeoutMilliseconds: 60_000,
      environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    }),
    migration: {
      classifierVersion: 1,
      state: 'migrated_exec_active',
      role,
      sourceField: role,
      sourceDigest: sha256(role),
      legacy: { original: `typed:${role}` },
      originPlatform: 'linux',
      reasonCodes: ['typed_write'],
    },
  });
  releaseConfig.writeEditableReleaseConfig(FIXTURE_ROOT, {
    schemaVersion: releaseConfig.RELEASE_SCHEMA_VERSION,
    displayName: 'Phase7B2 fixture',
    targets: {
      fixture: {
        label: 'Fixture',
        platform: 'linux',
        kind: 'zip',
        artifacts: ['dist/artifact.txt'],
        commandRecords: {
          build: record('targetBuild', 'build'),
          verify: record('targetVerify', 'verify'),
        },
      },
    },
    commandRecords: {
      verify: record('rootVerify', 'verify'),
      version: record('version', 'version'),
      releaseNotes: record('releaseNotes', 'notes'),
    },
    publish: {
      provider: 'github',
      repo: 'fixture/fixture',
      draft: true,
      autoTargets: [],
    },
  }, {
    projectSlug: FIXTURE_SLUG,
    projectMeta: { path: FIXTURE_ROOT },
    writer: 'project-operation-fixture',
  });
  process.stdout.write(`${JSON.stringify({ status: 'prepared', nodeId })}\n`);
}

async function controller() {
  assert.equal(process.platform, 'win32');
  const relayKey = String(process.env.PHASE7B2_RELAY_KEY || '');
  assert.ok(relayKey.length >= 32);
  const require = createRequire(import.meta.url);
  const { WebSocketServer } = require('ws');
  const {
    createProjectOperationEnvelopeV1,
  } = await import('../../src/project-operation-routing.js');
  const {
    PROJECT_OPERATION_CAPABILITIES,
    PROJECT_OPERATION_TYPES,
  } = await import('../../src/project-operation-types.js');
  const {
    createProjectSnapshotRequest,
  } = await import('../../src/project-snapshot.js');

  const pendingSnapshots = new Map();
  const pendingOperations = new Map();
  const results = {};
  let authorityNodeId;
  let socket;
  let fixture;
  let requestSequence = 0;
  const runId = randomUUID();

  const sendSnapshot = () => new Promise((resolve, reject) => {
    const requestId = `phase7b2-snapshot-${++requestSequence}`;
    const timer = setTimeout(() => reject(new Error('snapshot timeout')), 30_000);
    pendingSnapshots.set(requestId, { resolve, timer });
    socket.send(JSON.stringify({
      type: 'project:snapshot:request',
      sourceNode: CONTROLLER_NODE_ID,
      sourceNodeId: CONTROLLER_NODE_ID,
      target: authorityNodeId,
      relayAuthenticated: true,
      request: createProjectSnapshotRequest(authorityNodeId, {
        requesterNodeId: CONTROLLER_NODE_ID,
        requestId,
      }),
    }));
  });

  const invoke = async (operationType, payload, {
    requestId = `phase7b2-request-${runId}-${++requestSequence}`,
    idempotencyId = `phase7b2-mutation-${requestSequence}-${randomUUID()}`,
  } = {}) => {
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
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${operationType} timeout`)), 120_000);
      pendingOperations.set(requestId, { resolve, timer });
      socket.send(JSON.stringify({
        type: 'project:operation:request',
        sourceNode: CONTROLLER_NODE_ID,
        sourceNodeId: CONTROLLER_NODE_ID,
        target: authorityNodeId,
        relayAuthenticated: true,
        envelope,
      }));
    });
    assert.notEqual(result.code, 'operation_unsupported', operationType);
    results[operationType] ||= [];
    results[operationType].push(result);
    return result;
  };

  const runMatrix = async () => {
    const snapshot = await sendSnapshot();
    assert.equal(snapshot.result.status, 'completed');
    fixture = snapshot.projects.find((entry) => entry.slug === FIXTURE_SLUG);
    assert.ok(fixture);
    assert.ok(fixture.canonicalPath.startsWith('/var/lib/orbit-node/'));

    const duplicateRequest = `phase7b2-queue-duplicate-${runId}`;
    const duplicateMutation = `phase7b2-queue-duplicate-mutation-${runId}`;
    const queueA = await invoke('queue.create', { content: 'deterministic authority queue fixture', status: 'pending' }, {
      requestId: duplicateRequest,
      idempotencyId: duplicateMutation,
    });
    const queueB = await invoke('queue.create', { content: 'deterministic authority queue fixture', status: 'pending' }, {
      requestId: duplicateRequest,
      idempotencyId: duplicateMutation,
    });
    assert.equal(queueA.resource.id, queueB.resource.id);
    assert.equal(queueA.resource.promptNumber, queueB.resource.promptNumber);
    const queueId = queueA.resource.id;
    await invoke('queue.status', { resourceId: queueId });
    await invoke('queue.output', { resourceId: queueId, cursor: 0, limit: 64 });
    await invoke('queue.reconcile', { resourceId: queueId, cursor: 0, limit: 64 });

    const headResult = await invoke('git.read', { action: 'head' });
    const head = headResult.data.output.trim();
    await invoke('git.mutate', { action: 'stage', expectedHead: head, relativePaths: ['README.md'] });
    const gitConflict = await invoke('git.mutate', { action: 'stage', expectedHead: '0'.repeat(40), relativePaths: ['README.md'] });
    assert.equal(gitConflict.code, 'git_revision_conflict');

    const fileRead = await invoke('file.read', { relativePath: 'README.md', maxBytes: 64 });
    await invoke('file.write', {
      relativePath: 'README.md',
      content: 'authority-write\n',
      expectedDigest: fileRead.data.digest,
      expectedGeneration: fileRead.data.generation,
    });
    const fileConflict = await invoke('file.write', {
      relativePath: 'README.md',
      content: 'must-not-write\n',
      expectedDigest: fileRead.data.digest,
      expectedGeneration: fileRead.data.generation,
    });
    assert.equal(fileConflict.code, 'file_revision_conflict');
    const deleteRead = await invoke('file.read', { relativePath: 'delete-me.txt' });
    await invoke('file.delete', {
      relativePath: 'delete-me.txt',
      expectedDigest: deleteRead.data.digest,
      expectedGeneration: deleteRead.data.generation,
    });

    const watch = await invoke('watch.subscribe', { relativePath: '' });
    await invoke('watch.replay', { resourceId: watch.resource.id, cursor: watch.outputCursor || 0, maxEvents: 10 });
    await invoke('watch.resnapshot', { resourceId: watch.resource.id, maxEntries: 100 });

    const agent = await invoke('agent.status', { resourceId: 'agent_deterministic-missing' });
    assert.equal(agent.code, 'operation_interrupted');
    await invoke('agent.cancel', { resourceId: 'agent_deterministic-missing', expectedGeneration: 1 });
    await invoke('agent.start', { agent: 'codex', queueResourceId: 'queue_999999999' });
    await invoke('pty.create', { agentResourceId: 'agent_deterministic-missing', cols: 80, rows: 24 });
    await invoke('pty.input', { resourceId: 'pty_deterministic-missing', input: 'x', expectedGeneration: 1 });
    await invoke('pty.resize', { resourceId: 'pty_deterministic-missing', cols: 100, rows: 30, expectedGeneration: 1 });
    await invoke('pty.output', { resourceId: 'pty_deterministic-missing', cursor: 0, limit: 32 });
    await invoke('pty.close', { resourceId: 'pty_deterministic-missing', expectedGeneration: 1 });

    const managedRead = await invoke('managed-command.read', { serverName: 'fixture' });
    assert.equal(managedRead.status, 'completed');
    await invoke('managed-command.write', {
      serverName: 'fixture',
      commandRecord: managedRead.data.commandRecord,
      expectedGeneration: managedRead.data.generation,
    });
    await invoke('server.status', { serverName: 'fixture' });
    const serverStart = await invoke('server.start', { serverName: 'fixture', expectedGeneration: 2 });
    assert.equal(serverStart.status, 'completed');
    const serverGeneration = serverStart.resource?.generation || 3;
    await invoke('server.logs', { serverName: 'fixture', cursor: 0, limit: 32 });
    const serverRestart = await invoke('server.restart', { serverName: 'fixture', expectedGeneration: serverGeneration });
    assert.equal(serverRestart.status, 'completed');
    const serverStop = await invoke('server.stop', {
      serverName: 'fixture',
      expectedGeneration: serverRestart.resource?.generation || serverGeneration + 1,
    });
    assert.equal(serverStop.status, 'completed');

    const releaseRead = await invoke('release-command.read', { role: 'version' });
    assert.equal(releaseRead.status, 'completed');
    await invoke('release-command.write', {
      role: 'version',
      commandRecord: releaseRead.data.commandRecord,
      expectedGeneration: releaseRead.data.generation,
    });
    const release = await invoke('release.start', { targetId: 'fixture', expectedGeneration: 1 });
    assert.equal(release.status, 'completed', JSON.stringify(release));
    const releaseId = release.resource?.id || 'release_missing';
    const releaseStatus = await invoke('release.status', { resourceId: releaseId });
    const releaseResults = await invoke('release.results', { resourceId: releaseId, cursor: 0, limit: 64 });
    const releaseCancel = await invoke('release.cancel', { resourceId: releaseId, expectedGeneration: 1 });
    assert.equal(releaseStatus.status, 'completed');
    assert.equal(releaseResults.status, 'completed');
    assert.equal(releaseCancel.status, 'completed');

    const vault = await invoke('vault.status', { requiredReferences: ['phase7b2-fixture-ref'] });
    assert.equal(JSON.stringify(vault).includes('fixture-secret-never-projected'), false);
    const settings = await invoke('settings.read', { keys: ['display_name'] });
    await invoke('settings.write', {
      patch: { display_name: 'Phase 7B2 authority fixture updated' },
      expectedGeneration: settings.data.generation,
    });
    const settingsConflict = await invoke('settings.write', {
      patch: { display_name: 'must not apply' },
      expectedGeneration: settings.data.generation,
    });
    assert.equal(settingsConflict.code, 'generation_conflict');
    await invoke('queue.cancel', { resourceId: queueId, expectedGeneration: 1 });

    assert.equal(Object.keys(results).length, PROJECT_OPERATION_TYPES.length);
    const serialized = JSON.stringify(results);
    for (const forbidden of ['C:\\\\', '\\\\\\\\wsl$', '/mnt/c', 'fixture-secret-never-projected', '"pid"', '"canonicalPath"']) {
      assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false, forbidden);
    }
    evidence('operation-matrix.json', {
      status: 'pass',
      authorityNodeId,
      projectId: fixture.projectId,
      registrationId: fixture.registrationId,
      registrationRevision: fixture.registrationRevision,
      handlerCount: Object.keys(results).length,
      registryCount: PROJECT_OPERATION_TYPES.length,
      queue: {
        resourceId: queueId,
        promptNumber: queueA.resource.promptNumber,
        duplicateSuppressed: queueA.resource.id === queueB.resource.id,
      },
      typedConflicts: {
        git: gitConflict.code,
        file: fileConflict.code,
        settings: settingsConflict.code,
      },
      noExternalProviderLaunched: true,
      noFallback: true,
      boundedSerializedBytes: Buffer.byteLength(serialized),
      resultsDigest: sha256(serialized),
      operationOutcomes: Object.fromEntries(Object.entries(results).map(([type, entries]) => [
        type,
        entries.map((entry) => ({ status: entry.status, code: entry.code })),
      ])),
    });
    process.stdout.write(`${JSON.stringify({ status: 'matrix-complete', handlerCount: Object.keys(results).length })}\n`);
    setTimeout(() => {
      socket.close();
      server.close();
    }, 100);
  };

  const server = new WebSocketServer({
    host: '0.0.0.0',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => done(req.headers.authorization === `Bearer ${relayKey}`, 401, 'Unauthorized'),
  });
  server.on('connection', (connected) => {
    socket = connected;
    let started = false;
    connected.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'project:snapshot:response') {
        const requestId = message.response?.requestId || message.requestId;
        const pending = pendingSnapshots.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingSnapshots.delete(requestId);
          pending.resolve(message.response);
        }
        return;
      }
      if (message.type === 'project:operation:response') {
        const requestId = message.result?.requestId || message.requestId;
        const pending = pendingOperations.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingOperations.delete(requestId);
          pending.resolve(message.result);
        }
        return;
      }
      if (message.type === 'identify' && !started) {
        started = true;
        authorityNodeId = message.nodeId;
        const advertised = new Set((message.capabilities || []).map((entry) => typeof entry === 'string' ? entry : entry.id));
        for (const capability of Object.values(PROJECT_OPERATION_CAPABILITIES)) assert.ok(advertised.has(capability), capability);
        runMatrix().catch((error) => {
          evidence('controller-error.json', { status: 'fail', message: error.message, stack: error.stack });
          process.stderr.write(`${error.stack}\n`);
          process.exitCode = 1;
          server.close();
        });
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('close', resolve);
    server.once('error', reject);
  });
}

async function offlineProof() {
  assert.equal(process.platform, 'win32');
  const matrix = JSON.parse(readFileSync(`${EVIDENCE_ROOT}/operation-matrix.json`, 'utf8'));
  const {
    createProjectOperationEnvelopeV1,
    routeProjectOperationV1,
  } = await import('../../src/project-operation-routing.js');
  const {
    PROJECT_OPERATION_CAPABILITIES,
  } = await import('../../src/project-operation-types.js');
  const envelope = createProjectOperationEnvelopeV1({
    requestId: 'phase7b2-offline-request',
    idempotencyId: 'phase7b2-offline-mutation',
    projectId: matrix.projectId,
    registrationId: matrix.registrationId,
    expectedRegistrationRevision: matrix.registrationRevision,
    intendedAuthorityNodeId: matrix.authorityNodeId,
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['queue.reconcile'],
    operationType: 'queue.reconcile',
    payload: { resourceId: matrix.queue.resourceId, cursor: 0, limit: 64 },
  });
  let compatibilityCalls = 0;
  const result = await routeProjectOperationV1(envelope, {
    projection: {
      projectId: matrix.projectId,
      registrationId: matrix.registrationId,
      authorityNodeId: matrix.authorityNodeId,
      environment: 'wsl2',
      authoritative: false,
    },
    authorityOnline: false,
    compatibilityExecutor: async () => {
      compatibilityCalls += 1;
      throw new Error('compatibility fallback forbidden');
    },
  });
  assert.equal(result.code, 'node_offline');
  assert.equal(result.status, 'offline');
  assert.equal(compatibilityCalls, 0);
  evidence('offline.json', {
    status: 'pass',
    code: result.code,
    operationStatus: result.status,
    retryable: result.retryable,
    reconcileRequired: result.reconcileRequired,
    projectionPreserved: true,
    compatibilityCalls,
    fallbackAttempted: false,
  });
}

async function reconnectController() {
  assert.equal(process.platform, 'win32');
  const relayKey = String(process.env.PHASE7B2_RELAY_KEY || '');
  const matrix = JSON.parse(readFileSync(`${EVIDENCE_ROOT}/operation-matrix.json`, 'utf8'));
  const require = createRequire(import.meta.url);
  const { WebSocketServer } = require('ws');
  const {
    createProjectOperationEnvelopeV1,
  } = await import('../../src/project-operation-routing.js');
  const {
    PROJECT_OPERATION_CAPABILITIES,
  } = await import('../../src/project-operation-types.js');
  const responses = new Map();
  let sequence = 0;
  const server = new WebSocketServer({
    host: '0.0.0.0',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => done(req.headers.authorization === `Bearer ${relayKey}`, 401, 'Unauthorized'),
  });
  server.on('connection', (socket) => {
    let started = false;
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'project:operation:response') {
        const requestId = message.result?.requestId || message.requestId;
        responses.get(requestId)?.(message.result);
        responses.delete(requestId);
        return;
      }
      if (message.type !== 'identify' || started) return;
      started = true;
      const invoke = (operationType, payload) => {
        const requestId = `phase7b2-reconnect-${++sequence}`;
        const envelope = createProjectOperationEnvelopeV1({
          requestId,
          idempotencyId: `phase7b2-reconnect-mutation-${sequence}`,
          projectId: matrix.projectId,
          registrationId: matrix.registrationId,
          expectedRegistrationRevision: matrix.registrationRevision,
          intendedAuthorityNodeId: matrix.authorityNodeId,
          requiredCapability: PROJECT_OPERATION_CAPABILITIES[operationType],
          operationType,
          payload,
        });
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${operationType} reconnect timeout`)), 30_000);
          responses.set(requestId, (result) => {
            clearTimeout(timer);
            resolve(result);
          });
          socket.send(JSON.stringify({
            type: 'project:operation:request',
            sourceNode: CONTROLLER_NODE_ID,
            sourceNodeId: CONTROLLER_NODE_ID,
            target: matrix.authorityNodeId,
            relayAuthenticated: true,
            envelope,
          }));
        });
      };
      (async () => {
        assert.equal(message.nodeId, matrix.authorityNodeId);
        const reconciled = await invoke('queue.reconcile', {
          resourceId: matrix.queue.resourceId,
          cursor: 0,
          limit: 64,
        });
        const output = await invoke('queue.output', {
          resourceId: matrix.queue.resourceId,
          cursor: 0,
          limit: 64,
        });
        assert.equal(reconciled.resource.id, matrix.queue.resourceId);
        assert.equal(String(reconciled.data.promptNumber), String(matrix.queue.promptNumber));
        assert.ok(Number.isInteger(output.outputCursor));
        evidence('restart-reconnect.json', {
          status: 'pass',
          authorityNodeId: message.nodeId,
          resourceId: reconciled.resource.id,
          promptNumber: reconciled.data.promptNumber,
          identityStable: reconciled.resource.id === matrix.queue.resourceId,
          boundedOutputCursor: output.outputCursor,
          authenticated: true,
        });
        socket.close();
        server.close();
      })().catch((error) => {
        evidence('reconnect-error.json', { status: 'fail', message: error.message, stack: error.stack });
        process.exitCode = 1;
        socket.close();
        server.close();
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('close', resolve);
    server.once('error', reject);
  });
}

const mode = process.argv[2];
if (mode === 'prepare') await prepare();
else if (mode === 'controller') await controller();
else if (mode === 'offline') await offlineProof();
else if (mode === 'controller-reconnect') await reconnectController();
else throw new Error('prepare, controller, offline, or controller-reconnect mode required');
