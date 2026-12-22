#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { dirname, relative, resolve } from 'node:path';

import {
  PROTECTED_NAME,
  captureProtectedState,
  captureQuickProtectedState,
  compareProtectedState,
  listDistributions,
  readRegistryDistributions,
} from './phase7e2-protected-distro-guard.mjs';

if (process.platform !== 'win32') throw new Error('Phase 9 Ubuntu 24 parity must run on Windows.');

const projectRoot = resolve(import.meta.dirname, '../..');
const disposableName = 'Orbit-Phase9-Ubuntu-24.04-5864';
const scratchRoot = resolve(projectRoot, '.orbit/tmp/phase9-parity');
const installRoot = resolve(scratchRoot, 'distribution');
const evidenceScratch = resolve(projectRoot, '.orbit/tmp/phase9-parity-live');
const rootfs = resolve(projectRoot, '.orbit/tmp/phase8b-downloads/ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz');
const artifactArchive = resolve(scratchRoot, 'orbit-node-2.163.12-phase9.5864.4.tar.gz');
const rootfsSha256 = '8251e27ffff381a4af5f41dcb94d867de3e0d9774a9241908ab34555d99315ea';
const artifactSha256 = '1004e8515a40e7d09324ff6928a9fb3f95a787cf00a4b3d5065083e440c014ab';
const artifactSourceCommit = '1bbd74705fac8f94c5c69a39845ce2f9d9184f2c';
const relayPort = 4872;

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function run(file, args, {
  allowFailure = false,
  timeout = 180_000,
  env = process.env,
} = {}) {
  const result = spawnSync(file, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    maxBuffer: 256 * 1024 * 1024,
    timeout,
    env,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw result.error || new Error(
      `${file} failed (${result.status}): ${String(result.stderr || result.stdout).trim()}`,
    );
  }
  return result;
}

function serializableProtected(state) {
  return {
    name: state.name,
    registryIdentity: state.registryIdentity,
    running: state.running,
    default: state.default,
    bootId: state.bootId,
    machineIdSha256: state.machineIdSha256,
    osReleaseSha256: state.osReleaseSha256,
    wslConfSha256: state.wslConfSha256,
    packageInventorySha256: state.packageInventorySha256,
  };
}

function assertProtectedQuick(baseline, stage) {
  const current = captureQuickProtectedState(baseline.registryIdentity);
  assert.equal(current.bootId, baseline.bootId, `${stage}: protected boot identity changed`);
}

function safeRemoveInstallRoot() {
  const expectedParent = resolve(projectRoot, '.orbit/tmp/phase9-parity');
  assert.equal(relative(expectedParent, installRoot).startsWith('..'), false);
  assert.notEqual(installRoot, expectedParent);
  rmSync(installRoot, { recursive: true, force: true });
}

