import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { loadConfig } from './config.js';
import {
  currentProjectAuthorityContext,
  isStableNodeId,
} from './project-authority.js';
import {
  PROJECT_OPERATION_CAPABILITIES,
  PROJECT_OPERATION_CAPABILITY_VERSION,
  PROJECT_OPERATION_ENVELOPE_VERSION,
  PROJECT_OPERATION_MUTATION_TYPES,
  PROJECT_OPERATION_PROTOCOL_MAX,
  PROJECT_OPERATION_PROTOCOL_MIN,
  PROJECT_OPERATION_READ_TYPES,
  PROJECT_OPERATION_TYPES,
} from './project-operation-types.js';
import { orbitDir } from './paths.js';
import { normalizeProjectRouting } from './project-routing.js';

export const PROJECT_OPERATION_MAX_PAYLOAD_BYTES = 256 * 1024;
export const PROJECT_OPERATION_MAX_RESULT_BYTES = 1024 * 1024;
export const PROJECT_OPERATION_JOURNAL_MAX_ENTRIES = 2_000;
export const PROJECT_OPERATION_JOURNAL_PATH = join(orbitDir, 'project-operation-journal-v1.json');

const OPAQUE_PROJECT_ID_RE = /^project_[0-9a-f-]{36}$/i;
const OPAQUE_REGISTRATION_ID_RE = /^registration_[0-9a-f-]{36}$/i;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
const ENVELOPE_FIELDS = new Set([
  'envelopeVersion',
  'requestId',
  'idempotencyId',
  'projectId',
  'registrationId',
  'expectedRegistrationRevision',
  'expectedRoutingGeneration',
  'intendedAuthorityNodeId',
  'requiredCapability',
  'protocolMin',
  'protocolMax',
  'capabilityVersion',
  'operationType',
  'payload',
]);
const FORBIDDEN_ENVELOPE_KEYS = new Set([
  'projectPath',
  'canonicalPath',
  'localPath',
  'windowsPath',
  'uncPath',
  'cwd',
  'workingDirectory',
  'rawCommand',
  'command',
  'commands',
  'commandLine',
  'shellCommand',
  'pid',
  'processId',
  'database',
  'dbPath',
  'secret',
  'secrets',
  'secretValue',
  'token',
  'password',
]);
const FORBIDDEN_RESULT_KEYS = new Set([
  'projectPath',
  'canonicalPath',
  'localPath',
  'windowsPath',
  'uncPath',
  'cwd',
  'workingDirectory',
  'pid',
  'processId',
  'database',
  'dbPath',
  'secret',
  'secrets',
  'secretValue',
  'token',
  'password',
]);
const MUTATION_CONCURRENCY_FIELDS = Object.freeze({
  'git.mutate': ['expectedHead'],
  'file.write': ['expectedDigest', 'expectedGeneration'],
  'file.delete': ['expectedDigest', 'expectedGeneration'],
  'pty.input': ['expectedGeneration'],
  'pty.resize': ['expectedGeneration'],
  'pty.close': ['expectedGeneration'],
  'server.start': ['expectedGeneration'],
  'server.stop': ['expectedGeneration'],
  'server.restart': ['expectedGeneration'],
  'release.start': ['expectedGeneration'],
  'release.cancel': ['expectedGeneration'],
  'settings.write': ['expectedGeneration'],
  'managed-command.write': ['expectedGeneration'],
  'release-command.write': ['expectedGeneration'],
});
const RELEASE_COMMAND_KEYS = new Set([
  'command',
  'commands',
  'commandSpec',
  'commandRecord',
  'executable',
  'args',
  'argv',
  'shell',
]);

export class ProjectOperationError extends Error {
  constructor(code, message, {
    retryable = false,
    reconcileRequired = false,
    status = null,
  } = {}) {
    super(message);
    this.name = 'ProjectOperationError';
    this.code = code;
    this.retryable = retryable;
    this.reconcileRequired = reconcileRequired;
    this.operationStatus = status;
  }
}

function fail(code, message, options) {
  throw new ProjectOperationError(code, message, options);
}

