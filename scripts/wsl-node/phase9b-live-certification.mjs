#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertLifecycleCommand,
  captureProtectedState,
  compareProtectedState,
  listDistributions,
} from './phase7e2-protected-distro-guard.mjs';

const PROMPT = 5867;
const SOURCE_COMMIT = '83483c6b6c3f6c4fd0e81824b5fc46d77251fbe0';
const BASE_COMMIT = '7249c34a93cf888af52254e9bad99b32d70b8b99';
const VERSION = '2.163.12-phase9b.5867.1';
const ARTIFACT_SHA256 = 'b92d391bf0417ea0454983e4f69ce4ed733c8ed706e94742e7a76758a78e3388';
const MANIFEST_SHA256 = '7ad45b04016776deceb90be2499ae55ef16fe893e64df2ab3e2a79cb73ca4d86';
const CONTROLLER_NODE_ID = '93333333-3333-4333-8333-333333333333';
const PROJECT_SLUG = 'phase9b-5867-reconnect';
const RELAY_PORT = 4876;
const RECONNECT_TIMEOUT_MS = 60_000;

const stagingRoot = resolve(process.env.PHASE9B_STAGING_ROOT || '');
const artifactArchive = resolve(process.env.PHASE9B_ARTIFACT_ARCHIVE || '');
const jammyRootfs = resolve(process.env.PHASE9B_JAMMY_ROOTFS || '');
const nobleRootfs = resolve(process.env.PHASE9B_NOBLE_ROOTFS || '');
const outputPath = resolve(process.env.PHASE9B_OUTPUT || '');
const prepareScript = resolve(dirname(fileURLToPath(import.meta.url)), 'phase9b-fixture-prepare.mjs');

assert.equal(process.platform, 'win32', 'Phase 9B live orchestration must run on Windows');
for (const required of [stagingRoot, artifactArchive, jammyRootfs, nobleRootfs, prepareScript]) {
  assert.ok(required && existsSync(required), `required Phase 9B input is missing: ${basename(required)}`);
}
assert.ok(outputPath && outputPath !== resolve(''), 'Phase 9B output path is missing');

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function run(file, args, { allowFailure = false, env = process.env } = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    env,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    const error = result.error || new Error(`${basename(file)} failed with status ${result.status}`);
    error.code = error.code || 'process_failed';
    throw error;
  }
  return result;
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function assertInsideStaging(path) {
  const target = resolve(path);
  const root = `${stagingRoot}${process.platform === 'win32' ? '\\' : '/'}`.toLowerCase();
  assert.ok(target.toLowerCase().startsWith(root), `target is outside Phase 9B staging: ${target}`);
  return target;
}

