export const COMPLETION_PROJECTION_MAX_RETRIES = 3;

export function completionProjectionRetryDecision({
  attempt,
  outcome = null,
  error = null,
  maxRetries = COMPLETION_PROJECTION_MAX_RETRIES,
} = {}) {
  const currentAttempt = Math.max(1, Number(attempt) || 1);
  const limit = Math.max(1, Number(maxRetries) || COMPLETION_PROJECTION_MAX_RETRIES);
  const retryable = outcome?.state === 'retryable-failure' || Boolean(error);
  if (!retryable || currentAttempt < limit) {
    return { retry: retryable && currentAttempt < limit, escalated: false, attempt: currentAttempt, maxRetries: limit };
  }
  const diff = String(outcome?.targetState?.diff || '').trim();
  const status = String(outcome?.targetState?.status || '').replace(/\0/g, '\\0').trim();
  const reason = String(outcome?.error || error?.message || error || 'completion projection failed');
  const actualDiff = diff || `(git diff unavailable; target status: ${status || 'unknown'})`;
  return {
    retry: false,
    escalated: true,
    attempt: currentAttempt,
    maxRetries: limit,
    code: outcome?.code || error?.code || 'COMPLETION_PROJECTION_RETRY_EXHAUSTED',
    reason,
    diff: actualDiff,
    operatorMessage: `completion projection needs operator attention after ${currentAttempt} failed retries: ${reason}\n${actualDiff}`,
  };
}
