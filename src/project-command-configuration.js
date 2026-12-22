import { createHash, randomUUID } from 'node:crypto';

import { loadConfig, mutateConfig } from './config.js';
import {
  approveManagedShellRecord,
  createManagedServerExecSpec,
  createManagedServerShellSpec,
  managedServerAuthority,
  managedServerCommandState,
  normalizeManagedServerRecord,
} from './managed-server-command.js';
import {
  approveReleaseShellRecord,
  createReleaseExecSpec,
  releaseCommandAuthority,
  releaseCommandState,
} from './modules/release-command.js';
import {
  readReleaseConfig,
  writeEditableReleaseConfig,
} from './modules/release-config.js';
import { normalizeWorktreeConfig } from './worktree-isolation-contracts.js';
import { redact } from './redact.js';
import { isWslNodeMode } from './runtime-mode.js';

const EDITOR_VERSION = 1;
const MAX_ARGUMENTS = 256;
const MAX_ENVIRONMENT_ENTRIES = 256;
const MAX_TEXT = 16 * 1024;
const MAX_APPROVALS = 64;
const SECRET_NAME = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i;
const SECRET_VALUE = /(?:sk-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9\-._~+/]+=*)/i;
const SECRET_ASSIGNMENT = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)\s*[:=]/i;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RELEASE_ROOT_ROLES = new Set(['verify', 'version', 'releaseNotes']);
const RELEASE_TARGET_ROLES = new Set(['build', 'verify']);

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash('sha256').update(stable(value), 'utf8').digest('hex');
}

function failure(code, message, patch = {}) {
  return {
    status: 'failed',
    code,
    message,
    retryable: patch.retryable === true,
    reconcileRequired: patch.reconcileRequired === true,
  };
}

function commandError(error) {
  const code = String(error?.code || 'command_validation_failed');
  const known = new Set([
    'command_approval_required',
    'command_migration_required',
    'command_mode_unsupported',
    'command_platform_incompatible',
    'command_schema_unsupported',
    'command_validation_failed',
    'generation_conflict',
    'project_unregistered',
    'protocol_incompatible',
    'release_failed',
    'server_not_found',
    'unsafe_cwd',
    'unsafe_executable',
  ]);
  return failure(known.has(code) ? code : 'command_validation_failed', String(
    error?.message || 'The command record could not be validated.',
  ).slice(0, 1_024));
}

function boundedString(value, field, {
  allowEmpty = false,
  preserve = false,
  maxBytes = MAX_TEXT,
} = {}) {
  if (typeof value !== 'string' || value.includes('\0')
      || Buffer.byteLength(value, 'utf8') > maxBytes
      || (!allowEmpty && !(preserve ? value : value.trim()))) {
    const error = new Error(`${field} is invalid.`);
    error.code = 'command_validation_failed';
    throw error;
  }
  return preserve ? value : value.trim();
}

function authorityContext(authority, kind) {
  const options = {
    platform: process.platform,
    nodeKind: isWslNodeMode() ? 'wsl' : 'desktop',
    nodeId: authority.authorityNodeId,
  };
  return kind === 'release'
    ? releaseCommandAuthority(authority.canonicalPath, options)
    : managedServerAuthority(authority.canonicalPath, options);
}

