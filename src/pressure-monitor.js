// Cached, low-cost system-pressure snapshot. Inputs are supplied by existing monitors;
// this module deliberately performs no I/O and never computes on HTTP requests.
const HISTORY_LIMIT = 50;
const DEFAULT_HEAP_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_STARTUP_GRACE_MS = 120_000;

export const PRESSURE_RESPONSIVENESS_BUDGETS = Object.freeze({
  averageMs: 50,
  maxMs: 200,
  criticalAverageMs: 100,
  criticalMaxMs: 500,
});

function n(value, fallback = 0) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : fallback; }
function clamp(value) { return Math.max(0, Math.min(100, Math.round(value))); }
function pct(value) { return Math.max(0, Math.min(100, n(value))); }
function proportion(value, start, end) {
  return Math.max(0, Math.min(1, (n(value) - start) / Math.max(1, end - start)));
}

function scoreResponsivenessSignal(value, budget, critical) {
  const observed = Math.max(0, n(value));
  if (observed <= budget) return budget > 0 ? observed / budget * 39 : 0;
  if (observed <= critical) {
    return 40 + ((observed - budget) / Math.max(1, critical - budget) * 35);
  }
  return Math.min(100, 75 + ((observed - critical) / Math.max(1, critical) * 25));
}

// The server feeds this a bounded, in-memory 60-second window from the event-loop
// guardrail. Keep it side-effect-free so sampling remains I/O-free.
export function summarizeEventLoopBlocks(blocks = []) {
  const offenders = new Map();
  let totalDurationMs = 0;
  let maxDurationMs = 0;
  for (const block of blocks) {
    const durationMs = n(block?.durationMs);
    const candidate = ['heavy-op', 'blocked-section'].includes(block?.primaryCandidate?.type)
      ? block.primaryCandidate
      : {};
    const correlation = block?.correlatedRequest || null;
    const culprit = candidate.type === 'heavy-op' && candidate.operationId
        ? `heavy-op:${candidate.operationId}`
      : candidate.type === 'blocked-section' && (candidate.culpritLabel || candidate.label)
        ? String(candidate.culpritLabel || candidate.label)
        : 'unattributed-main-loop';
    totalDurationMs += durationMs;
    maxDurationMs = Math.max(maxDurationMs, durationMs);
    const offender = offenders.get(culprit) || {
      culprit,
      totalMs: 0,
      count: 0,
      maxMs: 0,
      synchronousCpuMs: 0,
      serializationMs: 0,
      heavyOperationMs: 0,
      totalResponseBytes: 0,
      sourceRevisions: new Set(),
      requestFanout: 0,
      correlatedRequestCount: 0,
      correlatedRoutes: new Set(),
      phases: new Map(),
    };
    offender.totalMs += durationMs;
    offender.count += 1;
    offender.maxMs = Math.max(offender.maxMs, durationMs);
    if (candidate.phaseKind === 'synchronous-handler') offender.synchronousCpuMs += durationMs;
    if (candidate.phaseKind === 'response-serialization') offender.serializationMs += durationMs;
    if (candidate.type === 'heavy-op') offender.heavyOperationMs += durationMs;
    offender.totalResponseBytes += Math.max(0, n(candidate.responseBytes));
    if (candidate.sourceRevision && offender.sourceRevisions.size < 5) offender.sourceRevisions.add(String(candidate.sourceRevision));
    if (correlation?.route) {
      offender.correlatedRequestCount += 1;
      if (offender.correlatedRoutes.size < 5) offender.correlatedRoutes.add(String(correlation.route));
    }
    const phase = String(candidate.phase || candidate.label || candidate.phaseKind || 'unknown');
    if (offender.phases.has(phase) || offender.phases.size < 8) {
      offender.phases.set(phase, (offender.phases.get(phase) || 0) + durationMs);
    }
    offenders.set(culprit, offender);
  }
  const ranked = [...offenders.values()].map(offender => ({
    ...offender,
    sourceRevisions: [...offender.sourceRevisions],
    correlatedRoutes: [...offender.correlatedRoutes],
    phases: [...offender.phases.entries()].map(([phase, totalMs]) => ({ phase, totalMs })).sort((a, b) => b.totalMs - a.totalMs),
  })).sort((a, b) => b.totalMs - a.totalMs);
  return {
    averageMs: blocks.length ? totalDurationMs / blocks.length : 0,
    maxMs: maxDurationMs,
    // Keep the complete raw window visible. Health presentation uses this to
    // distinguish ordinary agent contention from a burst a person can feel;
    // the existing average/max telemetry remains unchanged for diagnostics.
    blockCount: blocks.length,
    blocksOver250Ms: blocks.filter(block => n(block?.durationMs) > 250).length,
    topOffenders: ranked.slice(0, 3),
  };
}