function windowsToWslPath(path) {
  const match = resolve(path).match(/^([A-Za-z]):[\\/](.*)$/);
  assert.ok(match, 'artifact staging requires a drive-qualified Windows path');
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`;
}

const fixtures = [
  {
    distribution: 'Orbit-Phase9B-U2404-5867',
    release: '24.04',
    cycles: 10,
    rootfs: nobleRootfs,
    rootfsSha256: '8251e27ffff381a4af5f41dcb94d867de3e0d9774a9241908ab34555d99315ea',
  },
  {
    distribution: 'Orbit-Phase9B-U2204-5867',
    release: '22.04',
    cycles: 3,
    rootfs: jammyRootfs,
    rootfsSha256: 'de9f6149da07b90350a3ccd94b4858b82fef71f0ec2982acb93de583c4c87585',
  },
];
const allowedNames = fixtures.map((entry) => entry.distribution);

function wsl(distribution, args, options = {}) {
  assertLifecycleCommand('start', distribution, allowedNames);
  return run('wsl.exe', [
    '--distribution', distribution,
    '--user', 'root',
    '--exec',
    ...args,
  ], options);
}

function importDistribution(fixture) {
  assertLifecycleCommand('import', fixture.distribution, allowedNames);
  assert.equal(listDistributions().has(fixture.distribution), false, `${fixture.distribution} already exists`);
  const installRoot = assertInsideStaging(join(stagingRoot, fixture.distribution));
  rmSync(installRoot, { recursive: true, force: true });
  mkdirSync(installRoot, { recursive: true });
  run('wsl.exe', ['--import', fixture.distribution, installRoot, fixture.rootfs, '--version', '2']);
  return installRoot;
}

function terminateDistribution(distribution) {
  assertLifecycleCommand('stop', distribution, allowedNames);
  run('wsl.exe', ['--terminate', distribution], { allowFailure: true });
}

function unregisterDistribution(distribution) {
  assertLifecycleCommand('unregister', distribution, allowedNames);
  run('wsl.exe', ['--unregister', distribution], { allowFailure: true });
}

function runtimePackages(release) {
  const shared = [
    'ca-certificates',
    'git',
    'iproute2',
    'libdrm2',
    'libgbm1',
    'libnss3',
    'python3',
    'python3-cryptography',
  ];
  return release === '24.04'
    ? [...shared, 'libasound2t64', 'libatk-bridge2.0-0t64', 'libatk1.0-0t64', 'libcups2t64', 'libgtk-3-0t64']
    : [...shared, 'libasound2', 'libatk-bridge2.0-0', 'libatk1.0-0', 'libcups2', 'libgtk-3-0'];
}

function prepareDistribution(fixture) {
  wsl(fixture.distribution, [
    '/bin/sh', '-c', "umask 022; printf '[boot]\\nsystemd=true\\n' > /etc/wsl.conf",
  ]);
  terminateDistribution(fixture.distribution);
  wsl(fixture.distribution, ['/bin/true']);
  wsl(fixture.distribution, ['/usr/bin/apt-get', 'update']);
  wsl(fixture.distribution, [
    '/usr/bin/apt-get', 'install', '-y', '--no-install-recommends',
    ...runtimePackages(fixture.release),
  ]);
  const osRelease = wsl(fixture.distribution, [
    '/bin/sh', '-c', '. /etc/os-release; printf %s "$VERSION_ID"',
  ]).stdout.trim();
  assert.equal(osRelease, fixture.release);
  assert.equal(wsl(fixture.distribution, ['/usr/bin/stat', '-f', '-c', '%T', '/']).stdout.trim(), 'ext2/ext3');

  const stagedArchive = '/var/tmp/orbit-phase9b-5867-artifact.tar.gz';
  const stagedRoot = '/var/tmp/orbit-phase9b-5867-artifact';
  wsl(fixture.distribution, ['/bin/cp', windowsToWslPath(artifactArchive), stagedArchive]);
  assert.equal(
    wsl(fixture.distribution, ['/usr/bin/sha256sum', stagedArchive]).stdout.trim().split(/\s+/)[0],
    ARTIFACT_SHA256,
  );
  wsl(fixture.distribution, ['/bin/mkdir', '-p', stagedRoot]);
  wsl(fixture.distribution, ['/bin/tar', '-xzf', stagedArchive, '-C', stagedRoot]);
  const artifactRoot = `${stagedRoot}/orbit-node-${VERSION}`;
  assert.equal(
    wsl(fixture.distribution, ['/usr/bin/sha256sum', `${artifactRoot}/manifest.json`]).stdout.trim().split(/\s+/)[0],
    MANIFEST_SHA256,
  );
  wsl(fixture.distribution, [
    '/bin/bash', `${artifactRoot}/admin/orbit-node-admin.sh`, 'install', artifactRoot,
  ]);
  wsl(fixture.distribution, [
    '/bin/cp', windowsToWslPath(prepareScript), '/var/tmp/phase9b-fixture-prepare.mjs',
  ]);
  wsl(fixture.distribution, ['/bin/chmod', '0755', '/var/tmp/phase9b-fixture-prepare.mjs']);
}

async function createController({ artifactApp, relayKey, distribution }) {
  const require = createRequire(join(artifactApp, 'package.json'));
  const { WebSocketServer, WebSocket } = require('ws');
  const routing = await import(pathToFileURL(join(artifactApp, 'src/project-operation-routing.js')).href);
  const operationTypes = await import(pathToFileURL(join(artifactApp, 'src/project-operation-types.js')).href);
  const snapshots = await import(pathToFileURL(join(artifactApp, 'src/project-snapshot.js')).href);

  let generation = 0;
  let current = null;
  let authorityNodeId = null;
  let fixture = null;
  let sequence = 0;
  let staleMessages = 0;
  let duplicateConnections = 0;
  const liveSockets = new Set();
  const pendingSnapshots = new Map();
  const pendingOperations = new Map();
  const identifyWaiters = new Set();

  const server = new WebSocketServer({
    host: '0.0.0.0',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => done(
      req.headers.authorization === `Bearer ${relayKey}`,
      401,
      'Unauthorized',
    ),
  });

  const settleWaiters = () => {
    for (const waiter of [...identifyWaiters]) {
      if (generation <= waiter.previousGeneration || !current) continue;
      clearTimeout(waiter.timer);
      identifyWaiters.delete(waiter);
      waiter.resolve({
        generation,
        nodeId: authorityNodeId,
        reportedGeneration: current.reportedGeneration,
      });
    }
  };

  server.on('connection', (socket) => {
    const record = { socket, identified: false, generation: null, reportedGeneration: null };
    liveSockets.add(record);
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (message.type === 'identify') {
        if (current && current !== record && current.socket.readyState === WebSocket.OPEN) {
          duplicateConnections += 1;
        }
        generation += 1;
        record.identified = true;
        record.generation = generation;
        record.reportedGeneration = Number(message.connectionGeneration) || null;
        current = record;
        authorityNodeId = message.nodeId;
        settleWaiters();
        return;
      }
      if (record !== current) {
        staleMessages += 1;
        return;
      }
      if (message.type === 'project:snapshot:response') {
        const requestId = message.response?.requestId || message.requestId;
        const pending = pendingSnapshots.get(requestId);
        if (pending && pending.record === record) {
          clearTimeout(pending.timer);
          pendingSnapshots.delete(requestId);
          pending.resolve(message.response);
        }
        return;
      }
      if (message.type === 'project:operation:response') {
        const requestId = message.result?.requestId || message.requestId;
        const pending = pendingOperations.get(requestId);
        if (pending && pending.record === record) {
          clearTimeout(pending.timer);
          pendingOperations.delete(requestId);
          pending.resolve(message.result);
        }
      }
    });
    socket.on('close', () => {
      liveSockets.delete(record);
      if (current !== record) return;
      current = null;
      const interrupted = Object.assign(new Error('relay connection closed'), { code: 'relay_connection_closed' });
      for (const [requestId, pending] of pendingSnapshots) {
        if (pending.record !== record) continue;
        clearTimeout(pending.timer);
        pendingSnapshots.delete(requestId);
        pending.reject(interrupted);
      }
      for (const [requestId, pending] of pendingOperations) {
        if (pending.record !== record) continue;
        clearTimeout(pending.timer);
        pendingOperations.delete(requestId);
        pending.reject(interrupted);
      }
    });
  });

  await new Promise((resolveReady, rejectReady) => {
    if (server.address()) return resolveReady();
    server.once('listening', resolveReady);
    server.once('error', rejectReady);
  });

  function waitForGeneration(previousGeneration, timeoutMs = RECONNECT_TIMEOUT_MS) {
    if (generation > previousGeneration && current) {
      return Promise.resolve({
        generation,
        nodeId: authorityNodeId,
        reportedGeneration: current.reportedGeneration,
      });
    }
    return new Promise((resolveWaiter, rejectWaiter) => {
      const waiter = {
        previousGeneration,
        resolve: resolveWaiter,
        timer: setTimeout(() => {
          identifyWaiters.delete(waiter);
          const error = new Error('authenticated reconnect did not settle within 60 seconds');
          error.code = 'post_restart_reconnect_timeout';
          rejectWaiter(error);
        }, timeoutMs),
      };
      identifyWaiters.add(waiter);
    });
  }

  function sendSnapshot() {
    assert.ok(current && authorityNodeId);
    const record = current;
    const requestId = `phase9b-snapshot-${++sequence}-${randomUUID()}`;
    const request = snapshots.createProjectSnapshotRequest(authorityNodeId, {
      requesterNodeId: CONTROLLER_NODE_ID,
      requestId,
    });
    return new Promise((resolveSnapshot, rejectSnapshot) => {
      const timer = setTimeout(() => {
        pendingSnapshots.delete(requestId);
        rejectSnapshot(Object.assign(new Error('snapshot timeout'), { code: 'snapshot_timeout' }));
      }, 15_000);
      pendingSnapshots.set(requestId, { record, resolve: resolveSnapshot, reject: rejectSnapshot, timer });
      record.socket.send(JSON.stringify({
        type: 'project:snapshot:request',
        sourceNode: CONTROLLER_NODE_ID,
        sourceNodeId: CONTROLLER_NODE_ID,
        target: authorityNodeId,
        relayAuthenticated: true,
        request,
      }));
    }).then((response) => {
      assert.equal(response.result.status, 'completed');
      fixture = response.projects.find((entry) => entry.slug === PROJECT_SLUG);
      assert.ok(fixture, 'expected project projection is missing');
      assert.ok(fixture.canonicalPath.startsWith('/'));
      assert.equal(fixture.canonicalPath.startsWith('/mnt/'), false);
      assert.equal(fixture.canonicalPath.includes('\\'), false);
      return response;
    });
  }

  function invoke(operationType, payload, timeoutMs = 30_000) {
    assert.ok(current && fixture);
    const record = current;
    const requestId = `phase9b-operation-${++sequence}-${randomUUID()}`;
    const envelope = routing.createProjectOperationEnvelopeV1({
      requestId,
      idempotencyId: `phase9b-idempotency-${sequence}-${randomUUID()}`,
      projectId: fixture.projectId,
      registrationId: fixture.registrationId,
      expectedRegistrationRevision: fixture.registrationRevision,
      intendedAuthorityNodeId: authorityNodeId,
      requiredCapability: operationTypes.PROJECT_OPERATION_CAPABILITIES[operationType],
      operationType,
      payload,
    });
    return new Promise((resolveOperation, rejectOperation) => {
      const timer = setTimeout(() => {
        pendingOperations.delete(requestId);
        rejectOperation(Object.assign(new Error(`${operationType} timeout`), { code: 'operation_timeout' }));
      }, timeoutMs);
      pendingOperations.set(requestId, { record, resolve: resolveOperation, reject: rejectOperation, timer });
      record.socket.send(JSON.stringify({
        type: 'project:operation:request',
        sourceNode: CONTROLLER_NODE_ID,
        sourceNodeId: CONTROLLER_NODE_ID,
        target: authorityNodeId,
        relayAuthenticated: true,
        envelope,
      }));
    });
  }

  async function close() {
    for (const waiter of identifyWaiters) clearTimeout(waiter.timer);
    identifyWaiters.clear();
    for (const record of liveSockets) {
      try { record.socket.close(1000, 'Phase 9B controller cleanup'); } catch { /* already closed */ }
    }
    await new Promise((resolveClose) => server.close(resolveClose));
  }

  return {
    waitForGeneration,
    sendSnapshot,
    invoke,
    close,
    get generation() { return generation; },
    get current() { return current; },
    get authorityNodeId() { return authorityNodeId; },
    get fixture() { return fixture; },
    get diagnostics() {
      return {
        liveConnections: [...liveSockets].filter((entry) => entry.socket.readyState === WebSocket.OPEN).length,
        pendingOperations: pendingOperations.size,
        pendingSnapshots: pendingSnapshots.size,
        identifyWaiters: identifyWaiters.size,
        staleMessages,
        duplicateConnections,
      };
    },
  };
}

function serviceState(distribution, previousPid = null) {
  const active = wsl(distribution, ['/bin/systemctl', 'is-active', 'orbit-node.service']).stdout.trim();
  assert.equal(active, 'active');
  const mainPid = Number(wsl(distribution, [
    '/bin/systemctl', 'show', 'orbit-node.service', '--property', 'MainPID', '--value',
  ]).stdout.trim());
  assert.ok(Number.isSafeInteger(mainPid) && mainPid > 1);
  const pids = wsl(distribution, [
    '/usr/bin/pgrep', '-u', 'orbit-node', '-f', '/opt/orbit-node/current/runtime/electron/electron',
  ]).stdout.trim().split(/\s+/).filter(Boolean).map(Number);
  assert.deepEqual(pids, [mainPid]);
  if (previousPid) {
    assert.notEqual(mainPid, previousPid);
    const old = wsl(distribution, ['/bin/kill', '-0', String(previousPid)], { allowFailure: true });
    assert.notEqual(old.status, 0, 'the prior service process survived restart');
  }
  const sockets = wsl(distribution, [
    '/usr/bin/ss', '-ltnH', 'sport', '=', ':4853',
  ]).stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(sockets.length, 1, 'Orbit API listener ownership is not singular');
  const listenerScope = /(?:127\.0\.0\.1|\[::1\]):4853/.test(sockets[0])
    ? 'loopback'
    : 'wsl_authority_interface';
  const automaticRestarts = Number(wsl(distribution, [
    '/bin/systemctl', 'show', 'orbit-node.service', '--property', 'NRestarts', '--value',
  ]).stdout.trim());
  assert.equal(automaticRestarts, 0);
  return {
    mainPid,
    processCount: pids.length,
    listenerCount: sockets.length,
    listenerScope,
    automaticRestarts,
  };
}

async function waitForWatcherReady(distribution, mainPid) {
  const readinessMarker = '[watcher] Watching ';
  for (let poll = 0; poll < 120; poll += 1) {
    const journal = wsl(distribution, [
      '/usr/bin/journalctl',
      '--unit', 'orbit-node.service',
      `_PID=${mainPid}`,
      '--output', 'cat',
      '--no-pager',
    ], { allowFailure: true });
    if (journal.status === 0 && journal.stdout.includes(readinessMarker)) {
      return { observed: true, polls: poll + 1 };
    }
    if (poll < 119) await delay(250);
  }
  const error = new Error('watcher_warming_timeout');
  error.code = 'watcher_warming_timeout';
  throw error;
}

async function runCycles(fixture, artifactApp) {
  const relayKey = randomBytes(48).toString('base64url');
  const route = wsl(fixture.distribution, ['/usr/sbin/ip', 'route', 'show', 'default']).stdout.trim();
  const gateway = route.match(/\bvia\s+([0-9.]+)/)?.[1];
  assert.ok(gateway, 'WSL Windows gateway is unavailable');
  const relayUrl = `ws://${gateway}:${RELAY_PORT}`;
  const controller = await createController({ artifactApp, relayKey, distribution: fixture.distribution });
  try {
    const nodeId = wsl(fixture.distribution, ['/bin/cat', '/var/lib/orbit-node/.orbit/node_id']).stdout.trim();
    const prepare = wsl(fixture.distribution, [
      '/usr/sbin/runuser', '--preserve-environment', '-u', 'orbit-node', '--',
      '/usr/bin/env',
      'HOME=/var/lib/orbit-node',
      'ORBIT_NODE_MODE=wsl-node',
      'ORBIT_CONFIG_DIR=/var/lib/orbit-node/.orbit',
      `ORBIT_NODE_ID=${nodeId}`,
      'ORBIT_BOOT_HAS_WINDOW=0',
      'ORBIT_IS_PACKAGED=1',
      'ELECTRON_RUN_AS_NODE=1',
      `PHASE9B_RELAY_KEY=${relayKey}`,
      `PHASE9B_RELAY_URL=${relayUrl}`,
      'PATH=/usr/local/bin:/usr/bin:/bin',
      '/opt/orbit-node/current/runtime/electron/electron',
      '/var/tmp/phase9b-fixture-prepare.mjs',
    ]);
    assert.equal(JSON.parse(prepare.stdout).prepared, true);
    wsl(fixture.distribution, ['/bin/systemctl', 'restart', 'orbit-node.service']);

    const initial = await controller.waitForGeneration(0);
    assert.equal(initial.nodeId, nodeId);
    await controller.sendSnapshot();
    const stable = {
      nodeId: controller.authorityNodeId,
      projectId: controller.fixture.projectId,
      registrationId: controller.fixture.registrationId,
    };
    let state = serviceState(fixture.distribution);
    const cycleResults = [];

    for (let cycle = 1; cycle <= fixture.cycles; cycle += 1) {
      const previousGeneration = controller.generation;
      const previousPid = state.mainPid;
      const started = process.hrtime.bigint();
      wsl(fixture.distribution, ['/bin/systemctl', 'restart', 'orbit-node.service']);
      const identified = await controller.waitForGeneration(previousGeneration);
      const elapsedMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
      assert.ok(elapsedMs < RECONNECT_TIMEOUT_MS);
      assert.ok(identified.generation > previousGeneration);
      assert.equal(identified.nodeId, stable.nodeId);
      await controller.sendSnapshot();
      assert.equal(controller.fixture.projectId, stable.projectId);
      assert.equal(controller.fixture.registrationId, stable.registrationId);

      const restartedState = serviceState(fixture.distribution, previousPid);
      const watcherReady = await waitForWatcherReady(fixture.distribution, restartedState.mainPid);

      const subscription = await controller.invoke('watch.subscribe', { relativePath: '' });
      assert.equal(subscription.status, 'completed');
      const read = await controller.invoke('file.read', {
        relativePath: 'context/fixture.md',
        maxBytes: 256,
      });
      assert.equal(read.status, 'completed');
      const write = await controller.invoke('file.write', {
        relativePath: 'context/fixture.md',
        content: `# Fixture\n\nRestart cycle ${cycle}.\n`,
        encoding: 'utf8',
        expectedDigest: read.data.digest,
        expectedGeneration: read.data.generation,
      });
      assert.equal(write.status, 'completed');
      const gitStatus = await controller.invoke('git.read', { action: 'status' });
      const gitLog = await controller.invoke('git.read', { action: 'log', limit: 2 });
      assert.equal(gitStatus.status, 'completed');
      assert.equal(gitLog.status, 'completed');

      let replay = null;
      for (let poll = 0; poll < 60; poll += 1) {
        replay = await controller.invoke('watch.replay', {
          resourceId: subscription.resource.id,
          cursor: subscription.outputCursor || 0,
          maxEvents: 100,
        });
        if (replay.status === 'completed' && replay.data.events.length > 0) break;
        assert.notEqual(replay.code, 'watch_interrupted');
        await delay(100);
      }
      assert.equal(replay.status, 'completed');
      assert.ok(replay.data.events.length > 0, 'watcher pulse was not delivered');
      assert.equal(replay.data.resnapshotRequired, false);
      assert.ok(replay.outputCursor > (subscription.outputCursor || 0));
      assert.equal(replay.resource.generation, subscription.resource.generation);

      await delay(100);
      const diagnostics = controller.diagnostics;
      assert.deepEqual(diagnostics, {
        liveConnections: 1,
        pendingOperations: 0,
        pendingSnapshots: 0,
        identifyWaiters: 0,
        staleMessages: 0,
        duplicateConnections: 0,
      });
      state = serviceState(fixture.distribution);
      assert.equal(state.mainPid, restartedState.mainPid, 'service process changed during a certified cycle');
      cycleResults.push({
        cycle,
        reconnectWithin60Seconds: true,
        reconnectElapsedMs: elapsedMs,
        controllerGeneration: identified.generation,
        serviceReportedGeneration: identified.reportedGeneration,
        nodeIdentityStable: true,
        projectIdentityStable: true,
        registrationIdentityStable: true,
        fileOperationCompleted: true,
        gitOperationsCompleted: 2,
        watcherEvents: replay.data.events.length,
        watcherCursorAdvanced: true,
        watcherGenerationValid: true,
        watcherReadyObserved: watcherReady.observed,
        watcherReadyPolls: watcherReady.polls,
        authoritativeProjections: 1,
        liveConnections: diagnostics.liveConnections,
        staleMessages: diagnostics.staleMessages,
        duplicateConnections: diagnostics.duplicateConnections,
        serviceProcessCount: state.processCount,
        serviceListenerCount: state.listenerCount,
        serviceListenerScope: state.listenerScope,
        automaticServiceRestarts: state.automaticRestarts,
        previousServiceProcessExited: true,
      });
    }

    return {
      distribution: fixture.distribution,
      ubuntuRelease: fixture.release,
      requiredCycles: fixture.cycles,
      passedCycles: cycleResults.length,
      consecutive: true,
      projectStorage: 'native_linux',
      artifactStagingOnlyCrossedWindowsMount: true,
      projectHotPathCrossedWindowsMount: false,
      authenticatedStructuredController: true,
      initialIdentityEstablished: true,
      cycles: cycleResults,
    };
  } finally {
    await controller.close();
  }
}