function boundedIdentifier(value, name) {
  const text = String(value || '').trim();
  if (!text || Buffer.byteLength(text, 'utf8') > 256 || !IDENTIFIER_RE.test(text)) {
    fail('protocol_incompatible', `${name} is invalid.`);
  }
  return text;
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

function isAbsoluteOrEscapingPath(value) {
  const text = String(value || '');
  return text.includes('\0')
    || text.includes('\\')
    || text.startsWith('/')
    || text.startsWith('//')
    || /^[A-Za-z]:/.test(text)
    || text.split('/').includes('..');
}

function isStructuredCommandConfiguration(operationType, commandRecordDepth) {
  return commandRecordDepth != null
    && (operationType === 'managed-command.write' || operationType === 'release-command.write');
}

function scanRequestPayload(value, operationType, key = null, depth = 0, commandRecordDepth = null) {
  if (depth > 16) fail('protocol_incompatible', 'The operation payload is too deeply nested.');
  const insideCommandRecord = isStructuredCommandConfiguration(operationType, commandRecordDepth);
  if (key && FORBIDDEN_ENVELOPE_KEYS.has(key) && !insideCommandRecord) {
    fail('protocol_incompatible', 'Executable authority cannot cross the project operation boundary.');
  }
  if (operationType === 'release.start' && key && RELEASE_COMMAND_KEYS.has(key)) {
    fail('protocol_incompatible', 'Release Dispatch payloads cannot carry commands.');
  }
  if (key === 'relativePath' && isAbsoluteOrEscapingPath(value)) {
    fail('file_revision_conflict', 'The project-relative path is invalid.');
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      scanRequestPayload(entry, operationType, null, depth + 1, commandRecordDepth);
    }
  } else if (value && typeof value === 'object') {
    for (const [childKey, entry] of Object.entries(value)) {
      scanRequestPayload(
        entry,
        operationType,
        childKey,
        depth + 1,
        childKey === 'commandRecord' ? depth + 1 : commandRecordDepth,
      );
    }
  } else if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > PROJECT_OPERATION_MAX_PAYLOAD_BYTES) {
    fail('protocol_incompatible', 'The operation payload contains an oversized value.');
  }
}

function scanResult(value, operationType, key = null, depth = 0, commandRecordDepth = null) {
  if (depth > 20) fail('result_too_large', 'The operation result is too deeply nested.');
  const insideCommandRecord = commandRecordDepth != null
    && (
      operationType === 'managed-command.read'
      || operationType === 'managed-command.write'
      || operationType === 'release-command.read'
      || operationType === 'release-command.write'
    );
  if (key && FORBIDDEN_RESULT_KEYS.has(key) && !insideCommandRecord) {
    fail('protocol_incompatible', 'Local authority state cannot cross the project operation boundary.');
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      scanResult(entry, operationType, null, depth + 1, commandRecordDepth);
    }
  } else if (value && typeof value === 'object') {
    for (const [childKey, entry] of Object.entries(value)) {
      scanResult(
        entry,
        operationType,
        childKey,
        depth + 1,
        childKey === 'commandRecord' ? depth + 1 : commandRecordDepth,
      );
    }
  }
}

export function projectOperationResult({
  requestId = null,
  projectId = null,
  authorityNodeId = null,
  status = 'completed',
  code = null,
  message = null,
  retryable = false,
  reconcileRequired = false,
  resource = null,
  outputCursor = null,
  data = null,
} = {}) {
  return {
    resultVersion: 1,
    requestId,
    projectId,
    authorityNodeId,
    status,
    code,
    error: code ? { code, message: String(message || 'The operation could not be completed.').slice(0, 1_024) } : null,
    retryable: retryable === true,
    reconcileRequired: reconcileRequired === true,
    resource,
    outputCursor,
    data,
  };
}

