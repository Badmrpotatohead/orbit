// Shared operator-facing server status vocabulary, including the startup
// lifecycle (#7218).
//
// One presentation authority for the sidebar badge, the server-dependent
// placeholders, the connectivity tooltip and the stale-data notice, so the
// label, the title, the accessibility text and the dot colour cannot drift
// apart. Classic script: loaded before the dashboard's status renderers run and
// exposed as one frozen global.
(function initServerStartupStatus(global) {
  // Startup is a distinct operator state from "slow": the process is doing its
  // one-time initialization, not struggling under runtime load.
  const STATUS_LABELS = Object.freeze({
    idle: 'Checking server…',
    checking: 'Checking server…',
    starting: 'Server booting',
    booting: 'Server booting',
    'startup-stalled': 'Startup stalled',
    online: 'Server online',
    working: 'Server online',
    busy: 'Server online',
    ok: 'Server online',
    degraded: 'Server online',
    slow: 'Server slow',
    critical: 'Server critical',
    unreachable: 'Server offline',
    terminated: 'Server offline',
    stopping: 'Stopping…',
    offline: 'Server offline',
    error: 'Server error',
  });

  const DOT_COLORS = Object.freeze({
    idle: '#9e9e9e',
    checking: '#9e9e9e',
    starting: '#f59e0b',
    booting: '#f59e0b',
    'startup-stalled': '#ef4444',
    online: '#22c55e',
    working: '#38bdf8',
    busy: '#38bdf8',
    ok: '#22c55e',
    degraded: '#f59e0b',
    slow: '#f59e0b',
    critical: '#ef4444',
    unreachable: '#ef4444',
    terminated: '#ef4444',
    stopping: '#f59e0b',
    offline: '#ef4444',
    error: '#ef4444',
  });

  // Statuses that mean "essential startup is still running".
  const BOOTING_STATUSES = Object.freeze(['starting', 'booting']);
  // Statuses whose detail line is a reason list rather than a startup phase.
  const REASON_STATUSES = Object.freeze(['degraded', 'slow', 'critical']);
  const PULSE_STATUSES = Object.freeze(['starting', 'booting', 'startup-stalled', 'degraded', 'critical', 'stopping']);

  function normalize(status) {
    return String(status || 'checking').toLowerCase();
  }

  function isBootingStatus(status) {
    return BOOTING_STATUSES.indexOf(normalize(status)) >= 0;
  }

  function isStartupStatus(status) {
    const key = normalize(status);
    return isBootingStatus(key) || key === 'startup-stalled';
  }

  function formatSeconds(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return null;
    if (value < 1000) return `${Math.round(value)}ms`;
    return `${Math.round(value / 1000)}s`;
  }

  /**
   * Human detail for a startup snapshot. Names the outstanding phase and how
   * long it has been outstanding; a port that opened is never reported as a
   * usable dashboard.
   */
  function startupDetail(startup) {
    if (!startup || typeof startup !== 'object') return '';
    const parts = [];
    if (startup.outstandingLabel) parts.push(String(startup.outstandingLabel));
    else if (startup.outstandingPhase) parts.push(String(startup.outstandingPhase));
    const elapsed = formatSeconds(startup.elapsedMs);
    if (elapsed) parts.push(`${elapsed} elapsed`);
    if (startup.stalled) {
      const deadline = formatSeconds(startup.deadlineMs);
      parts.push(deadline ? `no progress past the ${deadline} startup deadline` : 'no startup progress');
    }
    return parts.join(' · ');
  }

  /**
   * One label/title/aria/colour tuple for every surface.
   *
   * @param {string} status raw lifecycle or health status
   * @param {{reasons?: string[], startup?: object|null, restarting?: boolean}} options
   */
  function presentation(status, options) {
    const opts = options || {};
    if (opts.restarting === true) {
      return {
        status: 'restarting',
        label: 'Restarting…',
        title: 'Restarting Orbit',
        ariaLabel: 'Restarting Orbit',
        dotColor: DOT_COLORS.starting,
        pulse: true,
      };
    }
    const key = normalize(status);
    const label = STATUS_LABELS[key] || STATUS_LABELS.checking;
    let detail = '';
    if (isStartupStatus(key)) {
      detail = startupDetail(opts.startup);
    } else if (REASON_STATUSES.indexOf(key) >= 0 && Array.isArray(opts.reasons)) {
      detail = opts.reasons
        .map(reason => String(reason == null ? '' : reason).trim())
        .filter(Boolean)
        .join(', ');
    }
    const title = detail ? `${label}: ${detail}` : label;
    return {
      status: key,
      label,
      title,
      ariaLabel: title,
      dotColor: DOT_COLORS[key] || DOT_COLORS.checking,
      pulse: PULSE_STATUSES.indexOf(key) >= 0,
    };
  }

  function dotColor(status) {
    return DOT_COLORS[normalize(status)] || DOT_COLORS.checking;
  }

  /** Per-renderer startup model. One entry per observed process generation. */
  function createModel() {
    return {
      generation: null,
      booting: false,
      stalled: false,
      // Once a generation reaches essential readiness it never returns to
      // booting. A later stall in the same generation is ordinary slow/critical.
      readyGenerations: [],
      snapshot: null,
      lastObservedAt: null,
    };
  }

  function markGenerationReady(model, generation) {
    const key = generation == null ? '' : String(generation);
    if (!key) return;
    if (model.readyGenerations.indexOf(key) >= 0) return;
    model.readyGenerations.push(key);
    // Bounded: a desktop session sees a handful of restarts, not thousands.
    while (model.readyGenerations.length > 20) model.readyGenerations.shift();
  }

  /**
   * Fold one `/health` payload into the model.
   *
   * Returns the model. `booting` is true only when the server itself says its
   * essential startup is incomplete AND that generation has not already been
   * seen ready.
   */
  function applyHealth(model, health, options) {
    const opts = options || {};
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    const startup = health && typeof health.startup === 'object' ? health.startup : null;
    const status = normalize(health && health.status);
    const generation = startup && startup.generation != null ? String(startup.generation) : null;

    if (generation && model.generation !== generation) {
      // A new process generation starts its own startup story.
      model.generation = generation;
      model.snapshot = null;
      model.booting = false;
      model.stalled = false;
    }

    const serverSaysBooting = startup
      ? startup.booting === true
      : isBootingStatus(status);

    if (!serverSaysBooting) {
      markGenerationReady(model, generation || model.generation);
      model.booting = false;
      model.stalled = false;
      model.snapshot = startup || null;
      model.lastObservedAt = now;
      return model;
    }

    const alreadyReady = model.readyGenerations.indexOf(String(generation || model.generation || '')) >= 0;
    model.booting = !alreadyReady;
    model.stalled = !alreadyReady && (startup ? startup.stalled === true : status === 'startup-stalled');
    model.snapshot = startup || null;
    model.lastObservedAt = now;
    return model;
  }

  /**
   * A process that stopped answering is not booting. Called when the renderer's
   * own probe has failed enough times to declare the listener unreachable, so a
   * crash or a runtime wedge can never sit behind a booting label.
   */
  function markUnreachable(model) {
    model.booting = false;
    model.stalled = false;
    return model;
  }

  function isBooting(model) {
    return !!(model && model.booting);
  }

  /**
   * Resolve the status a surface should render.
   *
   * Order: an unreachable listener wins over everything, then the server's own
   * startup verdict, then the health operator state, then the transport state.
   */
  function resolveStatus(input) {
    const options = input || {};
    if (options.restarting === true) return 'restarting';
    if (options.reachable === false) return 'unreachable';
    const model = options.model;
    if (model && model.booting) return model.stalled ? 'startup-stalled' : 'booting';
    const health = normalize(options.healthStatus || '');
    if (options.freshProbe === true && health && STATUS_LABELS[health] && !isStartupStatus(health)) return health;
    return normalize(options.transportStatus || 'checking');
  }

  global.OrbitServerStartupStatus = Object.freeze({
    STATUS_LABELS,
    DOT_COLORS,
    BOOTING_STATUSES,
    normalize,
    isBootingStatus,
    isStartupStatus,
    startupDetail,
    presentation,
    dotColor,
    createModel,
    applyHealth,
    markUnreachable,
    isBooting,
    resolveStatus,
  });
})(globalThis);
