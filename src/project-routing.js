import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { loadConfig, saveConfig } from './config.js';
import {
  currentProjectAuthorityContext,
  canonicalizeAuthorityProjectPath,
  isStableNodeId,
} from './project-authority.js';
import { validateCommandSpecV1 } from './direct-command-engine.js';
import { orbitDir } from './paths.js';
import { PROJECT_ROUTING_CAPABILITY } from './project-routing-readiness.js';

export const PROJECT_ROUTING_SCHEMA_VERSION = 1;
export const PROJECT_ROUTING_PROTOCOL_MIN = 1;
export const PROJECT_ROUTING_PROTOCOL_MAX = 1;
export const PROJECT_ROUTING_JOURNAL_PATH = join(orbitDir, 'project-routing-journal-v1.json');
export const PROJECT_ROUTING_PARTICIPANT_PATH = join(orbitDir, 'project-routing-participant-v1.json');

const PROJECT_ID_RE = /^project_[0-9a-f-]{36}$/i;
const REGISTRATION_ID_RE = /^registration_[0-9a-f-]{36}$/i;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
const ACTIONS = new Set(['prepare', 'commit', 'rollback', 'recover', 'inspect']);
const ROLES = new Set(['source', 'target']);
const MUTATION_STATES = new Set([
  'preparing_source',
  'preparing_target',
  'prepared_source',
  'prepared_target',
  'recovery_required',
]);

export class ProjectRoutingError extends Error {
  constructor(code, message, {
    retryable = false,
    reconcileRequired = false,
    stage = null,
  } = {}) {
    super(message);
    this.name = 'ProjectRoutingError';
    this.code = code;
    this.retryable = retryable;
    this.reconcileRequired = reconcileRequired;
    this.stage = stage;
  }
}

function fail(code, message, options) {
  throw new ProjectRoutingError(code, message, options);
}

function boundedId(value, field) {
  const text = String(value || '').trim();
  if (!IDENTIFIER_RE.test(text)) fail('protocol_incompatible', `${field} is invalid.`);
  return text;
}

function atomicJsonWrite(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, filePath);
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return structuredClone(fallback);
  }
}

function routingResult({
  request,
  status = 'completed',
  code = null,
  message = null,
  state = null,
  generation = null,
  authorityNodeId = null,
  retryable = false,
  reconcileRequired = false,
  portability = null,
  validation = null,
} = {}) {
  return {
    resultVersion: 1,
    transactionId: request?.transactionId || null,
    idempotencyKey: request?.idempotencyKey || null,
    projectId: request?.projectId || null,
    action: request?.action || null,
    status,
    code,
    error: code ? { code, message: String(message || code).slice(0, 1024) } : null,
    state,
    routingGeneration: generation,
    authorityNodeId,
    retryable: retryable === true,
    reconcileRequired: reconcileRequired === true,
    portability,
    ...(validation ? { validation } : {}),
  };
}

export function normalizeProjectRouting(record) {
  const existing = record?.routing;
  if (existing?.schemaVersion === PROJECT_ROUTING_SCHEMA_VERSION
    && Number.isSafeInteger(existing.generation)
    && existing.generation >= 1
    && isStableNodeId(existing.committedAuthorityNodeId)) {
    return structuredClone(existing);
  }
  return {
    schemaVersion: PROJECT_ROUTING_SCHEMA_VERSION,
    generation: 1,
    committedAuthorityNodeId: String(record?.authorityNodeId || '').trim().toLowerCase(),
    state: 'active',
    transactionId: null,
    portabilityState: 'local',
  };
}

export function createProjectRoutingRegistrationState({
  generation = 1,
  committedAuthorityNodeId,
  active = false,
  portabilityState = 'pending',
} = {}) {
  if (!Number.isSafeInteger(generation) || generation < 1 || !isStableNodeId(committedAuthorityNodeId)) {
    fail('routing_conflict', 'The routing registration state is invalid.');
  }
  return {
    schemaVersion: PROJECT_ROUTING_SCHEMA_VERSION,
    generation,
    committedAuthorityNodeId: committedAuthorityNodeId.toLowerCase(),
    state: active ? 'active' : 'standby',
    transactionId: null,
    portabilityState,
  };
}

