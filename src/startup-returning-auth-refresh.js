const DEFAULT_DELAY_MS = 10_000;

export function createReturningUserAuthRefreshScheduler({
  delayMs = DEFAULT_DELAY_MS,
  isDashboardReady = () => false,
  hasCompleted = () => false,
  isInFlight = () => false,
  getToken = async () => null,
  refresh = async () => {},
  logger = () => {},
  setTimeoutFn = setTimeout,
} = {}) {
  let pendingToken = null;
  let timer = null;

  const seedToken = (token) => {
    const normalized = String(token || '').trim();
    if (normalized) pendingToken = normalized;
    return !!normalized;
  };

  const scheduleAfterDashboard = (reason = 'dashboard-ready') => {
    if (!isDashboardReady()) return { scheduled: false, reason: 'dashboard-not-ready' };
    if (hasCompleted()) return { scheduled: false, reason: 'already-completed' };
    if (isInFlight()) return { scheduled: false, reason: 'already-running' };
    if (timer) return { scheduled: false, reason: 'already-scheduled' };

    const numericDelayMs = Number(delayMs);
    const boundedDelayMs = Number.isFinite(numericDelayMs)
      ? Math.max(0, numericDelayMs)
      : DEFAULT_DELAY_MS;
    timer = setTimeoutFn(async () => {
      timer = null;
      if (hasCompleted() || isInFlight()) return;
      const token = pendingToken || String(await getToken() || '').trim();
      if (!token) {
        logger(`[post-launch] returning-user credential refresh skipped after ${reason} - no saved JWT`);
        return;
      }
      pendingToken = null;
      try {
        await refresh(token);
      } catch (error) {
        logger(`[post-launch] returning-user credential refresh failed after ${reason}: ${error?.message || error}`);
      }
    }, boundedDelayMs);
    timer?.unref?.();
    logger(`[post-launch] returning-user credential refresh scheduled ${boundedDelayMs}ms after ${reason}`);
    return { scheduled: true, reason, delayMs: boundedDelayMs };
  };

  return Object.freeze({ seedToken, scheduleAfterDashboard });
}
