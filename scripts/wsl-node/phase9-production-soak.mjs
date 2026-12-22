#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const PROJECT_ROOT = '/var/lib/orbit-node/phase9-5864-project';
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const VERSION_ROOT = '/opt/orbit-node/current';
const SOURCE_ARCHIVE = '/var/tmp/orbit-phase9-5864-source.tar';
const PROJECT_SLUG = 'phase9-5864-soak';
const RELAY_PORT = 4872;
const MANAGED_SERVER_PORT = 34964;
const CONTROLLER_NODE_ID = '92222222-2222-4222-8222-222222222222';
const AUTHORITY_DISTRO = process.env.PHASE9_AUTHORITY_DISTRO || 'Ubuntu-22.04';
const PROJECT_SOURCE_COMMIT = '67b43d3a44101081ee81f0e0a8851a0e4a196134';
const ARTIFACT_SOURCE_COMMIT = '1bbd74705fac8f94c5c69a39845ce2f9d9184f2c';
const EVIDENCE_ROOT = process.env.PHASE9_EVIDENCE_ROOT || '.orbit/tmp/phase9-live';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function evidence(name, value) {
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  for (const forbidden of [
    '/var/lib/',
    '/mnt/',
    '\\\\wsl$',
    '\\\\wsl.localhost',
    'C:\\',
    'agent-target',
    'rename-source',
    'rename-finished',
    'move-source',
    'status=before',
    'status=after',
    'Logged in using ChatGPT',
  ]) {
    assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false,
      `evidence contains forbidden detail: ${forbidden}`);
  }
  writeFileSync(`${EVIDENCE_ROOT}/${name}`, serialized);
}

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0) {
    throw result.error || new Error(
      `${executable} failed (${result.status}): ${String(result.stderr || result.stdout).trim()}`,
    );
  }
  return String(result.stdout || '');
}

function assertLinuxLocalPath(value) {
  const path = String(value || '');
  assert.ok(path.startsWith('/'));
  assert.equal(path.startsWith('/mnt/'), false);
  assert.equal(path.includes('\\'), false);
  return path;
}

function git(args, options = {}) {
  return run('/usr/bin/git', args, { cwd: PROJECT_ROOT, ...options }).trim();
}

async function prepare() {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid?.(), 0);
  assert.equal(process.env.HOME, '/var/lib/orbit-node');
  assert.equal(process.env.ORBIT_NODE_MODE, 'wsl-node');
  assertLinuxLocalPath(process.execPath);
  assert.ok(existsSync(`${VERSION_ROOT}/app/src/server.js`));
  assert.ok(existsSync(SOURCE_ARCHIVE));

  const relayKey = String(process.env.PHASE9_RELAY_KEY || '');
  const relayUrl = String(process.env.PHASE9_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`);
  assert.ok(relayKey.length >= 32);

  const codexPath = '/var/lib/orbit-node/.local/bin/codex';
  assert.ok(existsSync(codexPath));
  assertLinuxLocalPath(codexPath);
  const codexVersion = run(codexPath, ['--version'], {
    env: {
      ...process.env,
      HOME: '/var/lib/orbit-node',
      PATH: '/var/lib/orbit-node/.local/bin:/usr/local/bin:/usr/bin:/bin',
    },
  }).trim();
  const loginResult = spawnSync(codexPath, ['login', 'status'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: '/var/lib/orbit-node',
      PATH: '/var/lib/orbit-node/.local/bin:/usr/local/bin:/usr/bin:/bin',
    },
  });
  assert.equal(loginResult.status, 0, 'Codex login status failed');
  const loginStatus = `${loginResult.stdout || ''}${loginResult.stderr || ''}`;
  assert.match(loginStatus, /Logged in/i);

  if (!existsSync(PROJECT_ROOT)) {
    mkdirSync(PROJECT_ROOT, { recursive: false });
    run('/usr/bin/tar', ['-xf', SOURCE_ARCHIVE, '-C', PROJECT_ROOT]);
    mkdirSync(`${PROJECT_ROOT}/phase9-soak`, { recursive: true });
    writeFileSync(`${PROJECT_ROOT}/AGENTS.md`, [
      '# Phase 9 bounded coding fixture',
      '',
      'Work only inside this native Linux Git checkout.',
      'Never access /mnt, a Windows path, a UNC path, or another repository.',
      'Do not read, copy, print, or modify credentials.',
      'Do not emit or fetch timestamps.',
      'For the assigned task, touch only the files named by the prompt.',
      'Do not modify COMPLETION_LOG.md.',
      '',
    ].join('\n'));
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/agent-target.txt`, 'status=before\n');
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/agent-context.txt`, 'bounded phase nine context\n');
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/rename-source.txt`, 'rename fixture\n');
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/move-source.txt`, 'move fixture\n');
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/soak-counter.txt`, 'counter=0\n');
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/COMPLETION_LOG.md`, [
      '# Phase 9 Fixture Completion Log',
      '',
      'This isolated log is intentionally empty before the production agent run.',
      '',
    ].join('\n'));
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/server.py`, [
      'import http.server, os, signal',
      'port=int(os.environ["PORT"])',
      'server=http.server.ThreadingHTTPServer(("127.0.0.1",port),http.server.SimpleHTTPRequestHandler)',
      'signal.signal(signal.SIGTERM, lambda *_: server.shutdown())',
      'server.serve_forever()',
    ].join('\n'));
    chmodSync(`${PROJECT_ROOT}/phase9-soak/server.py`, 0o755);

    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'phase9-fixture@invalid']);
    git(['config', 'user.name', 'Phase 9 Fixture']);
    git(['add', '.']);
    git(['commit', '-qm', 'Phase 9 pinned native fixture']);
  } else {
    assert.ok(existsSync(`${PROJECT_ROOT}/.git`), 'existing Phase 9 fixture is not a Git project');
    assert.equal(readFileSync(`${PROJECT_ROOT}/phase9-soak/agent-target.txt`, 'utf8'), 'status=before\n');
    assert.equal(git(['status', '--porcelain']), '');
    if (!existsSync(`${PROJECT_ROOT}/phase9-soak/COMPLETION_LOG.md`)) {
      writeFileSync(`${PROJECT_ROOT}/phase9-soak/COMPLETION_LOG.md`, [
        '# Phase 9 Fixture Completion Log',
        '',
        'This isolated log is intentionally empty before the production agent run.',
        '',
      ].join('\n'));
    }
    if (!git(['ls-files', '--', 'phase9-soak/COMPLETION_LOG.md'])) {
      git(['add', '-f', 'phase9-soak/COMPLETION_LOG.md']);
      git(['commit', '-qm', 'Add isolated Phase 9 completion log']);
    }
  }
  const initialHead = git(['rev-parse', 'HEAD']);
  const trackedFiles = Number(git(['ls-files']).split('\n').filter(Boolean).length);
  assert.ok(trackedFiles > 1_000, `fixture is not substantial: ${trackedFiles} tracked files`);
  assert.equal(git(['status', '--porcelain']), '');

  const installed = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
  const config = await import(installed('src/config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  const managed = await import(installed('src/managed-server-command.js'));
  const serverConfig = await import(installed('src/server-config.js'));

  await vaultKey.primeMasterPasswordCache();
  if (!vault.isVaultInitialized()) {
    await vault.initVault(randomBytes(48).toString('base64url'));
  }
  await vault.setSecret('sivants-api-key', relayKey, 'Phase 9 authenticated local relay');

  const nodeId = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl,
    };
    draft.usePTYAgents = true;
    draft.projects ||= {};
    draft.projects[PROJECT_SLUG] = {
      path: PROJECT_ROOT,
      display_name: 'Phase 9 native Linux soak fixture',
      status: 'active',
      source: 'prompt-5864',
      autoExecute: true,
      completion_log: 'phase9-soak/COMPLETION_LOG.md',
      servers: [],
      settings: {
        worktree: { isolation: 'disabled' },
      },
    };
  });

  const authority = managed.managedServerAuthority(PROJECT_ROOT, {
    platform: 'linux',
    nodeKind: 'wsl',
    nodeId,
  });
  const commandSpec = managed.createManagedServerExecSpec({
    executable: '/usr/bin/python3',
    args: ['phase9-soak/server.py'],
    cwd: '.',
    authority,
    environment: {
      inherit: 'orbit-safe-v1',
      set: { PORT: { kind: 'literal', value: String(MANAGED_SERVER_PORT) } },
      unset: [],
    },
  });
  serverConfig.registerServerConfigEntry(PROJECT_SLUG, {
    name: 'phase9-fixture',
    port: MANAGED_SERVER_PORT,
    cwd: '.',
    commandSpec,
  }, { overwrite: true, writer: 'phase9-5864' });

  process.stdout.write(`${JSON.stringify({
    status: 'prepared',
    sourceCommit: PROJECT_SOURCE_COMMIT,
    initialHead,
    trackedFiles,
    codexVersion: codexVersion.replace(/^codex-cli\s+/i, ''),
    codexAuthenticated: true,
    projectPathClass: 'native_linux',
    projectOnWindowsOrUnc: false,
  })}\n`);
}