export function createProjectRoutingRequestV1({
  action,
  role,
  transactionId = randomUUID(),
  idempotencyKey = randomUUID(),
  projectId,
  sourceNodeId,
  targetNodeId,
  sourceRegistrationId,
  sourceRegistrationRevision,
  targetRegistrationId,
  targetRegistrationRevision,
  expectedRoutingGeneration,
  proposedRoutingGeneration = Number(expectedRoutingGeneration) + 1,
  controllerNodeId,
  requiredCapabilities = [],
  protocolMin = PROJECT_ROUTING_PROTOCOL_MIN,
  protocolMax = PROJECT_ROUTING_PROTOCOL_MAX,
} = {}) {
  const request = {
    schemaVersion: PROJECT_ROUTING_SCHEMA_VERSION,
    capability: PROJECT_ROUTING_CAPABILITY,
    protocolMin,
    protocolMax,
    action,
    role,
    transactionId: boundedId(transactionId, 'transactionId'),
    idempotencyKey: boundedId(idempotencyKey, 'idempotencyKey'),
    projectId: String(projectId || '').trim(),
    sourceNodeId: String(sourceNodeId || '').trim().toLowerCase(),
    targetNodeId: String(targetNodeId || '').trim().toLowerCase(),
    sourceRegistrationId: String(sourceRegistrationId || '').trim(),
    sourceRegistrationRevision: Number(sourceRegistrationRevision),
    targetRegistrationId: String(targetRegistrationId || '').trim(),
    targetRegistrationRevision: Number(targetRegistrationRevision),
    expectedRoutingGeneration: Number(expectedRoutingGeneration),
    proposedRoutingGeneration: Number(proposedRoutingGeneration),
    controllerNodeId: String(controllerNodeId || '').trim().toLowerCase(),
    requiredCapabilities: Array.isArray(requiredCapabilities)
      ? [...new Set(requiredCapabilities.map((value) => String(value || '').trim()))]
      : requiredCapabilities,
  };
  validateProjectRoutingRequestV1(request);
  return Object.freeze(request);
}

export function validateProjectRoutingRequestV1(request) {
  const allowed = new Set([
    'schemaVersion', 'capability', 'protocolMin', 'protocolMax', 'action', 'role',
    'transactionId', 'idempotencyKey', 'projectId', 'sourceNodeId', 'targetNodeId',
    'sourceRegistrationId', 'sourceRegistrationRevision', 'targetRegistrationId',
    'targetRegistrationRevision', 'expectedRoutingGeneration',
    'proposedRoutingGeneration', 'controllerNodeId',
    'requiredCapabilities',
  ]);
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).some((key) => !allowed.has(key))) {
    fail('protocol_incompatible', 'The routing request is invalid.');
  }
  if (request.schemaVersion !== 1 || request.capability !== PROJECT_ROUTING_CAPABILITY
    || !Number.isInteger(request.protocolMin) || !Number.isInteger(request.protocolMax)
    || request.protocolMin > request.protocolMax
    || request.protocolMax < PROJECT_ROUTING_PROTOCOL_MIN
    || request.protocolMin > PROJECT_ROUTING_PROTOCOL_MAX) {
    fail('protocol_incompatible', 'The project routing protocol is incompatible.');
  }
  if (!ACTIONS.has(request.action) || !ROLES.has(request.role)) {
    fail('protocol_incompatible', 'The routing action or role is invalid.');
  }
  boundedId(request.transactionId, 'transactionId');
  boundedId(request.idempotencyKey, 'idempotencyKey');
  if (!PROJECT_ID_RE.test(request.projectId)
    || !REGISTRATION_ID_RE.test(request.sourceRegistrationId)
    || !REGISTRATION_ID_RE.test(request.targetRegistrationId)) {
    fail('project_unregistered', 'The opaque project registration is invalid.');
  }
  if (!isStableNodeId(request.sourceNodeId) || !isStableNodeId(request.targetNodeId)
    || request.sourceNodeId === request.targetNodeId || !isStableNodeId(request.controllerNodeId)) {
    fail('routing_conflict', 'The routing identities are invalid.');
  }
  if (!Array.isArray(request.requiredCapabilities)
    || request.requiredCapabilities.length > 64
    || request.requiredCapabilities.some((value) => !/^project-[a-z0-9-]{1,128}$/.test(value))) {
    fail('capability_unsupported', 'The required project capability set is invalid.');
  }
  for (const value of [request.sourceRegistrationRevision, request.targetRegistrationRevision]) {
    if (!Number.isSafeInteger(value) || value < 1) fail('routing_conflict', 'A registration revision is invalid.');
  }
  if (!Number.isSafeInteger(request.expectedRoutingGeneration)
    || request.expectedRoutingGeneration < 1
    || request.proposedRoutingGeneration !== request.expectedRoutingGeneration + 1) {
    fail('routing_conflict', 'The routing generation is stale.');
  }
  return request;
}

function findProject(config, projectId) {
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (project?.authority?.projectId === projectId) return { slug, project, record: project.authority };
  }
  return null;
}

function invalidatedShellSpec(spec) {
  return {
    ...spec,
    approval: {
      label: 'Explicit shell command',
      confirmed: false,
      confirmedDigest: null,
      author: 'unconfirmed',
    },
  };
}

function inspectCommandRecord(container, specKey, migrationKey, targetAuthority, summary, rollbackRecords, objectPath) {
  const spec = container?.[specKey];
  if (!spec || typeof spec !== 'object') return;
  rollbackRecords.push({
    objectPath,
    specKey,
    migrationKey,
    spec: structuredClone(spec),
    migration: container[migrationKey] === undefined ? null : structuredClone(container[migrationKey]),
    hadMigration: Object.hasOwn(container, migrationKey),
  });
  summary.total += 1;
  const migration = container[migrationKey] && typeof container[migrationKey] === 'object'
    ? container[migrationKey]
    : {};
  if (spec.mode === 'shell') {
    container[specKey] = invalidatedShellSpec(spec);
    container[migrationKey] = {
      ...migration,
      state: 'shell_confirmation_required',
      reasonCodes: ['reroute_shell_approval_invalidated'],
    };
    summary.shellApprovalsInvalidated += 1;
    summary.revalidationRequired += 1;
    return;
  }
  try {
    const checked = validateCommandSpecV1(spec);
    const portable = checked.owner?.nodeId === targetAuthority.nodeId
      && checked.owner?.platform === targetAuthority.platform
      && checked.owner?.nodeKind === targetAuthority.nodeKind;
    if (!portable) {
      container[migrationKey] = {
        ...migration,
        state: 'revalidation_required',
        reasonCodes: ['reroute_authority_binding_changed'],
      };
      summary.revalidationRequired += 1;
    } else {
      summary.portable += 1;
    }
  } catch (error) {
    container[migrationKey] = {
      ...migration,
      state: 'invalid_disabled',
      reasonCodes: [error?.code || 'command_validation_failed'],
    };
    summary.incompatible += 1;
  }
}

