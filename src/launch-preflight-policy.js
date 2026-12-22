export const LAUNCH_DEFERRAL_OPERATOR_THRESHOLD = 3;

export function advanceLaunchDeferral(prior, {
  gate,
  reason,
  retryDelayMs = 5_000,
  operatorThreshold = LAUNCH_DEFERRAL_OPERATOR_THRESHOLD,
  consumeRetryBudget = true,
  now = new Date(),
} = {}) {
  const previous = prior && typeof prior === 'object' ? prior : {};
  const observedAt = new Date(now);
  const delay = Math.max(1, Number(retryDelayMs) || 5_000);
  const threshold = Math.max(1, Number(operatorThreshold) || LAUNCH_DEFERRAL_OPERATOR_THRESHOLD);
  const count = Number(previous.count || 0) + 1;
  const previousBudgetCount = Number(previous.retryBudgetCount
    ?? (previous.consumeRetryBudget === false ? 0 : previous.count)
    ?? 0);
  const retryBudgetCount = previousBudgetCount + (consumeRetryBudget === false ? 0 : 1);
  return {
    gate: String(gate || '').trim(),
    reason: String(reason || '').trim().slice(0, 1000),
    count,
    retryBudgetCount,
    consumeRetryBudget: consumeRetryBudget !== false,
    firstDeferredAt: previous.firstDeferredAt || observedAt.toISOString(),
    lastDeferredAt: observedAt.toISOString(),
    nextRecheckAt: new Date(observedAt.getTime() + delay).toISOString(),
    surfaced: retryBudgetCount >= threshold,
  };
}
