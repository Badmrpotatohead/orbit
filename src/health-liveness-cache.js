/**
 * Keep diagnostic assembly out of the liveness request path. Refreshing may
 * inspect bounded in-memory state, while read() only copies the already-built
 * response and applies the few request-local fields.
 */
export function createHealthLivenessCache(initialSnapshot = { ok: true, status: 'ok' }) {
  let snapshot = { ...initialSnapshot };

  return {
    refresh(buildSnapshot) {
      const next = buildSnapshot();
      if (!next || typeof next !== 'object') throw new TypeError('health snapshot must be an object');
      snapshot = next;
      return snapshot;
    },

    read(overrides = {}) {
      return { ...snapshot, ...overrides };
    },
  };
}

const DASHBOARD_POLL_PATHS = new Set(['/health', '/api/health', '/status', '/status/revision']);
const DASHBOARD_POLL_WINDOW_MS = 60_000;
const DASHBOARD_POLL_SAMPLE_LIMIT = 120;
const DASHBOARD_POLL_STATUS_SAMPLE_LIMIT = 5;

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function percentile(samples, ratio) {
  if (!samples.length) return 0;
  const ordered = samples.slice().sort((a, b) => a - b);
  return ordered[Math.min(ordered.length - 1, Math.max(0, Math.ceil(ordered.length * ratio) - 1))];
}

/**
 * Bounded timing evidence for the dashboard's own short poll routes. This is
 * intentionally separate from the event-loop telemetry: a busy loop matters
 * to the badge only when it makes an operator's screen wait.
 */
export function createDashboardPollMonitor({ now = () => Date.now() } = {}) {
  const samples = [];
  const trim = () => {
    const cutoff = now() - DASHBOARD_POLL_WINDOW_MS;
    while (samples.length && samples[0].atMs < cutoff) samples.shift();
    while (samples.length > DASHBOARD_POLL_SAMPLE_LIMIT) samples.shift();
  };

  return {
    record({ path, durationMs, statusCode = 200 } = {}) {
      if (!DASHBOARD_POLL_PATHS.has(String(path || '').split('?')[0])) return;
      samples.push({
        atMs: now(),
        durationMs: Math.max(0, finite(durationMs)),
        statusCode: finite(statusCode, 500),
      });
      trim();
    },
    snapshot() {
      trim();
      const durations = samples.map(sample => sample.durationMs);
      const statusSamples = samples.slice(-DASHBOARD_POLL_STATUS_SAMPLE_LIMIT);
      const statusDurations = statusSamples.map(sample => sample.durationMs);
      return {
        windowMs: DASHBOARD_POLL_WINDOW_MS,
        sampleCount: samples.length,
        p95Ms: Math.round(percentile(durations, 0.95)),
        lateCount: samples.filter(sample => sample.durationMs >= 2_000).length,
        missedCount: samples.filter(sample => sample.statusCode >= 500 || sample.durationMs >= 5_000).length,
        statusP95Ms: Math.round(percentile(statusDurations, 0.95)),
        statusMissedCount: statusSamples.filter(sample => sample.statusCode >= 500 || sample.durationMs >= 5_000).length,
      };
    },
  };
}

/**
 * Keep the cheap liveness route truthful without turning responsiveness
 * pressure into an HTTP failure. The desktop supervisor treats `degraded` as
 * alive, so a blocked or memory-pressured server remains reachable while the
 * UI can distinguish it from a genuinely healthy process.
 */
