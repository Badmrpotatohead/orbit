/**
 * Startup lifecycle timeline (#7218).
 *
 * One process-local record of how a server generation actually started. It
 * exists so operator surfaces can say "Server booting" for the real startup
 * window instead of inferring readiness from the first HTTP response, and so a
 * regression in launch latency can be measured at each boundary rather than
 * guessed from `process.uptime()`.
 *
 * This module is deliberately NOT a readiness authority of its own. Essential
 * readiness is marked by the server's own boot phase, and the dashboard
 * acknowledgment is marked by the existing boot-readiness gate. The only thing
 * the bounded deadline here may do is convert an unfinished startup into an
 * actionable `startup-stalled` state — it can never declare a startup ready.
 */

export const PHASE_PROCESS_START = 'process-start';
export const PHASE_BOOTSTRAP_LISTENING = 'bootstrap-listening';
export const PHASE_ESSENTIAL_READINESS = 'essential-readiness';
export const PHASE_FIRST_API_RESPONSE = 'first-api-response';
export const PHASE_DASHBOARD_READY = 'dashboard-ready';

/** Ordered timeline. Only the first three gate the booting label. */
export const STARTUP_PHASES = Object.freeze([
  PHASE_PROCESS_START,
  PHASE_BOOTSTRAP_LISTENING,
  PHASE_ESSENTIAL_READINESS,
  PHASE_FIRST_API_RESPONSE,
  PHASE_DASHBOARD_READY,
]);

/**
 * Phases that must complete before the process stops being "booting". A queued
 * prompt, an optional maintenance sweep, or a dashboard that never paints
 * cannot hold the operator's badge in booting.
 */
export const ESSENTIAL_STARTUP_PHASES = Object.freeze([
  PHASE_PROCESS_START,
  PHASE_BOOTSTRAP_LISTENING,
  PHASE_ESSENTIAL_READINESS,
]);

export const STARTUP_PHASE_LABELS = Object.freeze({
  [PHASE_PROCESS_START]: 'Starting the server process',
  [PHASE_BOOTSTRAP_LISTENING]: 'Binding the server port',
  [PHASE_ESSENTIAL_READINESS]: 'Finishing essential initialization',
  [PHASE_FIRST_API_RESPONSE]: 'Serving the first dashboard response',
  [PHASE_DASHBOARD_READY]: 'Waiting for the dashboard to paint',
});

/**
 * Bounded startup deadline. Long enough to clear the worst measured cold boot,
 * short enough that a wedged startup becomes visible instead of hiding behind
 * a permanent booting label. Never an exemption window: pressure measurements
 * stay raw in diagnostics for the whole period.
 */
export const DEFAULT_STARTUP_DEADLINE_MS = 90_000;

const finite = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Resolve the launcher-click boundary for this process.
 *
 * `launcher` means Electron (or the measurement harness) stamped the moment it
 * decided to start a server, so the timeline covers spawn cost. `process-start`
 * is the honest fallback: it excludes spawn and must never be reported as the
 * launcher-to-dashboard time.
 */
export function resolveLaunchEpoch({
  env = process.env,
  now = () => Date.now(),
  processUptimeMs = () => Math.round(process.uptime() * 1000),
} = {}) {
  const explicit = finite(env?.ORBIT_LAUNCH_EPOCH_MS);
  if (explicit && explicit > 0) return { launchEpochMs: explicit, launchEpochSource: 'launcher' };
  const uptimeMs = Math.max(0, finite(processUptimeMs()) ?? 0);
  return { launchEpochMs: now() - uptimeMs, launchEpochSource: 'process-start' };
}