export function revalidateProjectCommandsForRouting(project, targetAuthority) {
  const summary = {
    total: 0,
    portable: 0,
    revalidationRequired: 0,
    incompatible: 0,
    shellApprovalsInvalidated: 0,
  };
  const rollbackRecords = [];
  const visited = new Set();
  function walk(value, depth = 0, objectPath = []) {
    if (!value || typeof value !== 'object' || depth > 12 || visited.has(value)) return;
    visited.add(value);
    inspectCommandRecord(value, 'commandSpec', 'commandMigration', targetAuthority, summary, rollbackRecords, objectPath);
    inspectCommandRecord(value, 'spec', 'migration', targetAuthority, summary, rollbackRecords, objectPath);
    for (const [key, child] of Object.entries(value)) {
      if (['authority', 'routing', 'commandSpec', 'commandMigration', 'spec', 'migration'].includes(key)) continue;
      if (child && typeof child === 'object') walk(child, depth + 1, [...objectPath, key]);
    }
  }
  walk(project);
  return { summary, rollbackRecords };
}

function emptyParticipantJournal() {
  return { schemaVersion: 1, transactions: {}, audit: [] };
}

export class ProjectRoutingParticipantV1 {
  constructor({
    localAuthority = currentProjectAuthorityContext(),
    loadConfigFn = loadConfig,
    saveConfigFn = saveConfig,
    journalPath = PROJECT_ROUTING_PARTICIPANT_PATH,
    hasActiveWork = () => false,
    validateTargetPath = ({ canonicalPath, localAuthority: authority }) => (
      canonicalizeAuthorityProjectPath(canonicalPath, {
        platform: authority.platform,
        environment: authority.environment,
      }) === canonicalPath
    ),
    revalidateCommands = revalidateProjectCommandsForRouting,
  } = {}) {
    this.localAuthority = localAuthority;
    this.loadConfig = loadConfigFn;
    this.saveConfig = saveConfigFn;
    this.journalPath = journalPath;
    this.hasActiveWork = hasActiveWork;
    this.validateTargetPath = validateTargetPath;
    this.revalidateCommands = revalidateCommands;
    this.queue = Promise.resolve();
  }

  _journal() {
    const value = readJson(this.journalPath, emptyParticipantJournal());
    return value?.schemaVersion === 1 ? value : emptyParticipantJournal();
  }

  _writeJournal(journal) {
    journal.audit = (journal.audit || []).slice(-999);
    atomicJsonWrite(this.journalPath, journal);
  }

  _persist(request, result, detail = {}) {
    const journal = this._journal();
    const prior = journal.transactions[request.transactionId];
    if (prior && prior.idempotencyKey !== request.idempotencyKey) {
      fail('idempotency_conflict', 'The transaction identity was reused.');
    }
    journal.transactions[request.transactionId] = {
      ...(prior || {}),
      idempotencyKey: request.idempotencyKey,
      projectId: request.projectId,
      role: request.role,
      action: request.action,
      state: result.state,
      routingGeneration: result.routingGeneration,
      result,
      results: {
        ...(prior?.results || {}),
        [`${request.action}:${request.role}`]: result,
      },
      ...detail,
    };
    journal.audit.push({
      sequence: journal.audit.length + 1,
      transactionId: request.transactionId,
      action: request.action,
      role: request.role,
      state: result.state,
      routingGeneration: result.routingGeneration,
    });
    this._writeJournal(journal);
  }

  _storeLocalRollback(request, rollback) {
    const journal = this._journal();
    const prior = journal.transactions[request.transactionId];
    journal.transactions[request.transactionId] = {
      ...(prior || {}),
      idempotencyKey: request.idempotencyKey,
      projectId: request.projectId,
      role: request.role,
      localRollback: rollback,
    };
    this._writeJournal(journal);
  }

  _prior(request) {
    const prior = this._journal().transactions[request.transactionId];
    if (!prior) return null;
    if (prior.idempotencyKey !== request.idempotencyKey) {
      fail('idempotency_conflict', 'The transaction identity was reused.');
    }
    const exact = prior.action === 'recover'
      && ['commit', 'rollback'].includes(request.action)
      ? null
      : prior.results?.[`${request.action}:${request.role}`];
    if (exact) return structuredClone(exact);
    if (prior.action === request.action && prior.role === request.role) return structuredClone(prior.result);
    return null;
  }