/**
 * Heap headroom is intentionally the headline signal: V8 OOMs when the heap reaches
 * its ceiling even if the event loop remains completely healthy.  The secondary
 * signals only add context; they cannot hide an 85%+ heap from the red state.
 */
// Actionable, parallelism-safe guidance for the dominant factor. Red is warning-only and
// NEVER tells the user to run fewer prompts — the meter is informational.
function _formatDuration(ms) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

// This box is labelled "What to do", so it must say what to DO — not restate the
// numbers already on screen. Two rules learned the hard way:
//   1. Never re-print the Top offenders row. Naming the culprit is that row's job;
//      this line's job is what the name MEANS and whether the user can act.
//   2. Never advise a restart on a factor's NAME alone. "RSS growth" was telling
//      users to "restart before an OOM" while the heap sat at 27% of its ceiling —
//      alarmist and wrong. Gate memory advice on the measured heap number.
function _pressureAdvice(level, dominant, topOffenders = [], heapUsagePct = 0) {
  if (level === 'ok' || level === 'working') return null;
  const heapPct = Math.round(pct(heapUsagePct));

  if (dominant === 'event loop') {
    const offender = topOffenders.find(entry => entry?.culprit && !String(entry.culprit).startsWith('unattributed'));
    if (offender) {
      // Say what it means and be honest that it is not user-actionable: a route
      // doing heavy work on the main thread is an Orbit bug, not a user setting.
      return `${offender.culprit} is doing heavy work on the main thread (worst block ${_formatDuration(n(offender.maxMs))}). The UI frees up when it finishes — nothing to change on your end. If it keeps topping this list, that route needs to move off the main thread.`;
    }
    return 'Something is holding the main thread, but no culprit was attributed. Check orbit.log for "Event loop blocked" lines to find it.';
  }

  if (dominant === 'memory/heap' || dominant === 'RSS growth') {
    const what = dominant === 'RSS growth' ? 'Process memory is climbing' : 'Heap is growing';
    if (heapPct >= 85) return `${what} and the heap is at ${heapPct}% of its ceiling — an out-of-memory crash is close. Restart Orbit to reset it.`;
    if (heapPct >= 60) return `${what} (heap ${heapPct}% of ceiling). Worth watching; restart only if it keeps climbing toward 85%+.`;
    return `${what}, but the heap is only ${heapPct}% of its ceiling — no action needed. This is informational; it matters only if it keeps rising.`;
  }

  const byFactor = {
    'reconcile backlog': "Orbit's bookkeeping is catching up. Deferred work force-runs once it has waited too long, so this drains on its own; if it sits maxed with the queue idle, check orbit.log for [io-governor] lines.",
    'agent sessions': 'Many agents are active — expected under load. Informational only; this never reduces parallelism.',
  };
  return byFactor[dominant] || 'Elevated load — informational only.';
}