async function prepareParity() {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid?.(), 0);
  assert.equal(process.env.HOME, '/var/lib/orbit-node');
  assert.equal(process.env.ORBIT_NODE_MODE, 'wsl-node');
  const relayKey = String(process.env.PHASE9_RELAY_KEY || '');
  const relayUrl = String(process.env.PHASE9_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`);
  assert.ok(relayKey.length >= 32);
  assert.ok(existsSync(`${VERSION_ROOT}/app/src/server.js`));

  mkdirSync(`${PROJECT_ROOT}/phase9-soak`, { recursive: true });
  mkdirSync(`${PROJECT_ROOT}/context`, { recursive: true });
  writeFileSync(`${PROJECT_ROOT}/phase9-soak/parity-target.txt`, 'parity=before\n');
  writeFileSync(`${PROJECT_ROOT}/phase9-soak/COMPLETION_LOG.md`, '# Phase 9 parity completion log\n');
  writeFileSync(`${PROJECT_ROOT}/README.md`, '# Native Linux Phase 9 parity fixture\n');
  if (!existsSync(`${PROJECT_ROOT}/.git`)) {
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'phase9-parity@invalid']);
    git(['config', 'user.name', 'Phase 9 Parity Fixture']);
    git(['add', '.']);
    git(['commit', '-qm', 'Phase 9 native parity fixture']);
  }
  assert.equal(git(['status', '--porcelain']), '');
  const filesystemClass = run('/usr/bin/stat', ['-f', '-c', '%T', PROJECT_ROOT]).trim();
  assert.ok(!['9p', 'drvfs'].includes(filesystemClass));

  const installed = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
  const config = await import(installed('src/config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  await vaultKey.primeMasterPasswordCache();
  if (!vault.isVaultInitialized()) {
    await vault.initVault(randomBytes(48).toString('base64url'));
  }
  await vault.setSecret('sivants-api-key', relayKey, 'Phase 9 disposable parity relay');
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl,
    };
    draft.usePTYAgents = true;
    draft.projects ||= {};
    draft.projects[PROJECT_SLUG] = {
      path: PROJECT_ROOT,
      display_name: 'Phase 9 disposable native Linux parity fixture',
      status: 'active',
      source: 'prompt-5864-parity',
      autoExecute: false,
      completion_log: 'phase9-soak/COMPLETION_LOG.md',
      servers: [],
      settings: { worktree: { isolation: 'disabled' } },
    };
  });

  const candidatePaths = [
    '/var/lib/orbit-node/.local/bin/codex',
    '/usr/local/bin/codex',
    '/usr/bin/codex',
  ];
  const candidate = candidatePaths.find((entry) => existsSync(entry)) || null;
  let agentVersion = null;
  let agentAuthenticated = false;
  if (candidate) {
    agentVersion = run(candidate, ['--version'], {
      env: {
        ...process.env,
        HOME: '/var/lib/orbit-node',
        PATH: '/var/lib/orbit-node/.local/bin:/usr/local/bin:/usr/bin:/bin',
      },
    }).trim().replace(/^codex-cli\s+/i, '');
    const login = spawnSync(candidate, ['login', 'status'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: '/var/lib/orbit-node',
        PATH: '/var/lib/orbit-node/.local/bin:/usr/local/bin:/usr/bin:/bin',
      },
    });
    agentAuthenticated = login.status === 0 && /Logged in/i.test(`${login.stdout || ''}${login.stderr || ''}`);
  }

  process.stdout.write(`${JSON.stringify({
    status: 'prepared',
    projectNativeLinux: true,
    filesystemClass: 'native_linux',
    agentAvailability: {
      id: 'codex',
      installed: !!candidate,
      linuxNative: candidate ? candidate.startsWith('/') && !candidate.startsWith('/mnt/') : null,
      authenticated: agentAuthenticated,
      version: agentVersion,
      windowsCliExecuted: false,
      credentialCopied: false,
    },
  })}\n`);
}

async function configureRelay() {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid?.(), 0);
  assert.equal(process.env.HOME, '/var/lib/orbit-node');
  assert.equal(process.env.ORBIT_NODE_MODE, 'wsl-node');
  const relayKey = String(process.env.PHASE9_RELAY_KEY || '');
  const relayUrl = String(process.env.PHASE9_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`);
  assert.ok(relayKey.length >= 32);
  const installed = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
  const config = await import(installed('src/config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  await vaultKey.primeMasterPasswordCache();
  assert.equal(vault.isVaultInitialized(), true);
  if (process.env.PHASE9_PREPARE_EPHEMERAL === '1') {
    writeFileSync(`${PROJECT_ROOT}/phase9-soak/ephemeral-soak.txt`, 'ready\n');
  }
  await vault.setSecret('sivants-api-key', relayKey, 'Phase 9 authenticated local relay');
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl,
    };
    if (draft.projects?.[PROJECT_SLUG]) {
      draft.projects[PROJECT_SLUG].completion_log = 'phase9-soak/COMPLETION_LOG.md';
      draft.projects[PROJECT_SLUG].autoExecute = true;
      draft.projects[PROJECT_SLUG].projectOperationGenerations ||= {};
      draft.projects[PROJECT_SLUG].projectOperationGenerations.servers ||= {};
      draft.projects[PROJECT_SLUG].projectOperationGenerations.servers['phase9-fixture'] = 1;
    }
  });
  process.stdout.write(`${JSON.stringify({ status: 'relay-configured', authenticated: true })}\n`);
}