  inspect(request, authentication = {}) {
    return this._run(request, authentication, true);
  }

  handle(request, authentication = {}) {
    const run = () => this._run(request, authentication, false);
    const pending = this.queue.then(run, run);
    this.queue = pending.catch(() => {});
    return pending;
  }

  _authenticate(request, authentication) {
    if (authentication?.authenticated !== true
      || String(authentication.authenticatedControllerNodeId || '').trim().toLowerCase() !== request.controllerNodeId) {
      fail('authentication_failed', 'The routing controller is not authenticated.');
    }
    const localNodeId = String(this.localAuthority?.authorityNodeId || '').trim().toLowerCase();
    if (!isStableNodeId(localNodeId)) {
      fail('cloned_node_state', 'The local node identity is invalid.', { reconcileRequired: true });
    }
    const intended = request.role === 'source' ? request.sourceNodeId : request.targetNodeId;
    if (intended !== localNodeId) fail('routing_conflict', 'The routing request reached the wrong node.');
    return localNodeId;
  }

  _resolve(request) {
    const config = this.loadConfig();
    const found = findProject(config, request.projectId);
    if (!found) fail('project_unregistered', 'The project is not registered on this node.');
    const expectedId = request.role === 'source' ? request.sourceRegistrationId : request.targetRegistrationId;
    const expectedRevision = request.role === 'source'
      ? request.sourceRegistrationRevision
      : request.targetRegistrationRevision;
    if (found.record.registrationId !== expectedId
      || Number(found.record.registrationRevision) !== expectedRevision) {
      fail('routing_conflict', 'The project registration is stale.', { reconcileRequired: true });
    }
    return { config, ...found, routing: normalizeProjectRouting(found.record) };
  }

  async _run(request, authentication, inspectOnly) {
    try {
      validateProjectRoutingRequestV1(request);
      const localNodeId = this._authenticate(request, authentication);
      const duplicate = inspectOnly ? null : this._prior(request);
      if (duplicate) return duplicate;
      const context = this._resolve(request);
      if (request.action === 'inspect' || inspectOnly) {
        const activeWork = await this.hasActiveWork({
          slug: context.slug,
          projectId: request.projectId,
          role: request.role,
          mutationsOnly: true,
        });
        let pathValid = true;
        let missingCapabilities = [];
        if (request.role === 'target') {
          pathValid = await this.validateTargetPath({
            canonicalPath: context.record.canonicalPath,
            project: context.project,
            record: context.record,
            localAuthority: this.localAuthority,
          });
          const requiredCapabilities = [
            ...new Set([
              ...request.requiredCapabilities,
              ...(Array.isArray(context.project.requiredOperationCapabilities)
                ? context.project.requiredOperationCapabilities
                : []),
            ]),
          ];
          missingCapabilities = requiredCapabilities.filter(
            (capability) => !context.record.capabilities?.includes(capability),
          );
        }
        const portability = context.project.commandPortabilitySummary
          || context.record.commandPortabilitySummary
          || {
            portable: 0,
            revalidationRequired: 0,
            incompatible: 0,
            shellApprovalsInvalidated: 0,
          };
        return routingResult({
          request,
          state: context.routing.state,
          generation: context.routing.generation,
          authorityNodeId: context.routing.committedAuthorityNodeId,
          portability,
          validation: {
            registrationValid: true,
            routingStateValid: request.role === 'source'
              ? context.routing.state === 'active'
              : context.routing.state === 'standby',
            activeWork: activeWork === true,
            pathValid: pathValid === true,
            capabilityValid: missingCapabilities.length === 0,
            missingCapabilities,
          },
        });
      }
      const result = await this[`_${request.action}`](request, context, localNodeId);
      this._persist(request, result);
      return result;
    } catch (error) {
      return routingResult({
        request,
        status: 'failed',
        code: error?.code || 'routing_conflict',
        message: error?.message,
        retryable: error?.retryable === true,
        reconcileRequired: error?.reconcileRequired === true,
      });
    }
  }