function cleanupFixture(fixture, installRoot) {
  if (listDistributions().has(fixture.distribution)) {
    const admin = wsl(fixture.distribution, [
      '/bin/bash', '/usr/lib/orbit-node/orbit-node-admin.sh', 'uninstall',
    ], { allowFailure: true });
    wsl(fixture.distribution, [
      '/bin/rm', '-rf',
      '/var/lib/orbit-node',
      '/var/tmp/orbit-phase9b-5867-artifact',
      '/var/tmp/orbit-phase9b-5867-artifact.tar.gz',
      '/var/tmp/phase9b-fixture-prepare.mjs',
    ], { allowFailure: true });
    wsl(fixture.distribution, ['/usr/sbin/userdel', 'orbit-node'], { allowFailure: true });
    const processCheck = wsl(fixture.distribution, [
      '/usr/bin/pgrep', '-u', 'orbit-node',
    ], { allowFailure: true });
    assert.notEqual(processCheck.status, 0, 'Orbit process survived fixture cleanup');
    const listenerCheck = wsl(fixture.distribution, [
      '/usr/bin/ss', '-ltnH', 'sport', '=', ':4853',
    ], { allowFailure: true });
    assert.equal(listenerCheck.stdout.trim(), '', 'Orbit listener survived fixture cleanup');
    assert.ok(admin.status === 0 || admin.status === 127);
    terminateDistribution(fixture.distribution);
    unregisterDistribution(fixture.distribution);
  }
  if (installRoot) {
    const checked = assertInsideStaging(installRoot);
    rmSync(checked, { recursive: true, force: true });
  }
  assert.equal(listDistributions().has(fixture.distribution), false);
}

