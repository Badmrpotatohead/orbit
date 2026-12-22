import { parse, resolve } from 'node:path';

const RESET_FAILURE_REASON = 'reset-incomplete';

function stripWindowsExtendedPrefix(value) {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

export function normalizeResetPath(value, { platform = process.platform, cwd = process.cwd() } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const withoutPrefix = stripWindowsExtendedPrefix(value.trim());
  const absolute = resolve(cwd, withoutPrefix);
  const root = parse(absolute).root;
  const displayPath = absolute.length > root.length
    ? absolute.replace(/[\\/]+$/, '')
    : absolute;
  const canonicalPath = platform === 'win32'
    ? displayPath.replace(/\//g, '\\').toLowerCase()
    : displayPath;
  return { displayPath, canonicalPath };
}

function planFailure(target, code, message) {
  return {
    kind: 'safety',
    targetLabel: target?.label || 'Unresolved reset target',
    path: typeof target?.path === 'string' ? target.path : '',
    operation: 'validate',
    code,
    message,
  };
}

export class ResetPlanValidationError extends Error {
  constructor(failures) {
    super('Reset target plan failed safety validation.');
    this.name = 'ResetPlanValidationError';
    this.failures = failures;
  }
}

/**
 * Build the exact destructive plan before any remove call is possible. This is
 * a fail-closed, phase-tracked reset, not an atomic filesystem transaction.
 */
export function buildResetTargetPlan({
  targets,
  allowlist,
  protectedPaths,
  platform = process.platform,
  cwd = process.cwd(),
}) {
  const failures = [];
  const normalizedAllowlist = new Set();
  for (const allowed of Array.isArray(allowlist) ? allowlist : []) {
    const normalized = normalizeResetPath(allowed, { platform, cwd });
    if (normalized) normalizedAllowlist.add(normalized.canonicalPath);
  }
  const normalizedProtected = new Set();
  for (const protectedPath of Array.isArray(protectedPaths) ? protectedPaths : []) {
    const normalized = normalizeResetPath(protectedPath, { platform, cwd });
    if (normalized) normalizedProtected.add(normalized.canonicalPath);
  }

  if (normalizedAllowlist.size === 0) {
    failures.push(planFailure(null, 'EMPTY_ALLOWLIST', 'Orbit has no approved reset targets, so reset was stopped.'));
  }

  const deduplicated = new Map();
  for (const target of Array.isArray(targets) ? targets : []) {
    const normalized = normalizeResetPath(target?.path, { platform, cwd });
    if (!normalized) {
      failures.push(planFailure(target, 'UNRESOLVED_PATH', 'Orbit could not resolve this reset target safely.'));
      continue;
    }
    const normalizedRoot = normalizeResetPath(parse(normalized.displayPath).root, { platform, cwd });
    if (normalizedRoot?.canonicalPath === normalized.canonicalPath) {
      failures.push(planFailure(target, 'DRIVE_ROOT', 'Orbit refused to remove a drive or filesystem root.'));
      continue;
    }
    if (normalizedProtected.has(normalized.canonicalPath)) {
      failures.push(planFailure(target, 'PROTECTED_PATH', 'Orbit refused to remove a protected root directory.'));
      continue;
    }
    if (!normalizedAllowlist.has(normalized.canonicalPath)) {
      failures.push(planFailure(target, 'OUTSIDE_ALLOWLIST', 'Orbit refused a path outside the explicit reset allowlist.'));
      continue;
    }
    if (!deduplicated.has(normalized.canonicalPath)) {
      deduplicated.set(normalized.canonicalPath, {
        label: String(target?.label || 'Orbit data'),
        path: normalized.displayPath,
        canonicalPath: normalized.canonicalPath,
      });
    }
  }

  if (deduplicated.size === 0 && failures.length === 0) {
    failures.push(planFailure(null, 'EMPTY_PLAN', 'Orbit did not resolve any reset targets.'));
  }
  if (failures.length > 0) throw new ResetPlanValidationError(failures);

  const verifiedTargets = Array.from(deduplicated.values());
  const deleteTargets = [...verifiedTargets].sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  return { targets: verifiedTargets, deleteTargets };
}

function safeFilesystemMessage(code, operation) {
  if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') {
    return operation === 'verify'
      ? 'Orbit could not verify this path because it is in use or access was denied.'
      : 'Orbit could not remove this path because it is in use or access was denied.';
  }
  if (code === 'EXISTS') return 'This path still exists after Orbit attempted to remove it.';
  return operation === 'verify'
    ? 'Orbit could not verify that this path was removed.'
    : 'Orbit could not remove this path.';
}

function filesystemFailure(target, operation, error) {
  const code = String(error?.code || (operation === 'verify' ? 'VERIFY_FAILED' : 'DELETE_FAILED'));
  return {
    kind: 'filesystem',
    targetLabel: target.label,
    path: target.path,
    operation,
    code,
    message: safeFilesystemMessage(code, operation),
  };
}

async function verifyTargetAbsent(fsOps, target) {
  try {
    await fsOps.lstat(target.path);
    return { absent: false, failure: filesystemFailure(target, 'verify', { code: 'EXISTS' }) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { absent: true, failure: null };
    return { absent: false, failure: filesystemFailure(target, 'verify', error) };
  }
}

function initialPhases() {
  return {
    queueGate: { ok: true },
    serverStop: { ok: null },
    targetPlan: { ok: null },
    filesystemDelete: { ok: null },
    filesystemVerify: { ok: null },
    keychainDelete: { ok: null, skipped: true },
    vaultStateClear: { ok: null, skipped: true },
    relaunch: { ok: null, skipped: true },
  };
}

function vaultKeyMessage(phases) {
  const phase = phases.keychainDelete;
  if (phase?.skipped) return 'Your vault key was not deleted.';
  if (!phase?.ok) return 'Your vault key was not deleted.';
  if (phase.status === 'deleted') return 'Your vault key was deleted.';
  if (phase.status === 'already-absent') return 'No vault key was present in the OS keychain.';
  return 'The OS keychain was unavailable, so Orbit could not verify a stored vault key.';
}

async function attemptServerRecovery(dependencies, mutationStarted) {
  const recovery = {
    attempted: false,
    restored: false,
    eligible: false,
    mutationStarted,
  };
  try {
    recovery.eligible = await dependencies.canRestartServer({ mutationStarted }) === true;
  } catch {
    recovery.eligible = false;
  }
  if (!recovery.eligible) return recovery;
  recovery.attempted = true;
  try {
    const result = await dependencies.restartServer();
    recovery.restored = result?.ok !== false;
    if (result?.state) recovery.state = result.state;
  } catch {
    recovery.restored = false;
  }
  return recovery;
}

function recoveryNextSteps(failedPhase) {
  if (failedPhase === 'server-stop') {
    return 'Close other Orbit processes, then reopen Orbit and run Reset again.';
  }
  if (failedPhase === 'target-plan') {
    return 'Reopen Orbit and run Reset again. Orbit stopped before deleting any files because a target was unsafe.';
  }
  if (failedPhase === 'keychain-delete') {
    return 'Reopen Orbit and run Reset again. If the keychain error repeats, remove the com.sivants.orbit credential with your operating system credential manager.';
  }
  return 'Close Orbit, remove the listed paths, then reopen Orbit and run Reset again.';
}

async function buildFailureResult({
  failedPhase,
  phaseReason,
  phases,
  failures,
  dependencies,
  mutationStarted,
}) {
  const serverRecovery = await attemptServerRecovery(dependencies, mutationStarted);
  const remainingPaths = Array.from(new Set(
    failures.map((failure) => failure?.path).filter(Boolean),
  ));
  const keychainAttempted = phases.keychainDelete?.skipped !== true;
  const result = {
    ok: false,
    reason: RESET_FAILURE_REASON,
    phase: failedPhase,
    phaseReason,
    failure: { ok: false, phase: failedPhase, reason: phaseReason },
    failedPhase,
    phases,
    failures,
    recovery: {
      persistent: true,
      serverRestartAttempted: serverRecovery.attempted,
      serverRestored: serverRecovery.restored,
      serverRestartEligible: serverRecovery.eligible,
      keychainDeletionAttempted: keychainAttempted,
      vaultKeyMessage: vaultKeyMessage(phases),
      remainingPaths,
      nextSteps: recoveryNextSteps(failedPhase),
    },
  };
  dependencies.log?.(`[reset] stopped in phase ${failedPhase} (${phaseReason})`);
  return result;
}

/**
 * Execute a fail-closed reset with deterministic destructive ordering. The
 * injected dependencies keep automated QA away from real Orbit data and the OS
 * keychain. Filesystem and keychain deletion are verified but cannot form one
 * truly atomic transaction, so failure is surfaced with explicit recovery data.
 */
export async function runResetTransaction({
  targets,
  allowlist,
  protectedPaths,
  relaunchOnSuccess = true,
  dependencies,
}) {
  const phases = initialPhases();
  const deps = dependencies || {};
  const required = ['stopServer', 'restartServer', 'canRestartServer', 'removePath', 'lstat', 'deleteKeychainCredential', 'clearVaultProcessState'];
  for (const name of required) {
    if (typeof deps[name] !== 'function') throw new TypeError(`runResetTransaction requires dependencies.${name}`);
  }

  let serverStop;
  try {
    serverStop = await deps.stopServer();
  } catch {
    serverStop = { stopped: false };
  }
  if (serverStop?.stopped !== true) {
    phases.serverStop = { ok: false, reason: 'server-still-running' };
    return buildFailureResult({
      failedPhase: 'server-stop',
      phaseReason: 'server-still-running',
      phases,
      failures: [{
        kind: 'server',
        targetLabel: 'Orbit local server',
        path: '',
        operation: 'stop',
        code: 'SERVER_STILL_RUNNING',
        message: 'Orbit could not confirm that the local server stopped.',
      }],
      dependencies: deps,
      mutationStarted: false,
    });
  }
  phases.serverStop = { ok: true, pid: serverStop?.pid ?? null };

  let plan;
  try {
    plan = buildResetTargetPlan({ targets, allowlist, protectedPaths });
    phases.targetPlan = { ok: true, targetCount: plan.targets.length };
  } catch (error) {
    const failures = error instanceof ResetPlanValidationError
      ? error.failures
      : [planFailure(null, 'PLAN_ERROR', 'Orbit could not validate the reset target plan.')];
    phases.targetPlan = { ok: false };
    return buildFailureResult({
      failedPhase: 'target-plan',
      phaseReason: 'unsafe-reset-target',
      phases,
      failures,
      dependencies: deps,
      mutationStarted: false,
    });
  }

  const deleteFailures = [];
  for (const target of plan.deleteTargets) {
    try {
      await deps.removePath(target.path);
      deps.log?.(`[reset] remove completed: ${target.label}`);
    } catch (error) {
      deleteFailures.push(filesystemFailure(target, 'delete', error));
    }
  }
  phases.filesystemDelete = { ok: deleteFailures.length === 0, failureCount: deleteFailures.length };

  const verificationFailures = [];
  for (const target of plan.targets) {
    const verification = await verifyTargetAbsent({ lstat: deps.lstat }, target);
    if (!verification.absent) verificationFailures.push(verification.failure);
  }
  phases.filesystemVerify = { ok: verificationFailures.length === 0, failureCount: verificationFailures.length };

  if (deleteFailures.length > 0 || verificationFailures.length > 0) {
    const failedPhase = deleteFailures.length > 0 ? 'filesystem-delete' : 'filesystem-verify';
    return buildFailureResult({
      failedPhase,
      phaseReason: failedPhase === 'filesystem-delete' ? 'filesystem-delete-failed' : 'filesystem-verification-failed',
      phases,
      failures: [...deleteFailures, ...verificationFailures],
      dependencies: deps,
      mutationStarted: true,
    });
  }

  let keychainResult;
  try {
    keychainResult = await deps.deleteKeychainCredential();
  } catch {
    keychainResult = {
      ok: false,
      status: 'delete-failed',
      verifiedAbsent: false,
      error: 'Orbit could not remove the vault key from the OS keychain.',
    };
  }
  phases.keychainDelete = { ...keychainResult, skipped: false };
  if (keychainResult?.ok !== true) {
    return buildFailureResult({
      failedPhase: 'keychain-delete',
      phaseReason: keychainResult?.status || 'delete-failed',
      phases,
      failures: [{
        kind: 'keychain',
        targetLabel: 'Orbit vault key',
        path: '',
        operation: 'delete',
        code: String(keychainResult?.status || 'DELETE_FAILED').toUpperCase().replace(/-/g, '_'),
        message: keychainResult?.error || 'Orbit could not remove the vault key from the OS keychain.',
      }],
      dependencies: deps,
      mutationStarted: true,
    });
  }

  try {
    await deps.clearVaultProcessState();
    phases.vaultStateClear = { ok: true, skipped: false };
  } catch {
    phases.vaultStateClear = { ok: false, skipped: false };
    return buildFailureResult({
      failedPhase: 'vault-state-clear',
      phaseReason: 'vault-state-clear-failed',
      phases,
      failures: [{
        kind: 'vault-state',
        targetLabel: 'In-memory vault state',
        path: '',
        operation: 'clear',
        code: 'VAULT_STATE_CLEAR_FAILED',
        message: 'Orbit could not clear its in-memory vault state.',
      }],
      dependencies: deps,
      mutationStarted: true,
    });
  }

  if (relaunchOnSuccess) {
    if (typeof deps.relaunch !== 'function') throw new TypeError('runResetTransaction requires dependencies.relaunch when relaunchOnSuccess is true');
    try {
      await deps.relaunch();
      phases.relaunch = { ok: true, skipped: false };
    } catch {
      phases.relaunch = { ok: false, skipped: false };
      return buildFailureResult({
        failedPhase: 'relaunch',
        phaseReason: 'relaunch-failed',
        phases,
        failures: [{
          kind: 'relaunch',
          targetLabel: 'Orbit desktop app',
          path: '',
          operation: 'relaunch',
          code: 'RELAUNCH_FAILED',
          message: 'Orbit could not relaunch after reset.',
        }],
        dependencies: deps,
        mutationStarted: true,
      });
    }
  }

  return {
    ok: true,
    status: 'reset-complete',
    phases,
    relaunchHandled: relaunchOnSuccess,
    targets: plan.targets.map(({ label, path }) => ({ label, path })),
  };
}