  async _prepare(request, context, localNodeId) {
    const { routing, record, project, slug, config } = context;
    if (routing.generation !== request.expectedRoutingGeneration
      || routing.committedAuthorityNodeId !== request.sourceNodeId) {
      fail('routing_conflict', 'The committed routing generation is stale.', { reconcileRequired: true });
    }
    const expectedState = request.role === 'source' ? 'active' : 'standby';
    if (routing.state !== expectedState) {
      const code = routing.state === 'recovery_required' ? 'routing_recovery_required' : 'routing_conflict';
      fail(code, 'The authority is not available for prepare.', { reconcileRequired: true });
    }
    const active = await this.hasActiveWork({
      slug,
      projectId: request.projectId,
      role: request.role,
      mutationsOnly: true,
    });
    if (active) fail('routing_active_work', 'Running project work blocks rerouting.', { retryable: true });
    let portability = null;
    if (request.role === 'target') {
      const pathValid = await this.validateTargetPath({
        canonicalPath: record.canonicalPath,
        project,
        record,
        localAuthority: this.localAuthority,
      });
      if (!pathValid) fail('unsafe_native_path', 'The target project path is not locally valid.');
      const requiredCapabilities = [
        ...new Set([
          ...request.requiredCapabilities,
          ...(Array.isArray(context.project.requiredOperationCapabilities)
            ? context.project.requiredOperationCapabilities
            : []),
        ]),
      ];
      const missing = requiredCapabilities.filter((capability) => !record.capabilities?.includes(capability));
      if (missing.length) fail('capability_unsupported', 'The target lacks a required project capability.');
      const revalidation = await this.revalidateCommands(project, {
        nodeId: localNodeId,
        platform: this.localAuthority.platform === 'win32' ? 'windows' : this.localAuthority.platform,
        nodeKind: this.localAuthority.environment === 'wsl2' ? 'wsl' : 'desktop',
        projectRoot: record.canonicalPath,
        available: true,
        capabilities: record.capabilities,
      });
      portability = revalidation?.summary || revalidation;
      this._storeLocalRollback(request, {
        routing,
        commandBindingRevision: record.commandBindingRevision,
        commandRecords: Array.isArray(revalidation?.rollbackRecords)
          ? revalidation.rollbackRecords
          : [],
      });
      record.commandBindingRevision = Math.max(1, Number(record.commandBindingRevision) || 1) + 1;
    }
    record.routing = {
      ...routing,
      state: request.role === 'source' ? 'prepared_source' : 'prepared_target',
      transactionId: request.transactionId,
      proposedGeneration: request.proposedRoutingGeneration,
      portabilityState: portability
        ? (portability.incompatible ? 'incompatible' : (portability.revalidationRequired ? 'revalidation_required' : 'portable'))
        : routing.portabilityState,
    };
    this.saveConfig(config);
    return routingResult({
      request,
      state: record.routing.state,
      generation: routing.generation,
      authorityNodeId: request.sourceNodeId,
      portability,
    });
  }

  async _commit(request, context) {
    const { routing, record, project, config } = context;
    const expectedState = request.role === 'source' ? 'prepared_source' : 'prepared_target';
    const finalState = request.role === 'target' ? 'active' : 'standby';
    const alreadyCommittedRecovery = routing.state === 'recovery_required'
      && routing.recoveryFromState === finalState
      && routing.generation === request.proposedRoutingGeneration
      && routing.committedAuthorityNodeId === request.targetNodeId;
    const recoverablePrepared = routing.state === 'recovery_required'
      && routing.recoveryFromState === expectedState;
    const durablePrepare = this._journal().transactions[request.transactionId]
      ?.results?.[`prepare:${request.role}`]?.status === 'completed';
    const recoverableRolledBackTarget = request.role === 'target'
      && routing.state === 'recovery_required'
      && routing.generation === request.expectedRoutingGeneration
      && routing.committedAuthorityNodeId === request.sourceNodeId
      && durablePrepare;
    if (!alreadyCommittedRecovery
      && ((!recoverablePrepared && !recoverableRolledBackTarget && routing.state !== expectedState)
        || routing.transactionId !== request.transactionId
        || (!recoverableRolledBackTarget && routing.generation !== request.expectedRoutingGeneration))) {
      fail('routing_conflict', 'The prepared routing record does not match this transaction.', {
        reconcileRequired: true,
      });
    }
    if (recoverableRolledBackTarget) {
      const revalidation = await this.revalidateCommands(project, {
        nodeId: request.targetNodeId,
        platform: this.localAuthority.platform === 'win32' ? 'windows' : this.localAuthority.platform,
        nodeKind: this.localAuthority.environment === 'wsl2' ? 'wsl' : 'desktop',
        projectRoot: record.canonicalPath,
        available: true,
        capabilities: record.capabilities,
      });
      record.commandBindingRevision = Math.max(1, Number(record.commandBindingRevision) || 1) + 1;
      const summary = revalidation?.summary || revalidation;
      routing.portabilityState = summary?.incompatible
        ? 'incompatible'
        : (summary?.revalidationRequired ? 'revalidation_required' : 'portable');
    }
    record.routing = {
      schemaVersion: 1,
      generation: request.proposedRoutingGeneration,
      committedAuthorityNodeId: request.targetNodeId,
      state: finalState,
      transactionId: request.transactionId,
      portabilityState: routing.portabilityState,
    };
    this.saveConfig(config);
    return routingResult({
      request,
      state: record.routing.state,
      generation: request.proposedRoutingGeneration,
      authorityNodeId: request.targetNodeId,
    });
  }

