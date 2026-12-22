#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import {
  PROTECTED_NAME,
  assertLifecycleCommand,
  captureProtectedState,
  captureQuickProtectedState,
  compareProtectedState,
  listDistributions,
  readRegistryDistributions,
  sha256,
} from './phase7e2-protected-distro-guard.mjs';

if (process.platform !== 'win32') throw new Error('Phase 8B orchestrator must run on Windows.');

const projectRoot = resolve(import.meta.dirname, '../..');
const evidenceRoot = resolve(projectRoot, 'context/audits/evidence/wsl-phase8b');
const scratchRoot = resolve(projectRoot, '.orbit/tmp/phase8b');
const downloadRoot = resolve(projectRoot, '.orbit/tmp/phase8b-downloads');
const harnessArchive = resolve(scratchRoot, 'phase8b-harness.tar');
const nodeArchive = resolve(downloadRoot, 'node-v20.18.3-linux-x64.tar.xz');
const seatCredentials = resolve(process.env.USERPROFILE, '.config/memtrace/credentials.json');
const disposables = [
  {
    name: 'Orbit-Phase8B-Jammy-5862',
    ubuntuVersion: '22.04',
    archive: resolve(downloadRoot, 'ubuntu-jammy-wsl-amd64-wsl.rootfs.tar.gz'),
    archiveSha256: 'de9f6149da07b90350a3ccd94b4858b82fef71f0ec2982acb93de583c4c87585',
    sourceUrl: 'https://cloud-images.ubuntu.com/wsl/releases/22.04/current/ubuntu-jammy-wsl-amd64-wsl.rootfs.tar.gz',
  },
  {
    name: 'Orbit-Phase8B-Noble-5862',
    ubuntuVersion: '24.04',
    archive: resolve(downloadRoot, 'ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz'),
    archiveSha256: '8251e27ffff381a4af5f41dcb94d867de3e0d9774a9241908ab34555d99315ea',
    sourceUrl: 'https://cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz',
  },
];
const allowedNames = disposables.map((item) => item.name);
const nodeArchiveSha256 = '595bcc9a28e6d1ee5fc7277b5c3cb029275b98ec0524e162a0c566c992a7ee5c';

mkdirSync(evidenceRoot, { recursive: true });
mkdirSync(scratchRoot, { recursive: true });