export function createProjectOperationEnvelopeV1({
  requestId = randomUUID(),
  idempotencyId = randomUUID(),
  projectId,
  registrationId,
  expectedRegistrationRevision,
  expectedRoutingGeneration = 1,
  intendedAuthorityNodeId,
  requiredCapability,
  operationType,
  payload = {},
  protocolMin = PROJECT_OPERATION_PROTOCOL_MIN,
  protocolMax = PROJECT_OPERATION_PROTOCOL_MAX,
  capabilityVersion = PROJECT_OPERATION_CAPABILITY_VERSION,
} = {}) {
  const expectedCapability = PROJECT_OPERATION_CAPABILITIES[operationType];
  const envelope = {
    envelopeVersion: PROJECT_OPERATION_ENVELOPE_VERSION,
    requestId: boundedIdentifier(requestId, 'requestId'),
    idempotencyId: boundedIdentifier(idempotencyId, 'idempotencyId'),
    projectId: String(projectId || '').trim(),
    registrationId: String(registrationId || '').trim(),
    expectedRegistrationRevision: Number(expectedRegistrationRevision),
    expectedRoutingGeneration: Number(expectedRoutingGeneration),
    intendedAuthorityNodeId: String(intendedAuthorityNodeId || '').trim().toLowerCase(),
    requiredCapability: requiredCapability || expectedCapability || null,
    protocolMin: Number(protocolMin),
    protocolMax: Number(protocolMax),
    capabilityVersion: Number(capabilityVersion),
    operationType,
    payload: payload && typeof payload === 'object' && !Array.isArray(payload) ? structuredClone(payload) : payload,
  };
  validateProjectOperationEnvelopeV1(envelope);
  return Object.freeze(envelope);
}

export function validateProjectOperationEnvelopeV1(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    fail('protocol_incompatible', 'The project operation envelope is invalid.');
  }
  if (Object.keys(envelope).some((key) => !ENVELOPE_FIELDS.has(key))) {
    fail('protocol_incompatible', 'The project operation envelope contains unsupported fields.');
  }
  if (envelope.envelopeVersion !== PROJECT_OPERATION_ENVELOPE_VERSION) {
    fail('protocol_incompatible', 'The project operation envelope version is incompatible.');
  }
  boundedIdentifier(envelope.requestId, 'requestId');
  boundedIdentifier(envelope.idempotencyId, 'idempotencyId');
  if (!OPAQUE_PROJECT_ID_RE.test(String(envelope.projectId || ''))) {
    fail('project_unregistered', 'The opaque project identity is invalid.');
  }
  if (!OPAQUE_REGISTRATION_ID_RE.test(String(envelope.registrationId || ''))) {
    fail('project_unregistered', 'The opaque registration identity is invalid.');
  }
  if (!Number.isSafeInteger(envelope.expectedRegistrationRevision)
    || envelope.expectedRegistrationRevision < 1) {
    fail('routing_conflict', 'The expected registration revision is invalid.');
  }
  if (!Number.isSafeInteger(envelope.expectedRoutingGeneration)
    || envelope.expectedRoutingGeneration < 1) {
    fail('routing_conflict', 'The expected routing generation is invalid.');
  }
  if (!isStableNodeId(envelope.intendedAuthorityNodeId)) {
    fail('project_routed_elsewhere', 'The intended authority identity is invalid.');
  }
  if (!PROJECT_OPERATION_TYPES.includes(envelope.operationType)) {
    fail('operation_unsupported', 'The project operation type is unsupported.');
  }
  const expectedCapability = PROJECT_OPERATION_CAPABILITIES[envelope.operationType];
  if (envelope.requiredCapability !== expectedCapability) {
    fail('capability_unsupported', 'The operation capability does not match its operation type.');
  }
  if (!Number.isInteger(envelope.protocolMin) || !Number.isInteger(envelope.protocolMax)
    || envelope.protocolMin > envelope.protocolMax
    || envelope.protocolMax < PROJECT_OPERATION_PROTOCOL_MIN
    || envelope.protocolMin > PROJECT_OPERATION_PROTOCOL_MAX
    || envelope.capabilityVersion !== PROJECT_OPERATION_CAPABILITY_VERSION) {
    fail('protocol_incompatible', 'The project operation protocol or capability version is incompatible.');
  }
  if (!envelope.payload || typeof envelope.payload !== 'object' || Array.isArray(envelope.payload)) {
    fail('protocol_incompatible', 'The operation payload must be an object.');
  }
  scanRequestPayload(envelope.payload, envelope.operationType);
  if (Buffer.byteLength(JSON.stringify(envelope.payload), 'utf8') > PROJECT_OPERATION_MAX_PAYLOAD_BYTES) {
    fail('protocol_incompatible', 'The operation payload exceeds its bound.');
  }
  const requiredConcurrency = MUTATION_CONCURRENCY_FIELDS[envelope.operationType];
  if (requiredConcurrency && !requiredConcurrency.some((key) => (
    envelope.payload[key] !== undefined && envelope.payload[key] !== null
  ))) {
    const code = envelope.operationType.startsWith('git.')
      ? 'git_revision_conflict'
      : (envelope.operationType.startsWith('file.') ? 'file_revision_conflict' : 'generation_conflict');
    fail(code, 'The mutation requires an expected authority generation.');
  }
  return envelope;
}