  async _rollback(request, context) {
    const { routing, record, project, config } = context;
    const rollbackState = routing.state === 'recovery_required'
      ? routing.recoveryFromState
      : routing.state;
    if (routing.transactionId !== request.transactionId
      || !['prepared_source', 'prepared_target'].includes(rollbackState)) {
      fail('routing_conflict', 'The participant has no matching prepared state.', {
        reconcileRequired: true,
      });
    }
    const participantEntry = this._journal().transactions[request.transactionId];
    const rollback = participantEntry?.localRollback;
    if (request.role === 'target' && rollback) {
      for (const item of rollback.commandRecords || []) {
        let container = project;
        for (const segment of item.objectPath || []) container = container?.[segment];
        if (!container || typeof container !== 'object') {
          fail('routing_recovery_required', 'The target command rollback record is no longer addressable.', {
            reconcileRequired: true,
          });
        }
        container[item.specKey] = structuredClone(item.spec);
        if (item.hadMigration) container[item.migrationKey] = structuredClone(item.migration);
        else delete container[item.migrationKey];
      }
      record.commandBindingRevision = rollback.commandBindingRevision;
    }
    record.routing = {
      schemaVersion: 1,
      generation: request.expectedRoutingGeneration,
      committedAuthorityNodeId: request.sourceNodeId,
      state: request.role === 'source' ? 'active' : 'standby',
      transactionId: null,
      portabilityState: request.role === 'source' ? 'local' : routing.portabilityState,
    };
    this.saveConfig(config);
    return routingResult({
      request,
      state: record.routing.state,
      generation: request.expectedRoutingGeneration,
      authorityNodeId: request.sourceNodeId,
    });
  }

  async _recover(request, context) {
    const { routing, record, config } = context;
    const knownSourceState = routing.generation === request.expectedRoutingGeneration
      && routing.committedAuthorityNodeId === request.sourceNodeId
      && ['active', 'standby'].includes(routing.state);
    const knownTargetState = routing.generation === request.proposedRoutingGeneration
      && routing.committedAuthorityNodeId === request.targetNodeId
      && ['active', 'standby'].includes(routing.state);
    if (routing.transactionId !== request.transactionId
      && routing.state !== 'recovery_required'
      && !knownSourceState
      && !knownTargetState) {
      fail('routing_conflict', 'The recovery record does not match this transaction.', {
        reconcileRequired: true,
      });
    }
    record.routing = {
      ...routing,
      state: 'recovery_required',
      transactionId: request.transactionId,
      recoveryFromState: routing.state,
    };
    this.saveConfig(config);
    return routingResult({
      request,
      state: 'recovery_required',
      generation: routing.generation,
      authorityNodeId: routing.committedAuthorityNodeId,
      reconcileRequired: true,
    });
  }
}

function emptyCoordinatorJournal() {
  return { schemaVersion: 1, transactions: {}, audit: [] };
}

export class ProjectRoutingCoordinatorV1 {
  constructor({
    sendToSource,
    sendToTarget,
    controllerNodeId,
    journalPath = PROJECT_ROUTING_JOURNAL_PATH,
  } = {}) {
    if (typeof sendToSource !== 'function' || typeof sendToTarget !== 'function'
      || !isStableNodeId(controllerNodeId)) {
      fail('routing_capability_incomplete', 'The project routing coordinator is incomplete.');
    }
    this.sendToSource = sendToSource;
    this.sendToTarget = sendToTarget;
    this.controllerNodeId = controllerNodeId.toLowerCase();
    this.journalPath = journalPath;
    this.inFlight = new Map();
  }

  _journal() {
    const value = readJson(this.journalPath, emptyCoordinatorJournal());
    return value?.schemaVersion === 1 ? value : emptyCoordinatorJournal();
  }

  _store(request, state, result = null, extra = {}) {
    const journal = this._journal();
    const prior = journal.transactions[request.transactionId];
    if (prior && prior.idempotencyKey !== request.idempotencyKey) {
      fail('idempotency_conflict', 'The transaction identity was reused.');
    }
    journal.transactions[request.transactionId] = {
      request,
      idempotencyKey: request.idempotencyKey,
      state,
      result,
      ...extra,
    };
    journal.audit.push({
      sequence: journal.audit.length + 1,
      transactionId: request.transactionId,
      state,
      generation: request.proposedRoutingGeneration,
    });
    journal.audit = journal.audit.slice(-1999);
    atomicJsonWrite(this.journalPath, journal);
  }

  _request(base, action, role) {
    return createProjectRoutingRequestV1({
      ...base,
      action,
      role,
      controllerNodeId: this.controllerNodeId,
    });
  }

