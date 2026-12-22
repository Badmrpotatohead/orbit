import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { mutateConfig } from './config.js';
import { getSivantsNodeId } from './multi-node.js';
import { buildNodeMetadataV1, NODE_PROTOCOL_MAX, NODE_PROTOCOL_MIN } from './node-capabilities.js';
import {
  canonicalizeAuthorityProjectPath,
  currentProjectAuthorityContext,
  isStableNodeId,
  migrateProjectAuthorityRecords,
  PROJECT_SNAPSHOT_CAPABILITY,
} from './project-authority.js';
import { orbitDir } from './paths.js';
import { normalizeProjectRouting } from './project-routing.js';

export const PROJECT_SNAPSHOT_SCHEMA_VERSION = 1;
export const PROJECT_PROJECTION_SCHEMA_VERSION = 1;
export const OPERATION_RESULT_VERSION = 1;
export const PROJECT_SNAPSHOT_MAX_PROJECTS = 500;
export const PROJECT_SNAPSHOT_MAX_BYTES = 1024 * 1024;
export const PROJECT_PATH_DISPLAY_MAX_BYTES = 4096;
export const PROJECT_PROJECTION_TOMBSTONE_MS = 7 * 24 * 60 * 60 * 1000;
export const PROJECT_PROJECTION_CACHE_PATH = join(orbitDir, 'controller-project-projections-v1.json');

const PROJECT_SNAPSHOT_REQUEST_FIELDS = new Set([
  'schemaVersion',
  'requestId',
  'requesterNodeId',
  'intendedAuthorityNodeId',
  'requiredCapability',
  'protocolMin',
  'protocolMax',
  'lastObservedProjectionGeneration',
]);
const PROJECTION_FIELDS = Object.freeze([
  'schemaVersion',
  'projectId',
  'registrationId',
  'displayName',
  'slug',
  'authorityNodeId',
  'authorityDisplayLabel',
  'platform',
  'environment',
  'pathDisplay',
  'availability',
  'capabilities',
  'registrationRevision',
  'commandBindingRevision',
  'routingGeneration',
  'routingState',
  'portabilityState',
  'projectionGeneration',
  'observedConnectionGeneration',
]);
const FORBIDDEN_PROJECTION_KEYS = new Set([
  'canonicalPath',
  'path',
  'command',
  'commands',
  'args',
  'executable',
  'environmentValues',
  'env',
  'secrets',
  'secret',
  'pid',
  'process',
  'processTree',
  'database',
  'db',
  'queue',
  'queueRows',
  'serverState',
  'buildState',
]);

export class ProjectSnapshotError extends Error {
  constructor(code, message, { retryable = false, reconcileRequired = false } = {}) {
    super(message);
    this.name = 'ProjectSnapshotError';
    this.code = code;
    this.retryable = retryable;
    this.reconcileRequired = reconcileRequired;
  }
}

export function operationResult({
  requestId = null,
  authorityNodeId = null,
  status = 'completed',
  code = null,
  message = null,
  retryable = false,
  reconcileRequired = false,
} = {}) {
  return {
    resultVersion: OPERATION_RESULT_VERSION,
    requestId,
    authorityNodeId,
    status,
    code,
    error: code ? { code, message: message || 'The operation could not be completed.' } : null,
    retryable: retryable === true,
    reconcileRequired: reconcileRequired === true,
  };
}

function fail(code, message, options) {
  throw new ProjectSnapshotError(code, message, options);
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
}

function boundedString(value, maxBytes, code) {
  const text = String(value || '');
  if (!text || Buffer.byteLength(text, 'utf8') > maxBytes) fail(code, 'A bounded identifier is invalid.');
  return text;
}