export function scorePressure({
  eventLoop = {},
  ioGovernor = {},
  memory = {},
  activeAgents = 0,
  operatorImpact = {},
  hostPressure = null,
  uptimeMs,
} = {}) {
  const heapUsedBytes = n(memory.heapUsedBytes);
  // heapTotal is committed capacity and grows with heapUsed; it is never an OOM
  // ceiling. Use V8's real limit supplied by the caller, or a stable 4 GB fallback.
  const suppliedHeapLimitBytes = n(memory.heapLimitBytes);
  const heapLimitBytes = suppliedHeapLimitBytes > 0 ? suppliedHeapLimitBytes : DEFAULT_HEAP_LIMIT_BYTES;
  const heapUsagePct = heapLimitBytes > 0 ? pct(heapUsedBytes / heapLimitBytes * 100) : pct(memory.heapUsagePct);
  const headroomPct = 100 - heapUsagePct;
  const rssBytes = n(memory.rssBytes);
  const rssDeltaBytes = n(memory.rssDeltaBytes);
  const rssTrendScore = pct(memory.rssTrendPct || (rssDeltaBytes > 0 ? rssDeltaBytes / (256 * 1024 * 1024) * 100 : 0));
  const avgMs = n(eventLoop.averageMs);
  const maxMs = n(eventLoop.maxMs);
  const hostPressureSummary = hostPressure && typeof hostPressure === 'object'
    ? {
      level: String(hostPressure.level || 'unknown'),
      score: n(hostPressure.score),
      dominantFactor: hostPressure.dominantFactor || null,
    }
    : null;
  const topOffenders = (Array.isArray(eventLoop.topOffenders) ? eventLoop.topOffenders.slice(0, 3) : [])
    .map(offender => offender?.culprit === 'unattributed-main-loop' && hostPressureSummary?.level === 'red'
      ? { ...offender, hostPressure: hostPressureSummary }
      : offender);
  // Keep the gauge graduated while making its health claim match Orbit's actual
  // responsiveness contract. A 50ms sustained average or 200ms single hold is
  // the healthy/elevated boundary; 100ms sustained or 500ms single is critical.
  // The old 1s/12s scale labelled multi-second freezes "healthy".
  const averageEventScore = scoreResponsivenessSignal(
    avgMs,
    PRESSURE_RESPONSIVENESS_BUDGETS.averageMs,
    PRESSURE_RESPONSIVENESS_BUDGETS.criticalAverageMs,
  );
  const maxEventScore = scoreResponsivenessSignal(
    maxMs,
    PRESSURE_RESPONSIVENESS_BUDGETS.maxMs,
    PRESSURE_RESPONSIVENESS_BUDGETS.criticalMaxMs,
  );
  const eventScore = Math.max(averageEventScore, maxEventScore);
  const averageBreached = avgMs > PRESSURE_RESPONSIVENESS_BUDGETS.averageMs;
  const maxBreached = maxMs > PRESSURE_RESPONSIVENESS_BUDGETS.maxMs;
  const responsivenessCritical = avgMs >= PRESSURE_RESPONSIVENESS_BUDGETS.criticalAverageMs
    || maxMs >= PRESSURE_RESPONSIVENESS_BUDGETS.criticalMaxMs;
  const responsivenessStatus = responsivenessCritical
    ? 'critical'
    : (averageBreached || maxBreached ? 'breached' : 'within-budget');
  const backlogMs = n(ioGovernor.oldestDeferredMs);
  const backlogScore = Math.min(100, Math.max(n(ioGovernor.queuedCount) / 40, backlogMs / 600000) * 100);
  const agentsScore = Math.min(100, n(activeAgents) / 8 * 100);
  const configuredGraceMs = n(process.env.ORBIT_PRESSURE_STARTUP_GRACE_MS, DEFAULT_STARTUP_GRACE_MS);
  const startupGraceMs = Math.max(0, configuredGraceMs);
  // An omitted uptime means this is an ad-hoc score, not a cold-start sample.
  // Keep its established steady-state behavior rather than silently applying grace.
  const signalUptimeMs = Number.isFinite(Number(uptimeMs)) ? Number(uptimeMs) : Infinity;
  const startupGraceActive = signalUptimeMs < startupGraceMs;
  const transientDamping = startupGraceActive ? .1 : 1;
  // Startup grace still damps transient boot backlog/event spikes.
  const dampedBacklog = backlogScore * transientDamping;
  const dampedEvent = eventScore * transientDamping;
  // #6983 measures the impact that an operator can actually perceive. Raw
  // event-loop timings remain diagnostic detail, but must not turn ordinary
  // concurrent work into a red 90+ headline. These ranges deliberately anchor
  // the displayed score to the same four labels used by server health.
  const p95DashboardPollMs = n(operatorImpact.p95DashboardPollMs);
  const blocksOver250Ms = n(operatorImpact.blocksOver250MsPerMinute, eventLoop.blocksOver250Ms);
  const worstBlockMs = Math.max(maxMs, n(operatorImpact.worstBlockMs));
  // Cold-start work may briefly hold the loop before a person has a usable
  // dashboard. Keep recording that raw maximum, but retain the established
  // startup grace when choosing the headline state.
  const displayWorstBlockMs = worstBlockMs * transientDamping;
  const healthProbeFailures = n(operatorImpact.healthProbeFailures);
  const dashboardPollMisses = n(operatorImpact.dashboardPollMisses);
  const criticalOperatorImpact = p95DashboardPollMs >= 5_000
    || displayWorstBlockMs >= 5_000
    || healthProbeFailures >= 2
    || dashboardPollMisses >= 2;
  const degradedOperatorImpact = !criticalOperatorImpact && (
    p95DashboardPollMs >= 1_800
    || displayWorstBlockMs >= 2_000
    || (blocksOver250Ms >= 12 && displayWorstBlockMs >= 1_200)
  );
  const criticalResourcePressure = heapUsagePct >= 85 || (!startupGraceActive && dampedBacklog >= 75);
  const degradedResourcePressure = !criticalResourcePressure && (
    heapUsagePct >= 60 || rssTrendScore >= 60 || (!startupGraceActive && dampedBacklog >= 25)
  );
  const level = (criticalOperatorImpact || criticalResourcePressure)
    ? 'critical'
    : (degradedOperatorImpact || degradedResourcePressure)
      ? 'degraded'
      : n(activeAgents) > 0 ? 'working' : 'ok';

  let score;
  if (level === 'critical') {
    const severity = Math.max(
      proportion(p95DashboardPollMs, 5_000, 30_000),
      proportion(displayWorstBlockMs, 5_000, 120_000),
      proportion(healthProbeFailures, 2, 5),
      proportion(dashboardPollMisses, 2, 5),
      proportion(heapUsagePct, 85, 100),
      proportion(dampedBacklog, 75, 100),
    );
    score = 80 + severity * 20;
  } else if (level === 'degraded') {
    const burstSeverity = blocksOver250Ms >= 12
      ? Math.min(1, Math.max(proportion(blocksOver250Ms, 12, 60), proportion(displayWorstBlockMs, 1_200, 5_000)))
      : 0;
    const severity = Math.max(
      proportion(p95DashboardPollMs, 1_800, 5_000),
      proportion(displayWorstBlockMs, 2_000, 5_000),
      burstSeverity,
      proportion(heapUsagePct, 60, 85),
      proportion(rssTrendScore, 60, 100),
      proportion(dampedBacklog, 25, 75),
    );
    score = 55 + severity * 25;
  } else if (level === 'working') {
    // More concurrent work is useful information, but it stays in the working
    // band unless the operator-impact signals say the UI is actually degraded.
    score = 25 + Math.min(1, n(activeAgents) / 8) * 30;
  } else {
    score = Math.max(heapUsagePct, rssTrendScore, dampedBacklog, dampedEvent) * 0.25;
  }
  score = clamp(score);
  const forcedRed = level === 'critical';
  const factors = [
    ['memory/heap', heapUsagePct], ['RSS growth', rssTrendScore], ['reconcile backlog', dampedBacklog], ['event loop', dampedEvent],
  ].sort((a, b) => b[1] - a[1]);
  // heapUsagePct is passed so memory advice can gate on the MEASURED heap instead
  // of the factor's name — "RSS growth" alone must not trigger OOM/restart language.
  const advice = _pressureAdvice(level, factors[0][0], topOffenders, heapUsagePct);
  return {
    score,
    level,
    forcedRed,
    advice,
    dominantFactor: factors[0][0],
    responsiveness: {
      status: responsivenessStatus,
      averageMs: avgMs,
      maxMs,
      averageBudgetMs: PRESSURE_RESPONSIVENESS_BUDGETS.averageMs,
      maxBudgetMs: PRESSURE_RESPONSIVENESS_BUDGETS.maxMs,
      criticalAverageMs: PRESSURE_RESPONSIVENESS_BUDGETS.criticalAverageMs,
      criticalMaxMs: PRESSURE_RESPONSIVENESS_BUDGETS.criticalMaxMs,
      averageBreached,
      maxBreached,
      startupGraceActive,
      headlineDampedByStartupGrace: startupGraceActive && responsivenessStatus !== 'within-budget',
    },
    operatorImpact: {
      p95DashboardPollMs,
      blocksOver250MsPerMinute: blocksOver250Ms,
      worstBlockMs,
      healthProbeFailures,
      dashboardPollMisses,
    },
    components: {
      memory: { heapUsedBytes, heapLimitBytes, heapUsagePct: Math.round(heapUsagePct * 10) / 10, headroomPct: Math.round(headroomPct * 10) / 10, rssBytes, rssDeltaBytes, rssTrendPct: Math.round(rssTrendScore * 10) / 10, score: clamp(heapUsagePct) },
      eventLoop: {
        averageMs: avgMs,
        maxMs,
        score: clamp(eventScore),
        status: responsivenessStatus,
        averageBudgetMs: PRESSURE_RESPONSIVENESS_BUDGETS.averageMs,
        maxBudgetMs: PRESSURE_RESPONSIVENESS_BUDGETS.maxMs,
        topOffenders,
      },
      ioGovernor: { queuedCount: n(ioGovernor.queuedCount), deferredCount: n(ioGovernor.deferredCount), oldestDeferredMs: backlogMs, score: clamp(backlogScore) },
      activeAgents: n(activeAgents),
      hostPressure: hostPressureSummary,
    },
  };
}

