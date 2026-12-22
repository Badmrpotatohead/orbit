import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

import {
  CommandEngineError,
  createLocalAuthority,
  validateCommandSpecV1,
} from './direct-command-engine.js';
import { getOrbitRuntimeMode, isWslNodeMode } from './runtime-mode.js';

export const MANAGED_SERVER_RECORD_VERSION = 1;
export const MANAGED_SERVER_CLASSIFIER_VERSION = 1;

const PLATFORMS = new Set(['windows', 'darwin', 'linux']);
const SHELL_FAMILIES = new Set(['posix-sh', 'powershell', 'cmd']);
const STATES = new Set([
  'migrated_exec_active',
  'shell_confirmation_required',
  'edit_required',
  'invalid_disabled',
  'disabled',
]);
const SECRET_NAME = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i;
const SHELL_SYNTAX = /(?:\|\||&&|[|;<>`]|(?:^|\s)(?:export|set)\s+|\$\(|\$\{|\$[A-Za-z_]|\%[A-Za-z_][A-Za-z0-9_]*\%)/;

function digest(value) {
  const stable = (input) => {
    if (Array.isArray(input)) return `[${input.map(stable).join(',')}]`;
    if (input && typeof input === 'object') {
      return `{${Object.keys(input).sort().map(key => `${JSON.stringify(key)}:${stable(input[key])}`).join(',')}}`;
    }
    return JSON.stringify(input);
  };
  return createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
}

function platformName(platform = process.platform) {
  if (platform === 'win32' || platform === 'windows') return 'windows';
  return platform;
}

function pathInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

export function managedServerAuthority(projectRoot, {
  platform = process.platform,
  nodeKind = isWslNodeMode() ? 'wsl' : 'desktop',
  nodeId,
  available = true,
  capabilities,
} = {}) {
  const runtime = nodeKind === 'wsl' ? getOrbitRuntimeMode() : null;
  const resolvedNodeId = String(
    nodeId
      || runtime?.nodeId
      || process.env.ORBIT_NODE_ID
      || process.env.SIVANTS_NODE_ID
      || `local-${platformName(platform)}`,
  ).trim();
  return createLocalAuthority({
    nodeId: resolvedNodeId,
    projectRoot,
    platform,
    nodeKind,
    available,
    capabilities,
  });
}

function ownerFor(authority) {
  return {
    source: 'project-authority',
    nodeId: authority.nodeId,
    platform: authority.platform,
    nodeKind: authority.nodeKind,
  };
}

function normalizeRelativeCwd(projectRoot, raw = '.') {
  if (typeof raw !== 'string' || raw.includes('\0')) throw new CommandEngineError('unsafe_cwd');
  const root = realpathSync.native(projectRoot);
  const candidate = realpathSync.native(isAbsolute(raw) ? raw : resolve(root, raw || '.'));
  if (!pathInside(root, candidate)) throw new CommandEngineError('unsafe_cwd');
  const rel = relative(root, candidate).replace(/\\/g, '/');
  return rel || '.';
}

function environmentFromLegacy(rawEnv = {}, port = null) {
  const set = {};
  const secretNames = [];
  if (rawEnv && (typeof rawEnv !== 'object' || Array.isArray(rawEnv))) {
    return { environment: null, secretNames, invalid: true };
  }
  for (const [name, value] of Object.entries(rawEnv || {})) {
    if (SECRET_NAME.test(name) && !(value && typeof value === 'object' && value.kind === 'secretRef')) {
      secretNames.push(name);
      continue;
    }
    if (value && typeof value === 'object' && value.kind === 'secretRef') {
      set[name] = {
        kind: 'secretRef',
        service: String(value.service || '').trim(),
        ...(value.field ? { field: String(value.field).trim() } : {}),
      };
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      set[name] = { kind: 'literal', value: String(value) };
    } else {
      return { environment: null, secretNames, invalid: true };
    }
  }
  if (port != null) set.PORT = { kind: 'literal', value: String(port) };
  return {
    environment: { inherit: 'orbit-safe-v1', set, unset: [] },
    secretNames,
    invalid: false,
  };
}

export function createManagedServerExecSpec({
  executable,
  args,
  cwd = '.',
  environment = { inherit: 'orbit-safe-v1', set: {}, unset: [] },
  authority,
  label = 'Managed development server',
  timeoutMilliseconds = 24 * 60 * 60 * 1000,
  graceMilliseconds = 5000,
  output = {},
}) {
  return validateCommandSpecV1({
    schemaVersion: 1,
    mode: 'exec',
    executable,
    args,
    cwd: { base: 'project', relative: cwd },
    environment,
    owner: ownerFor(authority),
    timeout: { milliseconds: timeoutMilliseconds, graceMilliseconds },
    output: {
      encoding: 'utf8',
      maxStdoutBytes: output.maxStdoutBytes || 256 * 1024,
      maxStderrBytes: output.maxStderrBytes || 256 * 1024,
      maxLogBytes: output.maxLogBytes || 8 * 1024 * 1024,
    },
    label,
  });
}

function expectedShell(family, platform) {
  if (family === 'posix-sh' && (platform === 'linux' || platform === 'darwin')) {
    return { family, executable: '/bin/sh', args: ['-c'] };
  }
  if (family === 'powershell' && platform === 'windows') {
    return { family, executable: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'] };
  }
  if (family === 'cmd' && platform === 'windows') {
    return { family, executable: 'cmd.exe', args: ['/d', '/s', '/c'] };
  }
  throw new CommandEngineError('command_platform_incompatible');
}

export function createManagedServerShellSpec({
  command,
  authority,
  cwd = '.',
  environment = { inherit: 'orbit-safe-v1', set: {}, unset: [] },
  shellFamily = authority?.platform === 'windows' ? 'powershell' : 'posix-sh',
  timeoutMilliseconds = 24 * 60 * 60 * 1000,
  graceMilliseconds = 5000,
  output = {},
  label = 'Managed development server shell candidate',
} = {}) {
  const shell = expectedShell(shellFamily, authority?.platform);
  return validateManagedShellSpecV1({
    schemaVersion: 1,
    mode: 'shell',
    shell: { family: shell.family, executable: shell.executable },
    command,
    cwd: { base: 'project', relative: cwd },
    environment,
    owner: ownerFor(authority),
    timeout: {
      milliseconds: timeoutMilliseconds,
      graceMilliseconds,
    },
    output: {
      encoding: 'utf8',
      maxStdoutBytes: output.maxStdoutBytes || 256 * 1024,
      maxStderrBytes: output.maxStderrBytes || 256 * 1024,
      maxLogBytes: output.maxLogBytes || 8 * 1024 * 1024,
    },
    label,
    approval: {
      label: 'Explicit shell command',
      confirmed: false,
      confirmedDigest: null,
      author: 'unconfirmed',
    },
  }, authority, { requireApproval: false });
}

export function managedShellApprovalDigest(spec) {
  return digest({
    schemaVersion: spec.schemaVersion,
    mode: spec.mode,
    shell: spec.shell,
    command: spec.command,
    cwd: spec.cwd,
    environment: spec.environment,
    owner: spec.owner,
    timeout: spec.timeout,
    output: spec.output,
    label: spec.label,
  });
}

export function validateManagedShellSpecV1(spec, authority, { requireApproval = true } = {}) {
  const allowed = new Set(['schemaVersion', 'mode', 'shell', 'command', 'cwd', 'environment', 'owner', 'timeout', 'output', 'label', 'approval']);
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new CommandEngineError('command_validation_failed');
  if (Object.keys(spec).some(key => !allowed.has(key))) throw new CommandEngineError('command_validation_failed');
  if (spec.schemaVersion !== 1) throw new CommandEngineError('command_schema_unsupported');
  if (spec.mode !== 'shell') throw new CommandEngineError('command_mode_unsupported');
  if (typeof spec.command !== 'string' || !spec.command || spec.command.includes('\0')) throw new CommandEngineError('command_validation_failed');
  if (!spec.shell || typeof spec.shell !== 'object' || Array.isArray(spec.shell)
      || Object.keys(spec.shell).some(key => !['family', 'executable'].includes(key))
      || !SHELL_FAMILIES.has(spec.shell.family)) {
    throw new CommandEngineError('command_validation_failed');
  }
  const expected = expectedShell(spec.shell.family, authority.platform);
  if (spec.shell.executable !== expected.executable) throw new CommandEngineError('unsafe_executable');
  const execShape = validateCommandSpecV1({
    schemaVersion: 1,
    mode: 'exec',
    executable: expected.executable,
    args: [...expected.args, spec.command],
    cwd: spec.cwd,
    environment: spec.environment,
    owner: spec.owner,
    timeout: spec.timeout,
    output: spec.output,
    ...(spec.label === undefined ? {} : { label: spec.label }),
  });
  if (execShape.owner.nodeId !== authority.nodeId
      || execShape.owner.platform !== authority.platform
      || execShape.owner.nodeKind !== authority.nodeKind) {
    throw new CommandEngineError('command_platform_incompatible');
  }
  const approval = spec.approval;
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)
      || Object.keys(approval).some(key => !['label', 'confirmed', 'confirmedDigest', 'author'].includes(key))) {
    throw new CommandEngineError('command_validation_failed');
  }
  const approved = approval?.confirmed === true
    && approval?.confirmedDigest === managedShellApprovalDigest(spec)
    && approval?.label === 'Explicit shell command'
    && approval?.author === 'user';
  if (requireApproval && !approved) throw new CommandEngineError('command_approval_required');
  return {
    ...spec,
    shell: { family: expected.family, executable: expected.executable },
    approval: {
      label: 'Explicit shell command',
      confirmed: approved,
      confirmedDigest: approved ? approval.confirmedDigest : null,
      author: approved ? 'user' : 'unconfirmed',
    },
  };
}

export function shellSpecToDirectSpec(spec, authority) {
  const validated = validateManagedShellSpecV1(spec, authority, { requireApproval: true });
  const shell = expectedShell(validated.shell.family, authority.platform);
  return validateCommandSpecV1({
    schemaVersion: 1,
    mode: 'exec',
    executable: shell.executable,
    args: [...shell.args, validated.command],
    cwd: validated.cwd,
    environment: validated.environment,
    owner: validated.owner,
    timeout: validated.timeout,
    output: validated.output,
    ...(validated.label === undefined ? {} : { label: validated.label }),
  });
}

function migration(state, legacy, patch = {}) {
  return {
    classifierVersion: MANAGED_SERVER_CLASSIFIER_VERSION,
    state,
    originPlatform: patch.originPlatform || 'unknown',
    sourceField: patch.sourceField || 'command',
    sourceDigest: digest(legacy),
    legacy: { original: legacy },
    reasonCodes: patch.reasonCodes || [],
    ...patch,
  };
}

function trustedNpmProvenance(input, projectRoot) {
  const provenance = input.detectorProvenance;
  if (!provenance || provenance.version !== 1 || provenance.kind !== 'package-json-script') return null;
  const scriptName = String(provenance.scriptName || '');
  const sourceRelative = String(provenance.sourceRelative || '');
  if (!scriptName || !sourceRelative || sourceRelative.includes('..') || isAbsolute(sourceRelative)) return null;
  const manifestPath = resolve(projectRoot, sourceRelative);
  if (!pathInside(realpathSync.native(projectRoot), realpathSync.native(manifestPath)) || !existsSync(manifestPath)) return null;
  let raw;
  let parsed;
  try {
    raw = readFileSync(manifestPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (digest(raw) !== provenance.manifestDigest || typeof parsed.scripts?.[scriptName] !== 'string') return null;
  if (digest(parsed.scripts[scriptName]) !== provenance.scriptDigest) return null;
  if (String(input.command || '') !== `npm run ${scriptName}`) return null;
  return { scriptName, sourceRelative };
}

export function classifyManagedServerInput(input, {
  projectRoot,
  authority = managedServerAuthority(projectRoot),
  writer = 'compatibility',
} = {}) {
  if (input?.disabled === true) {
    return { commandSpec: null, commandMigration: migration('disabled', String(input.command || ''), { reasonCodes: ['disabled_by_user'] }) };
  }
  if (input?.commandSpec) {
    if (input.commandSpec.mode === 'exec') {
      const commandSpec = validateCommandSpecV1(input.commandSpec);
      if (commandSpec.owner.nodeId !== authority.nodeId
          || commandSpec.owner.platform !== authority.platform
          || commandSpec.owner.nodeKind !== authority.nodeKind) {
        throw new CommandEngineError('command_platform_incompatible');
      }
      return {
        commandSpec,
        commandMigration: migration('migrated_exec_active', String(input.command || ''), {
          originPlatform: authority.platform,
          sourceField: 'commandSpec',
          reasonCodes: ['typed_write'],
        }),
      };
    }
    if (input.commandSpec.mode === 'shell') {
      const commandSpec = validateManagedShellSpecV1(input.commandSpec, authority, { requireApproval: false });
      const active = commandSpec.approval.confirmed === true;
      return {
        commandSpec,
        commandMigration: migration(active ? 'migrated_exec_active' : 'shell_confirmation_required', String(input.command || commandSpec.command), {
          originPlatform: authority.platform,
          sourceField: 'commandSpec',
          reasonCodes: [active ? 'explicit_shell_approved' : 'shell_approval_required'],
        }),
      };
    }
    throw new CommandEngineError('command_mode_unsupported');
  }

  const legacy = String(input?.command ?? input?.startCommand ?? '');
  if (!legacy || legacy.includes('\0')) {
    return { commandSpec: null, commandMigration: migration('invalid_disabled', legacy, { reasonCodes: ['empty_or_nul'] }) };
  }
  if (isWslNodeMode() && writer !== 'detector') {
    return { commandSpec: null, commandMigration: migration('edit_required', legacy, { reasonCodes: ['legacy_write_forbidden_on_wsl'] }) };
  }
  const compatibilityWriter = ['compatibility', 'rest', 'mcp-local', 'mcp-server'].includes(writer);
  const cwd = normalizeRelativeCwd(projectRoot, input.cwd || '.');
  const env = environmentFromLegacy(input.env, input.port);
  if (env.invalid) {
    return { commandSpec: null, commandMigration: migration('invalid_disabled', legacy, { reasonCodes: ['invalid_environment'] }) };
  }
  if (env.secretNames.length) {
    return { commandSpec: null, commandMigration: migration('edit_required', legacy, {
      originPlatform: authority.platform,
      reasonCodes: ['secret_reference_required', ...env.secretNames.map(name => `secret:${name}`)],
    }) };
  }
  const npm = trustedNpmProvenance(input, projectRoot);
  if (npm) {
    if (authority.platform === 'windows') {
      return {
        commandSpec: null,
        commandMigration: migration('edit_required', legacy, {
          originPlatform: 'windows',
          reasonCodes: ['windows_npm_native_executable_required'],
          compatibilityAllowed: authority.nodeKind === 'desktop',
          detector: { kind: 'package-json-script', sourceRelative: npm.sourceRelative, scriptName: npm.scriptName },
        }),
      };
    }
    const commandSpec = createManagedServerExecSpec({
      executable: 'npm',
      args: ['run', npm.scriptName],
      cwd,
      environment: env.environment,
      authority,
      label: `Managed server: npm run ${npm.scriptName}`,
    });
    return {
      commandSpec,
      commandMigration: migration('migrated_exec_active', legacy, {
        originPlatform: authority.platform,
        reasonCodes: ['trusted_package_json_detector'],
        detector: { kind: 'package-json-script', sourceRelative: npm.sourceRelative, scriptName: npm.scriptName },
      }),
    };
  }
  if (SHELL_SYNTAX.test(legacy)) {
    const family = authority.platform === 'windows' ? 'powershell' : 'posix-sh';
    return {
      commandSpec: createManagedServerShellSpec({
        command: legacy,
        authority,
        cwd,
        environment: env.environment,
        shellFamily: family,
      }),
      commandMigration: migration('shell_confirmation_required', legacy, {
        originPlatform: authority.platform,
        reasonCodes: ['explicit_shell_approval_required'],
        compatibilityAllowed: compatibilityWriter && authority.nodeKind === 'desktop',
      }),
    };
  }
  return {
    commandSpec: null,
    commandMigration: migration('edit_required', legacy, {
      originPlatform: compatibilityWriter ? authority.platform : 'unknown',
      reasonCodes: ['ambiguous_legacy_command'],
      compatibilityAllowed: compatibilityWriter && authority.nodeKind === 'desktop',
    }),
  };
}

export function normalizeManagedServerRecord(server, options) {
  if (!server || typeof server !== 'object') return server;
  let classified;
  try {
    classified = classifyManagedServerInput(server, options);
  } catch (error) {
    classified = {
      commandSpec: null,
      commandMigration: migration('invalid_disabled', String(server.command || server.startCommand || ''), {
        reasonCodes: [error.code || 'command_validation_failed'],
      }),
    };
  }
  return {
    ...server,
    managedServerRecordVersion: MANAGED_SERVER_RECORD_VERSION,
    ...classified,
  };
}

export function managedServerCommandState(server, options) {
  let normalized = server?.managedServerRecordVersion === MANAGED_SERVER_RECORD_VERSION
    && server?.commandMigration && STATES.has(server.commandMigration.state)
    ? server
    : normalizeManagedServerRecord(server, options);
  let validationError = null;
  try {
    if (normalized.commandSpec?.mode === 'exec') {
      const checked = validateCommandSpecV1(normalized.commandSpec);
      if (options?.authority && (checked.owner.nodeId !== options.authority.nodeId
          || checked.owner.platform !== options.authority.platform
          || checked.owner.nodeKind !== options.authority.nodeKind)) {
        throw new CommandEngineError('command_platform_incompatible');
      }
    } else if (normalized.commandSpec?.mode === 'shell') {
      const checked = validateManagedShellSpecV1(normalized.commandSpec, options.authority, { requireApproval: false });
      if (!checked.approval.confirmed && normalized.commandMigration?.state === 'migrated_exec_active') {
        normalized = {
          ...normalized,
          commandSpec: checked,
          commandMigration: {
            ...normalized.commandMigration,
            state: 'shell_confirmation_required',
            reasonCodes: ['shell_approval_digest_mismatch'],
          },
        };
      }
    }
  } catch (error) {
    validationError = error.code || 'command_validation_failed';
    normalized = {
      ...normalized,
      commandMigration: {
        ...normalized.commandMigration,
        state: 'invalid_disabled',
        reasonCodes: [validationError],
      },
    };
  }
  const migrationState = normalized.commandMigration?.state || 'edit_required';
  return {
    record: normalized,
    commandMode: normalized.commandSpec?.mode || 'legacy',
    migrationState,
    approvalRequired: migrationState === 'shell_confirmation_required',
    platformBinding: normalized.commandSpec?.owner?.platform || normalized.commandMigration?.originPlatform || 'unknown',
    disabledReason: ['invalid_disabled', 'disabled', 'edit_required'].includes(migrationState)
      ? normalized.commandMigration?.reasonCodes?.[0] || migrationState
      : null,
    executable: migrationState === 'migrated_exec_active',
    validationError,
  };
}

export function approveManagedShellRecord(server, authority) {
  if (server?.commandSpec?.mode !== 'shell') throw new CommandEngineError('command_mode_unsupported');
  const candidate = validateManagedShellSpecV1(server.commandSpec, authority, { requireApproval: false });
  const commandSpec = {
    ...candidate,
    approval: {
      label: 'Explicit shell command',
      confirmed: true,
      confirmedDigest: managedShellApprovalDigest(candidate),
      author: 'user',
    },
  };
  validateManagedShellSpecV1(commandSpec, authority, { requireApproval: true });
  return {
    ...server,
    commandSpec,
    commandMigration: {
      ...server.commandMigration,
      state: 'migrated_exec_active',
      reasonCodes: ['explicit_shell_approved'],
    },
  };
}

export const _managedServerCommandInternalsForTests = Object.freeze({
  digest,
  environmentFromLegacy,
  expectedShell,
  trustedNpmProvenance,
});