function findAuthorityRecord(config, projectId) {
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (project?.authority?.projectId === projectId) return { slug, project, record: project.authority };
  }
  return null;
}

export function resolveProjectOperationAuthority(envelope, {
  authenticated = false,
  authenticatedRequesterNodeId = null,
  localAuthority = currentProjectAuthorityContext(),
  loadConfigFn = loadConfig,
} = {}) {
  validateProjectOperationEnvelopeV1(envelope);
  if (!authenticated || !isStableNodeId(authenticatedRequesterNodeId)) {
    fail('authentication_failed', 'The project operation sender is not authenticated.');
  }
  const localNodeId = String(localAuthority?.authorityNodeId || '').trim().toLowerCase();
  if (!isStableNodeId(localNodeId)) {
    fail('cloned_node_state', 'The local authority identity is invalid.', { reconcileRequired: true });
  }
  if (localNodeId !== envelope.intendedAuthorityNodeId) {
    fail('project_routed_elsewhere', 'The request was delivered to the wrong project authority.');
  }
  const found = findAuthorityRecord(loadConfigFn(), envelope.projectId);
  if (!found) fail('project_unregistered', 'The project is not registered on this authority.');
  const { record } = found;
  if (record.authorityNodeId !== localNodeId) {
    fail('project_routed_elsewhere', 'The local project record belongs to another authority.');
  }
  if (record.registrationId !== envelope.registrationId) {
    fail('routing_conflict', 'The project registration identity is stale.', { reconcileRequired: true });
  }
  if (Number(record.registrationRevision) !== envelope.expectedRegistrationRevision) {
    fail('routing_conflict', 'The project registration revision is stale.', { reconcileRequired: true });
  }
  const routing = normalizeProjectRouting(record);
  if (routing.generation !== envelope.expectedRoutingGeneration) {
    fail('routing_conflict', 'The project routing generation is stale.', { reconcileRequired: true });
  }
  if (routing.state === 'recovery_required') {
    fail('routing_recovery_required', 'The project authority is locked for routing recovery.', {
      reconcileRequired: true,
    });
  }
  if (routing.committedAuthorityNodeId !== localNodeId) {
    fail('project_routed_elsewhere', 'The local node is fenced from project execution.', {
      reconcileRequired: true,
    });
  }
  if (routing.state !== 'active') {
    const finishingSourceRead = routing.state === 'prepared_source'
      && PROJECT_OPERATION_READ_TYPES.has(envelope.operationType);
    if (!finishingSourceRead) {
      fail('routing_conflict', 'The project authority is frozen for rerouting.', {
        retryable: true,
        reconcileRequired: true,
      });
    }
  }
  if (record.availability !== 'available') {
    fail('project_unavailable', 'The project is not available on its authority.', { retryable: true });
  }
  if (!Array.isArray(record.capabilities) || !record.capabilities.includes(envelope.requiredCapability)) {
    fail('capability_unsupported', 'The project authority does not provide the required capability.');
  }
  return Object.freeze({
    requestId: envelope.requestId,
    requesterNodeId: authenticatedRequesterNodeId,
    projectId: record.projectId,
    registrationId: record.registrationId,
    registrationRevision: Number(record.registrationRevision),
    routingGeneration: routing.generation,
    authorityNodeId: localNodeId,
    capability: envelope.requiredCapability,
    operationType: envelope.operationType,
    slug: found.slug,
    project: found.project,
    canonicalPath: record.canonicalPath,
  });
}

