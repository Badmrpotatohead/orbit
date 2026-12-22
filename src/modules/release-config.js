import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, extname, isAbsolute, join } from 'node:path';
import {
  classifyReleaseCommand,
  releaseCommandAuthority,
  releaseCommandState,
} from './release-command.js';

const RELEASE_CONFIG_FILE = 'orbit-release.json';
const RELEASE_SCHEMA_VERSION = 3;
const PLATFORM_KEYS = new Set(['win', 'mac', 'android', 'ios', 'linux']);
const EDITABLE_TARGET_KINDS = new Set(['exe', 'dmg', 'apk', 'aab', 'ipa', 'zip']);
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const LEGACY_TARGET_DEFAULTS = {
  win: { label: 'Windows installer', kind: 'installer' },
  mac: { label: 'macOS DMG', kind: 'dmg' },
  android: { label: 'Android build', kind: 'apk' },
  ios: { label: 'iOS build', kind: 'ipa' },
  linux: { label: 'Linux package', kind: 'package' },
};

function plainError(message, details = []) {
  return {
    enabled: false,
    reason: 'invalid',
    error: 'Release config is missing or invalid.',
    message,
    details,
  };
}

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDisplayName(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function validateCommand(value, field, errors) {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(`${field} must be a non-empty string.`);
    return '';
  }
  return value.trim();
}