export function validateProjectSnapshotRequest(request, {
  authenticated = false,
  authenticatedRequesterNodeId = null,
  localAuthorityNodeId,
} = {}) {
  if (!authenticated) fail('authentication_failed', 'Snapshot authentication failed.');
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    fail('protocol_incompatible', 'The snapshot request is invalid.');
  }
  const unknown = Object.keys(request).filter((key) => !PROJECT_SNAPSHOT_REQUEST_FIELDS.has(key));
  if (unknown.length) fail('protocol_incompatible', 'The snapshot request contains unsupported fields.');
  if (request.schemaVersion !== PROJECT_SNAPSHOT_SCHEMA_VERSION) {
    fail('protocol_incompatible', 'The snapshot protocol version is incompatible.');
  }
  const requestId = boundedString(request.requestId, 256, 'protocol_incompatible');
  const requesterNodeId = String(authenticatedRequesterNodeId || '').trim().toLowerCase();
  if (!isStableNodeId(requesterNodeId) || requesterNodeId !== String(request.requesterNodeId || '').trim().toLowerCase()) {
    fail('authentication_failed', 'The authenticated requester identity does not match the request.');
  }
  const intended = String(request.intendedAuthorityNodeId || '').trim().toLowerCase();
  if (!isStableNodeId(intended) || intended !== String(localAuthorityNodeId || '').trim().toLowerCase()) {
    fail('project_routed_elsewhere', 'The snapshot was addressed to a different authority.');
  }
  if (request.requiredCapability !== PROJECT_SNAPSHOT_CAPABILITY) {
    fail('capability_unsupported', 'The required project snapshot capability is not available.');
  }
  const minimum = Number(request.protocolMin);
  const maximum = Number(request.protocolMax);
  if (!Number.isInteger(minimum) || !Number.isInteger(maximum)
    || maximum < NODE_PROTOCOL_MIN || minimum > NODE_PROTOCOL_MAX || minimum > maximum) {
    fail('protocol_incompatible', 'The snapshot protocol range is incompatible.');
  }
  return {
    requestId,
    requesterNodeId,
    intendedAuthorityNodeId: intended,
    negotiatedProtocol: Math.min(maximum, NODE_PROTOCOL_MAX),
  };
}

function authoritySnapshotTransaction(config, {
  authority,
  pathValidation,
} = {}) {
  const migrated = migrateProjectAuthorityRecords(config, { authority, pathValidation });
  if (migrated.failures.length) {
    const failure = migrated.failures[0];
    fail(failure.code, 'One or more project registrations could not be safely projected.');
  }
  const records = [...migrated.records].sort((left, right) => left.projectId.localeCompare(right.projectId));
  if (records.length > PROJECT_SNAPSHOT_MAX_PROJECTS) {
    fail('snapshot_incomplete', 'The project snapshot exceeds the project limit.');
  }
  const registryDigest = digest(records);
  const previous = config.projectSnapshotState?.schemaVersion === 1
    ? config.projectSnapshotState
    : null;
  const projectionGeneration = previous?.registryDigest === registryDigest
    ? Math.max(1, Number(previous.projectionGeneration) || 1)
    : Math.max(0, Number(previous?.projectionGeneration) || 0) + 1;
  config.projectSnapshotState = {
    schemaVersion: 1,
    projectionGeneration,
    registryDigest,
  };
  return { records, projectionGeneration, registryDigest };
}