function normalizeEnvironment(input = {}) {
  const set = {};
  const unset = [];
  const sourceSet = Array.isArray(input.set)
    ? input.set
    : Object.entries(input.set || {}).map(([name, descriptor]) => ({ name, ...descriptor }));
  if (sourceSet.length > MAX_ENVIRONMENT_ENTRIES) {
    throw Object.assign(new Error('Too many environment entries.'), { code: 'command_validation_failed' });
  }
  for (const row of sourceSet) {
    const name = boundedString(row?.name, 'Environment name');
    if (!ENVIRONMENT_NAME.test(name) || Object.hasOwn(set, name) || unset.includes(name)) {
      throw Object.assign(new Error(`Environment entry '${name}' is invalid or duplicated.`), { code: 'command_validation_failed' });
    }
    if (row?.kind === 'literal') {
      const value = boundedString(row.value, 'Environment value', { allowEmpty: true, preserve: true });
      if (SECRET_NAME.test(name) || SECRET_VALUE.test(value)) {
        throw Object.assign(new Error(`Environment entry '${name}' must use a secure reference.`), { code: 'command_validation_failed' });
      }
      set[name] = { kind: 'literal', value };
    } else if (row?.kind === 'secretRef') {
      const service = boundedString(row.service, 'Secure reference');
      set[name] = {
        kind: 'secretRef',
        service,
        ...(row.field ? { field: boundedString(row.field, 'Secure reference field') } : {}),
      };
    } else {
      throw Object.assign(new Error(`Environment entry '${name}' has an unsupported type.`), { code: 'command_validation_failed' });
    }
  }
  const sourceUnset = Array.isArray(input.unset)
    ? input.unset
    : (Array.isArray(input.unsetNames) ? input.unsetNames : []);
  if (sourceUnset.length > MAX_ENVIRONMENT_ENTRIES) {
    throw Object.assign(new Error('Too many unset environment names.'), { code: 'command_validation_failed' });
  }
  for (const rawName of sourceUnset) {
    const name = boundedString(rawName, 'Unset environment name');
    if (!ENVIRONMENT_NAME.test(name) || Object.hasOwn(set, name) || unset.includes(name)) {
      throw Object.assign(new Error(`Unset environment entry '${name}' is invalid or duplicated.`), { code: 'command_validation_failed' });
    }
    unset.push(name);
  }
  return { inherit: 'orbit-safe-v1', set, unset };
}

function editableShape(commandRecord) {
  if (!commandRecord || typeof commandRecord !== 'object' || Array.isArray(commandRecord)) {
    throw Object.assign(new Error('A structured command record is required.'), { code: 'command_validation_failed' });
  }
  if (commandRecord.editorVersion === EDITOR_VERSION) return commandRecord;
  const spec = commandRecord.spec || commandRecord.commandSpec || commandRecord;
  if (spec?.mode === 'exec') {
    return {
      editorVersion: EDITOR_VERSION,
      mode: 'exec',
      executable: spec.executable,
      args: spec.args,
      relativeCwd: spec.cwd?.relative || '.',
      environment: spec.environment,
      timeoutMilliseconds: spec.timeout?.milliseconds,
      graceMilliseconds: spec.timeout?.graceMilliseconds,
      output: spec.output,
    };
  }
  if (spec?.mode === 'shell') {
    return {
      editorVersion: EDITOR_VERSION,
      mode: 'retain-shell',
      shellFamily: spec.shell?.family,
      sourceDigest: commandRecord.migration?.sourceDigest || commandRecord.commandMigration?.sourceDigest,
    };
  }
  if (commandRecord.disabled === true || commandRecord.mode === 'disabled') {
    return { editorVersion: EDITOR_VERSION, mode: 'disabled' };
  }
  throw Object.assign(new Error('The structured command record mode is unsupported.'), { code: 'command_mode_unsupported' });
}

function bounds(shape, defaults) {
  return {
    timeoutMilliseconds: Math.max(100, Math.min(
      Number(shape.timeoutMilliseconds) || defaults.timeoutMilliseconds,
      24 * 60 * 60 * 1000,
    )),
    graceMilliseconds: Math.max(0, Math.min(Number(shape.graceMilliseconds) || defaults.graceMilliseconds, 30_000)),
    output: {
      maxStdoutBytes: Math.max(1_024, Math.min(Number(shape.output?.maxStdoutBytes) || defaults.maxStdoutBytes, 16 * 1024 * 1024)),
      maxStderrBytes: Math.max(1_024, Math.min(Number(shape.output?.maxStderrBytes) || defaults.maxStderrBytes, 16 * 1024 * 1024)),
      maxLogBytes: Math.max(1_024, Math.min(Number(shape.output?.maxLogBytes) || defaults.maxLogBytes, 64 * 1024 * 1024)),
    },
  };
}