function emptyJournal() {
  return { schemaVersion: 1, entries: {} };
}

function readJournal(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed?.schemaVersion === 1 && parsed.entries && typeof parsed.entries === 'object') return parsed;
  } catch {
    // A missing journal has no completed deliveries to replay.
  }
  return emptyJournal();
}

function writeJournal(filePath, journal) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(journal, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, filePath);
}

export class ProjectOperationJournalV1 {
  constructor({
    filePath = PROJECT_OPERATION_JOURNAL_PATH,
    maxEntries = PROJECT_OPERATION_JOURNAL_MAX_ENTRIES,
    persist = true,
  } = {}) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.persist = persist;
    this.inFlight = new Map();
    this.memory = persist ? null : emptyJournal();
  }

  read() {
    return this.persist ? readJournal(this.filePath) : this.memory;
  }

  lookup(key, requestDigest) {
    const entry = this.read().entries[key];
    if (!entry) return null;
    if (entry.requestDigest !== requestDigest) {
      fail('idempotency_conflict', 'The idempotency identity was reused for a different request.');
    }
    return structuredClone(entry.result);
  }

  store(key, requestDigest, result) {
    const journal = this.read();
    journal.entries[key] = { requestDigest, result, completedSequence: Date.now() };
    const ordered = Object.entries(journal.entries)
      .sort((left, right) => Number(right[1].completedSequence) - Number(left[1].completedSequence));
    journal.entries = Object.fromEntries(ordered.slice(0, this.maxEntries));
    if (this.persist) writeJournal(this.filePath, journal);
  }
}

function resultFromError(error, envelope, authorityNodeId = null) {
  const code = error?.code || 'operation_failed';
  return projectOperationResult({
    requestId: envelope?.requestId || null,
    projectId: envelope?.projectId || null,
    authorityNodeId: authorityNodeId || envelope?.intendedAuthorityNodeId || null,
    status: error?.operationStatus || (
      code === 'node_offline' ? 'offline'
        : (code === 'operation_interrupted' || code === 'watch_interrupted' ? 'interrupted' : 'failed')
    ),
    code,
    message: error?.message || 'The authority could not complete the operation.',
    retryable: error?.retryable === true,
    reconcileRequired: error?.reconcileRequired === true,
  });
}

export class ProjectOperationAuthorityExecutorV1 {
  constructor({
    handlers = {},
    journal = new ProjectOperationJournalV1(),
    loadConfigFn = loadConfig,
    localAuthority,
    mutationGuard,
  } = {}) {
    this.handlers = new Map(Object.entries(handlers));
    this.journal = journal;
    this.loadConfigFn = loadConfigFn;
    this.localAuthority = localAuthority;
    this.mutationGuard = typeof mutationGuard === 'function' ? mutationGuard : null;
  }

  register(operationType, handler) {
    if (!PROJECT_OPERATION_TYPES.includes(operationType) || typeof handler !== 'function') {
      throw new TypeError('A supported project operation and handler are required.');
    }
    this.handlers.set(operationType, handler);
    return this;
  }

  hasActiveMutation(projectId) {
    for (const entry of this.journal.inFlight.values()) {
      if (entry.projectId === projectId && entry.mutation === true) return true;
    }
    return false;
  }

