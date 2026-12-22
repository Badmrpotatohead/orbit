// #7188 — how often Orbit may ask a repository the same background question.
//
// The metrics sampler used to run one `git log` per registered project once a
// minute, forever, whether or not anything had happened in that project. On a
// 30-project studio that is 43,200 Git processes a day whose answer is almost
// always "no commits". The fix is not to stop sampling — a stale metric that
// pretends to be current is worse than a slow one — it is to sample at a rate
// matched to how likely the answer is to have changed, and to say plainly when
// a displayed number came from a cached observation.
//
// Three tiers, one reconciliation floor:
//
//   active   a session is running, or the project changed within the active
//            window. Sampled every tick; observations are effectively fresh.
//   recent   changed inside the recent window. Sampled every few ticks.
//   idle     nothing observed for a long time. Sampled at the reconciliation
//            interval only, which is what still detects an EXTERNAL commit
//            (a commit Orbit did not make) within a bounded time.
//
// Nothing here decides completion or publication. It decides read frequency.

export const GIT_SAMPLING_TIERS = Object.freeze({
  ACTIVE: 'active',
  RECENT: 'recent',
  IDLE: 'idle',
});

export const DEFAULT_SAMPLING_POLICY = Object.freeze({
  // A project counts as active for five minutes after its last observed change
  // or while it owns a running session.
  activeWindowMs: 5 * 60_000,
  // ...and as recent for an hour after that.
  recentWindowMs: 60 * 60_000,
  intervalMs: Object.freeze({
    [GIT_SAMPLING_TIERS.ACTIVE]: 60_000,
    [GIT_SAMPLING_TIERS.RECENT]: 5 * 60_000,
    [GIT_SAMPLING_TIERS.IDLE]: 15 * 60_000,
  }),
  // Reuse window for a cached observation of the same question, per tier.
  observationTtlMs: Object.freeze({
    [GIT_SAMPLING_TIERS.ACTIVE]: 45_000,
    [GIT_SAMPLING_TIERS.RECENT]: 4 * 60_000,
    [GIT_SAMPLING_TIERS.IDLE]: 14 * 60_000,
  }),
  // Hard ceiling: however idle a project is, it is re-read at least this often
  // so an external commit cannot go unnoticed indefinitely.
  reconciliationIntervalMs: 15 * 60_000,
  // Most projects a single pass may read before it must hand the loop back and
  // re-test pressure. Keeps one sweep from becoming a burst of its own.
  maxProjectsPerPass: 8,
});

export function classifyProjectSamplingTier({
  lastActivityAtMs = 0,
  hasRunningSession = false,
  nowMs = Date.now(),
  policy = DEFAULT_SAMPLING_POLICY,
} = {}) {
  if (hasRunningSession) return GIT_SAMPLING_TIERS.ACTIVE;
  const age = Number.isFinite(lastActivityAtMs) && lastActivityAtMs > 0
    ? Math.max(0, nowMs - lastActivityAtMs)
    : Number.POSITIVE_INFINITY;
  if (age <= policy.activeWindowMs) return GIT_SAMPLING_TIERS.ACTIVE;
  if (age <= policy.recentWindowMs) return GIT_SAMPLING_TIERS.RECENT;
  return GIT_SAMPLING_TIERS.IDLE;
}

export function samplingIntervalMs(tier, policy = DEFAULT_SAMPLING_POLICY) {
  return policy.intervalMs[tier] ?? policy.intervalMs[GIT_SAMPLING_TIERS.IDLE];
}

export function observationTtlMs(tier, policy = DEFAULT_SAMPLING_POLICY) {
  return policy.observationTtlMs[tier] ?? policy.observationTtlMs[GIT_SAMPLING_TIERS.IDLE];
}