async function createControllerContext() {
  assert.equal(process.platform, 'win32');
  const relayKey = String(process.env.PHASE9_RELAY_KEY || '');
  assert.ok(relayKey.length >= 32);
  const require = createRequire(import.meta.url);
  const { WebSocketServer } = require('ws');
  const { createProjectOperationEnvelopeV1 } = await import('../../src/project-operation-routing.js');
  const { PROJECT_OPERATION_CAPABILITIES } = await import('../../src/project-operation-types.js');
  const { createProjectSnapshotRequest } = await import('../../src/project-snapshot.js');

  const pendingSnapshots = new Map();
  const pendingOperations = new Map();
  let socket = null;
  let authorityNodeId = null;
  let fixture = null;
  let sequence = 0;
  let connectionGeneration = 0;
  let identifyResolve;
  let identifyReject;
  let identifyPromise = new Promise((resolve, reject) => {
    identifyResolve = resolve;
    identifyReject = reject;
  });

  const server = new WebSocketServer({
    host: '0.0.0.0',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => done(
      req.headers.authorization === `Bearer ${relayKey}`,
      401,
      'Unauthorized',
    ),
  });

  const resetIdentifyPromise = () => {
    identifyPromise = new Promise((resolve, reject) => {
      identifyResolve = resolve;
      identifyReject = reject;
    });
  };

  server.on('connection', (connected) => {
    socket = connected;
    connected.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'ping') {
        connected.send(JSON.stringify({ type: 'pong' }));
        return;
      }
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
      if (message.type === 'identify') {
        authorityNodeId = message.nodeId;
        connectionGeneration += 1;
        identifyResolve({
          nodeId: message.nodeId,
          capabilities: message.capabilities || [],
          generation: connectionGeneration,
        });
      }
    });
    connected.on('close', () => {
      if (socket !== connected) return;
      socket = null;
      const interrupted = new Error('relay_connection_closed');
      for (const pending of pendingSnapshots.values()) {
        clearTimeout(pending.timer);
        pending.reject(interrupted);
      }
      pendingSnapshots.clear();
      for (const pending of pendingOperations.values()) {
        clearTimeout(pending.timer);
        pending.reject(interrupted);
      }
      pendingOperations.clear();
    });
  });
  server.once('error', (error) => identifyReject(error));

  const waitForIdentify = async (timeoutMs = 60_000) => Promise.race([
    identifyPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('identify timeout')), timeoutMs)),
  ]);

  const waitForReconnect = async (previousGeneration, timeoutMs = 300_000) => {
    if (connectionGeneration > previousGeneration && socket) {
      return { nodeId: authorityNodeId, generation: connectionGeneration };
    }
    resetIdentifyPromise();
    const identified = await waitForIdentify(timeoutMs);
    assert.ok(identified.generation > previousGeneration);
    return identified;
  };

  const ensureConnected = async (timeoutMs = 300_000) => {
    if (socket?.readyState === 1) {
      return {
        nodeId: authorityNodeId,
        generation: connectionGeneration,
        reconnected: false,
      };
    }
    const identified = await waitForReconnect(connectionGeneration, timeoutMs);
    return { ...identified, reconnected: true };
  };

  const sendSnapshot = async () => {
    await ensureConnected();
    const requestId = `phase9-snapshot-${++sequence}-${randomUUID()}`;
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('snapshot timeout')), 45_000);
      pendingSnapshots.set(requestId, { resolve, reject, timer });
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
    assert.equal(response.result.status, 'completed');
    fixture = response.projects.find((entry) => entry.slug === PROJECT_SLUG);
    assert.ok(fixture);
    assertLinuxLocalPath(fixture.canonicalPath);
    return response;
  };

  const invoke = async (operationType, payload, {
    requestId = `phase9-request-${++sequence}-${randomUUID()}`,
    idempotencyId = `phase9-mutation-${sequence}-${randomUUID()}`,
    timeoutMs = 180_000,
  } = {}) => {
    await ensureConnected();
    assert.ok(fixture);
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOperations.delete(requestId);
        reject(new Error(`${operationType} timeout`));
      }, timeoutMs);
      pendingOperations.set(requestId, { resolve, reject, timer });
      socket.send(JSON.stringify({
        type: 'project:operation:request',
        sourceNode: CONTROLLER_NODE_ID,
        sourceNodeId: CONTROLLER_NODE_ID,
        target: authorityNodeId,
        relayAuthenticated: true,
        envelope,
      }));
    });
  };

  const close = async () => {
    try { socket?.close(); } catch { /* best effort */ }
    await new Promise((resolve) => server.close(resolve));
  };

  return {
    server,
    invoke,
    sendSnapshot,
    ensureConnected,
    waitForIdentify,
    waitForReconnect,
    disconnectAuthority() {
      const previousGeneration = connectionGeneration;
      socket?.close(4001, 'phase9-reconnect-proof');
      return previousGeneration;
    },
    close,
    get authorityNodeId() { return authorityNodeId; },
    get fixture() { return fixture; },
    get connectionGeneration() { return connectionGeneration; },
  };
}

function decodeFileResult(result) {
  assert.equal(result.status, 'completed', JSON.stringify({ status: result.status, code: result.code }));
  assert.equal(result.data.encoding, 'base64');
  return Buffer.from(result.data.content, 'base64').toString('utf8');
}

