export const STARTUP_GRACE_MS = 90_000;

const DOT_COLORS = {
  gray: '#9e9e9e',
  amber: '#f59e0b',
  green: '#22c55e',
  red: '#ef4444',
};

const TERMINAL_SERVER_STATES = new Set([
  'crashed',
  'error',
  'failed',
  'fatal',
  'port-conflict',
  'spawn-error',
  'startup-failed',
]);

function seconds(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value / 1000);
}

/**
 * Startup screen state.
 *
 * `startup` is the sidecar's own startup lifecycle snapshot (#7218). When it is
 * present it owns the wording: "Server booting" names the outstanding phase,
 * and a startup that passes its bounded deadline becomes an actionable
 * "Startup stalled" instead of an unbounded grace period. The elapsed-time
 * fallback below is used only when no snapshot is available.
 */
export function getStartupScreenState({ appReadyAt, serverState, startup = null, now = Date.now() }) {
  const readyAt = Number.isFinite(appReadyAt) ? appReadyAt : now;
  const graceActive = now < readyAt + STARTUP_GRACE_MS;
  const healthy = serverState === 'online' || serverState === 'degraded';
  const serverFailed = TERMINAL_SERVER_STATES.has(serverState);

  if (healthy) {
    return {
      phase: serverState === 'degraded' ? 'degraded' : 'online',
      graceActive: false,
      dotColor: serverState === 'degraded' ? DOT_COLORS.amber : DOT_COLORS.green,
      label: serverState === 'degraded' ? 'Loading Orbit slowly…' : 'Loading Orbit…',
      outstandingPhase: null,
      elapsedMs: null,
      failureMessage: null,
    };
  }

  if (serverFailed) {
    return {
      phase: 'failed',
      graceActive: false,
      dotColor: DOT_COLORS.red,
      label: 'Startup failed',
      outstandingPhase: null,
      elapsedMs: null,
      failureMessage: 'Server did not respond. Check that no other process is using Orbit’s configured port.',
    };
  }

  if (startup && startup.booting === true) {
    const outstanding = startup.outstandingLabel || startup.outstandingPhase || null;
    const elapsedSeconds = seconds(startup.elapsedMs);
    if (startup.stalled === true) {
      const deadlineSeconds = seconds(startup.deadlineMs);
      return {
        phase: 'stalled',
        graceActive: false,
        dotColor: DOT_COLORS.red,
        label: 'Startup stalled',
        outstandingPhase: startup.outstandingPhase || null,
        elapsedMs: startup.elapsedMs ?? null,
        failureMessage: `Startup stalled${outstanding ? ` while ${String(outstanding).toLowerCase()}` : ''}`
          + `${elapsedSeconds == null ? '' : ` after ${elapsedSeconds}s`}`
          + `${deadlineSeconds == null ? '' : ` (deadline ${deadlineSeconds}s)`}.`
          + ' Check the server log, then restart Orbit.',
      };
    }
    return {
      phase: 'booting',
      graceActive,
      dotColor: DOT_COLORS.amber,
      label: 'Server booting',
      outstandingPhase: startup.outstandingPhase || null,
      elapsedMs: startup.elapsedMs ?? null,
      failureMessage: null,
    };
  }

  return {
    phase: 'grace',
    graceActive,
    dotColor: serverState == null || serverState === 'idle' ? DOT_COLORS.gray : DOT_COLORS.amber,
    label: graceActive ? 'Starting…' : 'Still starting…',
    outstandingPhase: null,
    elapsedMs: null,
    failureMessage: null,
  };
}