/**
 * Plan one sampling pass.
 *
 * Returns a decision per project. `read` projects are due; `reuse` projects are
 * served from their last observation and are explicitly marked so the sample
 * can report the age it actually reflects rather than implying a fresh read.
 * `reconcile` marks a project whose observation is past the reconciliation
 * ceiling — it is read even when its tier interval has not elapsed.
 *
 * The pass is capped at `maxProjectsPerPass`; the remainder is returned as
 * `deferred` with the projects rotated so the same tail is not starved every
 * tick. Callers re-test host pressure between projects.
 */
export function planSamplingPass({
  projects = [],
  nowMs = Date.now(),
  policy = DEFAULT_SAMPLING_POLICY,
  rotationOffset = 0,
} = {}) {
  const entries = (Array.isArray(projects) ? projects : []).map((project) => {
    const tier = classifyProjectSamplingTier({
      lastActivityAtMs: project?.lastActivityAtMs,
      hasRunningSession: project?.hasRunningSession === true,
      nowMs,
      policy,
    });
    const lastSampledAtMs = Number(project?.lastSampledAtMs) || 0;
    const sinceSampleMs = lastSampledAtMs > 0 ? Math.max(0, nowMs - lastSampledAtMs) : Number.POSITIVE_INFINITY;
    const dueByTier = sinceSampleMs >= samplingIntervalMs(tier, policy);
    const dueByReconciliation = sinceSampleMs >= policy.reconciliationIntervalMs;
    return {
      slug: project?.slug,
      tier,
      lastSampledAtMs,
      sinceSampleMs,
      observationTtlMs: observationTtlMs(tier, policy),
      due: dueByTier || dueByReconciliation,
      reconciliation: dueByReconciliation && !dueByTier,
    };
  });

  const due = entries.filter(entry => entry.due);
  const reuse = entries.filter(entry => !entry.due).map(entry => ({ ...entry, decision: 'reuse' }));
  const limit = Math.max(1, Number(policy.maxProjectsPerPass) || DEFAULT_SAMPLING_POLICY.maxProjectsPerPass);
  // Rotate so a studio with more due projects than the per-pass cap serves them
  // round-robin instead of always reading the same head of the list.
  const rotated = due.length > limit && due.length > 0
    ? due.slice(rotationOffset % due.length).concat(due.slice(0, rotationOffset % due.length))
    : due;
  const read = rotated.slice(0, limit).map(entry => ({ ...entry, decision: entry.reconciliation ? 'reconcile' : 'read' }));
  const deferred = rotated.slice(limit).map(entry => ({ ...entry, decision: 'deferred' }));
  return {
    read,
    reuse,
    deferred,
    nextRotationOffset: due.length > 0 ? ((rotationOffset % due.length) + read.length) % due.length : 0,
    counts: {
      total: entries.length,
      read: read.length,
      reuse: reuse.length,
      deferred: deferred.length,
      byTier: entries.reduce((totals, entry) => {
        totals[entry.tier] = (totals[entry.tier] || 0) + 1;
        return totals;
      }, {}),
    },
  };
}

/**
 * Describe a per-project sample honestly. A sample built from a cached or
 * failed observation says so; it never presents a stale count as a fresh one.
 */
export function describeSampleFreshness({
  observedAtMs = null,
  nowMs = Date.now(),
  tier = GIT_SAMPLING_TIERS.IDLE,
  available = true,
  windowMs = null,
} = {}) {
  if (!available) {
    return { available: false, stale: true, ageMs: null, tier, windowMs: null, source: 'unavailable' };
  }
  const ageMs = Number.isFinite(observedAtMs) ? Math.max(0, nowMs - observedAtMs) : null;
  const stale = ageMs != null && ageMs > 1_000;
  return {
    available: true,
    stale,
    ageMs,
    tier,
    // The elapsed window the counts actually cover. A reused observation
    // reports the window it was taken over, not the interval since the last
    // tick, so a per-minute rate derived from it stays arithmetically true.
    windowMs: Number.isFinite(windowMs) ? windowMs : null,
    source: stale ? 'cached-observation' : 'fresh-observation',
  };
}
