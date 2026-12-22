// #8596 — retry pacing for failing Memtrace starts.
//
// Measured 2026-11-28 04:21-04:38Z: Orbit relaunched memcore-server every ~2
// minutes while Memtrace's own stderr said "failed to become ready 219
// consecutive times ... Startup is paused for another 1456s". Each relaunch
// was wasted work against a database that was refusing to start. Replaces the
// fixed MEMTRACE_AUTO_START_RETRY_DELAY_MS after a failure; adds no timer (the
// existing single retry timer just receives a longer delay).

export const MEMTRACE_RETRY_BASE_MS = 60_000;
export const MEMTRACE_RETRY_CAP_MS = 30 * 60_000;
// Memtrace's own pause is honoured as stated; this only rejects nonsense values.
const MAX_PLAUSIBLE_PAUSE_S = 24 * 60 * 60;

export function parseMemtracePauseSeconds(text) {
  const match = /startup is paused for another\s+(\d+)\s*s\b/i.exec(String(text || ''));
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_PLAUSIBLE_PAUSE_S ? seconds : null;
}

export function createMemtraceStartBackoff({
  now = Date.now,
  baseMs = MEMTRACE_RETRY_BASE_MS,
  capMs = MEMTRACE_RETRY_CAP_MS,
} = {}) {
  let failures = 0;
  let pausedUntil = 0;

  const exponentialMs = () => Math.min(capMs, baseMs * 2 ** Math.max(0, failures - 1));

  const api = {
    recordFailure(output = '') {
      failures += 1;
      const pauseSeconds = parseMemtracePauseSeconds(output);
      if (pauseSeconds) pausedUntil = now() + pauseSeconds * 1000;
      return { failures, pauseSeconds, delayMs: api.retryDelayMs() };
    },
    recordSuccess() {
      failures = 0;
      pausedUntil = 0;
    },
    remainingPauseMs() {
      return Math.max(0, pausedUntil - now());
    },
    isPaused() {
      return api.remainingPauseMs() > 0;
    },
    // Memtrace's stated pause wins; otherwise exponential up to the cap.
    retryDelayMs() {
      if (failures === 0) return baseMs;
      return Math.max(exponentialMs(), api.remainingPauseMs());
    },
    failureCount() {
      return failures;
    },
    panelMessage() {
      const minutes = Math.max(1, Math.ceil(api.retryDelayMs() / 60_000));
      return `Memtrace paused: database not starting (retry in ${minutes} min)`;
    },
  };
  return api;
}