function run(file, args, options = {}) {
  const result = spawnSync(file, args, {
    cwd: options.cwd ?? projectRoot,
    encoding: Object.hasOwn(options, 'encoding') ? options.encoding : 'utf8',
    windowsHide: true,
    shell: false,
    maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeout ?? 120_000,
  });
  if (!options.allowFailure && (result.error || result.status !== 0)) {
    throw result.error ?? new Error(
      `${file} ${args.join(' ')} failed (${result.status}): ${String(result.stderr ?? '').trim()}`,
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
    orbitAuthorityState: state.orbitAuthorityState,
  };
}

const baseline = captureProtectedState();
writeFileSync(resolve(evidenceRoot, 'protected-package-inventory-before.tsv'), baseline.packageInventory);
writeFileSync(resolve(evidenceRoot, 'protected-os-release-before'), baseline.osReleaseBytes);
if (baseline.wslConfBytes) {
  writeFileSync(resolve(evidenceRoot, 'protected-wsl.conf-before'), baseline.wslConfBytes);
}

function guard(stage, full = true) {
  if (full) {
    const current = captureProtectedState();
    compareProtectedState(baseline, current, stage);
    return current;
  }
  const current = captureQuickProtectedState(baseline.registryIdentity);
  assert.equal(current.bootId, baseline.bootId, `${stage}: protected boot identity changed`);
  return current;
}

function verifyDisposableIdentity(name, expected = null) {
  assertLifecycleCommand('start', name, allowedNames);
  const registry = readRegistryDistributions();
  const identity = registry.identities.get(name);
  assert.ok(identity, `${name} registry identity missing`);
  assert.notEqual(identity.toLowerCase(), baseline.registryIdentity.toLowerCase(),
    `${name} aliases protected registry identity`);
  if (expected) assert.equal(identity.toLowerCase(), expected.toLowerCase());
  return identity;
}

function safeInstallDirectory(item) {
  const root = resolve(scratchRoot, 'distros');
  const target = resolve(root, item.name);
  assert.equal(relative(root, target).startsWith('..'), false, 'unsafe disposable install path');
  assert.notEqual(target, root, 'disposable install target cannot be root');
  return target;
}

function wslPath(windowsPath) {
  const resolved = resolve(windowsPath);
  const match = resolved.match(/^([A-Za-z]):\\(.*)$/);
  assert.ok(match, `cannot convert path to WSL: ${resolved}`);
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`;
}

function lifecycle(action, item, fn, records) {
  assertLifecycleCommand(action, item.name, allowedNames);
  guard(`before ${action} ${item.name}`);
  if (action !== 'import') verifyDisposableIdentity(item.name, item.registryIdentity);
  const result = fn();
  if (action === 'import') item.registryIdentity = verifyDisposableIdentity(item.name);
  else if (action === 'unregister') {
    assert.equal(readRegistryDistributions().identities.has(item.name), false);
  } else {
    verifyDisposableIdentity(item.name, item.registryIdentity);
  }
  guard(`after ${action} ${item.name}`);
  records.push({ action, name: item.name, registryIdentity: item.registryIdentity, protected: 'PASS' });
  return result;
}

async function runChild(item) {
  const child = spawn('wsl.exe', [
    '--distribution', item.name,
    '--user', 'orbit-memtrace',
    '--exec', '/opt/orbit-phase8b/node/bin/node',
    '/opt/orbit-phase8b/harness/phase8b-linux-matrix.mjs',
    item.ubuntuVersion,
    '/var/tmp/orbit-phase8b/evidence',
  ], {
    cwd: projectRoot,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    process.stderr.write(chunk);
  });
  let monitorFailure = null;
  let checking = false;
  const monitor = setInterval(() => {
    if (checking || monitorFailure) return;
    checking = true;
    try {
      const quick = captureQuickProtectedState(baseline.registryIdentity);
      assert.equal(quick.bootId, baseline.bootId, 'protected boot identity changed during matrix');
    } catch (error) {
      monitorFailure = error;
      child.kill();
    } finally {
      checking = false;
    }
  }, 750);
  const exit = await new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  clearInterval(monitor);
  if (monitorFailure) throw monitorFailure;
  writeFileSync(resolve(evidenceRoot, `${item.ubuntuVersion}-child-stdout.log`), stdout);
  writeFileSync(resolve(evidenceRoot, `${item.ubuntuVersion}-child-stderr.log`), stderr);
  if (exit.code !== 0) {
    throw new Error(`${item.name} Linux matrix failed (${exit.code}/${exit.signal}): ${stderr}`);
  }
  const lines = stdout.trim().split(/\r?\n/);
  return JSON.parse(lines.at(-1));
}

const initial = listDistributions();
assert.equal(initial.get(PROTECTED_NAME)?.state, 'running');
assert.equal(initial.get(PROTECTED_NAME)?.default, true);
assert.equal(initial.get('Ubuntu-22.04')?.state, 'stopped');
for (const item of disposables) {
  assert.equal(initial.has(item.name), false, `${item.name} already registered`);
  assert.equal(sha256(readFileSync(item.archive)), item.archiveSha256, `${item.name} archive hash mismatch`);
}
assert.equal(sha256(readFileSync(nodeArchive)), nodeArchiveSha256, 'Node archive hash mismatch');
assert.ok(readFileSync(seatCredentials).length > 0, 'existing Memtrace seat credentials are unavailable');

run('tar.exe', [
  '-cf', harnessArchive,
  'scripts/wsl-node/phase8b-linux-matrix.mjs',
], { cwd: projectRoot });

const records = [];
const distributions = {};
let orchestrationError = null;

for (const item of disposables) {
  const installDirectory = safeInstallDirectory(item);
  item.installDirectory = installDirectory;
  rmSync(installDirectory, { recursive: true, force: true });
  mkdirSync(dirname(installDirectory), { recursive: true });
  try {
    lifecycle('import', item, () => run('wsl.exe', [
      '--import', item.name, installDirectory, item.archive, '--version', '2',
    ], { timeout: 300_000 }), records);

    lifecycle('start', item, () => run('wsl.exe', [
      '--distribution', item.name,
      '--user', 'root',
      '--exec', '/bin/sh', '-c',
      `set -eu
test "$(. /etc/os-release; printf '%s' "$VERSION_ID")" = '${item.ubuntuVersion}'
test "$(uname -m)" = 'x86_64'
id orbit-memtrace >/dev/null 2>&1 || useradd --create-home --shell /bin/bash orbit-memtrace
mkdir -p /opt/orbit-phase8b/node /opt/orbit-phase8b/harness /var/tmp/orbit-phase8b/evidence
mkdir -p /home/orbit-memtrace/.config/memtrace
install -m 0600 '${wslPath(seatCredentials)}' /home/orbit-memtrace/.config/memtrace/credentials.json
tar -xJf '${wslPath(nodeArchive)}' -C /opt/orbit-phase8b/node --strip-components=1
tar -xf '${wslPath(harnessArchive)}' -C /opt/orbit-phase8b/harness --strip-components=2
chown -R orbit-memtrace:orbit-memtrace /home/orbit-memtrace /var/tmp/orbit-phase8b
chmod 0755 /opt/orbit-phase8b/node/bin/node /opt/orbit-phase8b/node/bin/npm`,
    ], { timeout: 180_000 }), records);

    const result = await runChild(item);
    assert.ok(['PASS', 'PARTIAL'].includes(result.verdict),
      `${item.name} returned invalid verdict ${result.verdict}`);
    distributions[item.ubuntuVersion] = result;

    run('wsl.exe', [
      '--distribution', item.name,
      '--user', 'root',
      '--exec', '/bin/sh', '-c',
      `set -eu
tar -cf /var/tmp/orbit-phase8b-evidence.tar -C /var/tmp/orbit-phase8b/evidence .
pkill -u orbit-memtrace -f 'memtrace|memcore|memcortex' 2>/dev/null || true
rm -rf /home/orbit-memtrace /opt/orbit-phase8b /var/tmp/orbit-phase8b
userdel orbit-memtrace 2>/dev/null || true
test ! -e /home/orbit-memtrace
test ! -e /opt/orbit-phase8b
test ! -e /var/tmp/orbit-phase8b`,
    ], { timeout: 60_000 });
    const archiveResult = run('wsl.exe', [
      '--distribution', item.name,
      '--user', 'root',
      '--exec', '/bin/cat', '/var/tmp/orbit-phase8b-evidence.tar',
    ], { encoding: null, timeout: 60_000 });
    const distroEvidence = resolve(evidenceRoot, `ubuntu-${item.ubuntuVersion}`);
    mkdirSync(distroEvidence, { recursive: true });
    const localTar = resolve(scratchRoot, `ubuntu-${item.ubuntuVersion}-evidence.tar`);
    writeFileSync(localTar, archiveResult.stdout);
    run('tar.exe', ['-xf', localTar, '-C', distroEvidence]);
    rmSync(localTar, { force: true });
    const cleanupCheck = run('wsl.exe', [
      '--distribution', item.name,
      '--user', 'root',
      '--exec', '/bin/sh', '-c',
      "test ! -d /home/orbit-memtrace && test ! -d /opt/orbit-phase8b && test ! -d /var/tmp/orbit-phase8b && ! ss -ltnp 2>/dev/null | grep -E ':(3030|3130|3230|50051|51061|52061)\\b'",
    ], { allowFailure: true });
    assert.equal(cleanupCheck.status, 0, `${item.name} cleanup verification failed`);
    writeFileSync(resolve(distroEvidence, 'cleanup.json'), `${JSON.stringify({
      verdict: 'PASS',
      installationRemoved: true,
      serviceUserRemoved: true,
      listenersRemoved: true,
      credentialsStoresProjectsRemoved: true,
    }, null, 2)}\n`);
  } catch (error) {
    orchestrationError = error;
    writeFileSync(resolve(evidenceRoot, `${item.ubuntuVersion}-orchestration-error.txt`),
      String(error?.stack ?? error));
    break;
  } finally {
    const current = listDistributions();
    if (current.has(item.name)) {
      try {
        lifecycle('stop', item, () => run('wsl.exe', ['--terminate', item.name]), records);
      } catch (error) {
        orchestrationError ??= error;
      }
      try {
        lifecycle('unregister', item, () => run('wsl.exe', ['--unregister', item.name]), records);
      } catch (error) {
        orchestrationError ??= error;
      }
    }
    if (item.installDirectory) {
      const safe = safeInstallDirectory(item);
      assert.equal(resolve(item.installDirectory), safe);
      rmSync(safe, { recursive: true, force: true });
    }
  }
  if (orchestrationError) break;
}

for (const item of disposables) {
  const current = listDistributions();
  if (current.has(item.name)) {
    try {
      lifecycle('stop', item, () => run('wsl.exe', ['--terminate', item.name]), records);
      lifecycle('unregister', item, () => run('wsl.exe', ['--unregister', item.name]), records);
    } catch (error) {
      orchestrationError ??= error;
    }
  }
}

const after = captureProtectedState();
compareProtectedState(baseline, after, 'Phase 8B final');
writeFileSync(resolve(evidenceRoot, 'protected-package-inventory-after.tsv'), after.packageInventory);
writeFileSync(resolve(evidenceRoot, 'protected-os-release-after'), after.osReleaseBytes);
if (after.wslConfBytes) {
  writeFileSync(resolve(evidenceRoot, 'protected-wsl.conf-after'), after.wslConfBytes);
}

const sourceProvenance = {
  schemaVersion: 1,
  pinnedMemtraceVersion: '0.8.63',
  node: {
    version: '20.18.3',
    url: 'https://nodejs.org/dist/v20.18.3/node-v20.18.3-linux-x64.tar.xz',
    sha256: nodeArchiveSha256,
  },
  distributions: Object.fromEntries(disposables.map((item) => [item.ubuntuVersion, {
    name: item.name,
    sourceUrl: item.sourceUrl,
    sourceSha256: item.archiveSha256,
    independentOfProtectedDistribution: true,
  }])),
};
const protectedProof = {
  schemaVersion: 1,
  verdict: 'PASS',
  continuousRunning: true,
  unchanged: true,
  globalShutdownIssued: false,
  protectedLifecycleTargeted: false,
  before: serializableProtected(baseline),
  after: serializableProtected(after),
  byteComparisons: {
    osRelease: after.osReleaseBytes.equals(baseline.osReleaseBytes),
    wslConf: after.wslConfBytes?.equals(baseline.wslConfBytes) ?? baseline.wslConfBytes === null,
    packageInventory: after.packageInventory === baseline.packageInventory,
  },
  disposableLifecycle: records,
  ubuntu2204FinalState: listDistributions().get('Ubuntu-22.04')?.state ?? 'absent',
};
writeFileSync(resolve(evidenceRoot, 'disposable-source-provenance.json'),
  `${JSON.stringify(sourceProvenance, null, 2)}\n`);
writeFileSync(resolve(evidenceRoot, 'protected-distro-proof.json'),
  `${JSON.stringify(protectedProof, null, 2)}\n`);
writeFileSync(resolve(evidenceRoot, 'final-production-matrix.json'), `${JSON.stringify({
  schemaVersion: 1,
  verdict: orchestrationError || Object.values(distributions).some((item) => item.verdict !== 'PASS')
    ? 'PARTIAL'
    : 'PASS',
  distributions,
  protectedProof,
  error: orchestrationError ? String(orchestrationError?.stack ?? orchestrationError) : null,
}, null, 2)}\n`);

if (orchestrationError) throw orchestrationError;
assert.deepEqual(Object.keys(distributions).sort(), ['22.04', '24.04']);
process.stdout.write(`${JSON.stringify({
  verdict: Object.values(distributions).every((item) => item.verdict === 'PASS') ? 'PASS' : 'PARTIAL',
  distributions: Object.keys(distributions),
})}\n`);