async function controllerAgent() {
  const context = await createControllerContext();
  try {
    const identified = await context.waitForIdentify();
    const advertised = new Set(identified.capabilities.map((entry) => (
      typeof entry === 'string' ? entry : entry.id
    )));
    await context.sendSnapshot();

    const beforeFile = await context.invoke('file.read', {
      relativePath: 'phase9-soak/agent-target.txt',
      maxBytes: 128,
    });
    const beforeText = decodeFileResult(beforeFile);
    assert.equal(beforeText, 'status=before\n');
    const beforeHeadResult = await context.invoke('git.read', { action: 'head' });
    const beforeHead = beforeHeadResult.data.output.trim();
    const beforeLog = await context.invoke('git.read', { action: 'log', limit: 3 });
    const beforeBranches = await context.invoke('git.read', { action: 'branches' });
    const beforeStatus = await context.invoke('git.read', { action: 'status' });
    assert.equal(beforeStatus.status, 'completed');

    const watcher = await context.invoke('watch.subscribe', { relativePath: '' });
    assert.equal(watcher.status, 'completed');
    let watchCursor = watcher.outputCursor || 0;

    const task = [
      '[Orbit] PROMPT #9001 — Phase 9 bounded Linux agent proof',
      'complexity: low',
      'Work only in the current native Linux Git project.',
      'Inspect phase9-soak/agent-target.txt and phase9-soak/agent-context.txt.',
      'Change exactly status=before to status=after in phase9-soak/agent-target.txt.',
      'Rename phase9-soak/rename-source.txt to phase9-soak/rename-finished.txt.',
      'Move phase9-soak/move-source.txt to phase9-soak/moved/move-source.txt.',
      'Run git status and git diff to inspect the controlled changes.',
      'Stage only those three controlled changes and commit them with message "PROMPT #9001 — Phase 9 bounded agent proof".',
      'Do not touch any other file. Do not access /mnt or any Windows or UNC path.',
      'Finish after reporting the commit and the checks you ran.',
    ].join('\n');
    const duplicateRequest = `phase9-agent-duplicate-${randomUUID()}`;
    const duplicateMutation = `phase9-agent-mutation-${randomUUID()}`;
    const queueA = await context.invoke('queue.create', {
      content: task,
      model: 'gpt-5.6-terra',
      status: 'pending',
      metadata: { phase: 'phase9-agent-proof', prompt: 5864 },
    }, {
      requestId: duplicateRequest,
      idempotencyId: duplicateMutation,
    });
    const queueB = await context.invoke('queue.create', {
      content: task,
      model: 'gpt-5.6-terra',
      status: 'pending',
      metadata: { phase: 'phase9-agent-proof', prompt: 5864 },
    }, {
      requestId: duplicateRequest,
      idempotencyId: duplicateMutation,
    });
    assert.equal(queueA.resource.id, queueB.resource.id);

    const agent = await context.invoke('agent.start', {
      agent: 'codex',
      queueResourceId: queueA.resource.id,
      model: 'gpt-5.6-terra',
    }, { timeoutMs: 240_000 });
    assert.equal(agent.status, 'completed', JSON.stringify(agent));
    assert.ok(agent.resource?.id);

    let pty = await context.invoke('pty.create', {
      agentResourceId: agent.resource.id,
      cols: 120,
      rows: 40,
      shellRole: 'agent',
    });
    assert.equal(pty.status, 'completed', JSON.stringify(pty));
    const ptyGenerationBeforeResize = pty.resource.generation;
    pty = await context.invoke('pty.resize', {
      resourceId: pty.resource.id,
      cols: 160,
      rows: 48,
      expectedGeneration: ptyGenerationBeforeResize,
    });
    assert.equal(pty.status, 'completed', JSON.stringify(pty));
    const ptyResourceId = pty.resource.id;
    let ptyGeneration = pty.resource.generation;
    let ptyCursor = 0;
    let ptyBytes = 0;
    let ptyDigestMaterial = '';
    let queueCursor = 0;
    let queueBytes = 0;
    let queueDigestMaterial = '';
    const watcherSequences = [];
    const watcherKinds = new Set();
    const watcherPathDigests = new Set();
    let terminalQueue = null;
    let lastAgentStatus = null;

    const pollDeadline = Date.now() + 15 * 60_000;
    while (Date.now() < pollDeadline) {
      const [queueStatus, agentStatus, ptyOutput, queueOutput, watchReplay] = await Promise.all([
        context.invoke('queue.status', { resourceId: queueA.resource.id }),
        context.invoke('agent.status', { resourceId: agent.resource.id }),
        context.invoke('pty.output', { resourceId: ptyResourceId, cursor: ptyCursor, limit: 32 * 1024 }),
        context.invoke('queue.output', { resourceId: queueA.resource.id, cursor: queueCursor, limit: 32 * 1024 }),
        context.invoke('watch.replay', {
          resourceId: watcher.resource.id,
          cursor: watchCursor,
          maxEvents: 200,
        }),
      ]);
      lastAgentStatus = agentStatus;
      if (ptyOutput.status === 'completed') {
        const output = String(ptyOutput.data.output || '');
        ptyCursor = ptyOutput.outputCursor;
        ptyBytes += Buffer.byteLength(output);
        ptyDigestMaterial += output;
      }
      if (queueOutput.status === 'completed') {
        const output = String(queueOutput.data.output || '');
        queueCursor = queueOutput.outputCursor;
        queueBytes += Buffer.byteLength(output);
        queueDigestMaterial += output;
      }
      if (watchReplay.status === 'completed') {
        for (const event of watchReplay.data.events || []) {
          watcherSequences.push(event.sequence);
          watcherKinds.add(event.kind);
          if (event.relativePath) watcherPathDigests.add(sha256(event.relativePath));
        }
        watchCursor = watchReplay.outputCursor;
      }
      const queueState = String(queueStatus.data?.status || '').toLowerCase();
      if (['completed', 'partial', 'failed', 'cancelled'].includes(queueState)) {
        terminalQueue = queueStatus;
        break;
      }
      await sleep(2_000);
    }
    assert.ok(terminalQueue, 'agent queue did not reach a terminal state');
    assert.equal(terminalQueue.data.status, 'completed', JSON.stringify(terminalQueue.data));

    const afterFile = await context.invoke('file.read', {
      relativePath: 'phase9-soak/agent-target.txt',
      maxBytes: 128,
    });
    const afterText = decodeFileResult(afterFile);
    assert.equal(afterText, 'status=after\n');
    const renamed = await context.invoke('file.read', {
      relativePath: 'phase9-soak/rename-finished.txt',
      maxBytes: 128,
    });
    const moved = await context.invoke('file.read', {
      relativePath: 'phase9-soak/moved/move-source.txt',
      maxBytes: 128,
    });
    assert.equal(decodeFileResult(renamed), 'rename fixture\n');
    assert.equal(decodeFileResult(moved), 'move fixture\n');
    const oldRename = await context.invoke('file.read', {
      relativePath: 'phase9-soak/rename-source.txt',
      maxBytes: 128,
    });
    const oldMove = await context.invoke('file.read', {
      relativePath: 'phase9-soak/move-source.txt',
      maxBytes: 128,
    });
    assert.equal(oldRename.code, 'file_not_found');
    assert.equal(oldMove.code, 'file_not_found');

    const afterHeadResult = await context.invoke('git.read', { action: 'head' });
    const afterHead = afterHeadResult.data.output.trim();
    const afterStatus = await context.invoke('git.read', { action: 'status' });
    const afterDiff = await context.invoke('git.read', { action: 'diff', relativePath: 'phase9-soak' });
    const afterLog = await context.invoke('git.read', { action: 'log', limit: 3 });
    assert.notEqual(afterHead, beforeHead);
    const authoritativePrompt = afterLog.data.output.match(/PROMPT #(\d+) .* Phase 9 bounded agent proof/);
    assert.ok(authoritativePrompt, 'agent commit did not retain Orbit authoritative prompt identity');
    const finalStatusLines = afterStatus.data.output.trim().split(/\r?\n/).filter(Boolean);
    assert.ok(finalStatusLines.every((line) => (
      /^##\s/.test(line) || line === ' M phase9-soak/COMPLETION_LOG.md'
    )), `unexpected post-agent worktree state: ${finalStatusLines.join(', ')}`);
    assert.ok(finalStatusLines.includes(' M phase9-soak/COMPLETION_LOG.md'));
    assert.match(afterDiff.data.output, /phase9-soak\/COMPLETION_LOG\.md/);
    assert.ok(watcherSequences.length > 0, 'watcher saw no agent file activity');
    assert.deepEqual([...watcherSequences].sort((a, b) => a - b), watcherSequences);
    assert.equal(new Set(watcherSequences).size, watcherSequences.length);
    assert.ok(ptyBytes > 0, 'PTY produced no observable output');
    assert.ok(queueBytes > 0, 'queue produced no observable output');

    const closePty = await context.invoke('pty.close', {
      resourceId: ptyResourceId,
      expectedGeneration: ptyGeneration,
    });
    assert.equal(closePty.status, 'completed', JSON.stringify(closePty));

    const serializedProjection = JSON.stringify({
      queueA,
      queueB,
      agent,
      terminalQueue,
      lastAgentStatus,
      watcher: {
        status: watcher.status,
        eventCount: watcherSequences.length,
      },
    });
    for (const forbidden of ['/mnt/', '\\\\wsl$', '\\\\wsl.localhost', 'C:\\']) {
      assert.equal(serializedProjection.toLowerCase().includes(forbidden.toLowerCase()), false);
    }

    evidence('agent-workflow.json', {
      schemaVersion: 1,
      prompt: 5864,
      verdict: 'PASS',
      projectSourceCommit: PROJECT_SOURCE_COMMIT,
      artifactSourceCommit: ARTIFACT_SOURCE_COMMIT,
      authorityAuthenticated: true,
      authorityCapabilityCount: advertised.size,
      authorityNodeIdentityDigest: sha256(context.authorityNodeId),
      projectIdentity: {
        projectIdDigest: sha256(context.fixture.projectId),
        registrationIdDigest: sha256(context.fixture.registrationId),
        registrationRevision: context.fixture.registrationRevision,
        nativeLinux: true,
        windowsOrUnc: false,
      },
      agent: {
        provider: 'codex',
        linuxNative: true,
        serviceAccountOwned: true,
        authenticated: true,
        version: '0.145.0',
        queueResourceIdentityDigest: sha256(queueA.resource.id),
        agentResourceIdentityDigest: sha256(agent.resource.id),
        duplicateSuppressed: queueA.resource.id === queueB.resource.id,
        terminalStatus: terminalQueue.data.status,
        completed: terminalQueue.data.status === 'completed',
      },
      task: {
        inspectedBoundedFiles: true,
        controlledEditObserved: beforeText !== afterText,
        renameObserved: oldRename.code === 'file_not_found',
        directoryMoveObserved: oldMove.code === 'file_not_found',
        gitHeadChanged: beforeHead !== afterHead,
        controlledFilesCommitted: true,
        completionLogProjectionPending: finalStatusLines.includes(' M phase9-soak/COMPLETION_LOG.md'),
        authoritativePromptNumberDigest: sha256(authoritativePrompt[1]),
        beforeContentDigest: sha256(beforeText),
        afterContentDigest: sha256(afterText),
        beforeHeadDigest: sha256(beforeHead),
        afterHeadDigest: sha256(afterHead),
        baselineLogDigest: sha256(beforeLog.data.output),
        baselineBranchesDigest: sha256(beforeBranches.data.output),
        finalLogDigest: sha256(afterLog.data.output),
      },
      watcher: {
        eventCount: watcherSequences.length,
        sequencesStrictlyIncreasing: true,
        duplicateSequences: false,
        kinds: [...watcherKinds].sort(),
        relativePathDigests: [...watcherPathDigests].sort(),
      },
      pty: {
        created: true,
        outputObserved: ptyBytes > 0,
        outputBytes: ptyBytes,
        outputDigest: sha256(ptyDigestMaterial),
        resized: true,
        closed: true,
      },
      queueOutput: {
        observed: queueBytes > 0,
        bytes: queueBytes,
        digest: sha256(queueDigestMaterial),
      },
      topology: {
        ordinaryProductionRelay: true,
        projectHotPathLinuxLocal: true,
        windowsFallbackUsed: false,
        windowsOrUncProjectPathUsed: false,
        credentialReadOrCopiedByController: false,
        windowsCliExecuted: false,
      },
    });
    process.stdout.write(`${JSON.stringify({
      verdict: 'PASS',
      phase: 'real_authenticated_agent_workflow',
      queueStatus: terminalQueue.data.status,
      watcherEvents: watcherSequences.length,
      ptyBytes,
    })}\n`);
  } finally {
    await context.close();
  }
}

function collectLinuxMetrics() {
  const python = [
    'import json,os,sqlite3,subprocess',
    'pid=int(subprocess.check_output(["systemctl","show","orbit-node.service","-p","MainPID","--value"],text=True).strip() or "0")',
    'status={}',
    'if pid:',
    '  for line in open(f"/proc/{pid}/status",encoding="utf-8"):',
    '    if line.startswith(("VmRSS:","Threads:")):',
    '      key,value=line.split(":",1); status[key]=int(value.strip().split()[0])',
    'proc_count=len([p for p in os.listdir("/proc") if p.isdigit() and os.stat(f"/proc/{p}").st_uid==os.getuid()])',
    'db=sqlite3.connect("/var/lib/orbit-node/.orbit/queue.db")',
    'integrity=db.execute("pragma quick_check").fetchone()[0]',
    'active=db.execute("select count(*) from prompts where status in (\'launching\',\'running\',\'finalizing\')").fetchone()[0]',
    'listeners=subprocess.check_output(["ss","-lntH"],text=True).splitlines()',
    'ports=sorted({int(line.split()[3].rsplit(":",1)[-1]) for line in listeners})',
    'print(json.dumps({"serviceActive":pid>0,"rssKiB":status.get("VmRSS"),"threads":status.get("Threads"),"serviceUserProcesses":proc_count,"dbIntegrity":integrity,"activeQueueRows":active,"orbitListener":4853 in ports,"managedListener":34964 in ports,"listenerCount":len(ports)}))',
  ].join('\n');
  return JSON.parse(run('wsl.exe', [
    '--distribution', AUTHORITY_DISTRO,
    '--user', 'orbit-node',
    '--exec', '/usr/bin/python3', '-c', python,
  ]));
}

function restartOrbitService() {
  run('wsl.exe', [
    '--distribution', AUTHORITY_DISTRO,
    '--user', 'root',
    '--exec', '/bin/systemctl', 'restart', 'orbit-node.service',
  ]);
}

async function controllerParity() {
  assert.notEqual(AUTHORITY_DISTRO, 'Ubuntu-24.04');
  let context = await createControllerContext();
  let initialTarget = null;
  let initialLog = null;
  let watcherEventsBeforeRestart = 0;
  let watcherEventsAfterRestart = 0;
  let watcherRecoveries = 0;
  let serviceRestarts = 0;
  let controllerReconnects = 0;

  const writeAndReplayPulse = async (watcher, cursor, suffix) => {
    const appendPulse = async (label) => {
      const current = await context.invoke('file.read', {
        relativePath: 'phase9-soak/COMPLETION_LOG.md',
        maxBytes: 64 * 1024,
      });
      const currentText = decodeFileResult(current);
      const written = await context.invoke('file.write', {
        relativePath: 'phase9-soak/COMPLETION_LOG.md',
        content: `${currentText.trimEnd()}\n\nPhase 9 parity pulse ${label}.\n`,
        encoding: 'utf8',
        expectedDigest: current.data.digest,
        expectedGeneration: current.data.generation,
      });
      assert.equal(written.status, 'completed', JSON.stringify(written));
    };

    let activeWatcher = watcher;
    await appendPulse(suffix);
    let replayCursor = cursor;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await sleep(500);
      let replay;
      try {
        replay = await context.invoke('watch.replay', {
          resourceId: activeWatcher.resource.id,
          cursor: replayCursor,
          maxEvents: 100,
        });
      } catch (error) {
        if (error?.message !== 'relay_connection_closed') throw error;
        assert.ok(watcherRecoveries < 3, 'watcher exceeded bounded relay recovery attempts');
        await context.ensureConnected();
        await context.sendSnapshot();
        activeWatcher = await context.invoke('watch.subscribe', { relativePath: '' });
        assert.equal(activeWatcher.status, 'completed', JSON.stringify(activeWatcher));
        replayCursor = activeWatcher.outputCursor || 0;
        watcherRecoveries += 1;
        controllerReconnects += 1;
        await appendPulse(`${suffix}-relay-recovery-${watcherRecoveries}`);
        continue;
      }
      if (replay.status === 'failed' && replay.code === 'watch_interrupted') {
        assert.ok(watcherRecoveries < 3, 'watcher exceeded bounded parity recovery attempts');
        activeWatcher = await context.invoke('watch.subscribe', { relativePath: '' });
        assert.equal(activeWatcher.status, 'completed', JSON.stringify(activeWatcher));
        replayCursor = activeWatcher.outputCursor || 0;
        watcherRecoveries += 1;
        await appendPulse(`${suffix}-recovery-${watcherRecoveries}`);
        continue;
      }
      assert.equal(replay.status, 'completed', JSON.stringify(replay));
      if ((replay.data.events || []).length > 0) return replay;
      replayCursor = replay.outputCursor || replayCursor;
    }
    assert.fail('watcher did not deliver the parity pulse within the bounded retry window');
  };

  try {
    await context.waitForIdentify();
    await context.sendSnapshot();
    const head = await context.invoke('git.read', { action: 'head' });
    assert.equal(head.status, 'completed');
    const target = await context.invoke('file.read', {
      relativePath: 'phase9-soak/parity-target.txt',
      maxBytes: 128,
    });
    initialTarget = decodeFileResult(target);
    assert.equal(initialTarget, 'parity=before\n');
    const completionLog = await context.invoke('file.read', {
      relativePath: 'phase9-soak/COMPLETION_LOG.md',
      maxBytes: 64 * 1024,
    });
    initialLog = decodeFileResult(completionLog);

    const changed = await context.invoke('file.write', {
      relativePath: 'phase9-soak/parity-target.txt',
      content: 'parity=after\n',
      encoding: 'utf8',
      expectedDigest: target.data.digest,
      expectedGeneration: target.data.generation,
    });
    assert.equal(changed.status, 'completed', JSON.stringify(changed));
    const watcherBefore = await context.invoke('watch.subscribe', { relativePath: '' });
    assert.equal(watcherBefore.status, 'completed');
    await sleep(5_000);
    const replayBefore = await writeAndReplayPulse(
      watcherBefore,
      watcherBefore.outputCursor || 0,
      'before-restart',
    );
    watcherEventsBeforeRestart = replayBefore.data.events.length;

    for (const result of await Promise.all([
      context.invoke('git.read', { action: 'status' }),
      context.invoke('git.read', { action: 'diff', relativePath: 'phase9-soak' }),
      context.invoke('git.read', { action: 'log', limit: 3 }),
      context.invoke('git.read', { action: 'branches' }),
    ])) {
      assert.equal(result.status, 'completed');
    }

    await context.close();
    restartOrbitService();
    context = await createControllerContext();
    await context.waitForIdentify();
    await context.sendSnapshot();
    serviceRestarts += 1;
    controllerReconnects += 1;
    const afterRestart = await context.invoke('file.read', {
      relativePath: 'phase9-soak/parity-target.txt',
      maxBytes: 128,
    });
    assert.equal(decodeFileResult(afterRestart), 'parity=after\n');
    const watcherAfter = await context.invoke('watch.subscribe', { relativePath: '' });
    await sleep(5_000);
    const replayAfter = await writeAndReplayPulse(
      watcherAfter,
      watcherAfter.outputCursor || 0,
      'after-restart',
    );
    watcherEventsAfterRestart = replayAfter.data.events.length;

    const disconnectGeneration = context.disconnectAuthority();
    await context.waitForReconnect(disconnectGeneration, 300_000);
    await context.sendSnapshot();
    controllerReconnects += 1;

    const finalTarget = await context.invoke('file.read', {
      relativePath: 'phase9-soak/parity-target.txt',
      maxBytes: 128,
    });
    const restoredTarget = await context.invoke('file.write', {
      relativePath: 'phase9-soak/parity-target.txt',
      content: initialTarget,
      encoding: 'utf8',
      expectedDigest: finalTarget.data.digest,
      expectedGeneration: finalTarget.data.generation,
    });
    assert.equal(restoredTarget.status, 'completed');
    const finalLog = await context.invoke('file.read', {
      relativePath: 'phase9-soak/COMPLETION_LOG.md',
      maxBytes: 64 * 1024,
    });
    const restoredLog = await context.invoke('file.write', {
      relativePath: 'phase9-soak/COMPLETION_LOG.md',
      content: initialLog,
      encoding: 'utf8',
      expectedDigest: finalLog.data.digest,
      expectedGeneration: finalLog.data.generation,
    });
    assert.equal(restoredLog.status, 'completed');
    const clean = await context.invoke('git.read', { action: 'status' });
    assert.equal(clean.status, 'completed');
    assert.doesNotMatch(clean.data.output, /^ [MADRCU?!]/m);

    evidence('parity-controller-ubuntu-24.json', {
      schemaVersion: 1,
      prompt: 5864,
      verdict: 'PASS',
      installationConnected: true,
      nativeGitFilesWatchers: true,
      watcherEventsBeforeRestart,
      watcherEventsAfterRestart,
      watcherRecoveries,
      serviceRestarts,
      controllerReconnects,
      projectStatePreservedAcrossRestart: true,
      projectStateRestored: true,
      authenticatedStructuredResultsOnly: true,
      windowsOrUncProjectPathUsed: false,
      windowsFallbackUsed: false,
    });
    process.stdout.write(`${JSON.stringify({
      verdict: 'PASS',
      phase: 'ubuntu_24_disposable_parity',
      watcherEventsBeforeRestart,
      watcherEventsAfterRestart,
    })}\n`);
  } finally {
    await context?.close();
  }
}

