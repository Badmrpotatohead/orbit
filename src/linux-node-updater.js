import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';

import {
  compareApplicationVersions,
  evaluateLinuxHelperPlatform,
  normalizeCapabilityVersions,
} from './linux-node-compatibility.js';

export const NODE_UPDATE_REQUEST_VERSION = 1;
export const LINUX_HELPER_INSTALLER_VERSION = '1.0.0';
export const UPDATE_JOURNAL_STATES = Object.freeze([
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
export const APPROVED_ORBIT_RELEASE_ORIGIN = 'https://releases.sivants.com';
export const LINUX_HELPER_RECOVERY_COMMAND = '/usr/bin/orbit-node-recover recover';
export const MUTATION_BLOCKING_UPDATE_STATES = Object.freeze([
  'activating',
  'health_check',
  'rolling_back',
  'recovery_required',
]);
export const ROLLBACK_RETENTION_POLICY = Object.freeze({
  minimumHealthyVersions: 2,
  maximumAgeDays: 7,
});
export const DEFAULT_PRESERVED_STATE = Object.freeze({
  nodeId: 'node_id',
  credentialStore: 'vault.json',
  projectRegistry: 'config.json',
  databases: 'data',
  logs: 'logs',
  configuration: 'config.json',
  commandRecords: 'queue.db',
});

const REQUEST_FIELDS = new Set([
  'requestVersion',
  'requestId',
  'idempotencyKey',
  'controllerNodeId',
  'intendedNodeId',
  'expectedCurrentVersion',
  'targetVersion',
  'expectedUpdateGeneration',
  'releaseSource',
  'manifestPath',
]);

function fail(code, message, options = {}) {
  throw Object.assign(new Error(message), {
    code,
    retryable: options.retryable === true,
    beforeServiceStop: options.beforeServiceStop !== false,
  });
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function manifestPayload(manifest) {
  const { signature: _signature, ...payload } = manifest || {};
  return Buffer.from(canonicalJson(payload), 'utf8');
}

function constantTimeTextEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function assertNativeLinuxPath(path, label) {
  const value = String(path || '').replaceAll('\\', '/');
  if (!posix.isAbsolute(value)
    || /^\/mnt(?:\/|$)/i.test(value)
    || /^\/(?:media|run\/media)(?:\/|$)/i.test(value)
    || value.startsWith('//')) {
    fail('platform_incompatible', `${label} must use native Linux storage.`);
  }
  return value;
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function sortedEntries(root, current = root) {
  if (!existsSync(current)) return [];
  const info = lstatSync(current);
  const rel = relative(root, current).split(sep).join('/');
  if (rel === '.orbit-update-complete') return [];
  if (info.isSymbolicLink()) fail('update_artifact_invalid', 'Symlinks are not valid package payload.');
  if (info.isFile()) {
    return [{
      path: rel,
      mode: info.mode & 0o777,
      size: info.size,
      sha256: sha256(readFileSync(current)),
    }];
  }
  if (!info.isDirectory()) fail('update_artifact_invalid', 'Unsupported package entry.');
  return readdirSync(current).sort().flatMap((name) => sortedEntries(root, join(current, name)));
}

export function hashPreservedState(stateRoot, locations = DEFAULT_PRESERVED_STATE) {
  const root = assertNativeLinuxPath(resolve(stateRoot), 'state root');
  const records = {};
  for (const [name, relativePath] of Object.entries(locations)) {
    if (String(relativePath).includes('..') || posix.isAbsolute(String(relativePath))) {
      fail('state_preflight_failed', 'Preserved state locations must stay under the state root.');
    }
    const absolute = resolve(root, relativePath);
    if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) {
      fail('state_preflight_failed', 'Preserved state location escaped the state root.');
    }
    const entries = sortedEntries(absolute);
    records[name] = Object.freeze({
      relativePath,
      exists: existsSync(absolute),
      entryCount: entries.length,
      sha256: sha256(Buffer.from(canonicalJson(entries), 'utf8')),
    });
  }
  return Object.freeze(records);
}

export function preservedStateMatches(before, after) {
  const names = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...names].every((name) => (
    before?.[name]?.exists === after?.[name]?.exists
    && before?.[name]?.entryCount === after?.[name]?.entryCount
    && constantTimeTextEqual(before?.[name]?.sha256, after?.[name]?.sha256)
  ));
}

export function computePackageDigest(artifactRoot) {
  return sha256(Buffer.from(canonicalJson(sortedEntries(resolve(artifactRoot))), 'utf8'));
}

export function verifySignedUpdateManifest(manifest, {
  trustedSigners,
  expectedVersion,
  currentProtocol = { min: 1, max: 1 },
  platform,
  installerVersion = LINUX_HELPER_INSTALLER_VERSION,
  packageDigest,
  approvedReleaseOrigin = APPROVED_ORBIT_RELEASE_ORIGIN,
} = {}) {
  const invalid = (message) => fail('update_artifact_invalid', message);
  if (!manifest || manifest.manifestVersion !== 1) invalid('The update manifest version is invalid.');
  if (manifest.applicationVersion !== expectedVersion) invalid('The update version does not match the request.');
  if (!Number.isInteger(manifest.protocolMin)
    || !Number.isInteger(manifest.protocolMax)
    || manifest.protocolMin > manifest.protocolMax
    || manifest.protocolMin > Number(currentProtocol.max)
    || manifest.protocolMax < Number(currentProtocol.min)) {
    invalid('The update protocol metadata is incompatible.');
  }
  const capabilities = normalizeCapabilityVersions(manifest.capabilities);
  if (!Object.keys(capabilities).length) invalid('The update capability metadata is missing.');
  if (!Array.isArray(manifest.supportedUbuntuVersions)
    || !manifest.supportedUbuntuVersions.includes(platform?.ubuntuVersion)
    || manifest.architecture !== platform?.architecture) {
    invalid('The update platform metadata does not match this node.');
  }
  if (compareApplicationVersions(installerVersion, manifest.minimumInstallerVersion) < 0) {
    invalid('The installed updater cannot safely install this release.');
  }
  if (manifest.schemaCompatibility !== 'additive-compatible') {
    invalid('The update contains an incompatible database migration.');
  }
  if (!constantTimeTextEqual(manifest.packageDigest, packageDigest)) {
    invalid('The update package digest does not match the signed manifest.');
  }
  let source;
  try {
    source = new URL(manifest.releaseSource);
  } catch {
    invalid('The update release source is invalid.');
  }
  if (source.origin !== approvedReleaseOrigin || source.protocol !== 'https:') {
    invalid('The update release source is not approved.');
  }
  const signer = trustedSigners?.[manifest.signerIdentity];
  if (!signer || signer.revoked === true || signer.algorithm !== 'ed25519') {
    invalid('The update signer is not trusted.');
  }
  let verified = false;
  try {
    verified = verifySignature(
      null,
      manifestPayload(manifest),
      createPublicKey(signer.publicKeyPem),
      Buffer.from(String(manifest.signature || ''), 'base64'),
    );
  } catch {
    verified = false;
  }
  if (!verified) invalid('The update manifest signature is invalid.');
  return Object.freeze({
    applicationVersion: manifest.applicationVersion,
    protocolMin: manifest.protocolMin,
    protocolMax: manifest.protocolMax,
    capabilities,
    signerIdentity: manifest.signerIdentity,
    packageDigest: manifest.packageDigest,
  });
}

function result(request, fields = {}) {
  const code = fields.code || null;
  const recoveryRequired = code === 'update_recovery_required'
    || fields.journalState === 'recovery_required';
  return Object.freeze({
    resultVersion: 1,
    requestId: request?.requestId || null,
    idempotencyKey: request?.idempotencyKey || null,
    authorityNodeId: request?.intendedNodeId || null,
    updateGeneration: fields.updateGeneration ?? request?.expectedUpdateGeneration ?? null,
    status: fields.status || (code ? 'failed' : 'completed'),
    code,
    error: code ? Object.freeze({
      code,
      message: fields.message || 'The Linux helper update could not be completed.',
    }) : null,
    retryable: fields.retryable === true,
    reconcileRequired: fields.reconcileRequired === true,
    mutationsDisabled: fields.mutationsDisabled === true || recoveryRequired,
    recoveryCommand: recoveryRequired ? LINUX_HELPER_RECOVERY_COMMAND : null,
    preservedServiceState: fields.preservedServiceState || null,
    journalState: fields.journalState || null,
    currentVersion: fields.currentVersion || request?.expectedCurrentVersion || null,
    targetVersion: request?.targetVersion || null,
  });
}

export function validateNodeUpdateRequestV1(request, {
  authenticated = false,
  authenticatedControllerNodeId,
  localNodeId,
  currentVersion,
  updateGeneration,
  platform,
  conflictingUpdate = false,
  diskSpaceSufficient = false,
  credentialStoreHealthy = false,
  serviceOwnershipValid = false,
  approvedReleaseOrigin = APPROVED_ORBIT_RELEASE_ORIGIN,
} = {}) {
  if (!authenticated) fail('authentication_failed', 'The update controller is not authenticated.');
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    fail('protocol_incompatible', 'The update request is invalid.');
  }
  if (Object.keys(request).some((key) => !REQUEST_FIELDS.has(key))
    || request.requestVersion !== NODE_UPDATE_REQUEST_VERSION) {
    fail('protocol_incompatible', 'The update request contains unsupported fields.');
  }
  if (!request.requestId || !request.idempotencyKey || request.idempotencyKey.length > 256) {
    fail('protocol_incompatible', 'The update request identity is invalid.');
  }
  if (!constantTimeTextEqual(request.controllerNodeId, authenticatedControllerNodeId)
    || !constantTimeTextEqual(request.intendedNodeId, localNodeId)) {
    fail('authentication_failed', 'The authenticated node identities do not match the request.');
  }
  const checkedPlatform = evaluateLinuxHelperPlatform(platform);
  if (!checkedPlatform.compatible) fail('platform_incompatible', 'This Linux platform is not supported.');
  if (!constantTimeTextEqual(request.expectedCurrentVersion, currentVersion)
    || Number(request.expectedUpdateGeneration) !== Number(updateGeneration)) {
    fail('update_generation_conflict', 'The installed version or update generation changed.');
  }
  if (conflictingUpdate) fail('update_conflict', 'Another helper update is already active.', { retryable: true });
  if (!diskSpaceSufficient) fail('insufficient_space', 'There is not enough native Linux disk space.');
  if (!credentialStoreHealthy) fail('credentials_locked', 'The Linux credential store is not healthy.');
  if (!serviceOwnershipValid) fail('service_ownership_invalid', 'The Linux helper service ownership is invalid.');
  let source;
  try {
    source = new URL(request.releaseSource);
  } catch {
    fail('update_source_invalid', 'The update source is invalid.');
  }
  if (source.protocol !== 'https:' || source.origin !== approvedReleaseOrigin) {
    fail('update_source_invalid', 'The update source is not approved.');
  }
  if (compareApplicationVersions(request.targetVersion, currentVersion) <= 0) {
    fail('update_transition_invalid', 'The requested helper version is not a supported upgrade.');
  }
  return Object.freeze({
    requestId: request.requestId,
    idempotencyKey: request.idempotencyKey,
    controllerNodeId: request.controllerNodeId,
    intendedNodeId: request.intendedNodeId,
    expectedCurrentVersion: request.expectedCurrentVersion,
    targetVersion: request.targetVersion,
    expectedUpdateGeneration: Number(request.expectedUpdateGeneration),
    releaseSource: request.releaseSource,
    manifestPath: request.manifestPath || 'manifest.json',
  });
}

export class LinuxNodeUpdaterV1 {
  constructor({
    stateRoot,
    versionsRoot,
    activePointer,
    journalPath,
    resultPath,
    trustedSigners,
    platform,
    currentProtocol = { min: 1, max: 1 },
    installerVersion = LINUX_HELPER_INSTALLER_VERSION,
    preservedLocations = DEFAULT_PRESERVED_STATE,
    releaseClient,
    packageVerifier,
    serviceManager,
    preflight,
    journalIntegrity,
    checkpoint,
    approvedReleaseOrigin = APPROVED_ORBIT_RELEASE_ORIGIN,
  }) {
    this.stateRoot = assertNativeLinuxPath(resolve(stateRoot), 'state root');
    this.versionsRoot = assertNativeLinuxPath(resolve(versionsRoot), 'versions root');
    this.activePointer = assertNativeLinuxPath(resolve(activePointer), 'active pointer');
    this.journalPath = assertNativeLinuxPath(resolve(journalPath), 'journal path');
    this.resultPath = assertNativeLinuxPath(resolve(resultPath), 'result path');
    this.trustedSigners = trustedSigners || {};
    this.platform = platform;
    this.currentProtocol = currentProtocol;
    this.installerVersion = installerVersion;
    this.preservedLocations = preservedLocations;
    this.releaseClient = releaseClient;
    this.packageVerifier = packageVerifier;
    this.serviceManager = serviceManager;
    this.preflight = preflight;
    this.journalIntegrity = journalIntegrity || null;
    this.checkpoint = typeof checkpoint === 'function' ? checkpoint : () => {};
    this.approvedReleaseOrigin = approvedReleaseOrigin;
  }

  readResults() {
    return readJson(this.resultPath, { schemaVersion: 1, results: {} });
  }

  writeResult(idempotencyKey, updateResult) {
    const state = this.readResults();
    state.schemaVersion = 1;
    state.results ||= {};
    state.results[idempotencyKey] = updateResult;
    atomicJson(this.resultPath, state);
  }

  journal(request, state, evidence = {}) {
    if (!UPDATE_JOURNAL_STATES.includes(state)) throw new Error(`invalid update journal state: ${state}`);
    const previous = readJson(this.journalPath, {});
    const {
      integrity: _previousIntegrity,
      ...previousEvidence
    } = previous?.requestId === request.requestId ? previous : {};
    const journal = {
      ...previousEvidence,
      journalVersion: 1,
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
      authorityNodeId: request.intendedNodeId,
      oldVersion: request.expectedCurrentVersion,
      newVersion: request.targetVersion,
      updateGeneration: Number(request.expectedUpdateGeneration) + 1,
      request: {
        requestVersion: request.requestVersion || NODE_UPDATE_REQUEST_VERSION,
        requestId: request.requestId,
        idempotencyKey: request.idempotencyKey,
        controllerNodeId: request.controllerNodeId,
        intendedNodeId: request.intendedNodeId,
        expectedCurrentVersion: request.expectedCurrentVersion,
        targetVersion: request.targetVersion,
        expectedUpdateGeneration: Number(request.expectedUpdateGeneration),
        releaseSource: request.releaseSource,
        manifestPath: request.manifestPath || 'manifest.json',
      },
      state,
      stateHistory: [
        ...(Array.isArray(previous.stateHistory) && previous.requestId === request.requestId
          ? previous.stateHistory
          : []),
        state,
      ],
      ...evidence,
    };
    if (this.journalIntegrity?.sign) {
      journal.integrity = this.journalIntegrity.sign(Buffer.from(canonicalJson(journal), 'utf8'));
    }
    atomicJson(this.journalPath, journal);
    return journal;
  }

  readVerifiedJournal() {
    const journal = readJson(this.journalPath, null);
    if (!journal || journal.journalVersion !== 1 || !journal.request || !journal.integrity) {
      fail('update_recovery_required', 'The durable update journal is missing or unsigned.', {
        beforeServiceStop: false,
      });
    }
    const { integrity, ...unsigned } = journal;
    if (!this.journalIntegrity?.verify
      || this.journalIntegrity.verify(Buffer.from(canonicalJson(unsigned), 'utf8'), integrity) !== true) {
      fail('update_recovery_required', 'The durable update journal signature is invalid.', {
        beforeServiceStop: false,
      });
    }
    return journal;
  }

  activeVersion() {
    if (!existsSync(this.activePointer)) return null;
    return readlinkSync(this.activePointer).replaceAll('\\', '/').split('/').filter(Boolean).at(-1) || null;
  }

  activateVersion(version) {
    const target = join(this.versionsRoot, version);
    if (!existsSync(join(target, '.orbit-update-complete'))) {
      fail('update_artifact_invalid', 'A partial staged version cannot become active.', {
        beforeServiceStop: false,
      });
    }
    const temporary = `${this.activePointer}.next-${process.pid}`;
    rmSync(temporary, { force: true });
    symlinkSync(relative(dirname(this.activePointer), target), temporary, 'dir');
    renameSync(temporary, this.activePointer);
  }

  stage(artifactRoot, version) {
    const final = join(this.versionsRoot, version);
    const temporary = join(this.versionsRoot, `.staging-${version}-${process.pid}`);
    rmSync(temporary, { recursive: true, force: true });
    if (existsSync(final)) {
      fail('update_artifact_invalid', 'The requested version already exists without a matching committed update.');
    }
    mkdirSync(temporary, { recursive: true, mode: 0o755 });
    cpSync(artifactRoot, temporary, { recursive: true, dereference: false });
    this.checkpoint('staging_incomplete', { version, temporary });
    this.packageVerifier(temporary, { staged: true });
    writeFileSync(join(temporary, '.orbit-update-complete'), 'verified\n', { mode: 0o444 });
    renameSync(temporary, final);
    return final;
  }

  discardIncompleteStaging(version) {
    const prefix = `.staging-${version}-`;
    for (const name of readdirSync(this.versionsRoot).filter((entry) => entry.startsWith(prefix))) {
      rmSync(join(this.versionsRoot, name), { recursive: true, force: true });
    }
  }

  async verifyRecoverableVersion(version, journal, { old = false } = {}) {
    const root = join(this.versionsRoot, version);
    if (!existsSync(join(root, '.orbit-update-complete'))) {
      fail('update_recovery_required', 'Recovery refused an incomplete installed version.', {
        beforeServiceStop: false,
      });
    }
    this.packageVerifier(root, { staged: true, recovery: true });
    await this.serviceManager.verifyStaged(root, {
      expectedVersion: version,
      expectedNodeId: journal.authorityNodeId,
      manifest: old ? null : journal.signedManifest,
      recovery: true,
    });
    const expectedDigest = old
      ? journal.oldVersionEvidence?.packageDigest
      : journal.manifestEvidence?.packageDigest;
    if (!expectedDigest || !constantTimeTextEqual(computePackageDigest(root), expectedDigest)) {
      fail('update_recovery_required', 'Recovery refused an installed version with a mismatched digest.', {
        beforeServiceStop: false,
      });
    }
    if (!old) {
      verifySignedUpdateManifest(journal.signedManifest, {
        trustedSigners: this.trustedSigners,
        expectedVersion: version,
        currentProtocol: this.currentProtocol,
        platform: this.platform,
        installerVersion: this.installerVersion,
        packageDigest: expectedDigest,
        approvedReleaseOrigin: this.approvedReleaseOrigin,
      });
    }
    return root;
  }

  async healthFor(version, journal, { capabilities = true } = {}) {
    const manifest = journal.signedManifest || {};
    return this.serviceManager.authenticatedHealth({
      expectedVersion: version,
      expectedNodeId: journal.authorityNodeId,
      ...(capabilities && version === journal.newVersion ? {
        expectedProtocol: {
          min: manifest.protocolMin,
          max: manifest.protocolMax,
        },
        expectedCapabilities: normalizeCapabilityVersions(manifest.capabilities),
      } : {}),
    });
  }

  async finishRecoveredCommit(journal, health) {
    const request = journal.request;
    const stateAfter = hashPreservedState(this.stateRoot, this.preservedLocations);
    if (health?.ok !== true || !preservedStateMatches(journal.stateBefore, stateAfter)) {
      fail('update_recovery_required', 'Recovered activation failed health or preserved-state verification.', {
        beforeServiceStop: false,
      });
    }
    const committed = this.journal(request, 'committed', {
      stateAfter,
      serviceStopped: false,
      activeVersion: journal.newVersion,
      healthCheckCompleted: true,
      commitCompleted: true,
      authenticatedHealth: health.evidence || health,
      preservedServiceState: 'healthy_updated',
      rollbackRetention: {
        ...ROLLBACK_RETENTION_POLICY,
        previousVersion: journal.oldVersion,
        removalEligible: false,
      },
    });
    const completed = result(request, {
      updateGeneration: committed.updateGeneration,
      journalState: 'committed',
      currentVersion: journal.newVersion,
      preservedServiceState: 'healthy_updated',
    });
    this.writeResult(request.idempotencyKey, completed);
    return completed;
  }

  recoveryRequired(journal, message, evidence = {}) {
    const request = journal.request;
    const retainedVersions = [journal.oldVersion, journal.newVersion]
      .filter((value, index, values) => value && values.indexOf(value) === index);
    const recoveryJournal = this.journal(request, 'recovery_required', {
      serviceStopped: true,
      mutationsDisabled: true,
      recoveryCommand: LINUX_HELPER_RECOVERY_COMMAND,
      retainedVersions,
      preservedServiceState: 'recovery_required',
      ...evidence,
    });
    const recovery = result(request, {
      code: 'update_recovery_required',
      message,
      updateGeneration: recoveryJournal.updateGeneration,
      journalState: 'recovery_required',
      currentVersion: this.activeVersion(),
      preservedServiceState: 'recovery_required',
      mutationsDisabled: true,
    });
    this.writeResult(request.idempotencyKey, recovery);
    return recovery;
  }

  async rollbackJournal(journal, failedCode = 'update_interrupted') {
    const request = journal.request;
    try {
      const oldRoot = await this.verifyRecoverableVersion(journal.oldVersion, journal, { old: true });
      let latest = this.readVerifiedJournal();
      if (this.activeVersion() !== journal.oldVersion) {
        if (latest.rollbackServiceStopCompleted !== true) {
          this.journal(request, 'rolling_back', { rollbackServiceStopAttempted: true });
          await this.serviceManager.stopExact();
          this.journal(request, 'rolling_back', {
            rollbackServiceStopCompleted: true,
            serviceStopped: true,
          });
        }
        await this.serviceManager.activateStaged?.(oldRoot);
        this.activateVersion(journal.oldVersion);
        this.journal(request, 'rolling_back', {
          rollbackPointerRestored: true,
          activeVersion: journal.oldVersion,
        });
        this.checkpoint('rollback_pointer_restored_before_old_service_start', { request });
      }
      latest = this.readVerifiedJournal();
      let health = await this.healthFor(journal.oldVersion, latest, { capabilities: false });
      if (health?.ok !== true) {
        if (latest.oldServiceStartAttempted === true) {
          return this.recoveryRequired(latest, 'The previous helper could not be restarted safely.', {
            failedCode,
            recoveryFailureCode: 'rollback_start_unhealthy',
          });
        }
        this.journal(request, 'rolling_back', { oldServiceStartAttempted: true });
        await this.serviceManager.startExact();
        this.journal(request, 'rolling_back', {
          oldServiceStartCompleted: true,
          serviceStopped: false,
        });
        health = await this.healthFor(journal.oldVersion, this.readVerifiedJournal(), {
          capabilities: false,
        });
      }
      const stateAfter = hashPreservedState(this.stateRoot, this.preservedLocations);
      if (health?.ok !== true || !preservedStateMatches(journal.stateBefore, stateAfter)) {
        return this.recoveryRequired(this.readVerifiedJournal(), 'Automatic rollback could not prove a healthy previous helper.', {
          failedCode,
          recoveryFailureCode: 'rollback_health_or_state_invalid',
        });
      }
      const rolledBackJournal = this.journal(request, 'rolled_back', {
        stateAfter,
        serviceStopped: false,
        activeVersion: journal.oldVersion,
        rollbackPointerRestored: true,
        oldServiceStartCompleted: true,
        failedCode,
        authenticatedHealth: health.evidence || health,
        preservedServiceState: 'healthy_rolled_back',
      });
      const rolledBack = result(request, {
        code: failedCode,
        message: 'The interrupted helper update was rolled back safely.',
        updateGeneration: rolledBackJournal.updateGeneration,
        journalState: 'rolled_back',
        currentVersion: journal.oldVersion,
        preservedServiceState: 'healthy_rolled_back',
      });
      this.writeResult(request.idempotencyKey, rolledBack);
      return rolledBack;
    } catch (error) {
      if (error?.simulateTermination === true) throw error;
      return this.recoveryRequired(this.readVerifiedJournal(), 'The previous helper could not be restored automatically.', {
        failedCode,
        recoveryFailureCode: error?.code || 'rollback_failed',
      });
    }
  }

  async manualRecover(journal) {
    const existing = this.readResults().results?.[journal.idempotencyKey];
    if (journal.manualRecoveryCompleted === true) return existing;
    if (journal.manualRecoveryAttempted === true) return existing || this.recoveryRequired(
      journal,
      'The fixed Linux recovery action already completed its bounded attempt.',
      { recoveryFailureCode: journal.recoveryFailureCode || 'manual_recovery_failed' },
    );
    const request = journal.request;
    this.journal(request, 'recovery_required', { manualRecoveryAttempted: true });
    try {
      const oldRoot = await this.verifyRecoverableVersion(journal.oldVersion, journal, { old: true });
      await this.serviceManager.stopExact();
      await this.serviceManager.activateStaged?.(oldRoot);
      this.activateVersion(journal.oldVersion);
      await this.serviceManager.startExact();
      const health = await this.healthFor(journal.oldVersion, this.readVerifiedJournal(), {
        capabilities: false,
      });
      const stateAfter = hashPreservedState(this.stateRoot, this.preservedLocations);
      if (health?.ok !== true || !preservedStateMatches(journal.stateBefore, stateAfter)) {
        throw Object.assign(new Error('Manual recovery health or state verification failed.'), {
          code: 'manual_recovery_unhealthy',
        });
      }
      const recoveredJournal = this.journal(request, 'rolled_back', {
        stateAfter,
        serviceStopped: false,
        activeVersion: journal.oldVersion,
        rollbackPointerRestored: true,
        oldServiceStartCompleted: true,
        manualRecoveryCompleted: true,
        mutationsDisabled: false,
        recoveryCommand: LINUX_HELPER_RECOVERY_COMMAND,
        preservedServiceState: 'healthy_recovered',
        authenticatedHealth: health.evidence || health,
      });
      const recovered = result(request, {
        updateGeneration: recoveredJournal.updateGeneration,
        journalState: 'rolled_back',
        currentVersion: journal.oldVersion,
        preservedServiceState: 'healthy_recovered',
      });
      this.writeResult(request.idempotencyKey, recovered);
      return recovered;
    } catch (error) {
      return this.recoveryRequired(this.readVerifiedJournal(), 'The fixed Linux recovery action could not prove a healthy version.', {
        manualRecoveryAttempted: true,
        recoveryFailureCode: error?.code || 'manual_recovery_failed',
      });
    }
  }

  async recover({ manual = false } = {}) {
    if (!existsSync(this.journalPath)) return null;
    const journal = this.readVerifiedJournal();
    const replay = this.readResults().results?.[journal.idempotencyKey];
    if (journal.state === 'committed') {
      if (replay) return replay;
      const completed = result(journal.request, {
        updateGeneration: journal.updateGeneration,
        journalState: 'committed',
        currentVersion: journal.newVersion,
        preservedServiceState: 'healthy_updated',
      });
      this.writeResult(journal.idempotencyKey, completed);
      return completed;
    }
    if (journal.state === 'rolled_back') {
      if (replay) return replay;
      const rolledBack = result(journal.request, {
        code: journal.failedCode || 'update_interrupted',
        updateGeneration: journal.updateGeneration,
        journalState: 'rolled_back',
        currentVersion: journal.oldVersion,
        preservedServiceState: journal.preservedServiceState || 'healthy_rolled_back',
      });
      this.writeResult(journal.idempotencyKey, rolledBack);
      return rolledBack;
    }
    if (journal.state === 'recovery_required') {
      return manual ? this.manualRecover(journal) : (replay || this.recoveryRequired(
        journal,
        'The Linux helper requires the fixed local recovery action.',
      ));
    }
    if (['preflight', 'downloading', 'verified', 'staged'].includes(journal.state)) {
      this.discardIncompleteStaging(journal.newVersion);
      const health = await this.healthFor(journal.oldVersion, journal, { capabilities: false });
      if (this.activeVersion() !== journal.oldVersion || health?.ok !== true) {
        return this.rollbackJournal(journal);
      }
      const stateAfter = hashPreservedState(this.stateRoot, this.preservedLocations);
      if (!preservedStateMatches(journal.stateBefore, stateAfter)) {
        return this.recoveryRequired(journal, 'Preserved authority state changed before activation.');
      }
      const recoveredJournal = this.journal(journal.request, 'rolled_back', {
        stateAfter,
        serviceStopped: false,
        activeVersion: journal.oldVersion,
        failedCode: 'update_interrupted',
        preservedServiceState: 'healthy_unchanged',
      });
      const recovered = result(journal.request, {
        code: 'update_interrupted',
        message: 'The interrupted update was discarded before activation.',
        updateGeneration: journal.request.expectedUpdateGeneration,
        journalState: recoveredJournal.state,
        currentVersion: journal.oldVersion,
        preservedServiceState: 'healthy_unchanged',
      });
      this.writeResult(journal.idempotencyKey, recovered);
      return recovered;
    }
    if (journal.state === 'activating') {
      if (journal.pointerSwitchCompleted !== true) return this.rollbackJournal(journal);
      await this.verifyRecoverableVersion(journal.newVersion, journal);
      let health = await this.healthFor(journal.newVersion, journal);
      if (health?.ok === true) return this.finishRecoveredCommit(journal, health);
      if (journal.newServiceStartAttempted !== true) {
        this.journal(journal.request, 'activating', { newServiceStartAttempted: true });
        await this.serviceManager.startExact();
        this.journal(journal.request, 'health_check', {
          newServiceStartCompleted: true,
          serviceStopped: false,
        });
        health = await this.healthFor(journal.newVersion, this.readVerifiedJournal());
        if (health?.ok === true) return this.finishRecoveredCommit(this.readVerifiedJournal(), health);
      }
      return this.rollbackJournal(this.readVerifiedJournal(), 'update_startup_failed');
    }
    if (journal.state === 'health_check') {
      await this.verifyRecoverableVersion(journal.newVersion, journal);
      const health = await this.healthFor(journal.newVersion, journal);
      if (health?.ok === true) return this.finishRecoveredCommit(journal, health);
      return this.rollbackJournal(journal, 'update_startup_failed');
    }
    if (journal.state === 'rolling_back') return this.rollbackJournal(journal, journal.failedCode);
    return this.recoveryRequired(journal, 'The durable update journal is not recoverable.');
  }

  async handle(request, authentication = {}) {
    const replay = this.readResults().results?.[request?.idempotencyKey];
    if (replay) return replay;
    let validated;
    let stopped = false;
    let oldVersion = null;
    let stateBefore = null;
    let nextGeneration = null;
    try {
      const checks = await this.preflight(request, authentication);
      validated = validateNodeUpdateRequestV1(request, {
        ...checks,
        authenticated: authentication.authenticated === true,
        authenticatedControllerNodeId: authentication.authenticatedControllerNodeId,
        localNodeId: checks.localNodeId,
        currentVersion: checks.currentVersion,
        updateGeneration: checks.updateGeneration,
        platform: this.platform,
        approvedReleaseOrigin: this.approvedReleaseOrigin,
      });
      nextGeneration = validated.expectedUpdateGeneration + 1;
      oldVersion = this.activeVersion();
      if (oldVersion !== validated.expectedCurrentVersion) {
        fail('update_generation_conflict', 'The active helper pointer changed before preflight.');
      }
      const oldVersionRoot = join(this.versionsRoot, oldVersion);
      this.packageVerifier(oldVersionRoot, { installed: true, recovery: false });
      const installedEvidence = await this.serviceManager.verifyInstalled?.(oldVersionRoot, {
        expectedVersion: oldVersion,
        expectedNodeId: validated.intendedNodeId,
      });
      const oldVersionEvidence = {
        verified: installedEvidence?.verified !== false,
        packageDigest: computePackageDigest(oldVersionRoot),
        manifestDigest: installedEvidence?.manifestDigest || null,
      };
      stateBefore = hashPreservedState(this.stateRoot, this.preservedLocations);
      this.journal(validated, 'preflight', {
        stateBefore,
        oldVersionEvidence,
        serviceStopped: false,
        serviceStopCompleted: false,
        pointerSwitchCompleted: false,
        newServiceStartAttempted: false,
        newServiceStartCompleted: false,
        healthCheckCompleted: false,
        commitCompleted: false,
        rollbackPointerRestored: false,
        oldServiceStartAttempted: false,
        oldServiceStartCompleted: false,
      });
      this.checkpoint('preflight_complete', { request: validated });
      this.journal(validated, 'downloading', { serviceStopped: false });
      this.checkpoint('download_started', { request: validated });
      const downloaded = await this.releaseClient.download(validated);
      const artifactRoot = assertNativeLinuxPath(resolve(downloaded.artifactRoot), 'artifact staging root');
      const packageDigest = computePackageDigest(artifactRoot);
      const manifest = downloaded.manifest;
      const verifiedManifest = verifySignedUpdateManifest(manifest, {
        trustedSigners: this.trustedSigners,
        expectedVersion: validated.targetVersion,
        currentProtocol: this.currentProtocol,
        platform: this.platform,
        installerVersion: this.installerVersion,
        packageDigest,
        approvedReleaseOrigin: this.approvedReleaseOrigin,
      });
      this.packageVerifier(artifactRoot, { manifest, verifiedManifest, staged: false });
      this.journal(validated, 'verified', {
        serviceStopped: false,
        manifestEvidence: verifiedManifest,
        signedManifest: manifest,
      });
      this.checkpoint('verified_before_staging', { request: validated });
      const stagedRoot = this.stage(artifactRoot, validated.targetVersion);
      this.packageVerifier(stagedRoot, { manifest, verifiedManifest, staged: true });
      await this.serviceManager.verifyStaged(stagedRoot, {
        expectedVersion: validated.targetVersion,
        expectedNodeId: validated.intendedNodeId,
        manifest,
      });
      this.journal(validated, 'staged', {
        serviceStopped: false,
        stagedVersion: validated.targetVersion,
      });
      this.checkpoint('staged_before_service_stop', { request: validated });
      await this.serviceManager.stopExact();
      stopped = true;
      this.journal(validated, 'activating', {
        serviceStopped: true,
        serviceStopCompleted: true,
        previousActiveVersion: oldVersion,
      });
      this.checkpoint('service_stopped_before_pointer_switch', { request: validated });
      await this.serviceManager.activateStaged?.(stagedRoot);
      this.activateVersion(validated.targetVersion);
      this.journal(validated, 'activating', {
        pointerSwitchCompleted: true,
        activeVersion: validated.targetVersion,
      });
      this.checkpoint('pointer_switched_before_new_service_start', { request: validated });
      this.journal(validated, 'activating', { newServiceStartAttempted: true });
      await this.serviceManager.startExact();
      this.journal(validated, 'health_check', {
        newServiceStartCompleted: true,
        serviceStopped: false,
      });
      this.checkpoint('new_service_started_before_health', { request: validated });
      const health = await this.serviceManager.authenticatedHealth({
        expectedVersion: validated.targetVersion,
        expectedNodeId: validated.intendedNodeId,
        expectedProtocol: {
          min: manifest.protocolMin,
          max: manifest.protocolMax,
        },
        expectedCapabilities: normalizeCapabilityVersions(manifest.capabilities),
      });
      if (health?.ok !== true) {
        fail('update_startup_failed', 'The new helper did not pass authenticated health.', {
          beforeServiceStop: false,
        });
      }
      this.journal(validated, 'health_check', {
        healthCheckCompleted: true,
        authenticatedHealth: health.evidence || health,
      });
      const stateAfter = hashPreservedState(this.stateRoot, this.preservedLocations);
      if (!preservedStateMatches(stateBefore, stateAfter)) {
        fail('preserved_state_changed', 'Authority-owned state changed during helper activation.', {
          beforeServiceStop: false,
        });
      }
      const committedJournal = this.journal(validated, 'committed', {
        stateBefore,
        stateAfter,
        serviceStopped: false,
        activeVersion: validated.targetVersion,
        authenticatedHealth: health.evidence || health,
        commitCompleted: true,
        preservedServiceState: 'healthy_updated',
        rollbackRetention: {
          ...ROLLBACK_RETENTION_POLICY,
          previousVersion: oldVersion,
          removalEligible: false,
        },
      });
      this.checkpoint('committed_before_result', { request: validated });
      const completed = result(validated, {
        updateGeneration: nextGeneration,
        journalState: committedJournal.state,
        currentVersion: validated.targetVersion,
        preservedServiceState: 'healthy_updated',
      });
      this.writeResult(validated.idempotencyKey, completed);
      return completed;
    } catch (error) {
      if (error?.simulateTermination === true) throw error;
      const safeRequest = validated || request || {};
      if (stopped && oldVersion) {
        this.journal(safeRequest, 'rolling_back', {
          serviceStopped: true,
          failedCode: error?.code || 'update_failed',
        });
        return this.rollbackJournal(this.readVerifiedJournal(), error?.code || 'update_startup_failed');
      }
      if (validated && stateBefore) {
        this.journal(validated, 'rolled_back', {
          updateGeneration: validated.expectedUpdateGeneration,
          stateBefore,
          stateAfter: hashPreservedState(this.stateRoot, this.preservedLocations),
          serviceStopped: false,
          activeVersion: this.activeVersion() || validated.expectedCurrentVersion,
          failedCode: error?.code || 'update_artifact_invalid',
          preservedServiceState: 'healthy_unchanged',
        });
      }
      const rejected = result(safeRequest, {
        code: error?.code || 'update_artifact_invalid',
        message: error?.message,
        retryable: error?.retryable === true,
        updateGeneration: safeRequest.expectedUpdateGeneration,
        journalState: readJson(this.journalPath, {})?.state || null,
        currentVersion: this.activeVersion() || safeRequest.expectedCurrentVersion,
        preservedServiceState: 'healthy_unchanged',
      });
      if (safeRequest.idempotencyKey) this.writeResult(safeRequest.idempotencyKey, rejected);
      return rejected;
    }
  }
}

export const __linuxNodeUpdaterTest = Object.freeze({
  canonicalJson,
  manifestPayload,
  sortedEntries,
});
