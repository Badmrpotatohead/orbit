#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from '../../src/managed-child-process.js';
import { join } from 'node:path';

import {
  LinuxNodeUpdaterV1,
  __linuxNodeUpdaterTest,
  computePackageDigest,
  hashPreservedState,
  preservedStateMatches,
} from '../../src/linux-node-updater.js';
import { negotiateAuthenticatedLinuxHelperCompatibility } from '../../src/linux-node-compatibility.js';

const FIXTURE = '/var/lib/orbit-phase7e1-proof-5855';
const STATE = `${FIXTURE}/state`;
const APP = '/opt/orbit-phase7e1-proof-5855';
const VERSIONS = `${APP}/versions`;
const CURRENT = `${APP}/current`;
const UNIT = '/etc/systemd/system/orbit-phase7e1-proof-5855.service';
const SERVICE = 'orbit-phase7e1-proof-5855.service';
const PORT = 45855;
const RELEASE_ORIGIN = 'https://phase7e1.release.invalid';
const NODE_ID = '7e1a1111-1111-4111-8111-111111111111';
const CONTROLLER_ID = '7e1c2222-2222-4222-8222-222222222222';
const VERSION_A = '2.200.0';
const VERSION_B = '2.201.0';
const ARTIFACTS = `${FIXTURE}/release-artifacts`;
const JOURNAL = `${STATE}/update-journal-v1.json`;
const RESULTS = `${STATE}/update-results-v1.json`;
const PRESERVED = {
  nodeId: 'node_id',
  credentialStore: 'credential-store.bin',
  projectRegistry: 'project-registry.json',
  databases: 'databases',
  logs: 'logs',
  configuration: 'config.json',
  commandRecords: 'command-records.db',
};

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function systemctl(...args) {
  return execFileSync('/usr/bin/systemctl', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function treeDigest(root) {
  if (!existsSync(root)) return { exists: false, sha256: sha256('missing') };
  const output = execFileSync('/usr/bin/find', [
    root, '-xdev', '-printf', '%P|%y|%m|%u|%g|%s\n',
  ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean).sort();
  const fileHashes = execFileSync('/usr/bin/find', [
    root, '-xdev', '-type', 'f', '-exec', 'sha256sum', '{}', '+',
  ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean).sort();
  return {
    exists: true,
    sha256: sha256(`${output.join('\n')}\n${fileHashes.join('\n')}`),
    entries: output.length,
  };
}

function activeVersion() {
  return readlinkSync(CURRENT).replaceAll('\\', '/').split('/').at(-1);
}

function installPointer(version) {
  rmSync(CURRENT, { force: true });
  symlinkSync(`versions/${version}`, CURRENT);
}

function helperSource(version, { failStartup = false } = {}) {
  if (failStartup) return `process.exitCode = 42;\n`;
  return `import http from 'node:http';
import { readFileSync } from 'node:fs';
const version = ${JSON.stringify(version)};
const state = ${JSON.stringify(STATE)};
const nodeId = readFileSync(state + '/node_id', 'utf8').trim();
const token = readFileSync(state + '/credential-store.bin', 'utf8').trim();
http.createServer((req, res) => {
  if (req.url !== '/health' || req.headers['x-proof-token'] !== token) {
    res.writeHead(401, {'content-type':'application/json'});
    res.end(JSON.stringify({ok:false}));
    return;
  }
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify({
    ok:true, authenticated:true, nodeId, applicationVersion:version,
    protocolMin:1, protocolMax:1,
    capabilityVersions:{'project-routing':1,'linux-helper-update':1}
  }));
}).listen(${PORT}, '127.0.0.1');
`;
}

function createVersion(root, version, options = {}) {
  mkdirSync(root, { recursive: true, mode: 0o755 });
  writeFileSync(join(root, 'helper.mjs'), helperSource(version, options), { mode: 0o755 });
  writeFileSync(join(root, 'service-unit'), `service=${SERVICE}\nversion=${version}\n`, { mode: 0o644 });
}

async function authenticatedHealth(expected) {
  const token = readFileSync(`${STATE}/credential-store.bin`, 'utf8').trim();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/health`, {
        headers: { 'x-proof-token': token },
        signal: AbortSignal.timeout(500),
      });
      const value = await response.json();
      const required = expected.expectedCapabilities || {};
      const capabilitiesMatch = Object.entries(required)
        .every(([name, version]) => Number(value.capabilityVersions?.[name]) >= Number(version));
      if (response.ok
        && value.authenticated === true
        && value.nodeId === expected.expectedNodeId
        && value.applicationVersion === expected.expectedVersion
        && capabilitiesMatch) {
        return {
          ok: true,
          evidence: {
            authenticated: true,
            nodeId: value.nodeId,
            applicationVersion: value.applicationVersion,
            protocolMin: value.protocolMin,
            protocolMax: value.protocolMax,
            capabilityVersions: value.capabilityVersions,
          },
        };
      }
    } catch {
      // Bounded service startup polling.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  return { ok: false };
}

function request(targetVersion, idempotencyKey = `phase7e1:${randomUUID()}`) {
  return {
    requestVersion: 1,
    requestId: `request:${randomUUID()}`,
    idempotencyKey,
    controllerNodeId: CONTROLLER_ID,
    intendedNodeId: NODE_ID,
    expectedCurrentVersion: activeVersion(),
    targetVersion,
    expectedUpdateGeneration: Math.max(0, Number(
      existsSync(JOURNAL) ? JSON.parse(readFileSync(JOURNAL, 'utf8')).updateGeneration : 0,
    ) || 0),
    releaseSource: `${RELEASE_ORIGIN}/orbit/wsl-node/`,
    manifestPath: `${targetVersion}/manifest.json`,
  };
}

function manifestFor(root, version, signerIdentity, privateKey, overrides = {}) {
  const manifest = {
    manifestVersion: 1,
    applicationVersion: version,
    protocolMin: 1,
    protocolMax: 1,
    capabilities: {
      'project-routing': 1,
      'linux-helper-update': 1,
    },
    supportedUbuntuVersions: ['22.04'],
    architecture: 'x64',
    packageDigest: computePackageDigest(root),
    signerIdentity,
    minimumInstallerVersion: '1.0.0',
    schemaCompatibility: 'additive-compatible',
    serviceUnitDigest: sha256(readFileSync(join(root, 'service-unit'))),
    releaseSource: `${RELEASE_ORIGIN}/orbit/wsl-node/`,
    ...overrides,
  };
  manifest.signature = sign(
    null,
    __linuxNodeUpdaterTest.manifestPayload(manifest),
    privateKey,
  ).toString('base64');
  return manifest;
}

function fixtureState() {
  mkdirSync(`${STATE}/databases`, { recursive: true, mode: 0o700 });
  mkdirSync(`${STATE}/logs`, { recursive: true, mode: 0o700 });
  writeFileSync(`${STATE}/node_id`, `${NODE_ID}\n`, { mode: 0o600 });
  writeFileSync(`${STATE}/credential-store.bin`, `${randomBytes(48).toString('base64url')}\n`, { mode: 0o600 });
  writeFileSync(`${STATE}/project-registry.json`, '{"projects":{"fixture":{"authority":"linux"}}}\n', { mode: 0o600 });
  writeFileSync(`${STATE}/databases/orbit.db`, 'additive-compatible-database-fixture\n', { mode: 0o600 });
  writeFileSync(`${STATE}/logs/orbit.log`, 'retained-log-fixture\n', { mode: 0o600 });
  writeFileSync(`${STATE}/config.json`, '{"updateGeneration":0}\n', { mode: 0o600 });
  writeFileSync(`${STATE}/command-records.db`, 'typed-command-record-fixture\n', { mode: 0o600 });
}

function installUnit() {
  writeFileSync(UNIT, `[Unit]
Description=Orbit Phase 7E1 disposable helper proof
[Service]
Type=simple
ExecStart=${process.execPath} ${CURRENT}/helper.mjs
Restart=no
User=root
Group=root
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadOnlyPaths=${STATE}
[Install]
WantedBy=multi-user.target
`, { mode: 0o644 });
  systemctl('daemon-reload');
}

function resetForRollback() {
  try { systemctl('stop', SERVICE); } catch {}
  rmSync(`${VERSIONS}/${VERSION_B}`, { recursive: true, force: true });
  createVersion(`${VERSIONS}/${VERSION_A}`, VERSION_A);
  writeFileSync(`${VERSIONS}/${VERSION_A}/.orbit-update-complete`, 'verified\n', { mode: 0o444 });
  installPointer(VERSION_A);
  rmSync(JOURNAL, { force: true });
  rmSync(RESULTS, { force: true });
  systemctl('start', SERVICE);
}

assert.equal(process.platform, 'linux');
assert.equal(process.arch, 'x64');
assert.equal(process.getuid?.(), 0);
assert.equal(existsSync('/run/systemd/system'), true);
const release = Object.fromEntries(readFileSync('/etc/os-release', 'utf8')
  .split(/\r?\n/)
  .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
  .filter(Boolean)
  .map((match) => [match[1], match[2].replace(/^"|"$/g, '')]));
assert.equal(release.ID, 'ubuntu');
assert.equal(release.VERSION_ID, '22.04');
assert.equal(import.meta.url.startsWith('file:///mnt/'), false);

const retainedBefore = treeDigest('/var/lib/orbit-node/.orbit');
const packageInventoryBefore = execFileSync('/usr/bin/dpkg-query', [
  '-W', '-f=${Package}\t${Version}\t${Status}\n',
], { encoding: 'utf8' });
const signer = generateKeyPairSync('ed25519');
const wrongSigner = generateKeyPairSync('ed25519');
const publicKeyPem = signer.publicKey.export({ type: 'spki', format: 'pem' });
const signerIdentity = `phase7e1-test-${sha256(publicKeyPem).slice(0, 16)}`;
const trustedSigners = {
  [signerIdentity]: {
    algorithm: 'ed25519',
    publicKeyPem,
  },
};
const counters = { stops: 0, starts: 0, healthChecks: 0 };
let artifactManifest = null;
let artifactRoot = null;

rmSync(FIXTURE, { recursive: true, force: true });
rmSync(APP, { recursive: true, force: true });
rmSync(UNIT, { force: true });
mkdirSync(VERSIONS, { recursive: true, mode: 0o755 });
mkdirSync(ARTIFACTS, { recursive: true, mode: 0o700 });
fixtureState();
createVersion(`${VERSIONS}/${VERSION_A}`, VERSION_A);
writeFileSync(`${VERSIONS}/${VERSION_A}/.orbit-update-complete`, 'verified\n', { mode: 0o444 });
installPointer(VERSION_A);
installUnit();
systemctl('start', SERVICE);
assert.equal((await authenticatedHealth({
  expectedNodeId: NODE_ID,
  expectedVersion: VERSION_A,
})).ok, true);

const updater = new LinuxNodeUpdaterV1({
  stateRoot: STATE,
  versionsRoot: VERSIONS,
  activePointer: CURRENT,
  journalPath: JOURNAL,
  resultPath: RESULTS,
  trustedSigners,
  platform: {
    platform: 'linux',
    environment: 'wsl2',
    ubuntuVersion: '22.04',
    architecture: 'x64',
    systemdAvailable: true,
  },
  approvedReleaseOrigin: RELEASE_ORIGIN,
  preservedLocations: PRESERVED,
  releaseClient: {
    async download() {
      assert.ok(artifactManifest);
      assert.ok(artifactRoot);
      return { manifest: artifactManifest, artifactRoot };
    },
  },
  packageVerifier(root, context) {
    assert.equal(root.startsWith('/mnt/'), false);
    assert.ok(existsSync(join(root, 'helper.mjs')));
    assert.ok(existsSync(join(root, 'service-unit')));
    if (context?.manifest?.serviceUnitDigest) {
      assert.equal(
        sha256(readFileSync(join(root, 'service-unit'))),
        context.manifest.serviceUnitDigest,
      );
    }
  },
  preflight: async () => ({
    localNodeId: NODE_ID,
    currentVersion: activeVersion(),
    updateGeneration: Math.max(0, Number(
      existsSync(JOURNAL) ? JSON.parse(readFileSync(JOURNAL, 'utf8')).updateGeneration : 0,
    ) || 0),
    conflictingUpdate: false,
    diskSpaceSufficient: true,
    credentialStoreHealthy: lstatSync(`${STATE}/credential-store.bin`).mode & 0o077 ? false : true,
    serviceOwnershipValid: lstatSync(UNIT).uid === 0,
  }),
  serviceManager: {
    async verifyStaged(root) {
      assert.equal(lstatSync(join(root, 'helper.mjs')).isFile(), true);
      assert.equal(lstatSync(join(root, 'service-unit')).isFile(), true);
    },
    async stopExact() {
      counters.stops += 1;
      systemctl('stop', SERVICE);
    },
    async startExact() {
      counters.starts += 1;
      systemctl('start', SERVICE);
    },
    async authenticatedHealth(expected) {
      counters.healthChecks += 1;
      return authenticatedHealth(expected);
    },
  },
});

const stateAtStart = hashPreservedState(STATE, PRESERVED);
const compatibility = negotiateAuthenticatedLinuxHelperCompatibility({
  applicationVersion: VERSION_B,
  protocolMin: 1,
  protocolMax: 1,
  minimumSecurityVersion: VERSION_A,
}, {
  applicationVersion: VERSION_A,
  nodeId: NODE_ID,
  protocolMin: 1,
  protocolMax: 1,
  capabilityVersions: {
    'project-routing': 1,
    'linux-helper-update': 1,
  },
  platform: 'linux',
  environment: 'wsl2',
  ubuntuVersion: '22.04',
  architecture: 'x64',
  systemdAvailable: true,
}, {
  authenticated: true,
  authenticatedHelperNodeId: NODE_ID,
  expectedHelperNodeId: NODE_ID,
  requiredCapabilities: {
    'project-routing': 1,
    'linux-helper-update': 1,
  },
  availableVersion: VERSION_B,
});
assert.equal(compatibility.compatible, true);
assert.equal(compatibility.update.optional, true);

artifactRoot = `${ARTIFACTS}/${VERSION_B}-success`;
createVersion(artifactRoot, VERSION_B);
artifactManifest = manifestFor(
  artifactRoot,
  VERSION_B,
  signerIdentity,
  signer.privateKey,
);
const successRequest = request(VERSION_B, 'phase7e1-success-idempotency');
const success = await updater.handle(successRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
const successManifestSha256 = sha256(__linuxNodeUpdaterTest.manifestPayload(artifactManifest));
const successPackageDigest = artifactManifest.packageDigest;
assert.equal(success.status, 'completed', JSON.stringify(success));
assert.equal(activeVersion(), VERSION_B);
assert.equal((await authenticatedHealth({
  expectedNodeId: NODE_ID,
  expectedVersion: VERSION_B,
})).ok, true);
assert.equal(preservedStateMatches(stateAtStart, hashPreservedState(STATE, PRESERVED)), true);
const countersBeforeReplay = { ...counters };
const replay = await updater.handle(successRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.deepEqual(replay, success);
assert.deepEqual(counters, countersBeforeReplay);
const countersAfterReplay = { ...counters };

const negativeProofs = [];
async function rejectBeforeStop(name, mutateManifest, mutateArtifact = null) {
  const version = `2.202.${negativeProofs.length}`;
  artifactRoot = `${ARTIFACTS}/${name}`;
  createVersion(artifactRoot, version);
  artifactManifest = manifestFor(
    artifactRoot,
    version,
    signerIdentity,
    signer.privateKey,
  );
  artifactManifest = mutateManifest?.(artifactManifest, artifactRoot, version) || artifactManifest;
  mutateArtifact?.(artifactRoot);
  const beforeStops = counters.stops;
  const beforeActive = activeVersion();
  const updateRequest = request(version, `phase7e1-negative-${name}`);
  const rejected = await updater.handle(updateRequest, {
    authenticated: true,
    authenticatedControllerNodeId: CONTROLLER_ID,
  });
  assert.equal(rejected.code, 'update_artifact_invalid', `${name}: ${JSON.stringify(rejected)}`);
  assert.equal(counters.stops, beforeStops);
  assert.equal(activeVersion(), beforeActive);
  assert.equal((await authenticatedHealth({
    expectedNodeId: NODE_ID,
    expectedVersion: beforeActive,
  })).ok, true);
  negativeProofs.push({
    name,
    code: rejected.code,
    serviceStopsBefore: beforeStops,
    serviceStopsAfter: counters.stops,
    activeVersion: activeVersion(),
    currentServiceHealthy: true,
  });
}

await rejectBeforeStop('corrupted-artifact', null, (root) => {
  writeFileSync(join(root, 'helper.mjs'), `${readFileSync(join(root, 'helper.mjs'), 'utf8')}\n// corrupt\n`);
});
await rejectBeforeStop('wrong-signer', (_manifest, root, version) => (
  manifestFor(root, version, 'untrusted-phase7e1-signer', wrongSigner.privateKey)
));
await rejectBeforeStop('wrong-digest', (value) => {
  const changed = { ...value, packageDigest: '0'.repeat(64) };
  changed.signature = sign(
    null,
    __linuxNodeUpdaterTest.manifestPayload(changed),
    signer.privateKey,
  ).toString('base64');
  return changed;
});
await rejectBeforeStop('wrong-architecture', (_value, root, version) => (
  manifestFor(root, version, signerIdentity, signer.privateKey, { architecture: 'arm64' })
));
await rejectBeforeStop('unsupported-ubuntu', (_value, root, version) => (
  manifestFor(root, version, signerIdentity, signer.privateKey, {
    supportedUbuntuVersions: ['24.04'],
  })
));
await rejectBeforeStop('incompatible-protocol', (_value, root, version) => (
  manifestFor(root, version, signerIdentity, signer.privateKey, {
    protocolMin: 3,
    protocolMax: 4,
  })
));

resetForRollback();
assert.equal((await authenticatedHealth({
  expectedNodeId: NODE_ID,
  expectedVersion: VERSION_A,
})).ok, true);
const rollbackBefore = hashPreservedState(STATE, PRESERVED);
artifactRoot = `${ARTIFACTS}/${VERSION_B}-startup-failure`;
createVersion(artifactRoot, VERSION_B, { failStartup: true });
artifactManifest = manifestFor(
  artifactRoot,
  VERSION_B,
  signerIdentity,
  signer.privateKey,
);
const rollbackRequest = request(VERSION_B, 'phase7e1-rollback-idempotency');
const rollback = await updater.handle(rollbackRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.equal(rollback.code, 'update_startup_failed', JSON.stringify(rollback));
assert.equal(rollback.journalState, 'rolled_back');
assert.equal(rollback.preservedServiceState, 'healthy_rolled_back');
assert.equal(activeVersion(), VERSION_A);
const rollbackHealth = await authenticatedHealth({
  expectedNodeId: NODE_ID,
  expectedVersion: VERSION_A,
});
assert.equal(rollbackHealth.ok, true);
assert.equal(preservedStateMatches(rollbackBefore, hashPreservedState(STATE, PRESERVED)), true);

const partialVersion = '2.299.0';
mkdirSync(`${VERSIONS}/${partialVersion}`, { recursive: true });
writeFileSync(`${VERSIONS}/${partialVersion}/helper.mjs`, helperSource(partialVersion));
assert.throws(() => updater.activateVersion(partialVersion), { code: 'update_artifact_invalid' });
assert.equal(activeVersion(), VERSION_A);

const evidence = {
  schemaVersion: 1,
  verdict: 'PASS',
  runtime: {
    ubuntuVersion: release.VERSION_ID,
    architecture: process.arch,
    systemdAvailable: true,
    node: process.version,
    nativeStorage: true,
  },
  signer: {
    identity: signerIdentity,
    algorithm: 'ed25519',
    publicKeySha256: sha256(publicKeyPem),
    privateSigningMaterialPersisted: false,
  },
  compatibility,
  success: {
    request: {
      requestId: successRequest.requestId,
      idempotencyKey: successRequest.idempotencyKey,
      expectedUpdateGeneration: successRequest.expectedUpdateGeneration,
    },
    result: success,
    manifestSha256: successManifestSha256,
    packageDigest: successPackageDigest,
    stateBefore: stateAtStart,
    stateAfter: hashPreservedState(STATE, PRESERVED),
    identityStable: readFileSync(`${STATE}/node_id`, 'utf8').trim() === NODE_ID,
    duplicateReplayEqual: JSON.stringify(replay) === JSON.stringify(success),
    duplicateServiceCountersUnchanged: JSON.stringify(countersBeforeReplay) === JSON.stringify(countersAfterReplay),
  },
  negativeProofs,
  rollback: {
    request: {
      requestId: rollbackRequest.requestId,
      idempotencyKey: rollbackRequest.idempotencyKey,
      expectedUpdateGeneration: rollbackRequest.expectedUpdateGeneration,
    },
    result: rollback,
    activeVersion: activeVersion(),
    healthyVersion: rollbackHealth.evidence.applicationVersion,
    stateBefore: rollbackBefore,
    stateAfter: hashPreservedState(STATE, PRESERVED),
  },
  partialActivation: {
    partialVersion,
    rejected: true,
    activeVersion: activeVersion(),
  },
  authority: {
    controllerInstalledFiles: false,
    controllerWroteState: false,
    linuxServiceManager: SERVICE,
    windowsOrUncPathsUsed: false,
  },
};

systemctl('stop', SERVICE);
try { systemctl('disable', SERVICE); } catch {}
rmSync(UNIT, { force: true });
systemctl('daemon-reload');
rmSync(APP, { recursive: true, force: true });
rmSync(FIXTURE, { recursive: true, force: true });
const retainedAfter = treeDigest('/var/lib/orbit-node/.orbit');
const packageInventoryAfter = execFileSync('/usr/bin/dpkg-query', [
  '-W', '-f=${Package}\t${Version}\t${Status}\n',
], { encoding: 'utf8' });
evidence.cleanup = {
  serviceUnitRemoved: !existsSync(UNIT),
  installationRemoved: !existsSync(APP),
  fixtureStateRemoved: !existsSync(FIXTURE),
  retainedBefore,
  retainedAfter,
  retainedHashesMatch: JSON.stringify(retainedBefore) === JSON.stringify(retainedAfter),
  packageInventorySha256Before: sha256(packageInventoryBefore),
  packageInventorySha256After: sha256(packageInventoryAfter),
  packageInventoryMatches: packageInventoryBefore === packageInventoryAfter,
};
assert.equal(evidence.cleanup.serviceUnitRemoved, true);
assert.equal(evidence.cleanup.installationRemoved, true);
assert.equal(evidence.cleanup.fixtureStateRemoved, true);
assert.equal(evidence.cleanup.retainedHashesMatch, true);
assert.equal(evidence.cleanup.packageInventoryMatches, true);
process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