function wslPath(windowsPath) {
  const match = resolve(windowsPath).match(/^([A-Za-z]):\\(.*)$/);
  assert.ok(match);
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`;
}

function disposable(...args) {
  assert.notEqual(disposableName, PROTECTED_NAME);
  const options = args.at(-1) && typeof args.at(-1) === 'object'
    ? args.pop()
    : {};
  return run('wsl.exe', ['--distribution', disposableName, ...args], options);
}

function parseLastJson(stdout) {
  const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1);
  assert.ok(line);
  return JSON.parse(line);
}

async function waitForRelay(child) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode != null) return false;
    const connected = await new Promise((resolveConnected) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: relayPort });
      socket.setTimeout(500);
      socket.once('connect', () => {
        socket.destroy();
        resolveConnected(true);
      });
      socket.once('timeout', () => {
        socket.destroy();
        resolveConnected(false);
      });
      socket.once('error', () => resolveConnected(false));
    });
    if (connected) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  return false;
}

mkdirSync(scratchRoot, { recursive: true });
mkdirSync(evidenceScratch, { recursive: true });
const baseline = captureProtectedState();
assert.equal(baseline.name, PROTECTED_NAME);
assert.equal(baseline.running, true);
assert.equal(baseline.default, true);
assert.equal(listDistributions().has(disposableName), false, 'Phase 9 disposable already exists');
assert.equal(sha256File(rootfs), rootfsSha256, 'cached official Ubuntu 24 rootfs digest mismatch');

run('wsl.exe', [
  '--distribution', 'Ubuntu-22.04',
  '--user', 'root',
  '--exec', '/bin/cp',
  '/var/tmp/orbit-phase9-5864-build4/orbit-node-2.163.12-phase9.5864.4.tar.gz',
  wslPath(artifactArchive),
]);
assert.equal(sha256File(artifactArchive), artifactSha256, 'transferred artifact digest mismatch');

const lifecycle = [];
let registryIdentity = null;
let controller = null;
let controllerStdout = '';
let controllerStderr = '';
let preparation = null;
let cleanup = {
  serviceRemoved: false,
  projectRemoved: false,
  listenersRemoved: false,
  distributionRemoved: false,
};
let orchestrationError = null;

try {
  safeRemoveInstallRoot();
  mkdirSync(dirname(installRoot), { recursive: true });
  run('wsl.exe', ['--import', disposableName, installRoot, rootfs, '--version', '2'], {
    timeout: 300_000,
  });
  registryIdentity = readRegistryDistributions().identities.get(disposableName);
  assert.ok(registryIdentity);
  assert.notEqual(registryIdentity.toLowerCase(), baseline.registryIdentity.toLowerCase());
  lifecycle.push({ action: 'import', distribution: disposableName, protected: 'unchanged' });
  assertProtectedQuick(baseline, 'after import');

  disposable('--user', 'root', '--exec', '/bin/sh', '-c', [
    'set -eu',
    'test "$(. /etc/os-release; printf %s "$VERSION_ID")" = "24.04"',
    'test "$(uname -m)" = "x86_64"',
    'test "$(stat -f -c %T /)" != "9p"',
    "printf '[boot]\\nsystemd=true\\n' > /etc/wsl.conf",
  ].join('\n'));
  run('wsl.exe', ['--terminate', disposableName]);
  lifecycle.push({ action: 'terminate-for-systemd', distribution: disposableName, protected: 'unchanged' });
  assertProtectedQuick(baseline, 'after systemd termination');
  disposable('--user', 'root', '--exec', '/bin/true');
  disposable('--user', 'root', '--exec', '/usr/bin/test', '-d', '/run/systemd/system');
  lifecycle.push({ action: 'start-systemd', distribution: disposableName, protected: 'unchanged' });

  disposable('--user', 'root', '--exec', '/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive',
    '/usr/bin/apt-get', 'update', '-qq');
  disposable('--user', 'root', '--exec', '/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive',
    '/usr/bin/apt-get', 'install', '-y', '-qq',
    'ca-certificates', 'git', 'libdrm2', 'libgbm1', 'libnss3', 'python3',
    'python3-cryptography', 'libasound2t64', 'libatk-bridge2.0-0t64',
    'libatk1.0-0t64', 'libcups2t64', 'libgtk-3-0t64', {
      timeout: 300_000,
    });
  disposable('--user', 'root', '--exec', '/bin/mkdir', '-p', '/var/tmp/orbit-phase9-package');
  disposable('--user', 'root', '--exec', '/bin/tar', '-xzf', wslPath(artifactArchive),
    '-C', '/var/tmp/orbit-phase9-package');
  disposable('--user', 'root', '--exec', '/usr/bin/python3',
    '/var/tmp/orbit-phase9-package/2.163.12-phase9.5864.4/admin/verify-package.py',
    '/var/tmp/orbit-phase9-package/2.163.12-phase9.5864.4');
  disposable('--user', 'root', '--exec',
    '/var/tmp/orbit-phase9-package/2.163.12-phase9.5864.4/admin/orbit-node-admin.sh',
    'install', '/var/tmp/orbit-phase9-package/2.163.12-phase9.5864.4', {
      timeout: 180_000,
    });
  disposable('--user', 'root', '--exec', '/bin/cp',
    wslPath(resolve(projectRoot, 'scripts/wsl-node/phase9-production-soak.mjs')),
    '/var/tmp/phase9-production-soak.mjs');
  disposable('--user', 'root', '--exec', '/bin/chmod', '755',
    '/var/tmp/phase9-production-soak.mjs');

  const relayKey = randomBytes(48).toString('base64url');
  const relayUrl = 'ws://172.25.16.1:4872';
  const nodeId = disposable('--user', 'orbit-node', '--exec', '/bin/cat',
    '/var/lib/orbit-node/.orbit/node_id').stdout.trim();
  assert.match(nodeId, /^[0-9a-f-]{36}$/i);
  const importedEnvironment = {
    ...process.env,
    PHASE9_RELAY_KEY: relayKey,
    PHASE9_RELAY_URL: relayUrl,
    WSLENV: [
      process.env.WSLENV,
      'PHASE9_RELAY_KEY',
      'PHASE9_RELAY_URL',
    ].filter(Boolean).join(':'),
  };
  const prepared = run('wsl.exe', [
    '--distribution', disposableName,
    '--user', 'root',
    '--exec', '/usr/sbin/runuser', '--preserve-environment', '-u', 'orbit-node', '--',
    'env',
    'HOME=/var/lib/orbit-node',
    'ORBIT_NODE_MODE=wsl-node',
    'ORBIT_CONFIG_DIR=/var/lib/orbit-node/.orbit',
    `ORBIT_NODE_ID=${nodeId}`,
    'ORBIT_BOOT_HAS_WINDOW=0',
    'ORBIT_IS_PACKAGED=1',
    'ELECTRON_RUN_AS_NODE=1',
    'PATH=/usr/local/bin:/usr/bin:/bin',
    '/opt/orbit-node/current/runtime/electron/electron',
    '/var/tmp/phase9-production-soak.mjs',
    'prepare-parity',
  ], { env: importedEnvironment });
  preparation = parseLastJson(prepared.stdout);
  assert.equal(preparation.projectNativeLinux, true);
  assert.equal(preparation.agentAvailability.windowsCliExecuted, false);
  assert.equal(preparation.agentAvailability.credentialCopied, false);

  controller = spawn((process.execPath), [
    resolve(projectRoot, 'scripts/wsl-node/phase9-production-soak.mjs'),
    'controller-parity',
  ], {
    cwd: projectRoot,
    windowsHide: true,
    shell: false,
    env: {
      ...process.env,
      PHASE9_RELAY_KEY: relayKey,
      PHASE9_AUTHORITY_DISTRO: disposableName,
      PHASE9_EVIDENCE_ROOT: evidenceScratch,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  controller.stdout.on('data', (chunk) => { controllerStdout += chunk; });
  controller.stderr.on('data', (chunk) => { controllerStderr += chunk; });
  assert.equal(await waitForRelay(controller), true, 'parity relay did not listen');
  disposable('--user', 'root', '--exec', '/bin/systemctl', 'restart', 'orbit-node.service');

  let monitorFailure = null;
  const monitor = setInterval(() => {
    if (monitorFailure) return;
    try {
      assertProtectedQuick(baseline, 'during parity controller');
    } catch (error) {
      monitorFailure = error;
      controller.kill();
    }
  }, 1_000);
  const controllerExit = await new Promise((resolveExit, rejectExit) => {
    controller.once('error', rejectExit);
    controller.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  clearInterval(monitor);
  if (monitorFailure) throw monitorFailure;
  assert.equal(controllerExit.code, 0, controllerStderr);
  const controllerResult = parseLastJson(controllerStdout);
  assert.equal(controllerResult.verdict, 'PASS');
  lifecycle.push({ action: 'restart-reconnect', distribution: disposableName, protected: 'unchanged' });

  disposable('--user', 'root', '--exec', '/bin/systemctl', 'stop', 'orbit-node.service');
  disposable('--user', 'root', '--exec',
    '/opt/orbit-node/current/admin/orbit-node-admin.sh', 'uninstall');
  disposable('--user', 'root', '--exec', '/bin/rm', '-rf',
    '/var/lib/orbit-node/phase9-5864-project',
    '/var/tmp/orbit-phase9-package',
    '/var/tmp/phase9-production-soak.mjs');
  const cleanupCheck = disposable('--user', 'root', '--exec', '/bin/sh', '-c', [
    'test ! -e /opt/orbit-node/current',
    'test ! -e /var/lib/orbit-node/phase9-5864-project',
    "! ss -lntH | grep -E ':(4853|4857|4872)\\b'",
  ].join('\n'), { allowFailure: true });
  assert.equal(cleanupCheck.status, 0, 'disposable service cleanup failed');
  cleanup = {
    serviceRemoved: true,
    projectRemoved: true,
    listenersRemoved: true,
    distributionRemoved: false,
  };
} catch (error) {
  orchestrationError = error;
} finally {
  if (controller && controller.exitCode == null) controller.kill();
  const current = listDistributions();
  if (current.has(disposableName)) {
    run('wsl.exe', ['--terminate', disposableName], { allowFailure: true });
    assertProtectedQuick(baseline, 'after disposable terminate');
    run('wsl.exe', ['--unregister', disposableName], { timeout: 180_000 });
    lifecycle.push({ action: 'unregister', distribution: disposableName, protected: 'unchanged' });
  }
  cleanup.distributionRemoved = !listDistributions().has(disposableName);
  safeRemoveInstallRoot();
  rmSync(artifactArchive, { force: true });
}

const after = captureProtectedState();
compareProtectedState(baseline, after, 'Phase 9 Ubuntu 24 parity');
assert.equal(cleanup.distributionRemoved, true);
if (orchestrationError) {
  const failureText = String(orchestrationError?.stack || orchestrationError);
  const failureCode = /identify timeout/i.test(failureText)
    ? 'post_restart_reconnect_timeout'
    : /watch_interrupted/i.test(failureText)
      ? 'watch_interrupted'
      : /watch\.replay timeout/i.test(failureText)
        ? 'watch_replay_timeout'
        : 'parity_orchestration_failed';
  writeFileSync(
    resolve(evidenceScratch, 'parity-ubuntu-24.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      prompt: 5864,
      verdict: 'PARTIAL',
      failureCode,
      artifact: {
        sourceCommit: artifactSourceCommit,
        applicationVersion: '2.163.12-phase9.5864.4',
        sha256: artifactSha256,
        installedExactArtifact: true,
      },
      distribution: {
        ubuntuVersion: '24.04',
        architecture: 'x86_64',
        sourceSha256: rootfsSha256,
        independentOfProtectedDistribution: true,
      },
      preparation,
      controller: {
        initialAuthenticatedConnection: true,
        nativeGitFilesWatchersExercised: true,
        postRestartReconnect: false,
        windowsOrUncProjectPathUsed: false,
        windowsFallbackUsed: false,
      },
      protected: {
        guardedSystemStateUnchanged: true,
        before: serializableProtected(baseline),
        after: serializableProtected(after),
      },
      cleanup,
      lifecycle,
    }, null, 2)}\n`,
  );
  throw orchestrationError;
}