function directSpec(shape, authority, kind, label) {
  const executable = boundedString(shape.executable, 'Executable');
  if (!Array.isArray(shape.args) || shape.args.length > MAX_ARGUMENTS) {
    throw Object.assign(new Error('Arguments must be a bounded ordered list.'), { code: 'command_validation_failed' });
  }
  const args = shape.args.map((argument, index) => boundedString(
    argument,
    `Argument ${index + 1}`,
    { allowEmpty: true, preserve: true },
  ));
  if (args.some((argument) => SECRET_VALUE.test(argument) || SECRET_ASSIGNMENT.test(argument))) {
    throw Object.assign(new Error('Command arguments cannot contain credential values; use a secure environment reference.'), { code: 'command_validation_failed' });
  }
  const relativeCwd = boundedString(shape.relativeCwd || '.', 'Working directory policy');
  const environment = normalizeEnvironment(shape.environment);
  const limit = bounds(shape, kind === 'release' ? {
    timeoutMilliseconds: 90 * 60 * 1000,
    graceMilliseconds: 5_000,
    maxStdoutBytes: 128 * 1024,
    maxStderrBytes: 128 * 1024,
    maxLogBytes: 8 * 1024 * 1024,
  } : {
    timeoutMilliseconds: 24 * 60 * 60 * 1000,
    graceMilliseconds: 5_000,
    maxStdoutBytes: 256 * 1024,
    maxStderrBytes: 256 * 1024,
    maxLogBytes: 8 * 1024 * 1024,
  });
  const create = kind === 'release' ? createReleaseExecSpec : createManagedServerExecSpec;
  return create({
    executable,
    args,
    cwd: relativeCwd,
    environment,
    authority,
    label,
    ...limit,
  });
}

function normalizeReleaseRole(value) {
  if (typeof value === 'string') {
    if (value === 'all') return { scope: 'all', key: 'all', recordRole: null };
    if (RELEASE_ROOT_ROLES.has(value)) return { scope: 'root', name: value, key: `root:${value}`, recordRole: value === 'verify' ? 'rootVerify' : value };
    return { scope: 'target', targetId: value, name: 'build', key: `target:${value}:build`, recordRole: 'targetBuild' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('The release command role is invalid.'), { code: 'protocol_incompatible' });
  }
  const scope = String(value.scope || '');
  if (scope === 'all') return { scope: 'all', key: 'all', recordRole: null };
  const name = String(value.name || '');
  if (scope === 'worktree' && name === 'verify') return { scope, name, key: 'worktree:verify' };
  if (scope === 'root' && RELEASE_ROOT_ROLES.has(name)) {
    return { scope, name, key: `root:${name}`, recordRole: name === 'verify' ? 'rootVerify' : name };
  }
  const targetId = boundedString(value.targetId, 'Release target');
  if (scope === 'target' && RELEASE_TARGET_ROLES.has(name)) {
    return { scope, targetId, name, key: `target:${targetId}:${name}`, recordRole: name === 'build' ? 'targetBuild' : 'targetVerify' };
  }
  throw Object.assign(new Error('The release command role is unsupported.'), { code: 'protocol_incompatible' });
}

function releaseRecord(config, role) {
  if (role.scope === 'root') return config.commandRecords?.[role.name] || null;
  if (role.scope === 'target') return config.targets?.[role.targetId]?.commandRecords?.[role.name] || null;
  return null;
}

function setReleaseRecord(config, role, commandRecord) {
  if (role.scope === 'root') {
    config.commandRecords ||= {};
    config.commandRecords[role.name] = commandRecord;
    return;
  }
  if (!config.targets?.[role.targetId]) {
    throw Object.assign(new Error('The release target is not registered.'), { code: 'protocol_incompatible' });
  }
  config.targets[role.targetId].commandRecords ||= {};
  config.targets[role.targetId].commandRecords[role.name] = commandRecord;
}

