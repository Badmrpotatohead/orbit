#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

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

if (process.platform !== 'win32') throw new Error('The Phase 7E2b orchestrator must run on Windows.');
const [configPath] = process.argv.slice(2);
if (!configPath) throw new Error('usage: run-phase7e2b-protected-matrix.mjs <config.json>');
const config = JSON.parse(readFileSync(resolve(configPath), 'utf8'));
const evidenceRoot = resolve(config.evidenceRoot);
const names = [config.disposable22.name, config.disposable24.name];
assert.equal(new Set(names).size, 2, 'disposable names must be unique');
for (const name of names) assertLifecycleCommand('import', name, names);
assert.equal(config.implementationCommit, 'c5d979db81a6d8f9b5f0798aa1d9363e5222fae2');
mkdirSync(evidenceRoot, { recursive: true });

function run(file, args, { allowFailure = false, encoding = 'utf8' } = {}) {
  const result = spawnSync(file, args, {
    encoding,
    windowsHide: true,
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw result.error ?? new Error(
      `${file} ${args.join(' ')} failed (${result.status}): ${String(result.stderr ?? '').trim()}`,
    );
  }
  return result;
}

function serializableState(state) {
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

const lifecycle = [];
const baseline = captureProtectedState();
writeFileSync(resolve(evidenceRoot, 'protected-package-inventory-before.tsv'), baseline.packageInventory);
writeFileSync(resolve(evidenceRoot, 'protected-os-release-before'), baseline.osReleaseBytes);
if (baseline.wslConfBytes) writeFileSync(resolve(evidenceRoot, 'protected-wsl.conf-before'), baseline.wslConfBytes);

function guard(stage, full = true) {
  const current = full
    ? captureProtectedState()
    : { ...serializableState(baseline), ...captureQuickProtectedState(baseline.registryIdentity) };
  if (full) compareProtectedState(baseline, current, stage);
  else assert.equal(current.bootId, baseline.bootId, `${stage}: protected boot identity changed`);
  return current;
}

function validateResolvedIdentity(name, expectedIdentity = null) {
  assertLifecycleCommand('start', name, names);
  const registry = readRegistryDistributions();
  const identity = registry.identities.get(name);
  assert.ok(identity, `${name} has no exact registry identity`);
  assert.notEqual(identity.toLocaleLowerCase('en-US'), baseline.registryIdentity.toLocaleLowerCase('en-US'),
    `${name} aliases protected registry identity`);
  if (expectedIdentity) {
    assert.equal(identity.toLocaleLowerCase('en-US'), expectedIdentity.toLocaleLowerCase('en-US'),
      `${name} registry identity changed`);
  }
  return identity;
}

function lifecycleAction(action, distro, operation) {
  assertLifecycleCommand(action, distro.name, names);
  guard(`before ${action} ${distro.name}`);
  if (action !== 'import') validateResolvedIdentity(distro.name, distro.registryIdentity);
  const result = operation();
  const identity = action === 'import'
    ? validateResolvedIdentity(distro.name)
    : distro.registryIdentity;
  if (action !== 'unregister') validateResolvedIdentity(distro.name, identity);
  else assert.equal(readRegistryDistributions().identities.has(distro.name), false,
    `${distro.name} remains registered after unregister`);
  guard(`after ${action} ${distro.name}`);
  lifecycle.push({ action, name: distro.name, registryIdentity: identity, protectedCheck: 'PASS' });
  return { result, identity };
}

function verifySource(distro) {
  const bytes = readFileSync(resolve(distro.sourceArchive));
  const actual = sha256(bytes);
  assert.equal(actual, distro.sourceSha256, `${distro.name} source SHA-256 mismatch`);
  return actual;
}

async function runMatrix(distro) {
  validateResolvedIdentity(distro.name, distro.registryIdentity);
  guard(`before production child ${distro.name}`);
  const child = spawn(process.execPath, [
    config.controllerHarness,
    distro.name,
  ], {
    cwd: config.exactSourceRoot,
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
  let monitoring = false;
  const monitor = setInterval(() => {
    if (monitoring || monitorFailure) return;
    monitoring = true;
    try {
      const quick = captureQuickProtectedState(baseline.registryIdentity);
      assert.equal(quick.bootId, baseline.bootId, 'protected boot identity changed during child run');
    } catch (error) {
      monitorFailure = error;
      child.kill();
    } finally {
      monitoring = false;
    }
  }, 750);
  const exit = await new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  clearInterval(monitor);
  if (monitorFailure) throw monitorFailure;
  assert.equal(exit.code, 0, `${distro.name} matrix failed (${exit.code}/${exit.signal}): ${stderr}`);
  guard(`after production child ${distro.name}`);
  return JSON.parse(stdout);
}

const initial = listDistributions();
assert.equal(initial.get(PROTECTED_NAME)?.state, 'running');
assert.equal(initial.get(PROTECTED_NAME)?.default, true);
assert.equal(initial.get('Ubuntu-22.04')?.state, 'stopped', 'Ubuntu-22.04 must initially be stopped');
for (const name of names) assert.equal(initial.has(name), false, `${name} already exists; refusing ambiguous cleanup`);
assert.equal(
  sha256(readFileSync(resolve(config.nodeArchive))),
  config.nodeArchiveSha256,
  'native Linux Node runtime SHA-256 mismatch',
);
assert.equal(
  sha256(readFileSync(resolve(config.sourceArchive))),
  config.sourceArchiveSha256,
  'exact implementation source archive SHA-256 mismatch',
);

const disposables = [config.disposable22, config.disposable24];
const matrix = {};
try {
  for (const distro of disposables) {
    verifySource(distro);
    const imported = lifecycleAction('import', distro, () => run('wsl.exe', [
      '--import', distro.name, resolve(distro.installDirectory), resolve(distro.sourceArchive), '--version', '2',
    ]));
    distro.registryIdentity = imported.identity;

    lifecycleAction('start', distro, () => run('wsl.exe', [
      '--distribution', distro.name,
      '--user', 'root',
      '--exec', '/bin/sh', '-c',
      `set -eu
test "$(. /etc/os-release; printf '%s' "$VERSION_ID")" = '${distro.ubuntuVersion}'
test "$(uname -m)" = 'x86_64'
printf '[boot]\\nsystemd=true\\n' > /etc/wsl.conf
mkdir -p /usr/local/lib/orbit-phase7e2 /var/tmp/orbit-phase7e2/source
tar -xJf '${config.nodeArchiveWslPath}' -C /usr/local/lib/orbit-phase7e2 --strip-components=1
tar -xf '${config.sourceArchiveWslPath}' -C /var/tmp/orbit-phase7e2/source`,
    ]));
    lifecycleAction('stop', distro, () => run('wsl.exe', ['--terminate', distro.name]));
    assert.equal(listDistributions().get(distro.name)?.state, 'stopped');
    lifecycleAction('start', distro, () => run('wsl.exe', [
      '--distribution', distro.name,
      '--user', 'root',
      '--exec', '/bin/true',
    ]));
    run('wsl.exe', [
      '--distribution', distro.name,
      '--user', 'root',
      '--exec', '/usr/bin/test', '-d', '/run/systemd/system',
    ]);

    const proof = await runMatrix(distro);
    assert.deepEqual(Object.keys(proof.distributions), [distro.ubuntuVersion]);
    matrix[distro.ubuntuVersion] = proof.distributions[distro.ubuntuVersion];

    lifecycleAction('stop', distro, () => run('wsl.exe', ['--terminate', distro.name]));
    assert.equal(listDistributions().get(distro.name)?.state, 'stopped');
    lifecycleAction('unregister', distro, () => run('wsl.exe', ['--unregister', distro.name]));
    rmSync(resolve(distro.installDirectory), { recursive: true, force: true });
  }
} catch (error) {
  const partial = {
    schemaVersion: 1,
    verdict: 'PARTIAL',
    implementationCommit: config.implementationCommit,
    protected: serializableState(baseline),
    lifecycle,
    error: String(error?.stack ?? error),
  };
  writeFileSync(resolve(evidenceRoot, 'orchestration-partial.json'), `${JSON.stringify(partial, null, 2)}\n`);
  throw error;
}

const after = captureProtectedState();
compareProtectedState(baseline, after, 'final');
writeFileSync(resolve(evidenceRoot, 'protected-package-inventory-after.tsv'), after.packageInventory);
writeFileSync(resolve(evidenceRoot, 'protected-os-release-after'), after.osReleaseBytes);
if (after.wslConfBytes) writeFileSync(resolve(evidenceRoot, 'protected-wsl.conf-after'), after.wslConfBytes);

const sourceProvenance = {
  schemaVersion: 1,
  implementationSource: {
    commit: config.implementationCommit,
    archiveIdentity: config.sourceArchiveIdentity,
    sha256: config.sourceArchiveSha256,
  },
  nativeRuntime: {
    archiveIdentity: config.nodeArchiveIdentity,
    sourceUrl: config.nodeArchiveUrl,
    sha256: config.nodeArchiveSha256,
    architecture: 'x86_64',
  },
  sources: Object.fromEntries(disposables.map((distro) => [distro.ubuntuVersion, {
    sourceUrl: distro.sourceUrl,
    archiveIdentity: distro.sourceArchiveIdentity,
    sourceSha256: distro.sourceSha256,
    ubuntuVersion: distro.ubuntuVersion,
    architecture: 'x86_64',
    independentOfProtectedDistribution: true,
  }])),
};
const protectedProof = {
  schemaVersion: 1,
  verdict: 'PASS',
  continuousRunning: true,
  unchanged: true,
  mutationCommandsIssued: false,
  globalShutdownIssued: false,
  before: serializableState(baseline),
  after: serializableState(after),
  byteComparisons: {
    osRelease: after.osReleaseBytes.equals(baseline.osReleaseBytes),
    wslConf: after.wslConfBytes === null
      ? baseline.wslConfBytes === null
      : after.wslConfBytes.equals(baseline.wslConfBytes),
    packageInventory: after.packageInventory === baseline.packageInventory,
  },
  lifecycle,
};
const production = {
  schemaVersion: 1,
  verdict: 'PASS',
  implementationCommit: config.implementationCommit,
  distributions: matrix,
};
writeFileSync(resolve(evidenceRoot, 'disposable-source-provenance.json'),
  `${JSON.stringify(sourceProvenance, null, 2)}\n`);
writeFileSync(resolve(evidenceRoot, 'protected-distro-proof.json'),
  `${JSON.stringify(protectedProof, null, 2)}\n`);
writeFileSync(resolve(evidenceRoot, 'final-production-matrix.json'),
  `${JSON.stringify(production, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ verdict: 'PASS', protectedProof, production }, null, 2)}\n`);
