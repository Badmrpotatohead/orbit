export const PERMISSION_POSTURES = Object.freeze({
  ASK: 'ask',
  AUTO_REVIEW: 'auto-review',
  FULL_ACCESS: 'full-access',
});

export const EXECUTION_BOUNDARIES = Object.freeze({
  WORKSPACE_ONLY: 'workspace-only',
  UNRESTRICTED_HOST: 'unrestricted-host',
});

const POSTURE_ALIASES = Object.freeze({
  ask: PERMISSION_POSTURES.ASK,
  suggest: PERMISSION_POSTURES.ASK,
  auto: PERMISSION_POSTURES.AUTO_REVIEW,
  'auto-review': PERMISSION_POSTURES.AUTO_REVIEW,
  bypass: PERMISSION_POSTURES.FULL_ACCESS,
  'full-access': PERMISSION_POSTURES.FULL_ACCESS,
  full: PERMISSION_POSTURES.FULL_ACCESS,
});

const BOUNDARY_ALIASES = Object.freeze({
  workspace: EXECUTION_BOUNDARIES.WORKSPACE_ONLY,
  'workspace-only': EXECUTION_BOUNDARIES.WORKSPACE_ONLY,
  unrestricted: EXECUTION_BOUNDARIES.UNRESTRICTED_HOST,
  'unrestricted-host': EXECUTION_BOUNDARIES.UNRESTRICTED_HOST,
  'danger-full-access': EXECUTION_BOUNDARIES.UNRESTRICTED_HOST,
});

export function normalizePermissionPosture(value, fallback = PERMISSION_POSTURES.ASK) {
  return POSTURE_ALIASES[String(value || '').trim().toLowerCase()] || fallback;
}

export function normalizeExecutionBoundary(value, fallback = EXECUTION_BOUNDARIES.WORKSPACE_ONLY) {
  return BOUNDARY_ALIASES[String(value || '').trim().toLowerCase()] || fallback;
}

export function resolveHarnessAuthority({ config = {}, projectSlug = null, runner } = {}) {
  const id = String(runner || '').trim().toLowerCase();
  const globalHarness = config.settings?.agentHarnesses?.[id] || {};
  const projectHarness = projectSlug ? config.projects?.[projectSlug]?.settings?.agentHarnesses?.[id] || {} : {};
  const merged = { ...globalHarness, ...projectHarness };
  return {
    runner: id,
    requestedPosture: normalizePermissionPosture(merged.permissionPosture),
    executionBoundary: normalizeExecutionBoundary(merged.executionBoundary),
    executablePath: String(merged.executablePath || '').trim() || null,
    explicitPermission: merged.permission && typeof merged.permission === 'object' ? merged.permission : {},
    fallbackRunner: String(merged.fallbackRunner || '').trim().toLowerCase() || null,
    fallbackExplicit: merged.fallbackExplicit === true,
  };
}

export function codewhaleAuthority({ posture, boundary, interactive = false } = {}) {
  const requestedPosture = normalizePermissionPosture(posture);
  const executionBoundary = normalizeExecutionBoundary(boundary);
  const sandboxMode = executionBoundary === EXECUTION_BOUNDARIES.UNRESTRICTED_HOST
    ? 'danger-full-access'
    : 'workspace-write';
  if (interactive) {
    const args = [];
    if (requestedPosture === PERMISSION_POSTURES.FULL_ACCESS) args.push('--yolo');
    return {
      args,
      approvalPolicy: requestedPosture === PERMISSION_POSTURES.ASK ? 'on-request' : 'untrusted',
      runtimePosture: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'bypass' : requestedPosture,
      sandboxMode,
      allowShell: true,
      invocationMode: 'interactive-pty',
    };
  }
  return {
    args: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? ['exec', '--auto'] : ['exec'],
    approvalPolicy: requestedPosture === PERMISSION_POSTURES.ASK ? 'on-request' : 'untrusted',
    runtimePosture: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'auto' : requestedPosture,
    sandboxMode,
    allowShell: true,
    invocationMode: 'headless-exec',
  };
}

export function grokAuthority({ posture, boundary, interactive = false } = {}) {
  const requestedPosture = normalizePermissionPosture(posture);
  const executionBoundary = normalizeExecutionBoundary(boundary);
  const args = [];
  if (requestedPosture === PERMISSION_POSTURES.FULL_ACCESS) args.push('--always-approve');
  else args.push('--permission-mode', requestedPosture === PERMISSION_POSTURES.AUTO_REVIEW ? 'auto' : 'default');
  const sandbox = executionBoundary === EXECUTION_BOUNDARIES.UNRESTRICTED_HOST ? 'off' : 'workspace';
  args.push('--sandbox', sandbox);
  return {
    args,
    runtimePosture: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'always-approve' : requestedPosture,
    sandboxMode: sandbox,
    allowShell: true,
    invocationMode: interactive ? 'interactive-pty' : 'headless-prompt',
  };
}