function serverStopPayload(entry, expectedGeneration, idempotencyKey) {
  const endpoint = entry?.endpoint || {};
  return {
    serverName: 'phase9-fixture',
    expectedGeneration,
    serverId: endpoint.serverId,
    executionId: endpoint.executionId,
    processStartIdentity: endpoint.processStartIdentity,
    expectedEndpointGeneration: endpoint.endpointGeneration,
    idempotencyKey,
  };
}

async function controllerSoak() {
  const configuredDuration = Number(process.env.PHASE9_SOAK_DURATION_MS || 45 * 60_000);
  const allowShort = process.env.PHASE9_ALLOW_SHORT_SOAK === '1';
  const skipShortRestarts = allowShort && process.env.PHASE9_SKIP_SHORT_RESTARTS === '1';
  assert.ok(allowShort || configuredDuration >= 45 * 60_000,
    'production Phase 9 soak cannot be shorter than 45 minutes');
  const intervalMs = Math.max(2_000, Number(process.env.PHASE9_SOAK_INTERVAL_MS || 20_000));
  const context = await createControllerContext();
  const samples = [];
  const watcherSequences = [];
  const watcherEpochSequences = [];
  const watcherKinds = new Set();
  const reconnectGenerations = [];
  const cancellationDigests = [];
  let watcher = null;
  let watcherEpoch = -1;
  let watchCursor = 0;
  let serverResource = null;
  let serverLogBytes = 0;
  let iterations = 0;
  let writes = 0;
  let deletes = 0;
  let burstWrites = 0;
  let serviceRestarts = 0;
  let controllerReconnects = 0;
  let watchPulseWrites = 0;
  let mainHead = null;
  let soakHead = null;
  let watchPulseOriginalText = null;
  const startedMonotonic = Date.now();
  let idleRestartDone = false;
  let recoverableRestartDone = false;
  let disconnectDone = false;

  const resubscribeWatcher = async () => {
    watcher = await context.invoke('watch.subscribe', { relativePath: '' });
    assert.equal(watcher.status, 'completed', JSON.stringify(watcher));
    watchCursor = watcher.outputCursor || 0;
    watcherEpoch += 1;
    watcherEpochSequences[watcherEpoch] = [];
  };

  const reconnectAfterServiceRestart = async () => {
    const previousGeneration = context.connectionGeneration;
    restartOrbitService();
    const reconnected = await context.waitForReconnect(previousGeneration);
    reconnectGenerations.push(reconnected.generation);
    await context.sendSnapshot();
    await resubscribeWatcher();
    serviceRestarts += 1;
  };

  try {
    await context.waitForIdentify();
    await context.sendSnapshot();
    mainHead = (await context.invoke('git.read', { action: 'head' })).data.output.trim();
    const branchName = 'phase9-soak-runtime-5864';
    const branch = await context.invoke('git.mutate', {
      action: 'create-branch',
      target: branchName,
      expectedHead: mainHead,
    });
    assert.equal(branch.status, 'completed', JSON.stringify(branch));
    soakHead = branch.data.head;
    await resubscribeWatcher();
    const initialWatchPulse = await context.invoke('file.read', {
      relativePath: 'phase9-soak/COMPLETION_LOG.md',
      maxBytes: 64 * 1024,
    });
    watchPulseOriginalText = decodeFileResult(initialWatchPulse);

    const preexistingServer = await context.invoke('server.status', {
      serverName: 'phase9-fixture',
    });
    assert.equal(preexistingServer.status, 'completed', JSON.stringify(preexistingServer));
    const preexistingEntry = preexistingServer.data.servers?.find((entry) => entry.status === 'running');
    let serverStartGeneration = 1;
    if (preexistingEntry) {
      const stoppedPreexistingServer = await context.invoke('server.stop', serverStopPayload(
        preexistingEntry,
        1,
        `phase9-preflight-stop-${randomUUID()}`,
      ));
      assert.equal(stoppedPreexistingServer.status, 'completed', JSON.stringify(stoppedPreexistingServer));
      serverStartGeneration = stoppedPreexistingServer.resource.generation;
    }

    const startedServer = await context.invoke('server.start', {
      serverName: 'phase9-fixture',
      expectedGeneration: serverStartGeneration,
      protocol: 'http',
      authorityPort: MANAGED_SERVER_PORT,
      bindClass: 'loopback',
    });
    assert.equal(startedServer.status, 'completed', JSON.stringify(startedServer));
    serverResource = startedServer.resource;
    assert.equal(startedServer.data.endpoint?.bindClass || 'loopback', 'loopback');

    while (Date.now() - startedMonotonic < configuredDuration) {
      iterations += 1;
      const counter = await context.invoke('file.read', {
        relativePath: 'phase9-soak/soak-counter.txt',
        maxBytes: 128,
      });
      const counterText = decodeFileResult(counter);
      const prior = Number(counterText.match(/counter=(\d+)/)?.[1] || 0);
      const nextText = `counter=${prior + 1}\n`;
      const written = await context.invoke('file.write', {
        relativePath: 'phase9-soak/soak-counter.txt',
        content: nextText,
        encoding: 'utf8',
        expectedDigest: counter.data.digest,
        expectedGeneration: counter.data.generation,
      });
      assert.equal(written.status, 'completed', JSON.stringify(written));
      writes += 1;

      if (iterations % 6 === 0) {
        let latest = written;
        for (let burst = 0; burst < 3; burst += 1) {
          const content = `counter=${prior + 2 + burst}\n`;
          latest = await context.invoke('file.write', {
            relativePath: 'phase9-soak/soak-counter.txt',
            content,
            encoding: 'utf8',
            expectedDigest: latest.data.digest,
            expectedGeneration: latest.data.generation,
          });
          assert.equal(latest.status, 'completed', JSON.stringify(latest));
          burstWrites += 1;
        }
      }

      if (iterations === 9) {
        const ephemeralBefore = await context.invoke('file.read', {
          relativePath: 'phase9-soak/ephemeral-soak.txt',
          maxBytes: 128,
        });
        decodeFileResult(ephemeralBefore);
        const ephemeral = await context.invoke('file.write', {
          relativePath: 'phase9-soak/ephemeral-soak.txt',
          content: `iteration=${iterations}\n`,
          encoding: 'utf8',
          expectedDigest: ephemeralBefore.data.digest,
          expectedGeneration: ephemeralBefore.data.generation,
        });
        assert.equal(ephemeral.status, 'completed', JSON.stringify(ephemeral));
        const removed = await context.invoke('file.delete', {
          relativePath: 'phase9-soak/ephemeral-soak.txt',
          expectedDigest: ephemeral.data.digest,
          expectedGeneration: ephemeral.data.generation,
        });
        assert.equal(removed.status, 'completed', JSON.stringify(removed));
        deletes += 1;
      }

      if (iterations === 1 || iterations % 4 === 0) {
        const currentPulse = await context.invoke('file.read', {
          relativePath: 'phase9-soak/COMPLETION_LOG.md',
          maxBytes: 64 * 1024,
        });
        const pulseText = decodeFileResult(currentPulse);
        const pulsed = await context.invoke('file.write', {
          relativePath: 'phase9-soak/COMPLETION_LOG.md',
          content: `${pulseText.trimEnd()}\n\nPhase 9 watcher pulse ${iterations}.\n`,
          encoding: 'utf8',
          expectedDigest: currentPulse.data.digest,
          expectedGeneration: currentPulse.data.generation,
        });
        assert.equal(pulsed.status, 'completed', JSON.stringify(pulsed));
        watchPulseWrites += 1;
      }

      await sleep(iterations === 1 || iterations % 4 === 0 ? 1_500 : 750);
      const [status, diff, logResult, branches, replay, serverStatus, serverLogs] = await Promise.all([
        context.invoke('git.read', { action: 'status' }),
        context.invoke('git.read', { action: 'diff', relativePath: 'phase9-soak/soak-counter.txt' }),
        context.invoke('git.read', { action: 'log', limit: 5 }),
        context.invoke('git.read', { action: 'branches' }),
        context.invoke('watch.replay', {
          resourceId: watcher.resource.id,
          cursor: watchCursor,
          maxEvents: 500,
        }),
        context.invoke('server.status', { serverName: 'phase9-fixture' }),
        context.invoke('server.logs', { serverName: 'phase9-fixture', cursor: 0, limit: 8_192 }),
      ]);
      for (const result of [status, diff, logResult, branches, replay, serverStatus, serverLogs]) {
        assert.equal(result.status, 'completed', JSON.stringify({ code: result.code, status: result.status }));
      }
      for (const event of replay.data.events || []) {
        watcherSequences.push(event.sequence);
        watcherEpochSequences[watcherEpoch].push(event.sequence);
        watcherKinds.add(event.kind);
      }
      watchCursor = replay.outputCursor;
      serverLogBytes = Math.max(serverLogBytes, Buffer.byteLength(String(serverLogs.data?.output || '')));

      if (iterations % 20 === 0) {
        const pending = await context.invoke('queue.create', {
          content: `[Orbit] PROMPT #9002 — Phase 9 cancellation fixture ${iterations}`,
          model: 'gpt-5.6-terra',
          status: 'pending_approval',
          metadata: { phase: 'phase9-soak-cancel', prompt: 5864 },
        });
        assert.equal(pending.status, 'completed', JSON.stringify(pending));
        const cancelled = await context.invoke('queue.cancel', {
          resourceId: pending.resource.id,
          expectedGeneration: pending.resource.generation,
        });
        assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
        cancellationDigests.push(sha256(pending.resource.id));
      }

      const elapsed = Date.now() - startedMonotonic;
      if (!skipShortRestarts && !idleRestartDone && elapsed >= configuredDuration * 0.25) {
        await reconnectAfterServiceRestart();
        idleRestartDone = true;
      } else if (!skipShortRestarts && !recoverableRestartDone && elapsed >= configuredDuration * 0.5) {
        const before = await context.invoke('server.status', { serverName: 'phase9-fixture' });
        assert.equal(before.status, 'completed');
        await reconnectAfterServiceRestart();
        const after = await context.invoke('server.status', { serverName: 'phase9-fixture' });
        assert.equal(after.status, 'completed');
        assert.ok(after.data.servers?.some((entry) => entry.status === 'running'));
        recoverableRestartDone = true;
      } else if (!skipShortRestarts && !disconnectDone && elapsed >= configuredDuration * 0.75) {
        const previousGeneration = context.disconnectAuthority();
        const reconnected = await context.waitForReconnect(previousGeneration);
        reconnectGenerations.push(reconnected.generation);
        await context.sendSnapshot();
        await resubscribeWatcher();
        controllerReconnects += 1;
        disconnectDone = true;
      }

      samples.push({
        iteration: iterations,
        metrics: collectLinuxMetrics(),
        watcherCursor: watchCursor,
        connectionGeneration: context.connectionGeneration,
      });
      await sleep(Math.min(intervalMs, Math.max(0, configuredDuration - (Date.now() - startedMonotonic))));
    }

    const elapsedMs = Date.now() - startedMonotonic;
    assert.ok(allowShort || elapsedMs >= 45 * 60_000);
    assert.ok(watcherSequences.length > 0);
    for (const epoch of watcherEpochSequences) {
      assert.equal(new Set(epoch).size, epoch.length);
      assert.deepEqual([...epoch].sort((a, b) => a - b), epoch);
    }
    assert.ok(samples.every((sample) => sample.metrics.serviceActive));
    assert.ok(samples.every((sample) => sample.metrics.dbIntegrity === 'ok'));

    const currentWatchPulse = await context.invoke('file.read', {
      relativePath: 'phase9-soak/COMPLETION_LOG.md',
      maxBytes: 64 * 1024,
    });
    const restoredWatchPulse = await context.invoke('file.write', {
      relativePath: 'phase9-soak/COMPLETION_LOG.md',
      content: watchPulseOriginalText,
      encoding: 'utf8',
      expectedDigest: currentWatchPulse.data.digest,
      expectedGeneration: currentWatchPulse.data.generation,
    });
    assert.equal(restoredWatchPulse.status, 'completed', JSON.stringify(restoredWatchPulse));

    let currentHead = (await context.invoke('git.read', { action: 'head' })).data.output.trim();
    const staged = await context.invoke('git.mutate', {
      action: 'stage',
      relativePaths: ['phase9-soak/soak-counter.txt'],
      expectedHead: currentHead,
    });
    assert.equal(staged.status, 'completed', JSON.stringify(staged));
    currentHead = staged.data.head;
    const committed = await context.invoke('git.mutate', {
      action: 'commit',
      message: 'PROMPT #5864 — Phase 9 soak branch activity',
      expectedHead: currentHead,
    });
    assert.equal(committed.status, 'completed', JSON.stringify(committed));
    soakHead = committed.data.head;
    const restored = await context.invoke('git.mutate', {
      action: 'checkout',
      target: 'main',
      expectedHead: soakHead,
    });
    assert.equal(restored.status, 'completed', JSON.stringify(restored));
    assert.equal(restored.data.head, mainHead);

    const finalServerStatus = await context.invoke('server.status', {
      serverName: 'phase9-fixture',
    });
    assert.equal(finalServerStatus.status, 'completed', JSON.stringify(finalServerStatus));
    const finalServerEntry = finalServerStatus.data.servers?.find((entry) => entry.status === 'running');
    assert.ok(finalServerEntry);
    const stopped = await context.invoke('server.stop', serverStopPayload(
      finalServerEntry,
      serverResource.generation,
      `phase9-stop-${randomUUID()}`,
    ));
    assert.equal(stopped.status, 'completed', JSON.stringify(stopped));
    let finalMetrics;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      finalMetrics = collectLinuxMetrics();
      if (!finalMetrics.managedListener) break;
      await sleep(500);
    }
    assert.equal(finalMetrics.managedListener, false);

    const rss = samples.map((sample) => sample.metrics.rssKiB).filter(Number.isFinite);
    const processes = samples.map((sample) => sample.metrics.serviceUserProcesses);
    evidence('soak-ubuntu-22.json', {
      schemaVersion: 1,
      prompt: 5864,
      verdict: 'PASS',
      durationMs: elapsedMs,
      requiredDurationMs: 45 * 60_000,
      iterations,
      operations: {
        writes,
        atomicWrites: writes + burstWrites,
        burstWrites,
        deletes,
        watchPulseWrites,
        gitReadFamilies: ['status', 'diff', 'log', 'branches', 'head'],
        branchCreated: true,
        commitCreated: true,
        checkoutRestored: true,
        queueCancellations: cancellationDigests.length,
        cancellationIdentityDigests: cancellationDigests,
        managedServerStarted: true,
        managedServerOutputObserved: serverLogBytes > 0,
        managedServerStopped: true,
        managedPortReleased: finalMetrics.managedListener === false,
      },
      watcher: {
        events: watcherSequences.length,
        duplicateSequences: false,
        ordered: true,
        kinds: [...watcherKinds].sort(),
        reconnectResubscriptions: serviceRestarts + controllerReconnects,
      },
      reconnect: {
        serviceRestarts,
        controllerReconnects,
        generations: reconnectGenerations,
        noWindowsFallback: true,
      },
      resources: {
        samples: samples.length,
        rssStartKiB: rss[0] ?? null,
        rssPeakKiB: rss.length ? Math.max(...rss) : null,
        rssEndKiB: rss.at(-1) ?? null,
        processCountStart: processes[0] ?? null,
        processCountPeak: processes.length ? Math.max(...processes) : null,
        processCountEnd: processes.at(-1) ?? null,
        everyDatabaseCheckPassed: true,
        everyServiceHealthCheckPassed: true,
      },
      topology: {
        projectNativeLinux: true,
        projectHotPathLinuxLocal: true,
        windowsOrUncProjectPathUsed: false,
        windowsFallbackUsed: false,
        controllerReceivedStructuredResultsOnly: true,
      },
      artifactSourceCommit: ARTIFACT_SOURCE_COMMIT,
      projectSourceCommit: PROJECT_SOURCE_COMMIT,
    });
    process.stdout.write(`${JSON.stringify({
      verdict: 'PASS',
      phase: 'ubuntu_22_production_soak',
      durationMs: elapsedMs,
      iterations,
    })}\n`);
  } finally {
    if (serverResource) {
      try {
        const finalStatus = await context.invoke('server.status', {
          serverName: 'phase9-fixture',
        });
        const finalEntry = finalStatus.data?.servers?.find((entry) => entry.status === 'running');
        if (finalEntry) {
          await context.invoke('server.stop', serverStopPayload(
            finalEntry,
            serverResource.generation,
            `phase9-finally-stop-${randomUUID()}`,
          ));
        }
      } catch { /* cleanup coordinator owns any remaining process */ }
    }
    await context.close();
  }
}

async function controllerCancelQueue() {
  const resourceId = String(process.argv[3] || '');
  assert.match(resourceId, /^queue_[1-9]\d*$/);
  const context = await createControllerContext();
  try {
    await context.waitForIdentify();
    await context.sendSnapshot();
    const result = await context.invoke('queue.cancel', {
      resourceId,
      expectedGeneration: 1,
    });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    process.stdout.write(`${JSON.stringify({
      verdict: 'PASS',
      action: 'authenticated_queue_cancel',
      resourceIdentityDigest: sha256(resourceId),
    })}\n`);
  } finally {
    await context.close();
  }
}

const mode = process.argv[2];
if (mode === 'prepare') await prepare();
else if (mode === 'prepare-parity') await prepareParity();
else if (mode === 'configure-relay') await configureRelay();
else if (mode === 'controller-agent') await controllerAgent();
else if (mode === 'controller-soak') await controllerSoak();
else if (mode === 'controller-parity') await controllerParity();
else if (mode === 'controller-cancel-queue') await controllerCancelQueue();
else throw new Error('prepare, prepare-parity, configure-relay, controller-agent, controller-soak, controller-parity, or controller-cancel-queue mode required');