function generation(slug, family, key) {
  const project = loadConfig().projects?.[slug];
  return Math.max(1, Number(project?.projectOperationGenerations?.[family]?.[key]) || 1);
}

function approvalStore(project) {
  project.projectCommandApprovalTokens ||= {};
  return project.projectCommandApprovalTokens;
}

function invalidateApprovals(project, roleKey) {
  const store = approvalStore(project);
  for (const [key, entry] of Object.entries(store)) {
    if (entry?.roleKey === roleKey) delete store[key];
  }
}

function approvalBinding(authority, roleKey, recordDigest, commandGeneration) {
  return {
    schemaVersion: 1,
    recordDigest,
    platform: process.platform,
    nodeId: authority.authorityNodeId,
    projectId: authority.projectId,
    registrationId: authority.registrationId,
    roleKey,
    generation: commandGeneration,
    commandBindingRevision: Math.max(1, Number(authority.project?.authority?.commandBindingRevision) || 1),
  };
}

function issueApproval(project, binding) {
  const token = `approval:${randomUUID()}`;
  const tokenHash = digest(token);
  const store = approvalStore(project);
  store[tokenHash] = { ...binding, used: false };
  const entries = Object.entries(store);
  if (entries.length > MAX_APPROVALS) {
    for (const [key] of entries.slice(0, entries.length - MAX_APPROVALS)) delete store[key];
  }
  return token;
}

function consumeApproval(project, token, expected) {
  const tokenHash = digest(boundedString(token, 'Important-action confirmation'));
  const entry = approvalStore(project)[tokenHash];
  if (!entry || entry.used === true || digest({
    ...entry,
    used: undefined,
  }) !== digest({
    ...expected,
    used: undefined,
  })) {
    throw Object.assign(new Error('The shell confirmation is stale or has already been used.'), { code: 'command_approval_required' });
  }
  entry.used = true;
}

function safeSpec(spec) {
  if (!spec) return null;
  const copy = structuredClone(spec);
  if (copy.approval) {
    copy.approval = {
      label: copy.approval.label,
      confirmed: copy.approval.confirmed === true,
      author: copy.approval.confirmed === true ? 'user' : 'unconfirmed',
    };
  }
  return copy;
}

function displayState(record, state, authority, generationValue, role) {
  const spec = record?.commandSpec || record?.spec || null;
  const migration = record?.commandMigration || record?.migration || {};
  return {
    generation: generationValue,
    authority: {
      nodeId: authority.authorityNodeId,
      registrationId: authority.registrationId,
    },
    platform: process.platform,
    commandMode: state.commandMode || state.mode || spec?.mode || 'legacy',
    migrationStatus: state.migrationState || state.migrationStatus || 'invalid_disabled',
    approvalRequired: state.approvalRequired === true,
    disabledReason: state.disabledReason || null,
    commandRecord: spec ? {
      schemaVersion: 1,
      mode: spec.mode,
      ...(spec.mode === 'exec' ? {
        executable: spec.executable,
        args: spec.args.map((argument) => redact(argument)),
      } : {
        shell: { family: spec.shell?.family || 'unknown' },
      }),
      cwd: { base: 'project', relative: spec.cwd?.relative || '.' },
      environment: structuredClone(spec.environment || { inherit: 'orbit-safe-v1', set: {}, unset: [] }),
      timeout: structuredClone(spec.timeout || {}),
      output: structuredClone(spec.output || {}),
      approval: safeSpec(spec)?.approval || null,
    } : null,
    preservedLegacy: {
      original: typeof migration.legacy?.original === 'string'
        ? redact(migration.legacy.original.slice(0, MAX_TEXT))
        : null,
      sourceDigest: migration.sourceDigest || null,
    },
    role,
    policies: {
      cwdPolicy: 'Registered project directory and contained relative paths only',
      environment: 'Orbit safe inherited environment with literal values, secure references, and explicit unsets',
    },
    lastTypedResult: state.lastTypedExecutionResult || null,
  };
}