  async reroute(base) {
    const key = boundedId(base?.transactionId || randomUUID(), 'transactionId');
    if (this.inFlight.has(key)) return this.inFlight.get(key);
    const expectedRoutingGeneration = Number(base?.expectedRoutingGeneration);
    const task = this._reroute({
      ...base,
      transactionId: key,
      expectedRoutingGeneration,
      proposedRoutingGeneration: Number(base?.proposedRoutingGeneration)
        || expectedRoutingGeneration + 1,
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    return task;
  }

  async validate(base) {
    try {
      const expectedRoutingGeneration = Number(base?.expectedRoutingGeneration);
      const normalized = {
        ...base,
        transactionId: boundedId(base?.transactionId || randomUUID(), 'transactionId'),
        idempotencyKey: boundedId(base?.idempotencyKey || randomUUID(), 'idempotencyKey'),
        expectedRoutingGeneration,
        proposedRoutingGeneration: Number(base?.proposedRoutingGeneration)
          || expectedRoutingGeneration + 1,
      };
      const sourceRequest = this._request(normalized, 'inspect', 'source');
      const targetRequest = this._request(normalized, 'inspect', 'target');
      const [source, target] = await Promise.all([
        this._call(this.sendToSource, sourceRequest),
        this._call(this.sendToTarget, targetRequest),
      ]);
      if (source.status !== 'completed') return source;
      if (target.status !== 'completed') return target;
      const sourceValidation = source.validation || {};
      const targetValidation = target.validation || {};
      if (!sourceValidation.routingStateValid || !targetValidation.routingStateValid) {
        return routingResult({
          request: sourceRequest,
          status: 'failed',
          code: source.state === 'recovery_required' || target.state === 'recovery_required'
            ? 'routing_recovery_required'
            : 'routing_conflict',
          message: 'The source or target routing state is not ready.',
          reconcileRequired: source.state === 'recovery_required' || target.state === 'recovery_required',
        });
      }
      if (sourceValidation.activeWork || targetValidation.activeWork) {
        return routingResult({
          request: sourceRequest,
          status: 'failed',
          code: 'routing_active_work',
          message: 'Running project work blocks rerouting.',
          retryable: true,
          validation: { source: sourceValidation, target: targetValidation },
        });
      }
      if (!targetValidation.pathValid) {
        return routingResult({
          request: targetRequest,
          status: 'failed',
          code: 'unsafe_native_path',
          message: 'The target project path is not locally valid.',
          validation: { source: sourceValidation, target: targetValidation },
        });
      }
      if (!targetValidation.capabilityValid) {
        return routingResult({
          request: targetRequest,
          status: 'failed',
          code: 'capability_unsupported',
          message: 'The target lacks a required project capability.',
          validation: { source: sourceValidation, target: targetValidation },
        });
      }
      return routingResult({
        request: sourceRequest,
        state: 'validated',
        generation: expectedRoutingGeneration,
        authorityNodeId: normalized.sourceNodeId,
        portability: target.portability,
        validation: {
          source: sourceValidation,
          target: targetValidation,
          sourceValidated: true,
          targetValidated: true,
          runningWorkGate: 'clear',
        },
      });
    } catch (error) {
      return routingResult({
        request: {
          transactionId: base?.transactionId || null,
          idempotencyKey: base?.idempotencyKey || null,
          projectId: base?.projectId || null,
          action: 'inspect',
        },
        status: 'failed',
        code: error?.code || 'routing_conflict',
        message: error?.message,
        retryable: error?.retryable === true,
        reconcileRequired: error?.reconcileRequired === true,
      });
    }
  }

  async _call(transport, request) {
    try {
      const result = await transport(request);
      if (!result) fail('transport_lost', 'The routing transport returned no result.', {
        retryable: true,
        reconcileRequired: true,
      });
      return result;
    } catch (error) {
      if (error instanceof ProjectRoutingError) throw error;
      fail(error?.code === 'node_offline' ? 'node_offline' : 'transport_lost',
        error?.message || 'The routing transport was interrupted.', {
          retryable: true,
          reconcileRequired: true,
        });
    }
  }

  async _reroute(base) {
    const prepareSource = this._request(base, 'prepare', 'source');
    const journal = this._journal();
    const prior = journal.transactions[prepareSource.transactionId];
    if (prior) {
      if (prior.idempotencyKey !== prepareSource.idempotencyKey) {
        return routingResult({
          request: prepareSource,
          status: 'failed',
          code: 'idempotency_conflict',
          message: 'The transaction identity was reused.',
        });
      }
      if (prior.result) return structuredClone(prior.result);
      return routingResult({
        request: prepareSource,
        status: 'failed',
        code: 'routing_recovery_required',
        message: 'The durable transaction is unfinished and must be reconciled.',
        reconcileRequired: true,
      });
    }
    this._store(prepareSource, 'started');
    let sourcePrepared = false;
    let targetPrepared = false;
    try {
      const source = await this._call(this.sendToSource, prepareSource);
      if (source.status !== 'completed') {
        this._store(prepareSource, 'failed_before_prepare', source, { source });
        return source;
      }
      sourcePrepared = true;
      this._store(prepareSource, 'source_prepared', null, { source });
      const prepareTarget = this._request(base, 'prepare', 'target');
      const target = await this._call(this.sendToTarget, prepareTarget);
      if (target.status !== 'completed') throw Object.assign(new Error(target.error?.message), {
        code: target.code,
        participantResult: target,
        knownFailure: true,
      });
      targetPrepared = true;
      this._store(prepareSource, 'prepared', null, { source, target });

      const commitSource = this._request(base, 'commit', 'source');
      const sourceCommit = await this._call(this.sendToSource, commitSource);
      if (sourceCommit.status !== 'completed') throw Object.assign(new Error(sourceCommit.error?.message), {
        code: sourceCommit.code,
        participantResult: sourceCommit,
        knownFailure: true,
      });
      this._store(prepareSource, 'source_fenced', null, { sourceCommit });

      const commitTarget = this._request(base, 'commit', 'target');
      const targetCommit = await this._call(this.sendToTarget, commitTarget);
      if (targetCommit.status !== 'completed') {
        await this._lockRecovery(base, prepareSource, { sourceCommit, targetCommit });
        return routingResult({
          request: prepareSource,
          status: 'failed',
          code: 'routing_recovery_required',
          message: 'The source was fenced but target activation was not proven.',
          state: 'routing_recovery_required',
          generation: base.proposedRoutingGeneration,
          reconcileRequired: true,
        });
      }
      const result = routingResult({
        request: prepareSource,
        state: 'committed',
        generation: base.proposedRoutingGeneration,
        authorityNodeId: base.targetNodeId,
        portability: target.portability,
      });
      this._store(prepareSource, 'committed', result, { sourceCommit, targetCommit });
      return result;
    } catch (error) {
      if (!sourcePrepared) {
        const result = routingResult({
          request: prepareSource,
          status: 'failed',
          code: error?.code || 'routing_conflict',
          message: error?.message,
          retryable: error?.retryable === true,
        });
        this._store(prepareSource, 'failed_before_prepare', result);
        return result;
      }
      const rolledBack = await this._rollbackPrepared(base, { sourcePrepared, targetPrepared });
      if (rolledBack) {
        const result = error?.participantResult || routingResult({
          request: prepareSource,
          status: 'failed',
          code: error?.code || 'routing_conflict',
          message: error?.message,
        });
        this._store(prepareSource, 'rolled_back', result);
        return result;
      }
      await this._lockRecovery(base, prepareSource, { cause: error?.code || 'transport_lost' });
      const result = routingResult({
        request: prepareSource,
        status: 'failed',
        code: 'routing_recovery_required',
        message: 'Rollback could not be proven on both authorities.',
        state: 'routing_recovery_required',
        reconcileRequired: true,
      });
      this._store(prepareSource, 'recovery_required', result);
      return result;
    }
  }

  async _rollbackPrepared(base, { sourcePrepared, targetPrepared }) {
    const outcomes = [];
    if (targetPrepared) {
      outcomes.push(await this._call(this.sendToTarget, this._request(base, 'rollback', 'target'))
        .catch(() => null));
    }
    if (sourcePrepared) {
      outcomes.push(await this._call(this.sendToSource, this._request(base, 'rollback', 'source'))
        .catch(() => null));
    }
    return outcomes.length > 0 && outcomes.every((value) => value?.status === 'completed');
  }

  async _lockRecovery(base, request, extra = {}) {
    const source = await this._call(this.sendToSource, this._request(base, 'recover', 'source')).catch(() => null);
    const target = await this._call(this.sendToTarget, this._request(base, 'recover', 'target')).catch(() => null);
    this._store(request, 'recovery_required', null, { recoverySource: source, recoveryTarget: target, ...extra });
  }

  async reconcile(transactionId) {
    const journal = this._journal();
    const entry = journal.transactions[transactionId];
    if (!entry) {
      return routingResult({ status: 'failed', code: 'routing_conflict', message: 'The routing transaction is unknown.' });
    }
    if (entry.result && ['committed', 'rolled_back', 'failed_before_prepare'].includes(entry.state)) {
      return structuredClone(entry.result);
    }
    const base = entry.request;
    const sourceInspect = await this._call(this.sendToSource, this._request(base, 'inspect', 'source')).catch(() => null);
    const targetInspect = await this._call(this.sendToTarget, this._request(base, 'inspect', 'target')).catch(() => null);
    if (!sourceInspect || !targetInspect) {
      return routingResult({
        request: base,
        status: 'failed',
        code: 'node_offline',
        message: 'Both durable authority records are required for reconciliation.',
        reconcileRequired: true,
        retryable: true,
      });
    }
    const targetCommitted = targetInspect.routingGeneration === base.proposedRoutingGeneration
      && targetInspect.authorityNodeId === base.targetNodeId
      && ['active', 'recovery_required'].includes(targetInspect.state);
    const sourceFenced = sourceInspect.routingGeneration === base.proposedRoutingGeneration
      && sourceInspect.authorityNodeId === base.targetNodeId
      && ['standby', 'recovery_required'].includes(sourceInspect.state);
    if (targetCommitted || sourceFenced) {
      const source = sourceFenced && sourceInspect.state === 'standby'
        ? sourceInspect
        : await this._call(this.sendToSource, this._request(base, 'commit', 'source'));
      const target = targetCommitted && targetInspect.state === 'active'
        ? targetInspect
        : await this._call(this.sendToTarget, this._request(base, 'commit', 'target'));
      if (source.status === 'completed' && target.status === 'completed') {
        const result = routingResult({
          request: base,
          state: 'committed',
          generation: base.proposedRoutingGeneration,
          authorityNodeId: base.targetNodeId,
        });
        this._store(base, 'committed', result, { reconciled: true });
        return result;
      }
    }
    const rolledBack = await this._rollbackPrepared(base, { sourcePrepared: true, targetPrepared: true });
    if (rolledBack) {
      const result = routingResult({
        request: base,
        state: 'rolled_back',
        generation: base.expectedRoutingGeneration,
        authorityNodeId: base.sourceNodeId,
      });
      this._store(base, 'rolled_back', result, { reconciled: true });
      return result;
    }
    return routingResult({
      request: base,
      status: 'failed',
      code: 'routing_recovery_required',
      message: 'The durable records still do not prove one authority.',
      state: 'routing_recovery_required',
      reconcileRequired: true,
    });
  }
}

export function projectRoutingBlocksMutation(record) {
  const routing = normalizeProjectRouting(record);
  return MUTATION_STATES.has(routing.state);
}
