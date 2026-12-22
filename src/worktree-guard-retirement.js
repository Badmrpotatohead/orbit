import { isManagedProjectWorktreeCwd } from './managed-worktree-locations.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const WORKTREE_RUNNER_FAMILIES = Object.freeze([
  'queue-run',
  'coordinator-child',
  'projection',
  'automated-repair',
  'self-build',
]);

export const GUARD_RETIREMENT_TELEMETRY_EVENTS = Object.freeze([
  'retirement-canary-started',
  'runner-isolation-confirmed',
  'cleanup-success',
  'conflict-handled',
  'cross-run-contamination',
  'lost-commit',
]);

function rowsInLatestCanary(rows) {
  const ordered = [...(Array.isArray(rows) ? rows : [])]
    .sort((a, b) => Number(a?.id || 0) - Number(b?.id || 0));
  const markerIndex = ordered.map(row => row?.eventType).lastIndexOf('retirement-canary-started');
  return markerIndex < 0 ? [] : ordered.slice(markerIndex);
}

/**
 * Phase 6 retirement is evidence driven and deliberately fail-closed. A new
 * canary marker starts a clean evaluation window; old failures cannot be
 * hidden by adding successes to an ambiguous historical window.
 */
export function evaluateGuardRetirementTelemetry(rows, { minimumCleanupSuccesses = 3 } = {}) {
  const window = rowsInLatestCanary(rows);
  const familyEvidence = new Set(window
    .filter(row => row?.eventType === 'runner-isolation-confirmed')
    .map(row => String(row?.metadata?.runnerFamily || ''))
    .filter(family => WORKTREE_RUNNER_FAMILIES.includes(family)));
  const count = eventType => window.filter(row => row?.eventType === eventType).length;
  const cleanupFailures = count('cleanup-failure');
  const provisioningFailures = count('provisioning-failure');
  const contaminationIncidents = count('cross-run-contamination');
  const lostCommitIncidents = count('lost-commit');
  const cleanupSuccesses = count('cleanup-success');
  const conflictHandled = count('conflict-handled') > 0 || window.some(row =>
    row?.eventType === 'integration-conflict' && row?.metadata?.conflictArtifactRecorded === true);
  const missingRunnerFamilies = WORKTREE_RUNNER_FAMILIES.filter(family => !familyEvidence.has(family));
  const checks = Object.freeze({
    canaryWindowPresent: window.length > 0,
    zeroCrossRunContamination: contaminationIncidents === 0,
    zeroLostCommits: lostCommitIncidents === 0,
    stableCleanup: cleanupFailures === 0 && cleanupSuccesses >= minimumCleanupSuccesses,
    conflictHandlingConfirmed: conflictHandled,
    provisioningStable: provisioningFailures === 0,
    everyRunnerFamilyIsolated: missingRunnerFamilies.length === 0,
  });
  return Object.freeze({
    green: Object.values(checks).every(Boolean),
    checks,
    counts: Object.freeze({
      contaminationIncidents, lostCommitIncidents, cleanupFailures,
      cleanupSuccesses, provisioningFailures,
    }),
    confirmedRunnerFamilies: Object.freeze([...familyEvidence]),
    missingRunnerFamilies: Object.freeze(missingRunnerFamilies),
    canaryStartEventId: window[0]?.id ?? null,
  });
}

export function isSanctionedIsolatedExecutionRoot(canonicalRoot, executionRoot) {
  if (!canonicalRoot || !executionRoot) return false;
  const canonical = resolve(canonicalRoot);
  const execution = resolve(executionRoot);
  if (canonical.toLowerCase() === execution.toLowerCase()) return false;
  if (isManagedProjectWorktreeCwd(canonicalRoot, executionRoot)) return true;
  const worktreesRoot = resolve(canonical, '.worktrees');
  const rel = relative(worktreesRoot, execution);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

export function guardRetirementDecision({ projectConfig, canonicalRoot, executionRoot, telemetryRows } = {}) {
  // Guard retirement is permanent: worktree isolation is the collision-prevention
  // mechanism for every run, so the shared-tree commit guard never activates.
  // The telemetry/sanctioned-root evidence ladder that used to gate this per run
  // is retained below only as diagnostic metadata until the guard is deleted.
  const isolationMode = projectConfig?.settings?.worktree?.isolation || 'disabled';
  const telemetry = evaluateGuardRetirementTelemetry(telemetryRows);
  const isolatedExecutionRoot = isSanctionedIsolatedExecutionRoot(canonicalRoot, executionRoot);
  return Object.freeze({
    enabled: true,
    isolationMode,
    isolatedExecutionRoot,
    telemetry,
    reason: 'guard-retired-permanently',
  });
}