function mergeDenyFirst(base, overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === 'deny' || out[key] !== 'deny') out[key] = value;
  }
  return out;
}

function preserveDenyRules(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  const out = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value === 'deny') out[key] = 'deny';
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const current = out[key] && typeof out[key] === 'object' ? out[key] : (out[key] ? { '*': out[key] } : {});
      out[key] = preserveDenyRules(current, value);
    }
  }
  return out;
}

export function mergeOpenCodeRuntimePermission(permission, existingRaw) {
  if (!existingRaw) return permission;
  try {
    const existing = typeof existingRaw === 'string' ? JSON.parse(existingRaw) : existingRaw;
    const merged = preserveDenyRules(permission, existing);
    // Scoped run grants must not become exceptions to an operator's blanket
    // external-directory deny. Retain that entire ordered rule map instead.
    if (existing?.external_directory?.['*'] === 'deny') {
      merged.external_directory = { ...existing.external_directory };
    }
    return merged;
  } catch {
    throw new Error('Existing OPENCODE_PERMISSION is unreadable; refusing to discard its policy');
  }
}

export function buildOpenCodePermission({ posture, boundary, explicitPermission = {}, writableRoots = [], deniedRoots = [] } = {}) {
  const requestedPosture = normalizePermissionPosture(posture);
  const executionBoundary = normalizeExecutionBoundary(boundary);
  const action = requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'allow' : 'ask';
  const permission = {
    '*': action,
    read: 'allow',
    edit: action,
    bash: { '*': action },
    task: action,
    question: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'deny' : 'ask',
    external_directory: executionBoundary === EXECUTION_BOUNDARIES.UNRESTRICTED_HOST ? action : 'deny',
  };
  if (executionBoundary === EXECUTION_BOUNDARIES.WORKSPACE_ONLY && writableRoots.length) {
    permission.external_directory = { '*': 'deny' };
    for (const root of writableRoots) {
      const path = String(root).replaceAll('\\', '/').replace(/\/$/, '');
      permission.external_directory[path] = action;
      permission.external_directory[`${path}/**`] = action;
    }
    for (const root of deniedRoots) {
      const path = String(root).replaceAll('\\', '/').replace(/\/$/, '');
      permission.external_directory[path] = 'deny';
      permission.external_directory[`${path}/**`] = 'deny';
    }
  }
  for (const [key, value] of Object.entries(explicitPermission || {})) {
    if (key === 'bash' && typeof value === 'object' && !Array.isArray(value)) {
      permission.bash = mergeDenyFirst(permission.bash, value);
      continue;
    }
    if (key === 'external_directory' && value && typeof value === 'object' && !Array.isArray(value)) {
      if (value['*'] === 'deny') {
        permission.external_directory = { ...value };
        continue;
      }
      if (permission.external_directory !== 'deny') {
        const current = typeof permission.external_directory === 'object'
          ? permission.external_directory : { '*': permission.external_directory };
        permission.external_directory = mergeDenyFirst(current, value);
      }
      continue;
    }
    if (value === 'deny' || permission[key] !== 'deny') permission[key] = value;
  }
  return permission;
}

export function openCodeAuthority({ posture, boundary, interactive = false, explicitPermission = {}, writableRoots = [], deniedRoots = [] } = {}) {
  const requestedPosture = normalizePermissionPosture(posture);
  const args = interactive ? [] : ['run'];
  if (requestedPosture === PERMISSION_POSTURES.FULL_ACCESS) args.push('--auto');
  args.push('--agent', 'build');
  return {
    args,
    permission: buildOpenCodePermission({ posture: requestedPosture, boundary, explicitPermission, writableRoots, deniedRoots }),
    runtimePosture: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'auto' : requestedPosture,
    sandboxMode: normalizeExecutionBoundary(boundary),
    allowShell: true,
    invocationMode: interactive ? 'interactive-pty' : 'headless-run',
  };
}

export function museAuthority({ posture, boundary, interactive = false } = {}) {
  const requestedPosture = normalizePermissionPosture(posture);
  const executionBoundary = normalizeExecutionBoundary(boundary);
  if (executionBoundary !== EXECUTION_BOUNDARIES.WORKSPACE_ONLY) {
    throw new Error('Muse Code only supports Orbit-managed workspace execution.');
  }
  const args = interactive ? [] : ['exec'];
  if (requestedPosture === PERMISSION_POSTURES.FULL_ACCESS) args.push('--yolo');
  return {
    args,
    runtimePosture: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'yolo' : requestedPosture,
    sandboxMode: EXECUTION_BOUNDARIES.WORKSPACE_ONLY,
    allowShell: true,
    invocationMode: interactive ? 'interactive-pty' : 'headless-exec',
  };
}