export function createPressureMonitor({ readSignals, log = () => {}, intervalMs = 5000, now = () => Date.now() } = {}) {
  let snapshot = { ...scorePressure(), sampledAt: new Date(now()).toISOString(), history: [] };
  let timer = null;
  const listeners = new Set();
  function sample() {
    const signals = typeof readSignals === 'function' ? readSignals() : {};
    const previousRss = n(snapshot.components?.memory?.rssBytes);
    const currentRss = n(signals.memory?.rssBytes);
    signals.memory = { ...(signals.memory || {}), rssDeltaBytes: currentRss - previousRss };
    const next = { ...scorePressure(signals), sampledAt: new Date(now()).toISOString() };
    const history = [...snapshot.history, { sampledAt: next.sampledAt, score: next.score, level: next.level, dominantFactor: next.dominantFactor, responsiveness: next.responsiveness, components: next.components }].slice(-HISTORY_LIMIT);
    if (next.level !== snapshot.level || next.responsiveness.status !== snapshot.responsiveness?.status) {
      const memory = next.components.memory;
      log(`[pressure] transition ${snapshot.level}->${next.level} responsiveness=${snapshot.responsiveness?.status || 'unknown'}->${next.responsiveness.status} score=${next.score} dominant=${next.dominantFactor} heapUsedBytes=${memory.heapUsedBytes} heapLimitBytes=${memory.heapLimitBytes} heapUsagePct=${memory.heapUsagePct} rssBytes=${memory.rssBytes} rssDeltaBytes=${memory.rssDeltaBytes} ioQueued=${next.components.ioGovernor.queuedCount} ioOldestDeferredMs=${next.components.ioGovernor.oldestDeferredMs} eventLoopAvgMs=${next.components.eventLoop.averageMs} eventLoopMaxMs=${next.components.eventLoop.maxMs} activeAgents=${next.components.activeAgents}`);
    }
    snapshot = { ...next, history };
    for (const listener of listeners) {
      try { listener(snapshot); } catch { /* pressure observers cannot break sampling */ }
    }
    return snapshot;
  }
  return {
    sample,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('pressure listener must be a function');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() { if (!timer) { sample(); timer = setInterval(sample, intervalMs); timer.unref?.(); } },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
