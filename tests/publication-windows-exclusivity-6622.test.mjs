import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { buildPhase3BCanaryReadiness } from '../src/publication-authority-canary.js';
import { LANE_MODES, PublicationWriterGateStore, WRITER_GATE_RESULTS } from '../src/publication-writer-gate.js';
import {
  authorizeWindowsPublicationBrokerOperation,
  createDeterministicWindowsPublicationBoundaryAdapter,
  evaluateWindowsPublicationExclusivity,
  sealWindowsPublicationBoundaryAttestation,
} from '../src/windows-publication-security-boundary.js';
import { runWindowsPublicationBoundaryFixture } from '../scripts/publication-windows-exclusivity-fixture.mjs';

const REPOSITORY = `git-common-dir:${'7'.repeat(64)}`;

function evaluated(overrides = {}) {
  const fixture = createDeterministicWindowsPublicationBoundaryAdapter();
  const attestation = sealWindowsPublicationBoundaryAttestation({ ...fixture.attestation, ...overrides });
  return {
    ...fixture,
    attestation,
    result: evaluateWindowsPublicationExclusivity({ attestation, expected: fixture.expected, requireRealWindows: false }),
  };
}

function nested(field, values) {
  const fixture = createDeterministicWindowsPublicationBoundaryAdapter();
  return evaluated({ [field]: { ...fixture.attestation[field], ...values } });
}

test('deterministic adapter proves the complete contract but cannot impersonate real Windows evidence', () => {
  const fixture = createDeterministicWindowsPublicationBoundaryAdapter();
  const deterministic = evaluateWindowsPublicationExclusivity({
    attestation: fixture.attestation,
    expected: fixture.expected,
    requireRealWindows: false,
  });
  assert.equal(deterministic.state, 'WINDOWS_EXCLUSIVITY_PROVEN');
  assert.equal(deterministic.proven, true);
  assert.equal(deterministic.productionEnabled, false);
  assert.equal(deterministic.authorityGranted, false);

  const realRequired = evaluateWindowsPublicationExclusivity({
    attestation: fixture.attestation,
    expected: fixture.expected,
    requireRealWindows: true,
  });
  assert.equal(realRequired.state, 'BLOCKED');
  assert.ok(realRequired.blockers.some(item => item.code === 'real-windows-attestation-required'));
});

test('missing provider, unreadable descriptor, unknown identity, and incomplete attestation fail closed', () => {
  const cases = [
    [evaluated({ providerAvailable: false }), 'boundary-provider-unavailable'],
    [nested('securityDescriptor', { readable: false }), 'security-descriptor-unreadable'],
    [nested('brokerToken', { tokenIdentity: null }), 'broker-token-identity-unknown'],
    [evaluated({ complete: false }), 'boundary-attestation-incomplete'],
  ];
  for (const [fixture, code] of cases) {
    assert.equal(fixture.result.proven, false);
    assert.ok(fixture.result.blockers.some(item => item.code === code), code);
  }
});

test('ACL inheritance, ACL drift, unauthorized access, and same-user external access fail closed', () => {
  const base = createDeterministicWindowsPublicationBoundaryAdapter();
  const cases = [
    [nested('securityDescriptor', { inheritanceProtected: false }), 'acl-inheritance-reentry'],
    [nested('securityDescriptor', { allowedSids: [...base.attestation.securityDescriptor.allowedSids, 'S-1-5-11'] }), 'acl-allowed-sids-drift'],
    [nested('securityDescriptor', { fingerprint: 'drifted' }), 'acl-drift'],
    [nested('effectiveAccess', { sameUserExternalDenied: false }), 'same-user-external-process-not-denied'],
    [nested('effectiveAccess', { unknownIdentitiesDenied: false }), 'unknown-or-unauthorized-identity-access-unproven'],
  ];
  for (const [fixture, code] of cases) assert.ok(fixture.result.blockers.some(item => item.code === code), code);
});

test('path casing is canonicalized while 8.3, UNC, subst, and reparse ambiguity fail closed', () => {
  const fixture = createDeterministicWindowsPublicationBoundaryAdapter();
  const casing = nested('pathIdentity', { canonicalPath: fixture.expected.publicationRoot.toLowerCase() });
  assert.equal(casing.result.proven, true);
  for (const aliasKind of ['8.3', 'UNC', 'subst', 'reparse']) {
    const aliases = nested('reparseAndAliases', { ambiguous: true, unresolvedAliases: [aliasKind] });
    assert.ok(aliases.result.blockers.some(item => item.code === 'reparse-or-alias-identity-ambiguous'));
  }
});

test('broker death, restart identity, stale lease, stale handle, and reboot-unstable identity fail closed', () => {
  const base = createDeterministicWindowsPublicationBoundaryAdapter();
  const cases = [
    nested('brokerToken', { active: false }),
    nested('brokerToken', { rebootPersistentIdentity: false }),
    nested('leaseAndHandle', { stale: true }),
    nested('leaseAndHandle', { brokerAlive: false, brokerTokenIdentity: 'token:restarted-broker' }),
    nested('leaseAndHandle', { fileIdentity: 'file:stale-handle' }),
    evaluated({ authorityEpoch: 'authority-epoch-restarted' }),
  ];
  for (const item of cases) assert.equal(item.result.proven, false);
  assert.ok(cases[3].result.blockers.some(item => item.code === 'broker-dead-or-restarted'));
  assert.ok(cases[4].result.blockers.some(item => item.code === 'stale-publication-root-handle'));
  assert.equal(base.expected.authorityEpoch, 'authority-epoch-7');
});