function managedRecordForWrite(existing, shape, authority) {
  if (shape.mode === 'disabled') {
    return normalizeManagedServerRecord({ ...existing, disabled: true, commandSpec: null }, {
      projectRoot: authority.projectRoot,
      authority,
      writer: 'project-operation',
    });
  }
  let commandSpec;
  if (shape.mode === 'exec') {
    commandSpec = directSpec(shape, authority, 'managed', `Managed server: ${existing.name}`);
  } else if (shape.mode === 'retain-shell') {
    const legacy = existing.commandMigration?.legacy?.original;
    if (typeof legacy !== 'string' || (shape.sourceDigest && shape.sourceDigest !== existing.commandMigration?.sourceDigest)) {
      throw Object.assign(new Error('The preserved command changed before shell retention.'), { code: 'generation_conflict' });
    }
    commandSpec = createManagedServerShellSpec({
      command: legacy,
      authority,
      cwd: existing.cwd || '.',
      environment: existing.commandSpec?.environment || { inherit: 'orbit-safe-v1', set: {}, unset: [] },
      shellFamily: shape.shellFamily || (authority.platform === 'windows' ? 'powershell' : 'posix-sh'),
      label: `Managed server shell: ${existing.name}`,
    });
  } else {
    throw Object.assign(new Error('The command mode is unsupported.'), { code: 'command_mode_unsupported' });
  }
  return normalizeManagedServerRecord({ ...existing, disabled: false, commandSpec }, {
    projectRoot: authority.projectRoot,
    authority,
    writer: 'project-operation',
  });
}

function releaseRecordForWrite(existing, shape, authority, role) {
  if (shape.mode === 'disabled') {
    return {
      recordVersion: 1,
      role: role.recordRole,
      spec: null,
      migration: {
        ...(existing?.migration || {}),
        state: 'disabled',
        role: role.recordRole,
        reasonCodes: ['disabled_by_user'],
      },
    };
  }
  let spec;
  if (shape.mode === 'exec') {
    spec = directSpec(shape, authority, 'release', `Release ${role.key}`);
  } else if (shape.mode === 'retain-shell') {
    const legacy = existing?.migration?.legacy?.original;
    if (typeof legacy !== 'string' || (shape.sourceDigest && shape.sourceDigest !== existing?.migration?.sourceDigest)) {
      throw Object.assign(new Error('The preserved release command changed before shell retention.'), { code: 'generation_conflict' });
    }
    spec = createManagedServerShellSpec({
      command: legacy,
      authority,
      cwd: existing?.spec?.cwd?.relative || '.',
      environment: existing?.spec?.environment || { inherit: 'orbit-safe-v1', set: {}, unset: [] },
      shellFamily: shape.shellFamily || (authority.platform === 'windows' ? 'powershell' : 'posix-sh'),
      timeoutMilliseconds: 90 * 60 * 1000,
      output: { maxStdoutBytes: 128 * 1024, maxStderrBytes: 128 * 1024, maxLogBytes: 8 * 1024 * 1024 },
      label: `Release ${role.key} shell`,
    });
  } else {
    throw Object.assign(new Error('The command mode is unsupported.'), { code: 'command_mode_unsupported' });
  }
  return {
    recordVersion: 1,
    role: role.recordRole,
    spec,
    migration: {
      ...(existing?.migration || {}),
      state: spec.mode === 'shell' ? 'shell_confirmation_required' : 'migrated_exec_active',
      role: role.recordRole,
      sourceField: existing?.migration?.sourceField || role.key,
      sourceDigest: existing?.migration?.sourceDigest || digest(''),
      legacy: structuredClone(existing?.migration?.legacy || { original: '' }),
      originPlatform: authority.platform,
      reasonCodes: [spec.mode === 'shell' ? 'shell_approval_required' : 'typed_write'],
    },
  };
}

