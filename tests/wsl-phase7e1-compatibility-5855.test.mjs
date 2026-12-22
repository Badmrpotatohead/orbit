import assert from 'node:assert/strict';
import test from 'node:test';

import {
  negotiateAuthenticatedLinuxHelperCompatibility,
  negotiateLinuxHelperCompatibility,
  normalizeCapabilityVersions,
} from '../src/linux-node-compatibility.js';
import {
  buildNodeMetadataV1,
  negotiateNodeCompatibility,
} from '../src/node-capabilities.js';

const controller = {
  applicationVersion: '2.163.12',
  protocolMin: 1,
  protocolMax: 2,
  minimumSecurityVersion: '2.160.0',
};

function helper(overrides = {}) {
  return {
    applicationVersion: '2.162.0',
    protocolMin: 1,
    protocolMax: 1,
    capabilityVersions: {
      'project-routing': 1,
      'project-files-read': 1,
    },
    platform: 'linux',
    environment: 'wsl2',
    ubuntuVersion: '22.04',
    architecture: 'x64',
    systemdAvailable: true,
    ...overrides,
  };
}

test('different application versions remain compatible when protocol and capabilities overlap', () => {
  const result = negotiateLinuxHelperCompatibility(controller, helper(), {
    requiredCapabilities: { 'project-routing': 1 },
  });
  assert.equal(result.compatible, true);
  assert.equal(result.protocol.negotiated, 1);
  assert.equal(result.update.required, false);
  assert.equal(result.update.optional, true);
  assert.equal(result.projectOperationsAllowed, true);
  assert.equal(result.mutationsAllowed, true);
});

test('a missing capability disables only that feature with capability_unsupported', () => {
  const result = negotiateLinuxHelperCompatibility(controller, helper(), {
    requiredCapabilities: {
      'project-routing': 1,
      'release-build': 1,
    },
  });
  assert.equal(result.code, 'capability_unsupported');
  assert.equal(result.projectOperationsAllowed, true);
  assert.equal(result.mutationsAllowed, true);
  assert.deepEqual(result.capabilities.unsupported, [{
    name: 'release-build',
    requiredVersion: 1,
    availableVersion: null,
    code: 'capability_unsupported',
  }]);
});

test('no protocol overlap returns protocol_incompatible and permits no project operation', () => {
  const result = negotiateLinuxHelperCompatibility(controller, helper({
    protocolMin: 3,
    protocolMax: 4,
  }));
  assert.equal(result.code, 'protocol_incompatible');
  assert.equal(result.projectOperationsAllowed, false);
  assert.equal(result.mutationsAllowed, false);
});

test('a helper below the minimum security build requires an update and disables mutations', () => {
  const result = negotiateLinuxHelperCompatibility(controller, helper({
    applicationVersion: '2.159.99',
  }));
  assert.equal(result.code, 'update_required');
  assert.equal(result.update.required, true);
  assert.equal(result.projectOperationsAllowed, true);
  assert.equal(result.mutationsAllowed, false);
});

test('unsupported Ubuntu, architecture, or systemd is platform_incompatible', () => {
  for (const fields of [
    { ubuntuVersion: '20.04' },
    { architecture: 'arm64' },
    { systemdAvailable: false },
  ]) {
    const result = negotiateLinuxHelperCompatibility(controller, helper(fields));
    assert.equal(result.code, 'platform_incompatible');
    assert.equal(result.projectOperationsAllowed, false);
  }
});

test('capabilities are negotiated from structured names and versions, never display labels', () => {
  assert.deepEqual(normalizeCapabilityVersions([
    'project-routing-v1',
    { name: 'project-routing', version: 2 },
    'not-a-version-label',
  ]), { 'project-routing': 2 });
  const result = negotiateLinuxHelperCompatibility(
    { ...controller, displayLabel: 'Protocol 99 compatible Ubuntu x64' },
    helper({ displayLabel: 'version 100 update ready' }),
    { requiredCapabilities: { 'project-routing': 1 } },
  );
  assert.equal(result.protocol.negotiated, 1);
  assert.equal(result.capabilities.available['project-routing'], 1);
});

test('compatibility negotiation requires authenticated stable helper identity', () => {
  const accepted = negotiateAuthenticatedLinuxHelperCompatibility(controller, helper({
    nodeId: '11111111-1111-4111-8111-111111111111',
  }), {
    authenticated: true,
    authenticatedHelperNodeId: '11111111-1111-4111-8111-111111111111',
    expectedHelperNodeId: '11111111-1111-4111-8111-111111111111',
    requiredCapabilities: { 'project-routing': 1 },
  });
  assert.equal(accepted.authenticated, true);
  assert.equal(accepted.stableNodeIdentity, true);
  assert.equal(accepted.compatible, true);
  const rejected = negotiateAuthenticatedLinuxHelperCompatibility(controller, helper({
    nodeId: '11111111-1111-4111-8111-111111111111',
  }), {
    authenticated: true,
    authenticatedHelperNodeId: '22222222-2222-4222-8222-222222222222',
    expectedHelperNodeId: '11111111-1111-4111-8111-111111111111',
  });
  assert.equal(rejected.code, 'authentication_failed');
  assert.equal(rejected.projectOperationsAllowed, false);
});

test('node metadata exposes independent compatibility fields without changing desktop capability behavior', () => {
  const desktop = buildNodeMetadataV1({
    runtimeMode: { kind: 'desktop' },
    platform: 'win32',
    nodeId: '11111111-1111-4111-8111-111111111111',
  });
  assert.equal(desktop.applicationVersion.length > 0, true);
  assert.equal(Number.isInteger(desktop.protocolMin), true);
  assert.equal(Number.isInteger(desktop.protocolMax), true);
  assert.equal(typeof desktop.capabilityVersions, 'object');
  assert.equal(desktop.capabilities.includes('linux-helper-update-v1'), false);
  assert.equal(desktop.minimumSupportedSecurityVersion, null);
  const negotiated = negotiateNodeCompatibility(controller, helper());
  assert.equal(negotiated.protocol.overlap, true);
});