function sanitizeFailure(error) {
  const allowedCodes = new Set([
    'post_restart_reconnect_timeout',
    'snapshot_timeout',
    'operation_timeout',
    'relay_connection_closed',
    'process_failed',
  ]);
  return {
    code: allowedCodes.has(error?.code) ? error.code : 'certification_assertion_failed',
    message: String(error?.message || 'Phase 9B certification failed')
      .replaceAll(/(?:[A-Za-z]:\\|\/)(?:[^\s"']+)/g, '[redacted-path]')
      .slice(0, 512),
  };
}

const result = {
  schemaVersion: 1,
  prompt: PROMPT,
  baseCommit: BASE_COMMIT,
  implementationCommit: SOURCE_COMMIT,
  artifactSourceCommit: SOURCE_COMMIT,
  artifactVersion: VERSION,
  artifactSha256: ARTIFACT_SHA256,
  manifestSha256: MANIFEST_SHA256,
  runtime: { node: '20.18.3', electron: '33.4.11', abi: '130', architecture: 'x64' },
  sourceEvidence: {
    phase9HarnessCommit: 'f6bbacbfc701776eba7325e8d5de6aead1f6a414',
    phase9ReportCommit: '190e7f9d86c615edc8cee7104d37b8afd9c49204',
    phase9SoakRerun: false,
    authenticatedAgentTaskRerun: false,
  },
  fixtures: [],
  cleanup: [],
  protectedDistribution: null,
  failure: null,
  verdict: 'PARTIAL',
};

let baseline;
let artifactExtractRoot = null;
const installRoots = new Map();
const attemptedFixtures = new Set();
try {
  assert.equal(sha256File(artifactArchive), ARTIFACT_SHA256);
  for (const fixture of fixtures) assert.equal(sha256File(fixture.rootfs), fixture.rootfsSha256);
  baseline = captureProtectedState();

  artifactExtractRoot = assertInsideStaging(join(stagingRoot, 'controller-artifact'));
  rmSync(artifactExtractRoot, { recursive: true, force: true });
  mkdirSync(artifactExtractRoot, { recursive: true });
  run('tar.exe', ['-xzf', artifactArchive, '-C', artifactExtractRoot]);
  const artifactRoot = join(artifactExtractRoot, `orbit-node-${VERSION}`);
  const artifactApp = join(artifactRoot, 'app');
  assert.equal(sha256File(join(artifactRoot, 'manifest.json')), MANIFEST_SHA256);

  for (const fixture of fixtures) {
    const installRoot = importDistribution(fixture);
    attemptedFixtures.add(fixture.distribution);
    installRoots.set(fixture.distribution, installRoot);
    prepareDistribution(fixture);
    result.fixtures.push(await runCycles(fixture, artifactApp));
    cleanupFixture(fixture, installRoot);
    installRoots.delete(fixture.distribution);
    result.cleanup.push({
      distribution: fixture.distribution,
      unregistered: true,
      installRootRemoved: true,
      servicesRemoved: true,
      projectRemoved: true,
      credentialsRemoved: true,
      processesRemoved: true,
      listenersRemoved: true,
    });
  }
  result.verdict = 'PASS';
} catch (error) {
  result.failure = sanitizeFailure(error);
} finally {
  for (const fixture of fixtures) {
    if (!attemptedFixtures.has(fixture.distribution)) continue;
    try {
      cleanupFixture(fixture, installRoots.get(fixture.distribution));
      if (!result.cleanup.some((entry) => entry.distribution === fixture.distribution)) {
        result.cleanup.push({
          distribution: fixture.distribution,
          unregistered: true,
          installRootRemoved: true,
          servicesRemoved: true,
          projectRemoved: true,
          credentialsRemoved: true,
          processesRemoved: true,
          listenersRemoved: true,
        });
      }
    } catch (cleanupError) {
      result.failure ||= sanitizeFailure(cleanupError);
      result.verdict = 'PARTIAL';
    }
  }
  if (artifactExtractRoot) rmSync(artifactExtractRoot, { recursive: true, force: true });
  if (baseline) {
    try {
      const current = captureProtectedState();
      compareProtectedState(baseline, current, 'phase9b-final');
      result.protectedDistribution = {
        name: baseline.name,
        registryIdentity: baseline.registryIdentity,
        bootId: baseline.bootId,
        machineIdSha256: baseline.machineIdSha256,
        osReleaseSha256: baseline.osReleaseSha256,
        wslConfSha256: baseline.wslConfSha256,
        packageInventorySha256: baseline.packageInventorySha256,
        running: true,
        default: true,
        unchanged: true,
      };
    } catch (protectedError) {
      result.failure = sanitizeFailure(protectedError);
      result.verdict = 'PARTIAL';
    }
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  for (const forbidden of [
    '/var/lib/', '/opt/', '/mnt/', '\\\\wsl$', '\\\\wsl.localhost',
    'reconnect-pulse', 'cycle=', 'sivants-api-key', 'Bearer ', 'rawLog',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `evidence contains forbidden value: ${forbidden}`);
  }
  writeFileSync(outputPath, serialized);
}

process.stdout.write(`${JSON.stringify({
  verdict: result.verdict,
  ubuntu2404Cycles: result.fixtures.find((entry) => entry.ubuntuRelease === '24.04')?.passedCycles || 0,
  ubuntu2204Cycles: result.fixtures.find((entry) => entry.ubuntuRelease === '22.04')?.passedCycles || 0,
  cleanupComplete: result.cleanup.length === fixtures.length,
  protectedUnchanged: result.protectedDistribution?.unchanged === true,
  failure: result.failure,
})}\n`);

if (result.verdict !== 'PASS') process.exitCode = 1;