export function createProjectSnapshot(request, {
  authenticated = false,
  authenticatedRequesterNodeId = null,
  authority = currentProjectAuthorityContext(),
  connectionGeneration = 0,
  authorityDisplayLabel = null,
  mutateConfigFn = mutateConfig,
  pathValidation,
} = {}) {
  try {
    const validated = validateProjectSnapshotRequest(request, {
      authenticated,
      authenticatedRequesterNodeId,
      localAuthorityNodeId: authority.authorityNodeId,
    });
    const transaction = mutateConfigFn((config) => authoritySnapshotTransaction(config, {
      authority,
      pathValidation,
    })).result;
    const nodeMetadata = buildNodeMetadataV1({
      connectionGeneration,
      negotiatedProtocol: validated.negotiatedProtocol,
      displayLabel: authorityDisplayLabel,
      runtimeMode: authority.environment === 'wsl2'
        ? { kind: 'wsl-node', nodeId: authority.authorityNodeId }
        : { kind: 'desktop' },
      nodeId: authority.authorityNodeId,
      platform: authority.platform,
    });
    const response = {
      schemaVersion: PROJECT_SNAPSHOT_SCHEMA_VERSION,
      requestId: validated.requestId,
      authorityNodeId: authority.authorityNodeId,
      connectionGeneration: Math.max(0, Number(connectionGeneration) || 0),
      projectionGeneration: transaction.projectionGeneration,
      complete: true,
      projectCount: transaction.records.length,
      projects: transaction.records,
      protocol: {
        min: NODE_PROTOCOL_MIN,
        max: NODE_PROTOCOL_MAX,
        negotiated: validated.negotiatedProtocol,
      },
      capability: PROJECT_SNAPSHOT_CAPABILITY,
      nodeMetadata,
      result: operationResult({
        requestId: validated.requestId,
        authorityNodeId: authority.authorityNodeId,
      }),
    };
    if (Buffer.byteLength(JSON.stringify(response), 'utf8') > PROJECT_SNAPSHOT_MAX_BYTES) {
      fail('snapshot_incomplete', 'The project snapshot exceeds the output limit.');
    }
    return response;
  } catch (error) {
    const code = error?.code || 'project_unavailable';
    return {
      schemaVersion: PROJECT_SNAPSHOT_SCHEMA_VERSION,
      requestId: request?.requestId || null,
      authorityNodeId: authority?.authorityNodeId || null,
      connectionGeneration: Math.max(0, Number(connectionGeneration) || 0),
      projectionGeneration: null,
      complete: false,
      projectCount: 0,
      projects: [],
      protocol: { min: NODE_PROTOCOL_MIN, max: NODE_PROTOCOL_MAX, negotiated: null },
      capability: PROJECT_SNAPSHOT_CAPABILITY,
      result: operationResult({
        requestId: request?.requestId || null,
        authorityNodeId: authority?.authorityNodeId || null,
        status: 'failed',
        code,
        message: 'The project snapshot could not be returned.',
        retryable: error?.retryable === true,
        reconcileRequired: error?.reconcileRequired === true,
      }),
    };
  }
}

function emptyProjectionStore() {
  return {
    schemaVersion: PROJECT_PROJECTION_SCHEMA_VERSION,
    authorities: {},
    records: {},
    tombstones: {},
  };
}

function readProjectionStore(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed?.schemaVersion === PROJECT_PROJECTION_SCHEMA_VERSION) return parsed;
  } catch {
    // A disposable cache can be rebuilt from an authenticated complete snapshot.
  }
  return emptyProjectionStore();
}

function writeProjectionStore(filePath, store) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, filePath);
}

function assertNoExecutableAuthority(value, key = null) {
  if (key && FORBIDDEN_PROJECTION_KEYS.has(key)) {
    fail('snapshot_incomplete', 'Executable authority is forbidden in controller projection data.');
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertNoExecutableAuthority(entry);
  } else if (value && typeof value === 'object') {
    for (const [childKey, entry] of Object.entries(value)) {
      assertNoExecutableAuthority(entry, childKey);
    }
  }
}