  async execute(envelope, authentication = {}) {
    let resolved = null;
    try {
      validateProjectOperationEnvelopeV1(envelope);
      if (PROJECT_OPERATION_MUTATION_TYPES.has(envelope.operationType)
        && this.mutationGuard
        && await this.mutationGuard(envelope) !== true) {
        fail('update_recovery_required', 'Project changes are disabled until Linux helper recovery completes.', {
          retryable: false,
          reconcileRequired: true,
        });
      }
      resolved = resolveProjectOperationAuthority(envelope, {
        ...authentication,
        localAuthority: this.localAuthority || currentProjectAuthorityContext(),
        loadConfigFn: this.loadConfigFn,
      });
      const key = PROJECT_OPERATION_READ_TYPES.has(envelope.operationType)
        ? `request:${envelope.requestId}`
        : `mutation:${envelope.idempotencyId}`;
      const requestDigest = digest(envelope);
      const stored = this.journal.lookup(key, requestDigest);
      if (stored) return stored;
      const pending = this.journal.inFlight.get(key);
      if (pending) {
        if (pending.requestDigest !== requestDigest) {
          fail('idempotency_conflict', 'The delivery identity is already in use.');
        }
        return pending.promise;
      }
      const promise = (async () => {
        const handler = this.handlers.get(envelope.operationType);
        if (!handler) fail('operation_unsupported', 'No local implementation is registered for this operation.');
        const localResult = await handler({
          envelope,
          payload: structuredClone(envelope.payload),
          authority: resolved,
        });
        const result = projectOperationResult({
          requestId: envelope.requestId,
          projectId: envelope.projectId,
          authorityNodeId: resolved.authorityNodeId,
          status: localResult?.status || 'completed',
          code: localResult?.code || null,
          message: localResult?.message || null,
          retryable: localResult?.retryable === true,
          reconcileRequired: localResult?.reconcileRequired === true,
          resource: localResult?.resource || null,
          outputCursor: localResult?.outputCursor ?? null,
          data: localResult?.data ?? localResult ?? null,
        });
        scanResult(result, envelope.operationType);
        if (Buffer.byteLength(JSON.stringify(result), 'utf8') > PROJECT_OPERATION_MAX_RESULT_BYTES) {
          fail('result_too_large', 'The operation result exceeds its bound.');
        }
        this.journal.store(key, requestDigest, result);
        return result;
      })().catch((error) => {
        const result = resultFromError(error, envelope, resolved?.authorityNodeId);
        if (resolved) this.journal.store(key, requestDigest, result);
        return result;
      }).finally(() => {
        this.journal.inFlight.delete(key);
      });
      this.journal.inFlight.set(key, {
        requestDigest,
        promise,
        projectId: envelope.projectId,
        mutation: PROJECT_OPERATION_MUTATION_TYPES.has(envelope.operationType),
      });
      return promise;
    } catch (error) {
      return resultFromError(error, envelope, resolved?.authorityNodeId);
    }
  }
}

export async function routeProjectOperationV1(envelope, {
  projection = null,
  localAuthorityNodeId = null,
  localExecutor = null,
  remoteTransport = null,
  compatibilityExecutor = null,
  authenticatedRequesterNodeId = null,
  authorityOnline = true,
} = {}) {
  try {
    validateProjectOperationEnvelopeV1(envelope);
    const projectionIsControllerOnly = projection?.authoritative === false
      || projection?.environment === 'wsl2';
    if (projectionIsControllerOnly) {
      if (projection.projectId !== envelope.projectId
        || projection.registrationId !== envelope.registrationId
        || projection.authorityNodeId !== envelope.intendedAuthorityNodeId) {
        fail('stale_projection', 'The controller projection is stale.', { reconcileRequired: true });
      }
      if (projection.routingState === 'recovery_required') {
        fail('routing_recovery_required', 'The project authority is locked for routing recovery.', {
          reconcileRequired: true,
        });
      }
      if (!authorityOnline || typeof remoteTransport !== 'function') {
        fail('node_offline', 'The project authority is offline.', { retryable: true });
      }
      return await remoteTransport(envelope);
    }
    if (envelope.intendedAuthorityNodeId === String(localAuthorityNodeId || '').toLowerCase()) {
      if (!localExecutor) fail('operation_unsupported', 'The local authority executor is unavailable.');
      return await localExecutor.execute(envelope, {
        authenticated: true,
        authenticatedRequesterNodeId,
      });
    }
    if (typeof compatibilityExecutor === 'function') {
      return await compatibilityExecutor(envelope);
    }
    fail('node_offline', 'The project authority is unavailable.', { retryable: true });
  } catch (error) {
    return resultFromError(error, envelope);
  }
}

export function isProjectOperationMutation(operationType) {
  return PROJECT_OPERATION_MUTATION_TYPES.has(operationType);
}