export function createProjectCommandConfigurationService({ liveConfig = null } = {}) {
  const syncLive = (slug, project) => {
    if (liveConfig?.projects && project) liveConfig.projects[slug] = project;
  };

  return Object.freeze({
    managedGeneration: async (authority, payload) => generation(authority.slug, 'managedCommands', payload.serverName),

    managedRead: async (authority, payload) => {
      try {
        const project = loadConfig().projects?.[authority.slug];
        if (!project) return failure('project_unregistered', 'The authority project is no longer registered.');
        const commandAuthority = authorityContext(authority, 'managed');
        const entries = Array.isArray(project.servers) ? project.servers : [];
        const selected = payload.serverName === '*'
          ? entries.slice(0, 100)
          : entries.filter((entry) => entry?.name === payload.serverName);
        if (!selected.length && payload.serverName !== '*') return failure('server_not_found', 'The managed server is not registered.');
        const records = selected.map((entry) => displayState(
          entry,
          managedServerCommandState(entry, { projectRoot: authority.canonicalPath, authority: commandAuthority }),
          authority,
          generation(authority.slug, 'managedCommands', entry.name),
          { scope: 'managed', serverName: entry.name },
        ));
        return { data: { records, ...(payload.serverName === '*' ? {} : records[0]) } };
      } catch (error) {
        return commandError(error);
      }
    },

    managedWrite: async (authority, payload) => {
      try {
        if (!!payload.commandRecord === !!payload.approvalAction) {
          return failure('protocol_incompatible', 'A command edit and shell confirmation must be separate operations.');
        }
        const commandAuthority = authorityContext(authority, 'managed');
        let result;
        const updated = mutateConfig((draft) => {
          const project = draft.projects?.[authority.slug];
          const entries = project?.servers;
          const index = Array.isArray(entries) ? entries.findIndex((entry) => entry?.name === payload.serverName) : -1;
          if (!project || index < 0) throw Object.assign(new Error('The managed server is not registered.'), { code: 'server_not_found' });
          project.projectOperationGenerations ||= {};
          project.projectOperationGenerations.managedCommands ||= {};
          const currentGeneration = Math.max(1, Number(project.projectOperationGenerations.managedCommands[payload.serverName]) || 1);
          if (currentGeneration !== payload.expectedGeneration) {
            throw Object.assign(new Error('The managed command changed on the authority.'), { code: 'generation_conflict' });
          }
          let nextRecord;
          const roleKey = `managed:${payload.serverName}`;
          if (payload.commandRecord) {
            invalidateApprovals(project, roleKey);
            nextRecord = managedRecordForWrite(entries[index], editableShape(payload.commandRecord), commandAuthority);
          } else {
            const existing = entries[index];
            const recordDigest = digest(existing.commandSpec);
            const expected = approvalBinding(authority, roleKey, recordDigest, currentGeneration);
            consumeApproval(project, payload.approvalAction?.importantActionToken, expected);
            nextRecord = approveManagedShellRecord(existing, commandAuthority);
            nextRecord.commandMigration.approvalBinding = expected;
          }
          const nextGeneration = currentGeneration + 1;
          entries[index] = nextRecord;
          project.projectOperationGenerations.managedCommands[payload.serverName] = nextGeneration;
          let importantActionToken = null;
          if (nextRecord.commandSpec?.mode === 'shell' && nextRecord.commandSpec?.approval?.confirmed !== true) {
            const binding = approvalBinding(authority, roleKey, digest(nextRecord.commandSpec), nextGeneration);
            importantActionToken = issueApproval(project, binding);
          }
          result = {
            generation: nextGeneration,
            importantActionToken,
            record: displayState(
              nextRecord,
              managedServerCommandState(nextRecord, { projectRoot: authority.canonicalPath, authority: commandAuthority }),
              authority,
              nextGeneration,
              { scope: 'managed', serverName: payload.serverName },
            ),
          };
          return draft;
        });
        syncLive(authority.slug, updated?.config?.projects?.[authority.slug]);
        return { data: result };
      } catch (error) {
        return commandError(error);
      }
    },

    releaseGeneration: async (authority, payload) => {
      const role = normalizeReleaseRole(payload.role);
      return generation(authority.slug, 'releaseCommands', role.key);
    },

    releaseRead: async (authority, payload) => {
      try {
        const role = normalizeReleaseRole(payload.role);
        if (role.scope === 'worktree') {
          const project = loadConfig().projects?.[authority.slug];
          if (!project) return failure('project_unregistered', 'The authority project is no longer registered.');
          const { verify } = normalizeWorktreeConfig(project.settings?.worktree);
          const spec = verify && { mode: 'exec', executable: verify.command, args: verify.args, timeout: { milliseconds: verify.timeoutMs } };
          const record = displayState({ spec }, { migrationStatus: verify ? 'migrated_exec_active' : 'disabled' },
            authority, generation(authority.slug, 'releaseCommands', role.key), role);
          return { data: { records: [record] } };
        }
        const release = readReleaseConfig(authority.canonicalPath, {
          projectSlug: authority.slug,
          projectMeta: authority.project,
        });
        if (!release?.enabled || !release.config) {
          return failure('release_failed', release?.message || 'Release config is missing or invalid.');
        }
        const commandAuthority = authorityContext(authority, 'release');
        const roles = role.scope === 'all'
          ? [
            ...Object.keys(release.config.targets || {}).flatMap((targetId) => [
              { scope: 'target', targetId, name: 'build', key: `target:${targetId}:build`, recordRole: 'targetBuild' },
              { scope: 'target', targetId, name: 'verify', key: `target:${targetId}:verify`, recordRole: 'targetVerify' },
            ]),
            { scope: 'root', name: 'verify', key: 'root:verify', recordRole: 'rootVerify' },
            { scope: 'root', name: 'version', key: 'root:version', recordRole: 'version' },
            { scope: 'root', name: 'releaseNotes', key: 'root:releaseNotes', recordRole: 'releaseNotes' },
          ]
          : [role];
        const records = roles.slice(0, 100).map((entry) => {
          const record = releaseRecord(release.config, entry);
          return displayState(
            record,
            releaseCommandState(record, commandAuthority),
            authority,
            generation(authority.slug, 'releaseCommands', entry.key),
            entry,
          );
        });
        return { data: { records, ...(role.scope === 'all' ? {} : records[0]) } };
      } catch (error) {
        return commandError(error);
      }
    },

    releaseWrite: async (authority, payload) => {
      try {
        if (!!payload.commandRecord === !!payload.approvalAction) {
          return failure('protocol_incompatible', 'A command edit and shell confirmation must be separate operations.');
        }
        const role = normalizeReleaseRole(payload.role);
        if (role.scope === 'all') return failure('protocol_incompatible', 'A concrete release role is required.');
        const currentGeneration = generation(authority.slug, 'releaseCommands', role.key);
        if (currentGeneration !== payload.expectedGeneration) {
          return failure('generation_conflict', 'The release command changed on the authority.');
        }
        if (role.scope === 'worktree') {
          const shape = editableShape(payload.commandRecord);
          let verify = null;
          if (shape.mode !== 'disabled') {
            if (shape.mode !== 'exec') return failure('command_mode_unsupported', 'Flow tests require a direct command.');
            const spec = directSpec(shape, authorityContext(authority, 'release'), 'release', 'Worktree flow test');
            if (spec.cwd.relative !== '.' || Object.keys(spec.environment.set).length || spec.environment.unset.length) {
              return failure('command_validation_failed', 'Flow tests use the integration project directory and inherited environment.');
            }
            verify = normalizeWorktreeConfig({ verify: { command: spec.executable, args: spec.args, timeoutMs: shape.timeoutMilliseconds } }).verify;
          }
          const updated = mutateConfig(draft => {
            const project = draft.projects?.[authority.slug];
            if (!project) throw Object.assign(new Error('Project is no longer registered.'), { code: 'project_unregistered' });
            project.projectOperationGenerations ||= {};
            const generations = project.projectOperationGenerations.releaseCommands ||= {};
            if ((generations[role.key] || 1) !== currentGeneration) {
              throw Object.assign(new Error('The flow-test command changed on the authority.'), { code: 'generation_conflict' });
            }
            project.settings ||= {};
            project.settings.worktree ||= {};
            if (verify) project.settings.worktree.verify = verify;
            else delete project.settings.worktree.verify;
            generations[role.key] = currentGeneration + 1;
            return draft;
          });
          syncLive(authority.slug, updated.config.projects[authority.slug]);
          return { data: { generation: currentGeneration + 1 } };
        }
        const release = readReleaseConfig(authority.canonicalPath, {
          projectSlug: authority.slug,
          projectMeta: authority.project,
        });
        if (!release?.enabled || !release.config) {
          return failure('release_failed', release?.message || 'Release config is missing or invalid.');
        }
        const commandAuthority = authorityContext(authority, 'release');
        const existing = releaseRecord(release.config, role);
        const roleKey = `release:${role.key}`;
        let nextRecord;
        let approvalExpected = null;
        if (payload.commandRecord) {
          nextRecord = releaseRecordForWrite(existing, editableShape(payload.commandRecord), commandAuthority, role);
        } else {
          const project = loadConfig().projects?.[authority.slug];
          approvalExpected = approvalBinding(authority, roleKey, digest(existing?.spec), currentGeneration);
          const approvalEntry = approvalStore(project)[digest(boundedString(
            payload.approvalAction?.importantActionToken,
            'Important-action confirmation',
          ))];
          if (!approvalEntry || approvalEntry.used === true
              || digest({ ...approvalEntry, used: undefined }) !== digest({ ...approvalExpected, used: undefined })) {
            return failure('command_approval_required', 'The shell confirmation is stale or has already been used.');
          }
          nextRecord = approveReleaseShellRecord(existing, commandAuthority);
          nextRecord.approvalBinding = approvalExpected;
        }
        const nextConfig = structuredClone(release.config);
        setReleaseRecord(nextConfig, role, nextRecord);
        writeEditableReleaseConfig(authority.canonicalPath, nextConfig, {
          projectSlug: authority.slug,
          projectMeta: authority.project,
          writer: 'project-operation',
        });
        let importantActionToken = null;
        const nextGeneration = currentGeneration + 1;
        const updated = mutateConfig((draft) => {
          const project = draft.projects?.[authority.slug];
          if (!project) throw Object.assign(new Error('The authority project is no longer registered.'), { code: 'project_unregistered' });
          project.projectOperationGenerations ||= {};
          project.projectOperationGenerations.releaseCommands ||= {};
          if (payload.commandRecord) invalidateApprovals(project, roleKey);
          else consumeApproval(
            project,
            payload.approvalAction?.importantActionToken,
            approvalExpected,
          );
          project.projectOperationGenerations.releaseCommands[role.key] = nextGeneration;
          if (nextRecord.spec?.mode === 'shell' && nextRecord.spec?.approval?.confirmed !== true) {
            importantActionToken = issueApproval(project, approvalBinding(
              authority,
              roleKey,
              digest(nextRecord.spec),
              nextGeneration,
            ));
          }
          return draft;
        });
        syncLive(authority.slug, updated?.config?.projects?.[authority.slug]);
        return {
          data: {
            generation: nextGeneration,
            importantActionToken,
            record: displayState(
              nextRecord,
              releaseCommandState(nextRecord, commandAuthority),
              authority,
              nextGeneration,
              role,
            ),
          },
        };
      } catch (error) {
        return commandError(error);
      }
    },
  });
}

export const _projectCommandConfigurationInternalsForTests = Object.freeze({
  approvalBinding,
  digest,
  editableShape,
  normalizeEnvironment,
  normalizeReleaseRole,
});