function toProjection(record, snapshot, authorityDisplayLabel) {
  const pathDisplay = boundedString(
    record.canonicalPath,
    PROJECT_PATH_DISPLAY_MAX_BYTES,
    'snapshot_incomplete',
  );
  if (snapshot.nodeMetadata?.environment === 'wsl2') {
    canonicalizeAuthorityProjectPath(pathDisplay, {
      platform: 'linux',
      environment: 'wsl2',
      realpath: (value) => value,
      lstat: () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      statfs: () => ({ type: 0xef53 }),
    });
  }
  const routing = normalizeProjectRouting(record);
  const projection = {
    schemaVersion: PROJECT_PROJECTION_SCHEMA_VERSION,
    projectId: boundedString(record.projectId, 256, 'snapshot_incomplete'),
    registrationId: boundedString(record.registrationId, 256, 'snapshot_incomplete'),
    displayName: boundedString(record.displayName, 512, 'snapshot_incomplete'),
    slug: boundedString(record.slug, 256, 'snapshot_incomplete'),
    authorityNodeId: snapshot.authorityNodeId,
    authorityDisplayLabel: String(authorityDisplayLabel || snapshot.nodeMetadata?.displayLabel || '').slice(0, 512),
    platform: snapshot.nodeMetadata?.platform || null,
    environment: snapshot.nodeMetadata?.environment || null,
    pathDisplay,
    availability: record.availability,
    capabilities: Array.isArray(record.capabilities) ? [...record.capabilities].slice(0, 64) : [],
    registrationRevision: Number(record.registrationRevision),
    commandBindingRevision: Number(record.commandBindingRevision),
    routingGeneration: routing.generation,
    routingState: routing.state,
    portabilityState: routing.portabilityState || null,
    projectionGeneration: Number(snapshot.projectionGeneration),
    observedConnectionGeneration: Number(snapshot.connectionGeneration),
  };
  if (Object.keys(projection).some((key) => !PROJECTION_FIELDS.includes(key))) {
    fail('snapshot_incomplete', 'The controller projection shape is invalid.');
  }
  assertNoExecutableAuthority(projection);
  return projection;
}

export class ProjectProjectionStore {
  constructor({
    filePath = PROJECT_PROJECTION_CACHE_PATH,
    now = () => Date.now(),
  } = {}) {
    this.filePath = filePath;
    this.now = now;
  }

  read() {
    return readProjectionStore(this.filePath);
  }

