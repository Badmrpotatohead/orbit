import assert from 'node:assert/strict';
import {
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  APPROVED_ORBIT_RELEASE_ORIGIN,
  UPDATE_JOURNAL_STATES,
  __linuxNodeUpdaterTest,
  computePackageDigest,
  validateNodeUpdateRequestV1,
  verifySignedUpdateManifest,
} from '../src/linux-node-updater.js';

const NODE = '11111111-1111-4111-8111-111111111111';
const CONTROLLER = '22222222-2222-4222-8222-222222222222';
const platform = {
  platform: 'linux',
  environment: 'wsl2',
  ubuntuVersion: '22.04',
  architecture: 'x64',
  systemdAvailable: true,
};

function request(overrides = {}) {
  return {
    requestVersion: 1,
    requestId: 'request-1',
    idempotencyKey: 'update-idempotency-1',
    controllerNodeId: CONTROLLER,
    intendedNodeId: NODE,
    expectedCurrentVersion: '2.163.12',
    targetVersion: '2.164.0',
    expectedUpdateGeneration: 7,
    releaseSource: `${APPROVED_ORBIT_RELEASE_ORIGIN}/orbit/wsl-node/`,
    manifestPath: '2.164.0/manifest.json',
    ...overrides,
  };
}

function preflight(overrides = {}) {
  return {
    authenticated: true,
    authenticatedControllerNodeId: CONTROLLER,
    localNodeId: NODE,
    currentVersion: '2.163.12',
    updateGeneration: 7,
    platform,
    conflictingUpdate: false,
    diskSpaceSufficient: true,
    credentialStoreHealthy: true,
    serviceOwnershipValid: true,
    ...overrides,
  };
}

function fixtureArtifact() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-phase7e1-artifact-'));
  mkdirSync(join(root, 'app'), { recursive: true });
  writeFileSync(join(root, 'app', 'helper.js'), 'export const version = "2.164.0";\n');
  writeFileSync(join(root, 'service-unit'), 'ExecStart=/opt/orbit-node/current/helper\n');
  return root;
}

function signedManifest(artifactRoot, overrides = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const manifest = {
    manifestVersion: 1,
    applicationVersion: '2.164.0',
    protocolMin: 1,
    protocolMax: 1,
    capabilities: {
      'project-routing': 1,
      'linux-helper-update': 1,
    },
    supportedUbuntuVersions: ['22.04', '24.04'],
    architecture: 'x64',
    packageDigest: computePackageDigest(artifactRoot),
    signerIdentity: 'phase7e1-test-release',
    minimumInstallerVersion: '1.0.0',
    schemaCompatibility: 'additive-compatible',
    serviceUnitDigest: 'a'.repeat(64),
    releaseSource: `${APPROVED_ORBIT_RELEASE_ORIGIN}/orbit/wsl-node/`,
    ...overrides,
  };
  manifest.signature = sign(null, __linuxNodeUpdaterTest.manifestPayload(manifest), privateKey).toString('base64');
  return {
    manifest,
    trustedSigners: {
      'phase7e1-test-release': {
        algorithm: 'ed25519',
        publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      },
    },
  };
}

test('journal defines every durable Phase 7E1 state', () => {
  assert.deepEqual(UPDATE_JOURNAL_STATES, [
    'preflight',
    'downloading',
    'verified',
    'staged',
    'activating',
    'health_check',
    'committed',
    'rolling_back',
    'rolled_back',
    'recovery_required',
  ]);
});

test('authenticated identity, exact version, generation, source, platform, and preflight are mandatory', () => {
  const accepted = validateNodeUpdateRequestV1(request(), preflight());
  assert.equal(accepted.intendedNodeId, NODE);
  const cases = [
    [preflight({ authenticated: false }), 'authentication_failed'],
    [preflight({ authenticatedControllerNodeId: NODE }), 'authentication_failed'],
    [preflight({ localNodeId: CONTROLLER }), 'authentication_failed'],
    [preflight({ currentVersion: '2.163.11' }), 'update_generation_conflict'],
    [preflight({ updateGeneration: 8 }), 'update_generation_conflict'],
    [preflight({ conflictingUpdate: true }), 'update_conflict'],
    [preflight({ diskSpaceSufficient: false }), 'insufficient_space'],
    [preflight({ credentialStoreHealthy: false }), 'credentials_locked'],
    [preflight({ serviceOwnershipValid: false }), 'service_ownership_invalid'],
    [preflight({ platform: { ...platform, ubuntuVersion: '20.04' } }), 'platform_incompatible'],
    [preflight({ platform: { ...platform, architecture: 'arm64' } }), 'platform_incompatible'],
    [preflight({ platform: { ...platform, systemdAvailable: false } }), 'platform_incompatible'],
  ];
  for (const [options, code] of cases) {
    assert.throws(() => validateNodeUpdateRequestV1(request(), options), { code });
  }
  assert.throws(() => validateNodeUpdateRequestV1(request({
    releaseSource: 'https://attacker.invalid/orbit/',
  }), preflight()), { code: 'update_source_invalid' });
});

test('signature, signer, digest, platform, protocol, installer, schema, and source are verified before staging', () => {
  const root = fixtureArtifact();
  try {
    const { manifest, trustedSigners } = signedManifest(root);
    const options = {
      trustedSigners,
      expectedVersion: '2.164.0',
      currentProtocol: { min: 1, max: 1 },
      platform,
      installerVersion: '1.0.0',
      packageDigest: computePackageDigest(root),
    };
    const verified = verifySignedUpdateManifest(manifest, options);
    assert.equal(verified.signerIdentity, 'phase7e1-test-release');
    for (const [overrides, optionOverrides] of [
      [{ signature: Buffer.alloc(64).toString('base64') }, {}],
      [{ signerIdentity: 'wrong-signer' }, {}],
      [{ packageDigest: '0'.repeat(64) }, {}],
      [{ architecture: 'arm64' }, {}],
      [{ supportedUbuntuVersions: ['24.04'] }, {}],
      [{ protocolMin: 3, protocolMax: 4 }, {}],
      [{ minimumInstallerVersion: '2.0.0' }, {}],
      [{ schemaCompatibility: 'destructive' }, {}],
      [{ releaseSource: 'https://attacker.invalid/' }, {}],
      [{}, { packageDigest: 'f'.repeat(64) }],
    ]) {
      const candidate = { ...manifest, ...overrides };
      if (!('signature' in overrides)) {
        const signed = signedManifest(root, overrides);
        candidate.signature = signed.manifest.signature;
      }
      assert.throws(() => verifySignedUpdateManifest(candidate, {
        ...options,
        ...optionOverrides,
      }), { code: 'update_artifact_invalid' });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('private signing material and desktop auto-updater are absent from updater sources', () => {
  const updaterSource = readFileSync(new URL('../src/linux-node-updater.js', import.meta.url), 'utf8');
  const workerSource = readFileSync(new URL('../scripts/wsl-node/orbit-node-update-worker.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(updaterSource + workerSource, /electron-updater|autoUpdater|privateKeyPem|BEGIN PRIVATE KEY/);
  assert.match(workerSource, /APPROVED|trusted-release-signers|Authorization/);
  assert.doesNotMatch(workerSource, /console\.log|process\.stdout|release-source-token.*read.*print/i);
});
