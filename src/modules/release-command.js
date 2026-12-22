import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

import {
  CommandEngineError,
  createLocalAuthority,
  validateCommandSpecV1,
} from '../direct-command-engine.js';
import {
  managedShellApprovalDigest,
  shellSpecToDirectSpec,
  validateManagedShellSpecV1,
} from '../managed-server-command.js';
import { getOrbitRuntimeMode, isWslNodeMode } from '../runtime-mode.js';

export const RELEASE_COMMAND_RECORD_VERSION = 1;
export const RELEASE_COMMAND_CLASSIFIER_VERSION = 1;
export const RELEASE_ARTIFACT_PATH_ARG = '__ORBIT_TYPED_ARTIFACT_PATH__';

export const RELEASE_COMMAND_ROLES = Object.freeze([
  'targetBuild',
  'targetVerify',
  'rootVerify',
  'version',
  'releaseNotes',
]);

const ACTIVE_STATE = 'migrated_exec_active';
const STATES = new Set([
  ACTIVE_STATE,
  'shell_confirmation_required',
  'edit_required',
  'invalid_disabled',
  'disabled',
]);
const REQUIRED_ROLES = new Set(['targetBuild']);
const SHELL_SYNTAX = /(?:\|\||&&|[|;<>`]|(?:^|\s)(?:export|set)\s+|\$\(|\$\{|\$[A-Za-z_]|\%[A-Za-z_][A-Za-z0-9_]*\%)/;
// Quoting is excluded from both patterns: if the operator quoted an argument, argv cannot be
// recovered by splitting on whitespace, so the command stays unmigrated rather than guessed at.
const NODE_SCRIPT_LEGACY = /^node\s+([^\s"'`]+\.(?:mjs|cjs|js))((?:\s+[^\s"'`]+)*)\s*$/;
const NODE_ARTIFACT_VERIFIER_LEGACY = /^node\s+([^\s"'`]+\.(?:mjs|cjs|js))((?:\s+[^\s"'`$]+)*)\s+(?:"\$ORBIT_ARTIFACT_PATH"|'\$ORBIT_ARTIFACT_PATH'|\$ORBIT_ARTIFACT_PATH)\s*$/;
const NPM_RUN_LEGACY = /^npm\s+run\s+([A-Za-z0-9][A-Za-z0-9._:-]*)\s*$/;
const SECRET_TEXT = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_ -]?KEY|API[_ -]?KEY|ACCESS[_ -]?KEY|CREDENTIAL)\s*[:=]/i;
const SECRET_NAME = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i;

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function releaseCommandDigest(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
}

function platformName(platform = process.platform) {
  return platform === 'win32' || platform === 'windows' ? 'windows' : platform;
}

export function releaseCommandAuthority(projectRoot, {
  platform = process.platform,
  nodeKind = isWslNodeMode() ? 'wsl' : 'desktop',
  nodeId,
  available = true,
  capabilities,
} = {}) {
  const runtime = nodeKind === 'wsl' ? getOrbitRuntimeMode() : null;
  return createLocalAuthority({
    nodeId: String(
      nodeId
        || runtime?.nodeId
        || process.env.ORBIT_NODE_ID
        || process.env.SIVANTS_NODE_ID
        || `local-${platformName(platform)}`,
    ).trim(),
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

function pathInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeCwd(projectRoot, raw = '.') {
  if (typeof raw !== 'string' || raw.includes('\0')) throw new CommandEngineError('unsafe_cwd');
  const root = realpathSync(projectRoot);
  const candidate = realpathSync(isAbsolute(raw) ? raw : resolve(root, raw || '.'));
  if (!pathInside(root, candidate)) throw new CommandEngineError('unsafe_cwd');
  return relative(root, candidate).replace(/\\/g, '/') || '.';
}

export function createReleaseExecSpec({
  executable,
  args,
  authority,
  cwd = '.',
  environment = { inherit: 'orbit-safe-v1', set: {}, unset: [] },
  timeoutMilliseconds = 90 * 60 * 1000,
  graceMilliseconds = 5000,
  label = 'Release command',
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
    timeout: {
      milliseconds: Math.max(100, Math.min(Number(timeoutMilliseconds) || 90 * 60 * 1000, 24 * 60 * 60 * 1000)),
      graceMilliseconds: Math.max(0, Math.min(Number(graceMilliseconds) || 0, 30_000)),
    },
    output: {
      encoding: 'utf8',
      maxStdoutBytes: output.maxStdoutBytes || 128 * 1024,
      maxStderrBytes: output.maxStderrBytes || 128 * 1024,
      maxLogBytes: output.maxLogBytes || 8 * 1024 * 1024,
    },
    label,
  });
}

function migration(state, legacy, role, sourceField, patch = {}) {
  return {
    classifierVersion: RELEASE_COMMAND_CLASSIFIER_VERSION,
    state,
    role,
    sourceField,
    sourceDigest: releaseCommandDigest(legacy),
    legacy: { original: legacy },
    originPlatform: patch.originPlatform || 'unknown',
    reasonCodes: patch.reasonCodes || [],
    ...patch,
  };
}

function record(role, spec, commandMigration, patch = {}) {
  return {
    recordVersion: RELEASE_COMMAND_RECORD_VERSION,
    role,
    spec,
    migration: commandMigration,
    ...(patch.lastResult ? { lastResult: patch.lastResult } : {}),
  };
}

function validateOwner(spec, authority) {
  if (spec.owner.nodeId !== authority.nodeId
      || spec.owner.platform !== authority.platform
      || spec.owner.nodeKind !== authority.nodeKind) {
    throw new CommandEngineError('command_platform_incompatible');
  }
}

function validateExistingRecord(input, role, authority) {
  if (!input || input.recordVersion !== RELEASE_COMMAND_RECORD_VERSION || input.role !== role) {
    throw new CommandEngineError('command_validation_failed');
  }
  if (!input.migration || !STATES.has(input.migration.state)) throw new CommandEngineError('command_validation_failed');
  if (!input.spec) return input;
  if (input.spec.mode === 'exec') {
    const spec = validateCommandSpecV1(input.spec);
    validateOwner(spec, authority);
    if (spec.args.some(arg => SECRET_TEXT.test(arg))) throw new CommandEngineError('command_validation_failed');
    for (const [name, descriptor] of Object.entries(spec.environment.set)) {
      if (SECRET_NAME.test(name) && descriptor.kind !== 'secretRef') {
        throw new CommandEngineError('command_validation_failed');
      }
    }
    return { ...input, spec };
  }
  if (input.spec.mode === 'shell') {
    const spec = validateManagedShellSpecV1(input.spec, authority, { requireApproval: false });
    if (SECRET_TEXT.test(spec.command)) throw new CommandEngineError('command_validation_failed');
    const active = spec.approval.confirmed === true;
    return {
      ...input,
      spec,
      migration: {
        ...input.migration,
        state: active ? ACTIVE_STATE : 'shell_confirmation_required',
        reasonCodes: [active ? 'explicit_shell_approved' : 'shell_approval_digest_mismatch'],
      },
    };
  }
  throw new CommandEngineError('command_mode_unsupported');
}

function trustedPackageScript(provenance, legacy, projectRoot) {
  if (!provenance || provenance.version !== 1 || provenance.kind !== 'package-json-script') return null;
  const sourceRelative = String(provenance.sourceRelative || '');
  const scriptName = String(provenance.scriptName || '');
  if (!sourceRelative || !scriptName || sourceRelative.includes('..') || isAbsolute(sourceRelative)) return null;
  let manifestPath;
  let raw;
  let parsed;
  try {
    const root = realpathSync(projectRoot);
    manifestPath = realpathSync(resolve(root, sourceRelative));
    if (!pathInside(root, manifestPath) || !existsSync(manifestPath)) return null;
    raw = readFileSync(manifestPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (releaseCommandDigest(raw) !== provenance.manifestDigest) return null;
  if (typeof parsed.scripts?.[scriptName] !== 'string') return null;
  if (releaseCommandDigest(parsed.scripts[scriptName]) !== provenance.scriptDigest) return null;
  if (legacy !== `npm run ${scriptName}`) return null;
  return { sourceRelative, scriptName };
}

// A release command of the form `node <script inside the project> [literal args]` is already
// exactly what the typed engine wants: a native executable plus literal argv, no shell in the
// middle. The script has to resolve inside the project root — the same trust boundary the
// engine applies to cwd — and the command must be free of quoting so argv is unambiguous.
function projectNodeScript(legacy, projectRoot) {
  const match = NODE_SCRIPT_LEGACY.exec(legacy.trim());
  if (!match) return null;
  const requested = match[1];
  if (isAbsolute(requested) || requested.split(/[\\/]/).includes('..')) return null;
  let root;
  let target;
  try {
    root = realpathSync(projectRoot);
    target = realpathSync(resolve(root, requested));
  } catch {
    return null;
  }
  if (!pathInside(root, target) || !existsSync(target)) return null;
  const rest = (match[2] || '').trim();
  return {
    script: relative(root, target).replace(/\\/g, '/') || requested,
    args: rest ? rest.split(/\s+/) : [],
  };
}

function projectArtifactVerifier(legacy, projectRoot) {
  const match = NODE_ARTIFACT_VERIFIER_LEGACY.exec(legacy.trim());
  if (!match) return null;
  const literalPrefix = `node ${match[1]}${match[2] || ''}`;
  const nodeScript = projectNodeScript(literalPrefix, projectRoot);
  if (!nodeScript) return null;
  return { ...nodeScript, args: [...nodeScript.args, RELEASE_ARTIFACT_PATH_ARG] };
}

// `npm run <script>` is only accepted when the script actually exists in the project's
// package.json, so the argv is bounded by the manifest rather than by free text.
function packageJsonScriptName(legacy, projectRoot) {
  const match = NPM_RUN_LEGACY.exec(legacy.trim());
  if (!match) return null;
  const scriptName = match[1];
  try {
    const manifest = resolve(realpathSync(projectRoot), 'package.json');
    if (!existsSync(manifest)) return null;
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof parsed?.scripts?.[scriptName] !== 'string') return null;
  } catch {
    return null;
  }
  return scriptName;
}

// Windows ships npm as npm.cmd — a batch file, which the engine rejects because it only
// spawns validated PE binaries. npm.cmd itself is just a shim around node + npm-cli.js, so
// resolve that entry point next to the node.exe on PATH and invoke it the same way.
function npmCliScriptPath(authority, pathValue = process.env.PATH) {
  const separator = authority.platform === 'windows' ? ';' : ':';
  const nodeExecutable = authority.platform === 'windows' ? 'node.exe' : 'node';
  for (const entry of String(pathValue || '').split(separator)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    try {
      if (!existsSync(resolve(dir, nodeExecutable))) continue;
      const cli = resolve(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (existsSync(cli)) return cli;
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveNpmInvocation(authority) {
  if (authority.platform !== 'windows') return { executable: 'npm', prefixArgs: [] };
  const cli = npmCliScriptPath(authority);
  return cli ? { executable: 'node', prefixArgs: [cli] } : null;
}

function shellCandidate({ legacy, role, authority, cwd, timeoutMilliseconds }) {
  const family = authority.platform === 'windows' ? 'powershell' : 'posix-sh';
  const executable = family === 'powershell' ? 'powershell.exe' : '/bin/sh';
  const spec = {
    schemaVersion: 1,
    mode: 'shell',
    shell: { family, executable },
    command: legacy,
    cwd: { base: 'project', relative: cwd },
    environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    owner: ownerFor(authority),
    timeout: {
      milliseconds: Math.max(100, Math.min(Number(timeoutMilliseconds) || 90 * 60 * 1000, 24 * 60 * 60 * 1000)),
      graceMilliseconds: 5000,
    },
    output: {
      encoding: 'utf8',
      maxStdoutBytes: 128 * 1024,
      maxStderrBytes: 128 * 1024,
      maxLogBytes: 8 * 1024 * 1024,
    },
    label: `Release ${role} shell candidate`,
    approval: {
      label: 'Explicit shell command',
      confirmed: false,
      confirmedDigest: null,
      author: 'unconfirmed',
    },
  };
  validateManagedShellSpecV1(spec, authority, { requireApproval: false });
  return spec;
}

export function classifyReleaseCommand({
  role,
  legacyValue,
  existingRecord = null,
  typedRecord = null,
  detectorProvenance = null,
  projectRoot,
  authority = releaseCommandAuthority(projectRoot),
  sourceField,
  writer = 'read',
  timeoutMilliseconds,
} = {}) {
  if (!RELEASE_COMMAND_ROLES.includes(role)) throw new CommandEngineError('command_validation_failed');
  const legacyProvided = typeof legacyValue === 'string';
  const legacy = legacyProvided ? legacyValue : '';
  const field = sourceField || role;
  const supplied = typedRecord || existingRecord;
  const existingLegacy = supplied?.migration?.legacy?.original;
  const legacyChanged = existingLegacy !== undefined && legacyProvided && legacy !== existingLegacy;
  const artifactVerifier = ['targetVerify', 'rootVerify'].includes(role)
    ? projectArtifactVerifier(legacy, projectRoot)
    : null;

  // A stored `edit_required` record carries no spec — it is a placeholder saying the classifier
  // could not migrate the preserved command. Re-run classification on it instead of returning the
  // placeholder forever, so configs saved before the classifier learned a command shape heal
  // themselves. Records the operator disabled, or that failed validation, are left alone.
  const unmigratedPlaceholder = !!supplied
    && !supplied.spec
    && supplied.migration?.state === 'edit_required'
    && legacyProvided
    && !!legacy;
  const remigratableArtifactShell = !!supplied
    && supplied.migration?.state === 'shell_confirmation_required'
    && legacyProvided
    && !!artifactVerifier;

  if (supplied && !legacyChanged && !unmigratedPlaceholder && !remigratableArtifactShell) {
    try {
      return validateExistingRecord(supplied, role, authority);
    } catch (error) {
      // Typed specs are bound to the node that authored them, but orbit-release.json travels
      // between machines through git. When the only problem is that another node owns the
      // record, re-derive one for this node from the preserved command instead of freezing it
      // as invalid — otherwise a config saved on Windows permanently disables the Mac.
      if (error.code !== 'command_platform_incompatible' || !legacyProvided || !legacy) {
        return record(role, null, migration('invalid_disabled', legacy, role, field, {
          originPlatform: authority.platform,
          reasonCodes: [error.code || 'command_validation_failed'],
        }));
      }
    }
  }

  if (!legacy) {
    const state = REQUIRED_ROLES.has(role) ? 'invalid_disabled' : 'disabled';
    return record(role, null, migration(state, legacy, role, field, {
      originPlatform: authority.platform,
      reasonCodes: [REQUIRED_ROLES.has(role) ? 'required_command_missing' : 'optional_command_absent'],
    }));
  }
  if (legacy.includes('\0') || SECRET_TEXT.test(legacy)) {
    const rejectedMigration = migration('invalid_disabled', legacy, role, field, {
      originPlatform: authority.platform,
      reasonCodes: [legacy.includes('\0') ? 'nul_forbidden' : 'secret_literal_forbidden'],
    });
    if (SECRET_TEXT.test(legacy)) rejectedMigration.legacy = { original: null };
    return record(role, null, rejectedMigration);
  }
  if (authority.nodeKind === 'wsl' && writer !== 'detector') {
    return record(role, null, migration('edit_required', legacy, role, field, {
      originPlatform: authority.platform,
      reasonCodes: ['legacy_write_forbidden_on_wsl'],
    }));
  }

  const cwd = normalizeCwd(projectRoot, '.');
  if (artifactVerifier) {
    const spec = createReleaseExecSpec({
      executable: 'node',
      args: [artifactVerifier.script, ...artifactVerifier.args],
      authority,
      cwd,
      timeoutMilliseconds,
      label: `Release ${role}: node ${artifactVerifier.script} (typed artifact path)`,
    });
    return record(role, spec, migration(ACTIVE_STATE, legacy, role, field, {
      originPlatform: authority.platform,
      reasonCodes: ['project_node_script_artifact_path'],
      detector: { kind: 'project-node-script-artifact-path', sourceRelative: artifactVerifier.script },
    }));
  }
  const trusted = trustedPackageScript(detectorProvenance, legacy, projectRoot);
  if (trusted && authority.platform !== 'windows') {
    const spec = createReleaseExecSpec({
      executable: 'npm',
      args: ['run', trusted.scriptName],
      authority,
      cwd,
      timeoutMilliseconds,
      label: `Release ${role}: npm run ${trusted.scriptName}`,
    });
    return record(role, spec, migration(ACTIVE_STATE, legacy, role, field, {
      originPlatform: authority.platform,
      reasonCodes: ['trusted_package_json_detector'],
      detector: {
        kind: 'package-json-script',
        sourceRelative: trusted.sourceRelative,
        scriptName: trusted.scriptName,
      },
    }));
  }
  if (SHELL_SYNTAX.test(legacy)) {
    return record(role, shellCandidate({ legacy, role, authority, cwd, timeoutMilliseconds }), migration(
      'shell_confirmation_required',
      legacy,
      role,
      field,
      {
        originPlatform: authority.platform,
        reasonCodes: ['explicit_shell_approval_required'],
      },
    ));
  }
  const nodeScript = projectNodeScript(legacy, projectRoot);
  if (nodeScript) {
    const spec = createReleaseExecSpec({
      executable: 'node',
      args: [nodeScript.script, ...nodeScript.args],
      authority,
      cwd,
      timeoutMilliseconds,
      label: `Release ${role}: node ${nodeScript.script}`,
    });
    return record(role, spec, migration(ACTIVE_STATE, legacy, role, field, {
      originPlatform: authority.platform,
      reasonCodes: ['project_node_script'],
      detector: { kind: 'project-node-script', sourceRelative: nodeScript.script },
    }));
  }

  const scriptName = packageJsonScriptName(legacy, projectRoot);
  if (scriptName) {
    const npm = resolveNpmInvocation(authority);
    if (npm) {
      const spec = createReleaseExecSpec({
        executable: npm.executable,
        args: [...npm.prefixArgs, 'run', scriptName],
        authority,
        cwd,
        timeoutMilliseconds,
        label: `Release ${role}: npm run ${scriptName}`,
      });
      return record(role, spec, migration(ACTIVE_STATE, legacy, role, field, {
        originPlatform: authority.platform,
        reasonCodes: ['package_json_script'],
        detector: { kind: 'package-json-script', sourceRelative: 'package.json', scriptName },
      }));
    }
    return record(role, null, migration('edit_required', legacy, role, field, {
      originPlatform: authority.platform,
      reasonCodes: ['windows_npm_native_executable_required'],
    }));
  }

  return record(role, null, migration('edit_required', legacy, role, field, {
    originPlatform: writer === 'read' ? 'unknown' : authority.platform,
    reasonCodes: [trusted && authority.platform === 'windows'
      ? 'windows_npm_native_executable_required'
      : 'ambiguous_legacy_command'],
  }));
}

export function releaseCommandState(commandRecord, authority) {
  let checked;
  try {
    checked = validateExistingRecord(commandRecord, commandRecord?.role, authority);
  } catch (error) {
    checked = {
      ...commandRecord,
      spec: null,
      migration: {
        ...(commandRecord?.migration || {}),
        state: 'invalid_disabled',
        reasonCodes: [error.code || 'command_validation_failed'],
      },
    };
  }
  const migrationStatus = checked?.migration?.state || 'invalid_disabled';
  return {
    record: checked,
    role: checked?.role || null,
    mode: checked?.spec?.mode || 'legacy',
    executable: migrationStatus === ACTIVE_STATE,
    migrationStatus,
    approvalRequired: migrationStatus === 'shell_confirmation_required',
    platformBinding: checked?.spec?.owner?.platform || checked?.migration?.originPlatform || 'unknown',
    authorityNodeId: checked?.spec?.owner?.nodeId || null,
    disabledReason: ['edit_required', 'invalid_disabled', 'disabled'].includes(migrationStatus)
      ? checked?.migration?.reasonCodes?.[0] || migrationStatus
      : null,
    command: checked?.spec?.mode === 'exec'
      ? { executable: checked.spec.executable, args: [...checked.spec.args] }
      : null,
    preservedLegacy: {
      sourceField: checked?.migration?.sourceField || null,
      sourceDigest: checked?.migration?.sourceDigest || null,
    },
    lastTypedExecutionResult: checked?.lastResult || null,
  };
}

export function approveReleaseShellRecord(commandRecord, authority) {
  if (commandRecord?.spec?.mode !== 'shell') throw new CommandEngineError('command_mode_unsupported');
  const candidate = validateManagedShellSpecV1(commandRecord.spec, authority, { requireApproval: false });
  const spec = {
    ...candidate,
    approval: {
      label: 'Explicit shell command',
      confirmed: true,
      confirmedDigest: managedShellApprovalDigest(candidate),
      author: 'user',
    },
  };
  validateManagedShellSpecV1(spec, authority, { requireApproval: true });
  return {
    ...commandRecord,
    spec,
    migration: {
      ...commandRecord.migration,
      state: ACTIVE_STATE,
      reasonCodes: ['explicit_shell_approved'],
    },
  };
}

export function releaseCommandToExecSpec(commandRecord, authority) {
  const state = releaseCommandState(commandRecord, authority);
  if (!state.executable) throw new CommandEngineError(
    state.approvalRequired ? 'command_approval_required' : 'command_validation_failed',
  );
  if (state.record.spec.mode === 'exec') return validateCommandSpecV1(state.record.spec);
  return shellSpecToDirectSpec(state.record.spec, authority);
}

export const _releaseCommandInternalsForTests = Object.freeze({
  trustedPackageScript,
  projectArtifactVerifier,
  shellCandidate,
  validateExistingRecord,
});