export function deriveServerHealthStatus({
  eventLoop = {},
  pressure = {},
  memoryGuard = {},
  dashboardPolls = {},
  healthChecks = {},
  queueRunner = {},
  startup = null,
  now = () => Date.now(),
} = {}) {
  const responsivenessStatus = String(pressure?.responsiveness?.status || 'unknown');
  const loop = pressure?.components?.eventLoop || {};
  const worstBlockMs = Math.max(finite(loop.maxMs), finite(eventLoop?.lastStall?.durationMs));
  const blockCount = finite(loop.blockCount);
  const blocksOver250Ms = finite(loop.blocksOver250Ms);
  // Keep the 60-second window above for diagnostics, but let the badge recover
  // from an isolated slow request as soon as the latest poll run is healthy.
  const p95ResponseMs = finite(dashboardPolls.statusP95Ms, finite(dashboardPolls.p95Ms));
  const missedPolls = finite(dashboardPolls.statusMissedCount, finite(dashboardPolls.missedCount));
  const probeFailures = finite(healthChecks.consecutiveFailures);
  const queuePollAgeMs = queueRunner?.lastPollAt == null ? 0 : Math.max(0, now() - finite(queueRunner.lastPollAt));
  const queuePollDeadlineMs = Math.max(90_000, finite(queueRunner.pollDeadlineMs, 90_000));
  const queuePollHung = queueRunner?.alive === false || queuePollAgeMs > queuePollDeadlineMs;
  const reasons = [];

  // A one-second block and a 50ms loop average are useful diagnostics, but are
  // normal under several live agents. Escalate only for impact an operator can
  // perceive: multi-second stalls, stalled dashboard polling, missed probes,
  // or a queue runner that has stopped making progress.
  if (p95ResponseMs >= 5_000) reasons.push(`p95-response-${Math.round(p95ResponseMs)}ms`);
  if (worstBlockMs >= 5_000) reasons.push(`stall-burst-${Math.round(worstBlockMs / 1_000)}s`);
  if (probeFailures >= 2 || missedPolls >= 2) reasons.push('health-probe-missed');
  if (queuePollHung) reasons.push(`queue-runner-hung-${Math.round(queuePollAgeMs / 1_000)}s`);

  const critical = reasons.length > 0;
  if (!critical && p95ResponseMs >= 1_800) reasons.push(`p95-response-${Math.round(p95ResponseMs)}ms`);
  if (!critical && worstBlockMs >= 2_000) reasons.push(`stall-${Math.round(worstBlockMs)}ms`);
  if (!critical && blocksOver250Ms >= 12 && worstBlockMs >= 1_200) {
    reasons.push(`stall-burst-${blocksOver250Ms}-blocks-over-250ms`);
  }
  if (memoryGuard?.level === 'elevated' || memoryGuard?.level === 'critical') {
    reasons.push(`memory-${memoryGuard.level}`);
  }
  const degraded = reasons.length > 0;
  const activeAgents = finite(pressure?.components?.activeAgents);
  const pressureStatus = critical ? 'critical' : (degraded ? 'degraded' : (activeAgents > 0 ? 'working' : 'ok'));
  // #7218 — startup owns the operator label only while essential initialization
  // is genuinely incomplete, and only until the bounded startup deadline. The
  // raw pressure verdict and its reasons are preserved untouched below so a
  // critical stall during boot stays visible in diagnostics.
  const booting = startup?.booting === true;
  const startupStalled = booting && startup?.stalled === true;
  const status = startupStalled
    ? 'startup-stalled'
    : (booting ? 'booting' : pressureStatus);
  return {
    status,
    pressureStatus,
    startup: startup || null,
    liveness: 'alive',
    responsiveness: {
      status: responsivenessStatus,
      averageMs: Number(pressure?.responsiveness?.averageMs || 0),
      maxMs: Number(pressure?.responsiveness?.maxMs || 0),
      averageBudgetMs: Number(pressure?.responsiveness?.averageBudgetMs || 0),
      maxBudgetMs: Number(pressure?.responsiveness?.maxBudgetMs || 0),
    },
    operatorImpact: {
      p95DashboardPollMs: Math.round(p95ResponseMs),
      dashboardPollSamples: finite(dashboardPolls.sampleCount),
      eventLoopBlocksPerMinute: blockCount,
      blocksOver250MsPerMinute: blocksOver250Ms,
      worstBlockMs: Math.round(worstBlockMs),
      healthProbeFailures: probeFailures,
      queuePollAgeMs: Math.round(queuePollAgeMs),
    },
    degradedReasons: reasons,
  };
}