function validateArtifacts(value, field, errors) {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${field} must be a non-empty array.`);
    return [];
  }
  const out = [];
  value.forEach((artifact, idx) => {
    if (typeof artifact !== 'string' || !artifact.trim()) {
      errors.push(`${field}[${idx}] must be a non-empty string.`);
    } else {
      out.push(artifact.trim());
    }
  });
  return out;
}

function validateOptionalCommand(value, field, errors) {
  if (value === undefined || value === null || value === '') return null;
  return validateCommand(value, field, errors);
}

function validateOptionalString(value, field, errors) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(`${field} must be a non-empty string when present.`);
    return null;
  }
  return value.trim();
}

function validateUploadArtifact(value, kind, field, errors) {
  const artifact = validateOptionalString(value, field, errors);
  if (!artifact) return null;
  const normalized = artifact.replace(/\\/g, '/').replace(/^\.\//, '');
  if (kind !== 'aab') errors.push(`${field} is supported only when target kind is 'aab'.`);
  if (isAbsolute(artifact) || normalized.startsWith('/') || normalized.split('/').includes('..') || /[*?]/.test(normalized)) {
    errors.push(`${field} must be one exact project-relative artifact path without globs or '..'.`);
  }
  if (extname(normalized).toLowerCase() !== '.aab') errors.push(`${field} must identify an .aab file.`);
  return normalized;
}

function normalizedStoreBound(value, kind) {
  if (typeof value === 'boolean') return value;
  // Configs created before distribution intent existed retain the built-in
  // artifact-kind baseline. Projects can persist either boolean to override it.
  return ['aab', 'ipa'].includes(String(kind || '').toLowerCase()) ? true : undefined;
}

function validateSigning(value, errors) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    errors.push('signing must be an object when present.');
    return null;
  }
  const signing = {};
  for (const [platform, spec] of Object.entries(value)) {
    if (!isPlainObject(spec)) {
      errors.push(`signing.${platform} must be an object.`);
      continue;
    }
    if (!PLATFORM_KEYS.has(platform)) {
      errors.push(`signing.${platform} is not a supported platform.`);
      continue;
    }
    if (isPlainObject(spec.env)) {
      const env = {};
      for (const [envName, source] of Object.entries(spec.env)) {
        const normalizedEnvName = String(envName || '').trim();
        const normalizedVaultService = typeof source === 'string'
          ? source.trim()
          : (typeof source?.vault === 'string' ? source.vault.trim() : '');
        if (!ENV_NAME_PATTERN.test(normalizedEnvName)) {
          errors.push(`signing.${platform}.env.${normalizedEnvName || '<empty>'} must be a valid environment variable name.`);
          continue;
        }
        if (!normalizedVaultService) {
          errors.push(`signing.${platform}.env.${normalizedEnvName} must reference a vault service.`);
          continue;
        }
        env[normalizedEnvName] = typeof source === 'string'
          ? normalizedVaultService
          : { vault: normalizedVaultService };
      }
      if (Object.keys(env).length) signing[platform] = { env };
      continue;
    }
    errors.push(`signing.${platform}.env must be an object.`);
  }
  return signing;
}

function resolveDisplayName(rawDisplayName, projectMeta, projectSlug) {
  const displayName = normalizeDisplayName(rawDisplayName);
  if (displayName) return displayName;
  const projectDisplayName = normalizeDisplayName(projectMeta?.display_name) || normalizeDisplayName(projectMeta?.displayName);
  if (projectDisplayName) return projectDisplayName;
  return normalizeDisplayName(projectSlug) || '';
}

function validateTargetSpec(targetId, spec, field, errors, legacy = false) {
  if (!isPlainObject(spec)) {
    errors.push(`${field} must be an object.`);
    return null;
  }
  const platform = typeof spec.platform === 'string' && spec.platform.trim()
    ? spec.platform.trim().toLowerCase()
    : (legacy ? targetId : '');
  if (!PLATFORM_KEYS.has(platform)) errors.push(`${field}.platform must be one of: ${Array.from(PLATFORM_KEYS).join(', ')}.`);
  const defaults = LEGACY_TARGET_DEFAULTS[platform] || {};
  const label = legacy
    ? (typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : defaults.label)
    : (typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : '');
  if (!label) errors.push(`${field}.label must be a non-empty string.`);
  const kind = legacy
    ? (typeof spec.kind === 'string' && spec.kind.trim() ? spec.kind.trim() : defaults.kind)
    : (typeof spec.kind === 'string' && spec.kind.trim() ? spec.kind.trim() : '');
  if (!kind) errors.push(`${field}.kind must be a non-empty string.`);
  let buildCommand = '';
  if (kind === 'ipa') {
    if (Object.hasOwn(spec, 'buildCommand')) {
      errors.push(`${field}.buildCommand is forbidden when kind is 'ipa'; Orbit runs the native iOS Fastlane build.`);
    }
  } else {
    buildCommand = spec.commandRecords?.build
      ? validateOptionalCommand(spec.buildCommand, `${field}.buildCommand`, errors)
        || String(spec.commandRecords.build?.migration?.legacy?.original || '')
      : validateCommand(spec.buildCommand, `${field}.buildCommand`, errors);
  }
  const verifyCommand = validateOptionalCommand(spec.verifyCommand, `${field}.verifyCommand`, errors);
  const uploadLane = validateOptionalString(spec.uploadLane, `${field}.uploadLane`, errors);
  const uploadBranch = validateOptionalString(spec.uploadBranch, `${field}.uploadBranch`, errors);
  const uploadArtifact = validateUploadArtifact(spec.uploadArtifact, kind, `${field}.uploadArtifact`, errors);
  if (spec.autoUpload !== undefined && typeof spec.autoUpload !== 'boolean') {
    errors.push(`${field}.autoUpload must be a boolean when present.`);
  }
  if (spec.storeBound !== undefined && typeof spec.storeBound !== 'boolean') {
    errors.push(`${field}.storeBound must be a boolean when present.`);
  }
  const storeBound = normalizedStoreBound(spec.storeBound, kind);
  return {
    label,
    platform,
    ...(kind === 'ipa' ? {} : { buildCommand }),
    artifacts: kind === 'ipa' && spec.artifacts === undefined
      ? []
      : validateArtifacts(spec.artifacts, `${field}.artifacts`, errors),
    kind,
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(spec.autoUpload === true ? { autoUpload: true } : {}),
    ...(typeof storeBound === 'boolean' ? { storeBound } : {}),
    ...(uploadLane ? { uploadLane } : {}),
    ...(uploadBranch ? { uploadBranch } : {}),
    ...(uploadArtifact ? { uploadArtifact } : {}),
  };
}

function normalizeCommandRecords(raw, targets, targetSource, sourceField, {
  projectRoot,
  authority,
  writer = 'read',
  timeoutMilliseconds,
} = {}) {
  const resolvedAuthority = authority || releaseCommandAuthority(projectRoot);
  const rootRecords = {
    verify: classifyReleaseCommand({
      role: 'rootVerify',
      legacyValue: raw.verifyCommand,
      existingRecord: raw.commandRecords?.verify,
      detectorProvenance: raw.commandRecords?.verify?.detectorProvenance,
      projectRoot,
      authority: resolvedAuthority,
      sourceField: 'verifyCommand',
      writer,
      timeoutMilliseconds,
    }),
    version: classifyReleaseCommand({
      role: 'version',
      legacyValue: raw.versionCommand,
      existingRecord: raw.commandRecords?.version,
      detectorProvenance: raw.commandRecords?.version?.detectorProvenance,
      projectRoot,
      authority: resolvedAuthority,
      sourceField: 'versionCommand',
      writer,
      timeoutMilliseconds,
    }),
    releaseNotes: classifyReleaseCommand({
      role: 'releaseNotes',
      legacyValue: raw.releaseNotesCommand,
      existingRecord: raw.commandRecords?.releaseNotes,
      detectorProvenance: raw.commandRecords?.releaseNotes?.detectorProvenance,
      projectRoot,
      authority: resolvedAuthority,
      sourceField: 'releaseNotesCommand',
      writer,
      timeoutMilliseconds,
    }),
  };
  const commandStates = Object.fromEntries(
    Object.entries(rootRecords).map(([key, value]) => [key, releaseCommandState(value, resolvedAuthority)]),
  );
  for (const [targetId, target] of Object.entries(targets)) {
    const source = targetSource?.[targetId] || {};
    const commandRecords = {};
    if (target.kind !== 'ipa') {
      commandRecords.build = classifyReleaseCommand({
        role: 'targetBuild',
        legacyValue: source.buildCommand,
        existingRecord: source.commandRecords?.build,
        detectorProvenance: source.commandRecords?.build?.detectorProvenance || source.detectorProvenance,
        projectRoot,
        authority: resolvedAuthority,
        sourceField: `${sourceField}.${targetId}.buildCommand`,
        writer,
        timeoutMilliseconds,
      });
    }
    commandRecords.verify = classifyReleaseCommand({
      role: 'targetVerify',
      legacyValue: source.verifyCommand,
      existingRecord: source.commandRecords?.verify,
      detectorProvenance: source.commandRecords?.verify?.detectorProvenance,
      projectRoot,
      authority: resolvedAuthority,
      sourceField: `${sourceField}.${targetId}.verifyCommand`,
      writer,
      timeoutMilliseconds,
    });
    target.commandRecords = commandRecords;
    target.commandStates = Object.fromEntries(
      Object.entries(commandRecords).map(([key, value]) => [key, releaseCommandState(value, resolvedAuthority)]),
    );
  }
  return { rootRecords, commandStates, authority: resolvedAuthority };
}

export function normalizeReleaseConfig(raw, {
  projectMeta = null,
  projectSlug = '',
  projectRoot = process.cwd(),
  authority = null,
  writer = 'read',
  timeoutMilliseconds,
} = {}) {
  const errors = [];
  if (!isPlainObject(raw)) return plainError('Release config must be a JSON object.');
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 2 && raw.schemaVersion !== RELEASE_SCHEMA_VERSION) {
    errors.push(`schemaVersion ${String(raw.schemaVersion)} is unsupported.`);
  }

  const displayName = resolveDisplayName(raw.displayName, projectMeta, projectSlug);
  if (!displayName) errors.push('displayName must be a non-empty string.');

  const hasTargets = raw.targets !== undefined;
  const hasPlatforms = raw.platforms !== undefined;
  if (hasTargets && hasPlatforms && Number(raw.schemaVersion || 0) < RELEASE_SCHEMA_VERSION) {
    errors.push('Use either targets or legacy platforms, not both.');
  }

  const targets = {};
  const targetSource = hasTargets ? raw.targets : raw.platforms;
  const sourceField = hasTargets ? 'targets' : 'platforms';
  if (!isPlainObject(targetSource)) {
    errors.push(`${sourceField} must be an object.`);
  } else {
    for (const [targetId, spec] of Object.entries(targetSource)) {
      const normalizedId = String(targetId || '').trim();
      if (!normalizedId) {
        errors.push(`${sourceField} target ids must be non-empty strings.`);
        continue;
      }
      if (!hasTargets && !PLATFORM_KEYS.has(normalizedId)) {
        errors.push(`Unsupported platform '${normalizedId}'.`);
        continue;
      }
      const target = validateTargetSpec(normalizedId, spec, `${sourceField}.${normalizedId}`, errors, !hasTargets);
      if (target) targets[normalizedId] = target;
    }
    if (Object.keys(targets).length === 0) errors.push('At least one supported release target must be configured.');
  }

  const verifyCommand = validateOptionalCommand(raw.verifyCommand, 'verifyCommand', errors);
  const releaseNotesCommand = validateOptionalCommand(raw.releaseNotesCommand, 'releaseNotesCommand', errors);
  const versionCommand = validateOptionalCommand(raw.versionCommand, 'versionCommand', errors);
  const signing = validateSigning(raw.signing, errors);

  let publish = null;
  if (raw.publish !== undefined) {
    if (!isPlainObject(raw.publish)) {
      errors.push('publish must be an object when present.');
    } else {
      publish = {
        provider: typeof raw.publish.provider === 'string' ? raw.publish.provider.trim() : '',
        repo: typeof raw.publish.repo === 'string' ? raw.publish.repo.trim() : '',
        draft: raw.publish.draft !== false,
      };
      if (raw.publish.autoTargets !== undefined) {
        if (!Array.isArray(raw.publish.autoTargets) || raw.publish.autoTargets.some(target => typeof target !== 'string' || !target.trim())) {
          errors.push('publish.autoTargets must be an array of non-empty target ids.');
        } else {
          publish.autoTargets = [...new Set(raw.publish.autoTargets.map(target => target.trim()))];
        }
      }
      if (!publish.provider) errors.push('publish.provider must be a non-empty string.');
      if (!publish.repo) errors.push('publish.repo must be a non-empty string.');
    }
  }

  if (errors.length) return plainError('Release config validation failed.', errors);
  let commands;
  try {
    commands = normalizeCommandRecords(raw, targets, targetSource, sourceField, {
      projectRoot,
      authority,
      writer,
      timeoutMilliseconds,
    });
  } catch (error) {
    return plainError('Release command normalization failed.', [error.code || 'command_validation_failed']);
  }
  return {
    enabled: true,
    config: {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      displayName,
      targets,
      commandRecords: commands.rootRecords,
      commandStates: commands.commandStates,
      ...((isPlainObject(raw.legacyPlatforms) || isPlainObject(raw.platforms))
        ? { legacyPlatforms: structuredClone(raw.legacyPlatforms || raw.platforms) }
        : {}),
      ...(Number.isInteger(raw.schemaVersion) && raw.schemaVersion < RELEASE_SCHEMA_VERSION
        ? { legacySchemaVersion: raw.schemaVersion }
        : {}),
      ...(verifyCommand ? { verifyCommand } : {}),
      ...(releaseNotesCommand ? { releaseNotesCommand } : {}),
      ...(versionCommand ? { versionCommand } : {}),
      ...(signing ? { signing } : {}),
      publish,
    },
  };
}

export const validateReleaseConfig = normalizeReleaseConfig;

function plainValidationResult(errors) {
  return plainError('Release config validation failed.', errors);
}

function validateEditableTargetSpec(targetId, spec, errors) {
  if (!isPlainObject(spec)) {
    errors.push(`targets.${targetId} must be an object.`);
    return null;
  }
  const label = typeof spec.label === 'string' ? spec.label.trim() : '';
  if (!label) errors.push(`targets.${targetId}.label must be a non-empty string.`);
  const platform = typeof spec.platform === 'string' ? spec.platform.trim().toLowerCase() : '';
  if (!PLATFORM_KEYS.has(platform)) errors.push(`targets.${targetId}.platform must be one of: ${Array.from(PLATFORM_KEYS).join(', ')}.`);
  const kind = typeof spec.kind === 'string' ? spec.kind.trim().toLowerCase() : '';
  if (!EDITABLE_TARGET_KINDS.has(kind)) errors.push(`targets.${targetId}.kind must be one of: ${Array.from(EDITABLE_TARGET_KINDS).join(', ')}.`);
  // An ipa declares no artifacts: Orbit runs the native Fastlane build and owns
  // the output path. validateTargetSpec (the read path) has always exempted it;
  // this save path did not, so saving Build Settings rejected — and could strip —
  // any iOS target the read path had just accepted.
  const artifacts = kind === 'ipa' && spec.artifacts === undefined
    ? []
    : validateArtifacts(spec.artifacts, `targets.${targetId}.artifacts`, errors);
  let buildCommand = '';
  if (kind === 'ipa') {
    if (Object.hasOwn(spec, 'buildCommand')) {
      errors.push(`targets.${targetId}.buildCommand is forbidden when kind is 'ipa'; Orbit runs the native iOS Fastlane build.`);
    }
  } else {
    buildCommand = spec.commandRecords?.build
      ? validateOptionalCommand(spec.buildCommand, `targets.${targetId}.buildCommand`, errors)
        || String(spec.commandRecords.build?.migration?.legacy?.original || '')
      : validateCommand(spec.buildCommand, `targets.${targetId}.buildCommand`, errors);
  }
  const verifyCommand = validateOptionalCommand(spec.verifyCommand, `targets.${targetId}.verifyCommand`, errors);
  const uploadLane = validateOptionalString(spec.uploadLane, `targets.${targetId}.uploadLane`, errors);
  const uploadBranch = validateOptionalString(spec.uploadBranch, `targets.${targetId}.uploadBranch`, errors);
  const uploadArtifact = validateUploadArtifact(spec.uploadArtifact, kind, `targets.${targetId}.uploadArtifact`, errors);
  if (spec.autoUpload !== undefined && typeof spec.autoUpload !== 'boolean') {
    errors.push(`targets.${targetId}.autoUpload must be a boolean when present.`);
  }
  if (spec.storeBound !== undefined && typeof spec.storeBound !== 'boolean') {
    errors.push(`targets.${targetId}.storeBound must be a boolean when present.`);
  }
  const storeBound = normalizedStoreBound(spec.storeBound, kind);
  return {
    label,
    platform,
    ...(kind === 'ipa' ? {} : { buildCommand }),
    artifacts,
    kind,
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(spec.autoUpload === true ? { autoUpload: true } : {}),
    ...(typeof storeBound === 'boolean' ? { storeBound } : {}),
    ...(uploadLane ? { uploadLane } : {}),
    ...(uploadBranch ? { uploadBranch } : {}),
    ...(uploadArtifact ? { uploadArtifact } : {}),
    ...(isPlainObject(spec.commandRecords) ? { commandRecords: spec.commandRecords } : {}),
    ...(isPlainObject(spec.detectorProvenance) ? { detectorProvenance: spec.detectorProvenance } : {}),
  };
}

function validateEditablePublish(value, errors) {
  if (value === undefined || value === null || value === false) return null;
  if (!isPlainObject(value)) {
    errors.push('publish must be an object when present.');
    return null;
  }
  if (value.enabled === false) return null;
  const provider = typeof value.provider === 'string' && value.provider.trim()
    ? value.provider.trim().toLowerCase()
    : 'github';
  const repo = typeof value.repo === 'string' ? value.repo.trim() : '';
  if (provider !== 'github') errors.push('publish.provider must be github.');
  if (!GITHUB_REPO_PATTERN.test(repo)) errors.push('publish.repo must be in owner/repo format.');
  const publish = { provider: 'github', repo, draft: value.draft !== false };
  if (value.autoTargets !== undefined) {
    if (!Array.isArray(value.autoTargets) || value.autoTargets.some(target => typeof target !== 'string' || !target.trim())) {
      errors.push('publish.autoTargets must be an array of non-empty target ids.');
    } else {
      publish.autoTargets = [...new Set(value.autoTargets.map(target => target.trim()))];
    }
  }
  return publish;
}

function validateEditableSigning(value, errors, warnings, vaultServices = new Set(), remotePlatforms = {}) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    errors.push('signing must be an object when present.');
    return null;
  }
  const signing = {};
  for (const [platformKey, spec] of Object.entries(value)) {
    const platform = String(platformKey || '').trim().toLowerCase();
    if (!PLATFORM_KEYS.has(platform)) {
      errors.push(`signing.${platform || '<empty>'} must use one of: ${Array.from(PLATFORM_KEYS).join(', ')}.`);
      continue;
    }
    if (!isPlainObject(spec) || !isPlainObject(spec.env)) {
      errors.push(`signing.${platform}.env must be an object.`);
      continue;
    }
    const env = {};
    for (const [envName, source] of Object.entries(spec.env)) {
      const normalizedEnvName = String(envName || '').trim();
      const normalizedVaultService = typeof source === 'string'
        ? source.trim()
        : (typeof source?.vault === 'string' ? source.vault.trim() : '');
      if (!ENV_NAME_PATTERN.test(normalizedEnvName)) {
        errors.push(`signing.${platform}.env.${normalizedEnvName || '<empty>'} must be a valid environment variable name.`);
        continue;
      }
      if (!normalizedVaultService) {
        errors.push(`signing.${platform}.env.${normalizedEnvName} must reference a vault service.`);
        continue;
      }
      if (!vaultServices.has(normalizedVaultService)) {
        const remoteNode = remotePlatforms?.[platform];
        if (remoteNode) {
          warnings.push(`signing.${platform}.env.${normalizedEnvName} references vault service '${normalizedVaultService}' not present on this machine; will resolve on ${remoteNode} at build time.`);
        } else {
          errors.push(`signing.${platform}.env.${normalizedEnvName} references missing vault service '${normalizedVaultService}'.`);
          continue;
        }
      }
      env[normalizedEnvName] = normalizedVaultService;
    }
    if (Object.keys(env).length) signing[platform] = { env };
  }
  return Object.keys(signing).length ? signing : null;
}

export function validateEditableReleaseConfig(raw, {
  projectMeta = null,
  projectSlug = '',
  projectRoot = process.cwd(),
  authority = null,
  writer = 'api-compatibility',
  vaultServices = [],
  remotePlatforms = {},
  timeoutMilliseconds,
} = {}) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(raw)) return plainError('Release config must be a JSON object.');
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 2 && raw.schemaVersion !== RELEASE_SCHEMA_VERSION) {
    errors.push(`schemaVersion ${String(raw.schemaVersion)} is unsupported.`);
  }

  const displayName = resolveDisplayName(raw.displayName, projectMeta, projectSlug);
  if (!displayName) errors.push('displayName must be a non-empty string.');

  const targets = {};
  if (!isPlainObject(raw.targets)) {
    errors.push('targets must be an object.');
  } else {
    for (const [targetId, spec] of Object.entries(raw.targets)) {
      const normalizedId = String(targetId || '').trim();
      if (!normalizedId) {
        errors.push('targets target ids must be non-empty strings.');
        continue;
      }
      if (Object.hasOwn(targets, normalizedId)) {
        errors.push(`Duplicate target id '${normalizedId}'.`);
        continue;
      }
      const target = validateEditableTargetSpec(normalizedId, spec, errors);
      if (target) targets[normalizedId] = target;
    }
    if (Object.keys(targets).length === 0) errors.push('At least one release target must be configured.');
  }

  const verifyCommand = validateOptionalCommand(raw.verifyCommand, 'verifyCommand', errors);
  const releaseNotesCommand = validateOptionalCommand(raw.releaseNotesCommand, 'releaseNotesCommand', errors);
  const versionCommand = validateOptionalCommand(raw.versionCommand, 'versionCommand', errors);
  const publish = validateEditablePublish(raw.publish, errors);
  const signing = validateEditableSigning(raw.signing, errors, warnings, new Set(vaultServices), remotePlatforms);

  if (errors.length) return plainValidationResult(errors);
  let commands;
  try {
    commands = normalizeCommandRecords(raw, targets, raw.targets, 'targets', {
      projectRoot,
      authority,
      writer,
      timeoutMilliseconds,
    });
  } catch (error) {
    return plainValidationResult([error.code || 'command_validation_failed']);
  }
  return {
    enabled: true,
    warnings,
    config: {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      displayName,
      targets,
      commandRecords: commands.rootRecords,
      commandStates: commands.commandStates,
      ...(isPlainObject(raw.legacyPlatforms) ? { legacyPlatforms: structuredClone(raw.legacyPlatforms) } : {}),
      ...(Number.isInteger(raw.legacySchemaVersion) ? { legacySchemaVersion: raw.legacySchemaVersion } : {}),
      ...(verifyCommand ? { verifyCommand } : {}),
      ...(releaseNotesCommand ? { releaseNotesCommand } : {}),
      ...(versionCommand ? { versionCommand } : {}),
      ...(signing ? { signing } : {}),
      publish,
    },
  };
}

export function readReleaseConfig(projectRoot, options = {}) {
  try {
    if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
      return plainError('Project root is missing.');
    }
    const configPath = join(projectRoot, RELEASE_CONFIG_FILE);
    if (!existsSync(configPath)) {
      return {
        enabled: false,
        reason: 'missing',
        message: `${RELEASE_CONFIG_FILE} was not found.`,
        details: [],
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch (err) {
      return plainError(`Could not parse ${RELEASE_CONFIG_FILE}: ${err.message}`);
    }
    return validateReleaseConfig(parsed, { ...options, projectRoot });
  } catch (err) {
    return plainError(`Could not read release config: ${err.message}`);
  }
}

function readRawReleaseConfig(projectRoot) {
  const configPath = join(projectRoot, RELEASE_CONFIG_FILE);
  if (!existsSync(configPath)) return { configPath, raw: null };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Could not parse ${RELEASE_CONFIG_FILE}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) throw new Error('Release config must be a JSON object.');
  return { configPath, raw: parsed };
}

function validateSetupTargets(newTargets) {
  if (!Array.isArray(newTargets)) throw new Error('targets must be an array.');
  const out = [];
  for (const [idx, entry] of newTargets.entries()) {
    if (!isPlainObject(entry)) throw new Error(`targets[${idx}] must be an object.`);
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) throw new Error(`targets[${idx}].id must be a non-empty string.`);
    if (!isPlainObject(entry.target)) throw new Error(`targets[${idx}].target must be an object.`);
    if (out.some(existing => existing.id === id)) throw new Error(`Duplicate setup target id '${id}'.`);
    out.push({ id, target: entry.target });
  }
  return out;
}

export function writeReleaseConfig(projectRoot, newTargets, options = {}) {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
    throw new Error('Project root is missing.');
  }

  const entries = validateSetupTargets(newTargets);
  const { configPath, raw } = readRawReleaseConfig(projectRoot);
  const projectSlug = options.projectSlug || basename(projectRoot);
  const projectMeta = options.projectMeta || null;

  let base = raw ? { ...raw } : { targets: {} };
  let baseTargets = isPlainObject(base.targets) ? { ...base.targets } : null;
  if (!baseTargets && isPlainObject(base.platforms)) {
    const normalized = validateReleaseConfig(base, { ...options, projectRoot, projectSlug, projectMeta });
    if (!normalized.enabled) throw new Error(normalized.message || 'Release config validation failed.');
    baseTargets = { ...normalized.config.targets };
    base.legacyPlatforms = structuredClone(base.platforms);
  }
  if (!baseTargets) baseTargets = {};

  for (const entry of entries) {
    if (Object.hasOwn(baseTargets, entry.id)) {
      throw new Error(`A target named '${entry.id}' already exists. Setup will not overwrite existing build targets.`);
    }
  }

  const nextTargets = { ...baseTargets };
  for (const entry of entries) nextTargets[entry.id] = entry.target;
  const nextConfig = { ...base, schemaVersion: RELEASE_SCHEMA_VERSION, targets: nextTargets };

  const validation = validateReleaseConfig(nextConfig, {
    ...options,
    projectRoot,
    projectSlug,
    projectMeta,
    writer: options.writer || 'detector',
  });
  if (!validation.enabled) {
    throw new Error((validation.details && validation.details.length)
      ? validation.details.join(' ')
      : (validation.message || 'Release config validation failed.'));
  }

  writeReleaseConfigAtomic(configPath, {
    ...nextConfig,
    schemaVersion: RELEASE_SCHEMA_VERSION,
    targets: validation.config.targets,
    commandRecords: validation.config.commandRecords,
    commandStates: validation.config.commandStates,
  });
  return validation;
}

export function writeEditableReleaseConfig(projectRoot, nextConfig, options = {}) {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
    throw new Error('Project root is missing.');
  }
  const validation = validateEditableReleaseConfig(nextConfig, { ...options, projectRoot });
  if (!validation.enabled) {
    const err = new Error((validation.details && validation.details.length)
      ? validation.details.join(' ')
      : (validation.message || 'Release config validation failed.'));
    err.details = validation.details || [];
    throw err;
  }
  const configPath = join(projectRoot, RELEASE_CONFIG_FILE);
  writeReleaseConfigAtomic(configPath, validation.config);
  return validation;
}

function writeReleaseConfigAtomic(configPath, value) {
  const tempPath = `${configPath}.orbit-next-${randomUUID()}`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    const fd = openSync(tempPath, 'r');
    try {
      try { fsyncSync(fd); } catch (error) {
        if (error?.code !== 'EPERM' && error?.code !== 'EINVAL') throw error;
      }
    } finally { closeSync(fd); }
    renameSync(tempPath, configPath);
  } finally {
    if (existsSync(tempPath)) {
      try { unlinkSync(tempPath); } catch {}
    }
  }
}

export { RELEASE_CONFIG_FILE, RELEASE_SCHEMA_VERSION };