  applySnapshot(snapshot, {
    authenticated = false,
    authenticatedAuthorityNodeId = null,
    authorityDisplayLabel = null,
  } = {}) {
    const requestId = snapshot?.requestId || null;
    try {
      if (!authenticated) fail('authentication_failed', 'Snapshot authentication failed.');
      if (!snapshot || snapshot.schemaVersion !== PROJECT_SNAPSHOT_SCHEMA_VERSION) {
        fail('protocol_incompatible', 'The snapshot response version is unsupported.');
      }
      const authorityNodeId = String(snapshot.authorityNodeId || '').trim().toLowerCase();
      if (!isStableNodeId(authorityNodeId)
        || authorityNodeId !== String(authenticatedAuthorityNodeId || '').trim().toLowerCase()) {
        fail('authentication_failed', 'The snapshot authority does not match the authenticated peer.');
      }
      if (snapshot.capability !== PROJECT_SNAPSHOT_CAPABILITY) {
        fail('capability_unsupported', 'The peer did not negotiate project snapshots.');
      }
      if (snapshot.result?.status !== 'completed' || snapshot.complete !== true) {
        const code = snapshot.result?.code || 'snapshot_incomplete';
        this.markUnavailable(authorityNodeId, code, {
          retryable: snapshot.result?.retryable === true,
          reconcileRequired: snapshot.result?.reconcileRequired === true,
        });
        fail(code, 'The authority did not return a complete project snapshot.', {
          retryable: snapshot.result?.retryable === true,
          reconcileRequired: snapshot.result?.reconcileRequired === true,
        });
      }
      if (!Array.isArray(snapshot.projects)
        || snapshot.projects.length !== Number(snapshot.projectCount)
        || snapshot.projects.length > PROJECT_SNAPSHOT_MAX_PROJECTS
        || Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > PROJECT_SNAPSHOT_MAX_BYTES) {
        fail('snapshot_incomplete', 'The project snapshot is incomplete or oversized.');
      }
      const store = this.read();
      const previousAuthority = store.authorities[authorityNodeId] || null;
      const connectionGeneration = Number(snapshot.connectionGeneration);
      const projectionGeneration = Number(snapshot.projectionGeneration);
      if (!Number.isInteger(connectionGeneration) || connectionGeneration < 0
        || !Number.isInteger(projectionGeneration) || projectionGeneration < 1) {
        fail('projection_generation_conflict', 'The projection generation is invalid.');
      }
      if (previousAuthority
        && connectionGeneration < Number(previousAuthority.connectionGeneration || 0)) {
        fail('stale_projection', 'The snapshot connection generation is stale.');
      }
      if (previousAuthority
        && connectionGeneration === Number(previousAuthority.connectionGeneration || 0)
        && projectionGeneration < Number(previousAuthority.projectionGeneration || 0)) {
        fail('stale_projection', 'The project snapshot generation is stale.');
      }

      const next = structuredClone(store);
      const distroMetadataId = String(snapshot.nodeMetadata?.distroMetadataId || '').slice(0, 256) || null;
      if (distroMetadataId) {
        for (const [priorNodeId, priorAuthority] of Object.entries(next.authorities)) {
          if (priorNodeId === authorityNodeId || priorAuthority.distroMetadataId !== distroMetadataId) continue;
          next.authorities[priorNodeId] = {
            ...priorAuthority,
            freshness: 'stale',
            compatibility: 'node_replaced',
            replacementNodeId: authorityNodeId,
            lastResult: operationResult({
              authorityNodeId: priorNodeId,
              status: 'failed',
              code: 'node_replaced',
              message: 'The project authority was reset or replaced.',
              reconcileRequired: true,
            }),
          };
          for (const projection of Object.values(next.records)) {
            if (projection.authorityNodeId === priorNodeId) projection.availability = 'node_replaced';
          }
        }
      }
      const receivedIds = new Set();
      for (const record of snapshot.projects) {
        assertNoExecutableAuthority(
          Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'canonicalPath')),
        );
        const projection = toProjection(record, snapshot, authorityDisplayLabel);
        const existing = next.records[projection.projectId];
        if (projection.routingState === 'standby'
          && existing
          && existing.authorityNodeId !== projection.authorityNodeId
          && Number(existing.routingGeneration || 1) >= projection.routingGeneration) {
          receivedIds.add(projection.projectId);
          continue;
        }
        if (existing
          && (existing.authorityNodeId !== projection.authorityNodeId
            || existing.registrationId !== projection.registrationId)
          && Number(existing.routingGeneration || 1) >= projection.routingGeneration
          && Number(existing.projectionGeneration) >= projectionGeneration) {
          fail('projection_generation_conflict', 'A project projection conflicts with an existing authority.');
        }
        if (existing && existing.authorityNodeId !== projection.authorityNodeId
          && projection.routingState === 'active'
          && projection.routingGeneration > Number(existing.routingGeneration || 1)) {
          next.tombstones[`${projection.projectId}:${existing.authorityNodeId}`] = {
            projection: {
              ...existing,
              availability: 'rerouted',
              routingState: 'standby',
            },
            missingSinceGeneration: projectionGeneration,
            removeAfter: this.now() + PROJECT_PROJECTION_TOMBSTONE_MS,
          };
        }
        next.records[projection.projectId] = projection;
        delete next.tombstones[projection.projectId];
        receivedIds.add(projection.projectId);
      }
      for (const [projectId, existing] of Object.entries(next.records)) {
        if (existing.authorityNodeId !== authorityNodeId || receivedIds.has(projectId)) continue;
        next.tombstones[projectId] = {
          projection: { ...existing, availability: 'unregistered' },
          missingSinceGeneration: projectionGeneration,
          removeAfter: this.now() + PROJECT_PROJECTION_TOMBSTONE_MS,
        };
        delete next.records[projectId];
      }
      for (const [projectId, tombstone] of Object.entries(next.tombstones)) {
        if (tombstone.projection?.authorityNodeId === authorityNodeId
          && Number(tombstone.removeAfter) <= this.now()) {
          delete next.tombstones[projectId];
        }
      }
      next.authorities[authorityNodeId] = {
        authorityNodeId,
        connectionGeneration,
        projectionGeneration,
        freshness: 'current',
        compatibility: 'compatible',
        distroMetadataId,
        distributionInstance: String(snapshot.nodeMetadata?.distributionInstance || '').slice(0, 128) || null,
        lastResult: snapshot.result,
      };
      writeProjectionStore(this.filePath, next);
      return operationResult({ requestId, authorityNodeId });
    } catch (error) {
      return operationResult({
        requestId,
        authorityNodeId: snapshot?.authorityNodeId || authenticatedAuthorityNodeId || null,
        status: 'failed',
        code: error?.code || 'snapshot_incomplete',
        message: 'The controller projection was not updated.',
        retryable: error?.retryable === true,
        reconcileRequired: error?.reconcileRequired === true,
      });
    }
  }

  markUnavailable(authorityNodeId, code = 'node_offline', {
    retryable = true,
    reconcileRequired = false,
  } = {}) {
    if (!isStableNodeId(authorityNodeId)) return false;
    const store = this.read();
    const prior = store.authorities[authorityNodeId] || {
      authorityNodeId,
      connectionGeneration: 0,
      projectionGeneration: 0,
    };
    store.authorities[authorityNodeId] = {
      ...prior,
      freshness: 'stale',
      lastResult: operationResult({
        authorityNodeId,
        status: 'failed',
        code,
        message: 'The authority snapshot is unavailable.',
        retryable,
        reconcileRequired,
      }),
    };
    writeProjectionStore(this.filePath, store);
    return true;
  }

  markNodeReplaced(oldAuthorityNodeId, replacementNodeId) {
    if (!isStableNodeId(oldAuthorityNodeId) || !isStableNodeId(replacementNodeId)
      || oldAuthorityNodeId === replacementNodeId) return false;
    const store = this.read();
    const prior = store.authorities[oldAuthorityNodeId];
    if (!prior) return false;
    store.authorities[oldAuthorityNodeId] = {
      ...prior,
      freshness: 'stale',
      compatibility: 'node_replaced',
      replacementNodeId,
      lastResult: operationResult({
        authorityNodeId: oldAuthorityNodeId,
        status: 'failed',
        code: 'node_replaced',
        message: 'The project authority was reset or replaced.',
        reconcileRequired: true,
      }),
    };
    for (const projection of Object.values(store.records)) {
      if (projection.authorityNodeId === oldAuthorityNodeId) projection.availability = 'node_replaced';
    }
    writeProjectionStore(this.filePath, store);
    return true;
  }

  publicState() {
    const store = this.read();
    return {
      schemaVersion: PROJECT_PROJECTION_SCHEMA_VERSION,
      authoritative: false,
      cacheLocation: 'controller-project-projections-v1.json',
      authorities: Object.values(store.authorities),
      projects: Object.values(store.records),
      tombstones: Object.values(store.tombstones).map((entry) => entry.projection),
    };
  }
}

export function createProjectSnapshotRequest(targetNodeId, {
  requesterNodeId = getSivantsNodeId(),
  requestId = randomUUID(),
  lastObservedProjectionGeneration = 0,
} = {}) {
  return {
    schemaVersion: PROJECT_SNAPSHOT_SCHEMA_VERSION,
    requestId,
    requesterNodeId,
    intendedAuthorityNodeId: targetNodeId,
    requiredCapability: PROJECT_SNAPSHOT_CAPABILITY,
    protocolMin: NODE_PROTOCOL_MIN,
    protocolMax: NODE_PROTOCOL_MAX,
    lastObservedProjectionGeneration: Math.max(0, Number(lastObservedProjectionGeneration) || 0),
  };
}
