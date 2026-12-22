function objectValue(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function firstText(...values) {
  return values.map(value => String(value || '').trim()).find(Boolean) || null;
}

function positiveInteger(...values) {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * Canonical read-only evidence for a launch that never produced an agent run.
 * This projection deliberately does not assign a verdict or rewrite lifecycle
 * state: recoverable launch pauses remain relaunchable queue rows.
 */
export function projectLaunchFailureEvidence(item = {}) {
  const status = String(item?.status ?? item?.state ?? '').trim().toLowerCase();
  const launchState = String(item?.launchState ?? item?.launch_state ?? '').trim().toLowerCase();
  if (status !== 'launch_failed' && launchState !== 'paused_launch_failed') return null;

  const metadata = objectValue(item?.metadata);
  const retry = objectValue(metadata.launchRetry ?? item?.launchRetry ?? item?.launch_retry);
  const terminalReason = objectValue(item?.terminalReason ?? item?.terminal_reason);
  const terminalEvidence = objectValue(terminalReason.evidence);
  const stage = firstText(
    terminalEvidence.failureStage,
    retry.failureStage,
    item?.launchStage,
    item?.launch_stage,
    'launch',
  );
  const reason = firstText(
    item?.launchStageReason,
    item?.launch_stage_reason,
    terminalEvidence.launchStageReason,
    terminalEvidence.failureReason,
    retry.failureReason,
    item?.error,
    item?.stderr,
    terminalReason.headline,
  );
  const attempt = positiveInteger(
    terminalEvidence.attempt,
    retry.attempt,
    item?.launchFailureCount,
    item?.launch_failure_count,
    item?.hard_provisioning_failure_streak,
  );
  const maxAttempts = positiveInteger(terminalEvidence.maxAttempts, retry.maxAttempts, attempt);
  const lastError = firstText(
    item?.launchLastError,
    item?.lastError,
    item?.error,
    item?.stderr,
    terminalEvidence.failureReason,
    retry.failureReason,
    reason,
  );
  const retryable = typeof terminalReason.retryable === 'boolean'
    ? terminalReason.retryable
    : typeof retry.retryable === 'boolean'
      ? retry.retryable
      : launchState === 'paused_launch_failed';
  const terminalState = String(terminalReason.state || terminalReason.finalState || '').trim().toUpperCase();
  const recoverablePause = retryable === true && (
    launchState === 'paused_launch_failed'
    || String(retry.state || '').trim().toLowerCase() === 'paused_launch_failed'
    || terminalState === 'LAUNCH_FAILED'
  );

  // A legacy status label without any recorded cause is not enough evidence to
  // manufacture an actionable incident.
  if (!reason && !lastError && !attempt) return null;
  return Object.freeze({
    status: status || 'launch_failed',
    launchState: launchState || null,
    stage,
    reason,
    attempt,
    maxAttempts,
    lastError,
    retryable,
    recoverablePause,
    source: firstText(terminalEvidence.source, terminalEvidence.writer, 'queue-launch-evidence'),
  });
}