export function createStartupLifecycle({
  generation = null,
  env = process.env,
  now = () => Date.now(),
  deadlineMs = DEFAULT_STARTUP_DEADLINE_MS,
  log = () => {},
  launchEpochMs = null,
  launchEpochSource = null,
  processUptimeMs,
} = {}) {
  const explicitEpoch = finite(launchEpochMs);
  const resolved = explicitEpoch !== null
    ? { launchEpochMs: explicitEpoch, launchEpochSource: launchEpochSource || 'explicit' }
    : resolveLaunchEpoch({ env, now, ...(processUptimeMs ? { processUptimeMs } : {}) });
  // The desktop app's own launch moment, when the launcher stamped one. It is
  // only comparable for the first server generation: a restart's startup must
  // not be measured from the original app launch.
  const appLaunchEpochMs = finite(env?.ORBIT_APP_LAUNCH_EPOCH_MS);
  const restartAttempt = Math.max(0, finite(env?.ORBIT_SERVER_RESTART_ATTEMPT) ?? 0);
  const appLaunchComparable = appLaunchEpochMs !== null && restartAttempt === 0;
  const boundedDeadlineMs = Math.max(5_000, finite(deadlineMs) ?? DEFAULT_STARTUP_DEADLINE_MS);
  const marks = new Map();
  const measurements = new Map();
  let gate = null;
  let gateOpen = null;
  let stallLogged = false;

  const sinceLaunch = (atMs) => Math.max(0, Math.round(atMs - resolved.launchEpochMs));
  const sinceAppLaunch = (phase) => {
    if (!appLaunchComparable) return null;
    const record = marks.get(phase);
    if (!record) return null;
    return Math.max(0, Math.round(record.atMs - appLaunchEpochMs));
  };

  function mark(phase, { atMs = now(), source = null } = {}) {
    if (!STARTUP_PHASES.includes(phase)) return null;
    if (marks.has(phase)) return marks.get(phase);
    const record = { phase, atMs, sinceLaunchMs: sinceLaunch(atMs), source };
    marks.set(phase, record);
    log(`[startup-lifecycle] ${phase} at +${record.sinceLaunchMs}ms${source ? ` source=${source}` : ''}`);
    return record;
  }

  mark(PHASE_PROCESS_START, { atMs: resolved.launchEpochMs, source: resolved.launchEpochSource });

  const at = (phase) => marks.get(phase)?.sinceLaunchMs ?? null;
  const gap = (from, to) => {
    const a = marks.get(from);
    const b = marks.get(to);
    if (!a || !b) return null;
    return Math.max(0, b.sinceLaunchMs - a.sinceLaunchMs);
  };

  function outstandingPhase() {
    for (const phase of ESSENTIAL_STARTUP_PHASES) {
      if (!marks.has(phase)) return phase;
    }
    return null;
  }

  function elapsedMs() {
    if (marks.has(PHASE_ESSENTIAL_READINESS)) return at(PHASE_ESSENTIAL_READINESS);
    return sinceLaunch(now());
  }

  function snapshot() {
    const ready = marks.has(PHASE_ESSENTIAL_READINESS);
    const outstanding = ready ? null : outstandingPhase();
    const elapsed = elapsedMs();
    const stalled = !ready && elapsed >= boundedDeadlineMs;
    if (stalled && !stallLogged) {
      stallLogged = true;
      log(`[startup-lifecycle] startup-stalled after ${elapsed}ms outstanding=${outstanding || 'unknown'}`);
    }
    return {
      generation: generation ? String(generation) : null,
      ready,
      booting: !ready,
      stalled,
      phase: ready ? 'ready' : (outstanding || PHASE_ESSENTIAL_READINESS),
      outstandingPhase: outstanding,
      outstandingLabel: outstanding ? STARTUP_PHASE_LABELS[outstanding] : null,
      elapsedMs: elapsed,
      deadlineMs: boundedDeadlineMs,
      remainingMs: ready ? 0 : Math.max(0, boundedDeadlineMs - elapsed),
      launchEpochMs: resolved.launchEpochMs,
      launchEpochSource: resolved.launchEpochSource,
      // `launcher` covers the spawn; `process-start` does not. Surfaces that
      // quote a launcher-to-dashboard number must check this flag first.
      coversProcessLaunch: resolved.launchEpochSource !== 'process-start',
      marks: {
        [PHASE_PROCESS_START]: at(PHASE_PROCESS_START),
        [PHASE_BOOTSTRAP_LISTENING]: at(PHASE_BOOTSTRAP_LISTENING),
        [PHASE_ESSENTIAL_READINESS]: at(PHASE_ESSENTIAL_READINESS),
        [PHASE_FIRST_API_RESPONSE]: at(PHASE_FIRST_API_RESPONSE),
        [PHASE_DASHBOARD_READY]: at(PHASE_DASHBOARD_READY),
      },
      durations: {
        launchToListenMs: gap(PHASE_PROCESS_START, PHASE_BOOTSTRAP_LISTENING),
        listenToEssentialMs: gap(PHASE_BOOTSTRAP_LISTENING, PHASE_ESSENTIAL_READINESS),
        launchToEssentialMs: at(PHASE_ESSENTIAL_READINESS),
        launchToFirstResponseMs: at(PHASE_FIRST_API_RESPONSE),
        essentialToDashboardReadyMs: gap(PHASE_ESSENTIAL_READINESS, PHASE_DASHBOARD_READY),
        launchToDashboardReadyMs: at(PHASE_DASHBOARD_READY),
        // Null unless the launcher stamped an app-launch epoch AND this is the
        // first server generation. Never report a restart against it.
        appLaunchToEssentialMs: sinceAppLaunch(PHASE_ESSENTIAL_READINESS),
        appLaunchToDashboardReadyMs: sinceAppLaunch(PHASE_DASHBOARD_READY),
      },
      appLaunchEpochMs: appLaunchComparable ? appLaunchEpochMs : null,
      ...(measurements.size ? { measurements: Object.fromEntries(measurements) } : {}),
      restartAttempt,
      gate: gate
        ? {
          status: typeof gate.status === 'function' ? gate.status() : null,
          trigger: gateOpen?.trigger || null,
          elapsedMs: gateOpen?.elapsedMs ?? null,
        }
        : null,
    };
  }

  return {
    generation: generation ? String(generation) : null,
    launchEpochMs: resolved.launchEpochMs,
    launchEpochSource: resolved.launchEpochSource,
    deadlineMs: boundedDeadlineMs,
    mark,
    recordMeasurement(name, durationMs) {
      const value = Number(durationMs);
      if (typeof name !== 'string' || !name || !Number.isFinite(value) || value < 0) return false;
      measurements.set(name, Math.round(value * 100) / 100);
      return true;
    },
    markBootstrapListening: (options) => mark(PHASE_BOOTSTRAP_LISTENING, options),
    markEssentialReadiness: (options) => mark(PHASE_ESSENTIAL_READINESS, options),
    markFirstApiResponse: (options) => mark(PHASE_FIRST_API_RESPONSE, options),
    markDashboardReady: (options) => mark(PHASE_DASHBOARD_READY, options),
    /**
     * Reuse the existing boot-readiness gate as the dashboard acknowledgment
     * authority. No timer here decides that the dashboard is ready.
     */
    bindBootReadinessGate(nextGate) {
      if (!nextGate || typeof nextGate.whenOpen !== 'function') return false;
      gate = nextGate;
      void nextGate.whenOpen().then(result => {
        gateOpen = result || {};
        // Compatibility for older injected gates, never a fallback paint mark.
        if (typeof nextGate.whenPainted !== 'function' && gateOpen.trigger === 'paint-signal') {
          mark(PHASE_DASHBOARD_READY, { source: 'gate:paint-signal' });
        }
      });
      if (typeof nextGate.whenPainted === 'function') void nextGate.whenPainted().then(() => {
        mark(PHASE_DASHBOARD_READY, { source: 'gate:paint-signal' });
      });
      return true;
    },
    isBooting: () => !marks.has(PHASE_ESSENTIAL_READINESS),
    snapshot,
  };
}