test('IPC spoofing and stale, consumed, or replayed permits cannot authorize a broker operation', () => {
  const fixture = createDeterministicWindowsPublicationBoundaryAdapter();
  const boundaryResult = evaluateWindowsPublicationExclusivity({
    attestation: fixture.attestation,
    expected: fixture.expected,
    requireRealWindows: false,
  });
  const request = {
    operation: 'write',
    authorityEpoch: fixture.expected.authorityEpoch,
    intentId: fixture.expected.intentId,
    permitId: fixture.expected.permitId,
    observationRevision: fixture.expected.observationRevision,
    ipcPeerTokenIdentity: fixture.expected.ipcPeerTokenIdentity,
    permitSingleUse: true,
    permitConsumed: false,
    permitReplay: false,
  };
  assert.equal(authorizeWindowsPublicationBrokerOperation({
    boundaryResult,
    request,
    expected: fixture.expected,
    allowProductionDisabledTest: true,
  }).authorized, true);

  for (const changed of [
    { ipcPeerTokenIdentity: 'token:spoofed-peer' },
    { permitConsumed: true },
    { permitReplay: true },
    { permitId: 'permit:stale' },
  ]) {
    const result = authorizeWindowsPublicationBrokerOperation({
      boundaryResult,
      request: { ...request, ...changed },
      expected: fixture.expected,
      allowProductionDisabledTest: true,
    });
    assert.equal(result.authorized, false);
  }
  assert.equal(authorizeWindowsPublicationBrokerOperation({ boundaryResult, request, expected: fixture.expected }).authorized, false);

  const spoofedIpc = nested('ipc', { spoofingRejected: false, peerTokenIdentity: 'token:spoofed-peer' });
  assert.ok(spoofedIpc.result.blockers.some(item => item.code === 'ipc-peer-spoofing-unproven'));
});

test('tampered attestations fail independently of their claimed values', () => {
  const fixture = createDeterministicWindowsPublicationBoundaryAdapter();
  const tampered = { ...fixture.attestation, complete: false };
  const result = evaluateWindowsPublicationExclusivity({
    attestation: tampered,
    expected: fixture.expected,
    requireRealWindows: false,
  });
  assert.ok(result.blockers.some(item => item.code === 'attestation-tampered'));
});

test('inaccessible-process and PID-race diagnostics do not replace the security proof or lift independent blockers', () => {
  const boundary = createDeterministicWindowsPublicationBoundaryAdapter();
  const boundaryResult = evaluateWindowsPublicationExclusivity({
    attestation: boundary.attestation,
    expected: boundary.expected,
    requireRealWindows: false,
  });
  const lane = {
    repositoryIdentity: REPOSITORY,
    gitCommonDir: 'C:/repo/.git',
    aliases: ['candidate'],
    orbitExcluded: false,
    workspaceGeneration: 3,
    authorityGeneration: 7,
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    windowsExclusivityEvidence: boundaryResult,
    windowsCwdEvidence: {
      complete: false,
      decision: 'incomplete',
      inaccessibleProcesses: [{ pid: 4 }],
      processRaces: [{ pid: 91, reason: 'pid-reused-or-exited' }],
    },
    workspaceAdmission: null,
    canonicalMigrationProof: null,
    requirements: {
      repositoryIdentity: true,
      windowsExclusivity: true,
      workspaceOwnership: false,
      canonicalMigration: false,
      targetIdentity: true,
      quiescent: false,
      aliasCoverage: true,
    },
    eligible: true,
  };
  const readiness = buildPhase3BCanaryReadiness({ lanes: [lane] });
  assert.equal(readiness.state, 'BLOCKED');
  assert.ok(!readiness.blockers.includes('authoritative-windows-cwd-proof-unavailable'));
  assert.ok(readiness.blockers.includes('exclusive-workspace-admission-unavailable'));
  assert.ok(readiness.blockers.includes('canonical-migration-proof-unavailable'));
});

test('no legacy writer becomes available when a boundary or broker authorization fails', () => {
  const db = new Database(':memory:');
  const gate = new PublicationWriterGateStore(db);
  gate.initializeLane({ repositoryIdentity: REPOSITORY, gitCommonDir: 'C:/repo/.git', mode: LANE_MODES.PAUSED, createdBy: 'test' });
  const legacy = gate.issuePermit({
    repositoryIdentity: REPOSITORY,
    gitCommonDir: 'C:/repo/.git',
    writerSite: 'legacy',
    mutationIdentity: 'legacy-after-boundary-failure',
  });
  assert.equal(legacy.result, WRITER_GATE_RESULTS.PAUSED);
  assert.equal(gate.latestLane(REPOSITORY).mode, LANE_MODES.PAUSED);
  db.close();
});

test('real Windows temporary fixture records ordinary-process denial and remains BLOCKED without broker proof', async () => {
  const evidence = await runWindowsPublicationBoundaryFixture();
  if (process.platform !== 'win32') {
    assert.equal(evidence.realWindowsFixture, false);
    assert.equal(evidence.verdict, 'BLOCKED');
    return;
  }
  assert.equal(evidence.realWindowsFixture, true);
  assert.equal(evidence.verdict, 'BLOCKED');
  assert.equal(evidence.brokerProofExecuted, false);
  assert.equal(evidence.authenticatedIpcProofExecuted, false);
  assert.ok(evidence.ordinaryOrbitProcessProbes.every(row => row.allowed === false));
  assert.ok(evidence.residualBlockers.some(item => item.code === 'broker-effective-access-unverified'));
  assert.equal(evidence.productionMutations, false);
  assert.equal(evidence.authorityGranted, false);
});