export function commandCodeAuthority({ posture, boundary, interactive = false } = {}) {
  const requestedPosture = normalizePermissionPosture(posture);
  const executionBoundary = normalizeExecutionBoundary(boundary);
  const args = requestedPosture === PERMISSION_POSTURES.FULL_ACCESS
    ? ['--yolo']
    : ['--permission-mode', requestedPosture === PERMISSION_POSTURES.AUTO_REVIEW ? 'auto-accept' : 'standard'];
  return {
    args,
    runtimePosture: requestedPosture === PERMISSION_POSTURES.FULL_ACCESS ? 'yolo' : requestedPosture,
    sandboxMode: executionBoundary,
    allowShell: true,
    invocationMode: interactive ? 'interactive-pty' : 'headless-print',
  };
}

export function adapterAuthority({ runner, posture, boundary, interactive = false, explicitPermission = {}, writableRoots = [], deniedRoots = [] } = {}) {
  if (runner === 'codewhale') return codewhaleAuthority({ posture, boundary, interactive });
  if (runner === 'grok') return grokAuthority({ posture, boundary, interactive });
  if (runner === 'opencode') return openCodeAuthority({ posture, boundary, interactive, explicitPermission, writableRoots, deniedRoots });
  if (runner === 'muse') return museAuthority({ posture, boundary, interactive });
  if (runner === 'commandcode') return commandCodeAuthority({ posture, boundary, interactive });
  if (runner === 'claude') {
    return {
      args: normalizePermissionPosture(posture) === PERMISSION_POSTURES.FULL_ACCESS
        ? ['--permission-mode', 'bypassPermissions'] : [],
      runtimePosture: normalizePermissionPosture(posture),
      sandboxMode: normalizeExecutionBoundary(boundary),
      allowShell: true,
      invocationMode: interactive ? 'interactive-pty' : 'headless-print',
    };
  }
  if (runner === 'codex') {
    return {
      args: normalizePermissionPosture(posture) === PERMISSION_POSTURES.FULL_ACCESS
        ? ['--dangerously-bypass-approvals-and-sandbox'] : [],
      runtimePosture: normalizePermissionPosture(posture),
      sandboxMode: normalizeExecutionBoundary(boundary) === EXECUTION_BOUNDARIES.UNRESTRICTED_HOST
        ? 'danger-full-access' : 'workspace-write',
      allowShell: true,
      invocationMode: 'headless-exec',
    };
  }
  throw new Error(`Unsupported coding harness: ${runner || '(missing)'}`);
}

export function authorityDiagnostics({ requested, effective = {}, detection = {}, preflight = {} } = {}) {
  return {
    requestedPermissionPosture: requested?.requestedPosture || PERMISSION_POSTURES.ASK,
    effectiveHarnessPosture: effective.runtimePosture || null,
    executionBoundary: requested?.executionBoundary || EXECUTION_BOUNDARIES.WORKSPACE_ONLY,
    shellAvailable: effective.allowShell == null ? null : effective.allowShell === true,
    writesAvailable: effective.writesAvailable == null ? null : effective.writesAvailable === true,
    blockingRuleSource: effective.blockingRuleSource || null,
    runner: requested?.runner || null,
    invocationMode: effective.invocationMode || null,
    sandboxMode: effective.sandboxMode || null,
    sandboxPlatform: process.platform,
    sandboxSupport: requested?.runner === 'codewhale' && process.platform === 'win32' ? 'unsupported' : 'unverified',
    preflightResult: preflight.status || 'not-run',
    preflightReason: preflight.reason || null,
    preflightTimedOut: preflight.timedOut === true,
    preflightWaitingOn: preflight.lastWaitingOn || null,
    operatorAttentionRequired: preflight.operatorAttentionRequired === true,
    operatorAttentionQuestion: preflight.operatorAttentionQuestion || null,
    desktopDetected: detection.desktopDetected === true,
    cliDetected: detection.cliDetected === true,
    executablePath: detection.executablePath || null,
    resolvedExecutablePath: detection.executablePath || null,
    version: detection.version || null,
  };
}

export function autonomousAuthorityFailure(diagnostics) {
  if (!diagnostics?.cliDetected) return 'CLI runner is missing.';
  if (diagnostics.operatorAttentionRequired) return null;
  if (diagnostics.preflightTimedOut) {
    return diagnostics.preflightReason
      || `Permission canary probe timed out; last waiting on ${diagnostics.preflightWaitingOn || 'harness completion'}.`;
  }
  if (diagnostics.writesAvailable === false) return 'Effective harness mode does not permit file writes.';
  if (diagnostics.shellAvailable === false) return 'Effective harness mode does not expose shell tools.';
  if (diagnostics.requestedPermissionPosture === PERMISSION_POSTURES.FULL_ACCESS
      && !['bypass', 'always-approve', 'auto', 'full-access', 'source-write-verified', 'full-access-verified'].includes(diagnostics.effectiveHarnessPosture)) {
    return `Requested Full access resolved to ${diagnostics.effectiveHarnessPosture || 'unknown'}.`;
  }
  return diagnostics.blockingRuleSource ? `Blocked by ${diagnostics.blockingRuleSource}.` : null;
}
