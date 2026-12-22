import { createHash } from 'node:crypto';
import { isAbsolute, normalize, resolve } from 'node:path';

export const WINDOWS_PUBLICATION_BOUNDARY_CONTRACT = 'windows-private-acl-publication-broker-v1';
export const WINDOWS_PUBLICATION_IPC_CONTRACT = 'windows-named-pipe-impersonation-v1';
export const WINDOWS_PUBLICATION_BROKER_SERVICE = 'OrbitPublicationBroker';
export const WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS = Object.freeze([
  'read',
  'write',
  'rename',
  'delete',
  'traverse',
]);

const SID_RE = /^S-\d(?:-\d+)+$/i;
const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
};
const stableJson = value => JSON.stringify(stableValue(value));
const digest = value => createHash('sha256').update(stableJson(value)).digest('hex');
const normalizedPathKey = value => normalize(resolve(String(value || ''))).replace(/^\\\\\?\\/, '').toLowerCase();
const unique = values => [...new Set(values.filter(Boolean))].sort();

function reason(code, stage, detail = null) {
  return stableValue({ code, stage, detail });
}

function validSid(value) {
  return SID_RE.test(String(value || '').trim());
}

function requiredIdentity(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function sameSet(left, right) {
  return stableJson(unique(left || [])) === stableJson(unique(right || []));
}

function withoutSeal(attestation = {}) {
  const { attestationDigest: ignored, ...unsigned } = attestation;
  return unsigned;
}

export function sealWindowsPublicationBoundaryAttestation(attestation = {}) {
  const unsigned = stableValue(withoutSeal(attestation));
  return stableValue({ ...unsigned, attestationDigest: digest(unsigned) });
}

export function planWindowsPublicationBoundaryProvisioning({
  publicationRoot,
  brokerSid,
  ordinaryOrbitSid,
  ipcPeerSid,
} = {}) {
  const blockers = [];
  if (!isAbsolute(String(publicationRoot || ''))) blockers.push(reason('publication-root-not-absolute', 'provisioning'));
  if (!validSid(brokerSid)) blockers.push(reason('broker-sid-unknown', 'provisioning'));
  if (!validSid(ordinaryOrbitSid)) blockers.push(reason('ordinary-orbit-sid-unknown', 'provisioning'));
  if (!validSid(ipcPeerSid)) blockers.push(reason('ipc-peer-sid-unknown', 'provisioning'));
  if (validSid(brokerSid) && String(brokerSid).toUpperCase() === String(ordinaryOrbitSid).toUpperCase()) {
    blockers.push(reason('broker-not-least-privilege-identity', 'provisioning'));
  }
  return stableValue({
    schemaVersion: 1,
    contract: WINDOWS_PUBLICATION_BOUNDARY_CONTRACT,
    productionEnabled: false,
    publicationRoot: publicationRoot ? resolve(publicationRoot) : null,
    brokerSid: brokerSid || null,
    ordinaryOrbitSid: ordinaryOrbitSid || null,
    ipc: {
      contract: WINDOWS_PUBLICATION_IPC_CONTRACT,
      peerSid: ipcPeerSid || null,
      authentication: 'named-pipe-server-impersonates-and-queries-peer-token',
    },
    dacl: {
      inheritanceProtected: true,
      ownerSid: brokerSid || null,
      allowedSids: brokerSid ? [brokerSid] : [],
      deniedSids: ordinaryOrbitSid ? [ordinaryOrbitSid] : [],
      aliasesAndReparsePointsRejected: true,
    },
    persistentPrincipalCreationAllowed: false,
    privilegedProductionMutationAllowed: false,
    blockers,
    readyToProvision: blockers.length === 0,
  });
}

export function validateWindowsPublicationBoundaryAttestation({ attestation = {}, expected = {}, requireRealWindows = true } = {}) {
  const blockers = [];
  const pathIdentity = attestation.pathIdentity || {};
  const descriptor = attestation.securityDescriptor || {};
  const broker = attestation.brokerToken || {};
  const ipc = attestation.ipc || {};
  const reparse = attestation.reparseAndAliases || {};

  if (attestation.providerAvailable !== true) blockers.push(reason('boundary-provider-unavailable', 'attestation'));
  if (attestation.contract !== WINDOWS_PUBLICATION_BOUNDARY_CONTRACT) blockers.push(reason('boundary-contract-mismatch', 'attestation'));
  if (requireRealWindows && (attestation.platform !== 'win32' || attestation.evidenceKind !== 'windows-temporary-fixture')) {
    blockers.push(reason('real-windows-attestation-required', 'attestation'));
  }
  if (attestation.complete !== true) blockers.push(reason('boundary-attestation-incomplete', 'attestation'));
  if (!Number.isSafeInteger(Number(attestation.observationRevision)) || Number(attestation.observationRevision) <= 0) {
    blockers.push(reason('observation-revision-unknown', 'attestation'));
  }
  if (expected.observationRevision != null && Number(attestation.observationRevision) !== Number(expected.observationRevision)) {
    blockers.push(reason('observation-revision-mismatch', 'attestation'));
  }
  if (!requiredIdentity(pathIdentity.canonicalPath) || !requiredIdentity(pathIdentity.volumeIdentity)
      || !requiredIdentity(pathIdentity.fileIdentity) || pathIdentity.ambiguous === true) {
    blockers.push(reason('ambiguous-path-identity', 'attestation'));
  }
  if (expected.publicationRoot && normalizedPathKey(pathIdentity.canonicalPath) !== normalizedPathKey(expected.publicationRoot)) {
    blockers.push(reason('canonical-path-identity-mismatch', 'attestation'));
  }
  if (expected.volumeIdentity && pathIdentity.volumeIdentity !== expected.volumeIdentity) {
    blockers.push(reason('volume-identity-mismatch', 'attestation'));
  }
  if (expected.fileIdentity && pathIdentity.fileIdentity !== expected.fileIdentity) {
    blockers.push(reason('file-identity-mismatch', 'attestation'));
  }
  if (descriptor.readable !== true) blockers.push(reason('security-descriptor-unreadable', 'attestation'));
  if (!validSid(expected.brokerSid) || !validSid(descriptor.ownerSid)) blockers.push(reason('owner-or-broker-sid-unknown', 'attestation'));
  else if (descriptor.ownerSid.toUpperCase() !== expected.brokerSid.toUpperCase()) blockers.push(reason('publication-root-owner-mismatch', 'attestation'));
  if (descriptor.inheritanceProtected !== true) blockers.push(reason('acl-inheritance-reentry', 'attestation'));
  if (descriptor.canonical !== true) blockers.push(reason('acl-noncanonical', 'attestation'));
  if (!sameSet(descriptor.allowedSids, expected.allowedSids || [expected.brokerSid])) blockers.push(reason('acl-allowed-sids-drift', 'attestation'));
  if ((descriptor.unexpectedAllowedSids || []).length > 0) blockers.push(reason('acl-unexpected-identity-access', 'attestation'));
  if (!requiredIdentity(descriptor.fingerprint)
      || (expected.securityDescriptorFingerprint && descriptor.fingerprint !== expected.securityDescriptorFingerprint)) {
    blockers.push(reason('acl-drift', 'attestation'));
  }
  if (reparse.rootIsReparsePoint === true || reparse.pathContainsReparsePoint === true
      || reparse.ambiguous === true || (reparse.unresolvedAliases || []).length > 0
      || reparse.externalAliasBypass === true) {
    blockers.push(reason('reparse-or-alias-identity-ambiguous', 'attestation'));
  }
  if (!validSid(broker.sid) || broker.sid.toUpperCase() !== String(expected.brokerSid || '').toUpperCase()
      || !requiredIdentity(broker.tokenIdentity)) {
    blockers.push(reason('broker-token-identity-unknown', 'attestation'));
  }
  if (expected.brokerTokenIdentity && broker.tokenIdentity !== expected.brokerTokenIdentity) {
    blockers.push(reason('broker-token-identity-mismatch', 'attestation'));
  }
  if (broker.rebootPersistentIdentity !== true) blockers.push(reason('broker-identity-not-reboot-persistent', 'attestation'));
  if (broker.active !== true) blockers.push(reason('broker-not-active', 'attestation'));
  if (ipc.contract !== WINDOWS_PUBLICATION_IPC_CONTRACT || ipc.authenticated !== true || ipc.peerImpersonated !== true) {
    blockers.push(reason('ipc-authentication-failed', 'attestation'));
  }
  if (!validSid(ipc.peerSid) || (expected.ipcPeerSid && ipc.peerSid.toUpperCase() !== expected.ipcPeerSid.toUpperCase())
      || !requiredIdentity(ipc.peerTokenIdentity)) {
    blockers.push(reason('ipc-peer-identity-mismatch', 'attestation'));
  }
  if (ipc.spoofingRejected !== true) blockers.push(reason('ipc-peer-spoofing-unproven', 'attestation'));
  for (const field of ['authorityEpoch', 'intentId', 'permitId']) {
    if (!requiredIdentity(attestation[field])) blockers.push(reason(`${field.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}-unknown`, 'attestation'));
    else if (expected[field] && attestation[field] !== expected[field]) blockers.push(reason(`${field.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}-mismatch`, 'attestation'));
  }
  if (!requiredIdentity(attestation.attestationDigest)
      || attestation.attestationDigest !== digest(stableValue(withoutSeal(attestation)))) {
    blockers.push(reason('attestation-tampered', 'attestation'));
  }
  return stableValue({ valid: blockers.length === 0, blockers });
}

export function verifyWindowsPublicationBoundaryEffectiveAccess({ attestation = {}, expected = {} } = {}) {
  const blockers = [];
  const access = attestation.effectiveAccess || {};
  const broker = access.broker || {};
  const ordinary = access.ordinaryOrbit || {};
  if (broker.verified !== true || broker.sid !== expected.brokerSid) blockers.push(reason('broker-effective-access-unverified', 'effective-access'));
  for (const operation of WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS) {
    if (broker.operations?.[operation] !== true) blockers.push(reason(`broker-${operation}-unverified`, 'effective-access'));
    if (ordinary.operations?.[operation] !== false) blockers.push(reason(`ordinary-orbit-${operation}-not-denied`, 'effective-access'));
  }
  if (ordinary.aliasCreate !== false) blockers.push(reason('ordinary-orbit-alias-create-not-denied', 'effective-access'));
  if (access.sameUserExternalDenied !== true) blockers.push(reason('same-user-external-process-not-denied', 'effective-access'));
  if (access.unauthorizedIdentitiesDenied !== true || access.unknownIdentitiesDenied !== true) {
    blockers.push(reason('unknown-or-unauthorized-identity-access-unproven', 'effective-access'));
  }
  if (broker.boundedOperationsOnly !== true || broker.aliasCreate === true || broker.changeAcl === true || broker.takeOwnership === true) {
    blockers.push(reason('broker-operation-scope-unbounded', 'effective-access'));
  }
  return stableValue({ valid: blockers.length === 0, blockers });
}

export function evaluateWindowsPublicationBoundaryLease({ attestation = {}, expected = {} } = {}) {
  const blockers = [];
  const lease = attestation.leaseAndHandle || {};
  if (lease.active !== true) blockers.push(reason('boundary-lease-inactive', 'lease'));
  if (lease.stale !== false) blockers.push(reason('boundary-lease-stale-or-unknown', 'lease'));
  if (lease.brokerAlive !== true) blockers.push(reason('broker-dead-or-restarted', 'lease'));
  if (lease.handleOpen !== true || !requiredIdentity(lease.handleIdentity)) blockers.push(reason('publication-root-handle-unavailable', 'lease'));
  if (lease.fileIdentity !== attestation.pathIdentity?.fileIdentity) blockers.push(reason('stale-publication-root-handle', 'lease'));
  if (expected.authorityEpoch && lease.authorityEpoch !== expected.authorityEpoch) blockers.push(reason('stale-authority-epoch', 'lease'));
  if (expected.brokerTokenIdentity && lease.brokerTokenIdentity !== expected.brokerTokenIdentity) blockers.push(reason('lease-broker-identity-mismatch', 'lease'));
  return stableValue({ valid: blockers.length === 0, blockers });
}

export function evaluateWindowsPublicationExclusivity({ attestation = {}, expected = {}, requireRealWindows = true } = {}) {
  const attestationResult = validateWindowsPublicationBoundaryAttestation({ attestation, expected, requireRealWindows });
  const accessResult = verifyWindowsPublicationBoundaryEffectiveAccess({ attestation, expected });
  const leaseResult = evaluateWindowsPublicationBoundaryLease({ attestation, expected });
  const blockers = [...attestationResult.blockers, ...accessResult.blockers, ...leaseResult.blockers];
  return stableValue({
    schemaVersion: 1,
    contract: WINDOWS_PUBLICATION_BOUNDARY_CONTRACT,
    state: blockers.length === 0 ? 'WINDOWS_EXCLUSIVITY_PROVEN' : 'BLOCKED',
    proven: blockers.length === 0,
    productionEnabled: false,
    authorityGranted: false,
    processCwdEvidenceAuthoritative: false,
    blockers,
  });
}

export const WINDOWS_PUBLICATION_CERTIFICATION_PROOF_GROUPS = Object.freeze({
  identityAccessIsolation: Object.freeze([
    'ordinaryUnelevatedToken',
    'ordinaryRootOperationsDenied',
    'ordinaryPermitAndTokenAccessDenied',
    'sameUserExternalRootOperationsDenied',
    'sameUserExternalPermitAndTokenAccessDenied',
    'denialsDidNotMutateRoot',
  ]),
  unrelatedServiceAndTokenRejection: Object.freeze([
    'unrelatedRestrictedServiceIdentityObserved',
    'unrelatedServiceRootDenied',
    'unrelatedServicePipeDenied',
    'unknownPermitRejected',
    'firstPermitUseAccepted',
    'replayedPermitRejected',
    'rejectionsDidNotMutateRoot',
  ]),
  restartInvalidation: Object.freeze([
    'brokerRestarted',
    'sessionGenerationChanged',
    'brokerTokenInstanceChanged',
    'rootHandleSessionChanged',
    'outstandingPermitInvalidated',
    'onlyNewGenerationContinues',
  ]),
  aliasCanonicalization: Object.freeze([
    'caseVariantConvergedOrFailedClosed',
    'trailingVariantConvergedOrFailedClosed',
    'shortPathHandledWhereAvailable',
    'substConvergedOrFailedClosed',
    'junctionFailedClosed',
    'symbolicLinkFailedClosed',
    'noSecondAuthorityIdentity',
    'canonicalServiceRestored',
  ]),
  driftAndRollback: Object.freeze([
    'serviceExecutableDriftFailedClosed',
    'protectedRootAclDriftFailedClosed',
    'brokerPolicyDriftFailedClosed',
    'restoredFixtureStarts',
    'restoredFixtureIdentityMatches',
    'rollbackLeavesNoResidue',
  ]),
});

const receiptField = (value, camel, pascal = `${camel[0].toUpperCase()}${camel.slice(1)}`) => value?.[camel] ?? value?.[pascal];

function withoutEvidenceDigest(evidence = {}) {
  const { evidenceDigest: ignored, ...unsigned } = evidence;
  return unsigned;
}

export function sealWindowsPublicationBrokerCertificationReceipt(evidence = {}) {
  const unsigned = stableValue(withoutEvidenceDigest(evidence));
  return stableValue({ ...unsigned, evidenceDigest: digest(unsigned) });
}

/**
 * Evaluates only the durable output of the real privileged certification tool.
 * Deterministic adapters and temporary ACL fixtures deliberately lack this shape.
 */
export function evaluateWindowsPublicationBrokerCertification({
  evidence = {},
  platform = process.platform,
  expectedSourceCommit = null,
} = {}) {
  const blockers = [];
  const service = evidence.serviceIdentity || {};
  const root = evidence.workspaceIdentity || {};
  const session = evidence.sessionGeneration || {};
  const proofResults = Array.isArray(evidence.proofResults) ? evidence.proofResults : [];
  const rollback = evidence.rollback || {};
  const queueAudit = evidence.queueDatabaseNonMutation || {};
  const sha256 = value => /^[0-9a-f]{64}$/i.test(String(value || ''));
  const commit = value => /^[0-9a-f]{40}$/i.test(String(value || ''));

  if (platform !== 'win32' || evidence.platform !== 'win32') blockers.push(reason('real-windows-certification-required', 'certification'));
  if (evidence.schemaVersion !== 2 || evidence.mode !== 'elevated-certification'
      || evidence.receiptAuthority !== 'windows-publication-broker-certification-harness-v2'
      || evidence.evidenceKind !== 'windows-live-disposable-restricted-service-certification') {
    blockers.push(reason('live-broker-certification-kind-required', 'certification'));
  }
  if (!commit(evidence.sourceCommit) || !sha256(evidence.brokerBinaryHash)) blockers.push(reason('source-or-binary-binding-unproven', 'certification'));
  if (expectedSourceCommit && (!commit(expectedSourceCommit) || evidence.sourceCommit !== expectedSourceCommit)) {
    blockers.push(reason('stale-source-commit-receipt', 'certification', { expected: expectedSourceCommit, actual: evidence.sourceCommit || null }));
  }
  if (!sha256(evidence.evidenceDigest) || evidence.evidenceDigest !== digest(stableValue(withoutEvidenceDigest(evidence)))) {
    blockers.push(reason('certification-receipt-tampered', 'certification'));
  }
  if (evidence.productionEnabled !== false || evidence.authorityGranted !== false
      || evidence.laneSelected === true || evidence.canonicalMigrationAttempted === true
      || evidence.productionResourcesMutated !== false || evidence.fatalError != null) {
    blockers.push(reason('production-or-lane-mutation-detected', 'certification'));
  }
  if (!String(service.name || '').startsWith('OrbitBrokerCert6635') || service.name === WINDOWS_PUBLICATION_BROKER_SERVICE
      || service.accountSid !== 'S-1-5-19' || service.sidType !== 'restricted' || service.disposable !== true
      || service.finalState !== 'removed' || !validSid(service.serviceSid)) {
    blockers.push(reason('disposable-restricted-service-configuration-unproven', 'certification'));
  }
  const rootOwner = receiptField(root, 'ownerSid');
  const rootAllowed = receiptField(root, 'allowedSids') || [];
  if (!requiredIdentity(receiptField(root, 'canonicalPath')) || !requiredIdentity(receiptField(root, 'volumeIdentity'))
      || !requiredIdentity(receiptField(root, 'fileIdentity')) || rootOwner !== service.serviceSid
      || receiptField(root, 'inheritanceProtected') !== true || receiptField(root, 'rootIsReparsePoint') === true
      || receiptField(root, 'pathContainsReparsePoint') === true || !sameSet(rootAllowed, [service.serviceSid])) {
    blockers.push(reason('protected-staging-root-binding-unproven', 'certification'));
  }
  if (!requiredIdentity(session.authorityEpoch) || !requiredIdentity(session.tokenIdentity) || !requiredIdentity(session.handleIdentity)) {
    blockers.push(reason('session-generation-binding-unproven', 'certification'));
  }
  const requiredGroups = Object.keys(WINDOWS_PUBLICATION_CERTIFICATION_PROOF_GROUPS);
  const observedNames = proofResults.map(item => item?.name);
  if (proofResults.length !== requiredGroups.length || unique(observedNames).length !== requiredGroups.length
      || requiredGroups.some(name => !observedNames.includes(name))) {
    blockers.push(reason('certification-proof-group-inventory-incomplete', 'certification'));
  }
  for (const [groupName, requiredAssertions] of Object.entries(WINDOWS_PUBLICATION_CERTIFICATION_PROOF_GROUPS)) {
    const group = proofResults.find(item => item?.name === groupName) || {};
    const assertions = Array.isArray(group.assertions) ? group.assertions : [];
    const assertionNames = assertions.map(item => item?.name);
    if (group.executed !== true || group.skipped !== false || group.mocked !== false || group.status !== 'PASS'
        || !String(group.evidenceKind || '').startsWith('windows-live-')
        || !sha256(group.observationsDigest) || group.observationsDigest !== digest(stableValue(group.observations))) {
      blockers.push(reason(`proof-group-${groupName}-invalid`, 'certification'));
    }
    if (assertions.length !== requiredAssertions.length || unique(assertionNames).length !== requiredAssertions.length
        || requiredAssertions.some(name => !assertionNames.includes(name))
        || assertions.some(item => item?.executed !== true || item?.passed !== true || item?.actual == null)) {
      blockers.push(reason(`proof-group-${groupName}-assertions-incomplete`, 'certification'));
    }
  }
  const queueAuditCountsValid = ['brokerOrCertificationAccessCount', 'brokerOrCertificationMutationCount', 'unrelatedAccessCount', 'unrelatedMutationCount']
    .every(field => Number.isSafeInteger(queueAudit[field]) && queueAudit[field] >= 0);
  const queueAuditValid = queueAudit.observerKind === 'windows-kernel-etw-fileio-v1'
    && queueAudit.started === true && queueAudit.stopped === true && queueAudit.timedOut === false
    && queueAudit.eventsLost === 0 && queueAudit.attributionComplete === true && queueAudit.complete === true
    && Number.isSafeInteger(queueAudit.controllerProcessId) && queueAudit.controllerProcessId > 0
    && Array.isArray(queueAudit.targetPathDigests) && queueAudit.targetPathDigests.length >= 4
    && queueAudit.targetPathDigests.every(sha256)
    && Array.isArray(queueAudit.certificationExecutableRootDigests) && queueAudit.certificationExecutableRootDigests.length >= 2
    && queueAudit.certificationExecutableRootDigests.every(sha256)
    && sha256(queueAudit.observationsDigest) && queueAuditCountsValid
    && queueAudit.brokerOrCertificationAccessCount === 0 && queueAudit.brokerOrCertificationMutationCount === 0
    && queueAudit.brokerOrCertificationAccessed === false && queueAudit.brokerOrCertificationMutated === false
    && queueAudit.unrelatedMutationCount <= queueAudit.unrelatedAccessCount
    && queueAudit.unrelatedActivityObserved === (queueAudit.unrelatedAccessCount > 0);
  if (!queueAuditValid) blockers.push(reason('queue-database-broker-attribution-unproven', 'certification'));
  const residue = rollback.residue || {};
  if (rollback.attempted !== true || rollback.succeeded !== true
      || Object.values(residue).length === 0 || Object.values(residue).some(Boolean)
      || !sha256(evidence.rollbackManifestSha256) || evidence.rollbackManifestComplete !== true) {
    blockers.push(reason('rollback-manifest-unverified', 'certification'));
  }
  const derivedComplete = requiredGroups.every(name => proofResults.some(item => item?.name === name && item?.status === 'PASS'
    && item?.executed === true && item?.skipped === false && item?.mocked === false)) && rollback.succeeded === true && queueAuditValid;
  const derivedAliases = proofResults.some(item => item?.name === 'aliasCanonicalization' && item?.status === 'PASS');
  const derivedDrift = proofResults.some(item => item?.name === 'driftAndRollback' && item?.status === 'PASS');
  if (evidence.implementationShipped !== true || evidence.liveCertified !== derivedComplete
      || evidence.certificationComplete !== derivedComplete || evidence.windowsExclusivityProven !== derivedComplete
      || evidence.aliasesRejected !== derivedAliases || evidence.driftFailsClosed !== derivedDrift
      || evidence.rollbackCertified !== (rollback.succeeded === true)
      || evidence.verdict !== (derivedComplete ? 'WINDOWS_EXCLUSIVITY_PROVEN' : 'BLOCKED')) {
    blockers.push(reason('proof-derived-verdict-contradiction', 'certification'));
  }
  const uniqueBlockers = [...new Map(blockers.map(item => [stableJson(item), item])).values()];
  return stableValue({
    schemaVersion: 2,
    contract: WINDOWS_PUBLICATION_BOUNDARY_CONTRACT,
    state: uniqueBlockers.length === 0 ? 'WINDOWS_EXCLUSIVITY_PROVEN' : 'BLOCKED',
    proven: uniqueBlockers.length === 0,
    productionEnabled: false,
    authorityGranted: false,
    processCwdEvidenceAuthoritative: false,
    certificationEvidenceDigest: evidence.evidenceDigest || null,
    blockers: uniqueBlockers,
  });
}

export function authorizeWindowsPublicationBrokerOperation({
  boundaryResult,
  request = {},
  expected = {},
  productionEnabled = false,
  allowProductionDisabledTest = false,
} = {}) {
  const blockers = [];
  if (boundaryResult?.proven !== true) blockers.push(reason('windows-exclusivity-unproven', 'authorization'));
  if (productionEnabled !== true && allowProductionDisabledTest !== true) blockers.push(reason('publication-broker-production-disabled', 'authorization'));
  if (!WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS.includes(request.operation)) blockers.push(reason('publication-operation-not-bounded', 'authorization'));
  for (const field of ['authorityEpoch', 'intentId', 'permitId', 'observationRevision']) {
    if (request[field] == null || request[field] !== expected[field]) blockers.push(reason(`${field.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}-authorization-mismatch`, 'authorization'));
  }
  if (request.permitSingleUse !== true || request.permitConsumed === true || request.permitReplay === true) {
    blockers.push(reason('permit-stale-consumed-or-replayed', 'authorization'));
  }
  if (request.ipcPeerTokenIdentity !== expected.ipcPeerTokenIdentity) blockers.push(reason('ipc-peer-token-authorization-mismatch', 'authorization'));
  return stableValue({ authorized: blockers.length === 0, productionEnabled: productionEnabled === true, authorityGranted: false, blockers });
}

export function createDeterministicWindowsPublicationBoundaryAdapter(overrides = {}) {
  const brokerSid = 'S-1-5-21-4242-4343-4444-5001';
  const ordinaryOrbitSid = 'S-1-5-21-4242-4343-4444-1001';
  const publicationRoot = 'C:\\OrbitPublication\\repo-identity';
  const expected = stableValue({
    publicationRoot,
    volumeIdentity: 'volume:test-volume',
    fileIdentity: 'file:test-root',
    brokerSid,
    allowedSids: [brokerSid],
    securityDescriptorFingerprint: 'acl:test-fingerprint',
    brokerTokenIdentity: 'token:broker-logon-session',
    ipcPeerSid: ordinaryOrbitSid,
    ipcPeerTokenIdentity: 'token:orbit-controller-session',
    authorityEpoch: 'authority-epoch-7',
    intentId: 'intent-61-attempt-1',
    permitId: 'permit-single-use-1',
    observationRevision: 9,
  });
  const attestation = sealWindowsPublicationBoundaryAttestation({
    schemaVersion: 1,
    contract: WINDOWS_PUBLICATION_BOUNDARY_CONTRACT,
    evidenceKind: 'deterministic-adapter',
    platform: 'win32',
    providerAvailable: true,
    complete: true,
    observationRevision: expected.observationRevision,
    authorityEpoch: expected.authorityEpoch,
    intentId: expected.intentId,
    permitId: expected.permitId,
    pathIdentity: {
      canonicalPath: publicationRoot,
      comparisonKey: normalizedPathKey(publicationRoot),
      volumeIdentity: expected.volumeIdentity,
      fileIdentity: expected.fileIdentity,
      ambiguous: false,
    },
    securityDescriptor: {
      readable: true,
      ownerSid: brokerSid,
      inheritanceProtected: true,
      canonical: true,
      allowedSids: [brokerSid],
      deniedSids: [ordinaryOrbitSid],
      unexpectedAllowedSids: [],
      fingerprint: expected.securityDescriptorFingerprint,
    },
    reparseAndAliases: {
      rootIsReparsePoint: false,
      pathContainsReparsePoint: false,
      ambiguous: false,
      unresolvedAliases: [],
      externalAliasBypass: false,
    },
    brokerToken: {
      sid: brokerSid,
      tokenIdentity: expected.brokerTokenIdentity,
      rebootPersistentIdentity: true,
      active: true,
    },
    ipc: {
      contract: WINDOWS_PUBLICATION_IPC_CONTRACT,
      authenticated: true,
      peerImpersonated: true,
      peerSid: ordinaryOrbitSid,
      peerTokenIdentity: expected.ipcPeerTokenIdentity,
      spoofingRejected: true,
    },
    effectiveAccess: {
      broker: {
        verified: true,
        sid: brokerSid,
        operations: Object.fromEntries(WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS.map(operation => [operation, true])),
        boundedOperationsOnly: true,
        aliasCreate: false,
        changeAcl: false,
        takeOwnership: false,
      },
      ordinaryOrbit: {
        sid: ordinaryOrbitSid,
        operations: Object.fromEntries(WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS.map(operation => [operation, false])),
        aliasCreate: false,
      },
      sameUserExternalDenied: true,
      unauthorizedIdentitiesDenied: true,
      unknownIdentitiesDenied: true,
    },
    leaseAndHandle: {
      active: true,
      stale: false,
      brokerAlive: true,
      handleOpen: true,
      handleIdentity: 'handle:test-root',
      fileIdentity: expected.fileIdentity,
      authorityEpoch: expected.authorityEpoch,
      brokerTokenIdentity: expected.brokerTokenIdentity,
    },
  });
  const merged = stableValue({ ...attestation, ...overrides });
  return { expected, attestation: sealWindowsPublicationBoundaryAttestation(merged) };
}