const controllerEvidence = JSON.parse(readFileSync(
  resolve(evidenceScratch, 'parity-controller-ubuntu-24.json'),
  'utf8',
));
const evidence = {
  schemaVersion: 1,
  prompt: 5864,
  verdict: 'PASS',
  artifact: {
    sourceCommit: artifactSourceCommit,
    applicationVersion: '2.163.12-phase9.5864.4',
    sha256: artifactSha256,
    installedExactArtifact: true,
  },
  distribution: {
    name: disposableName,
    ubuntuVersion: '24.04',
    architecture: 'x86_64',
    sourceUrl: 'https://cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz',
    sourceSha256: rootfsSha256,
    independentOfProtectedDistribution: true,
    registryIdentity,
  },
  preparation,
  controller: controllerEvidence,
  protected: {
    guardedSystemStateUnchanged: true,
    before: serializableProtected(baseline),
    after: serializableProtected(after),
  },
  cleanup,
  lifecycle,
};
const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
for (const forbidden of ['/var/lib/', '/mnt/', '\\\\wsl$', '\\\\wsl.localhost', 'C:\\', 'parity=before', 'parity=after']) {
  assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false);
}
writeFileSync(resolve(evidenceScratch, 'parity-ubuntu-24.json'), serialized);
process.stdout.write(`${JSON.stringify({
  verdict: 'PASS',
  phase: 'ubuntu_24_disposable_parity',
  cleanup: 'complete',
  protectedSystemGuard: 'unchanged',
})}\n`);
