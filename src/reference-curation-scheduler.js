// Cadence for the periodic reference-curation review (#7156).
//
// Pure decisions only — the server owns timers and I/O. Two triggers, both
// operator-configurable, and a hard "no inputs changed means no spend" rule so
// an idle project never pays for a repeated review of the same evidence.

export const CURATION_DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const CURATION_DEFAULT_UNREVIEWED_THRESHOLD = 20;
export const CURATION_MIN_INTERVAL_MS = 60 * 60 * 1000;

export const CURATION_TRIGGERS = Object.freeze([
  'daily_inputs_changed',
  'unreviewed_threshold',
  'manual',
]);

function toMillis(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function resolveCurationSettings(settings = {}) {
  const raw = settings?.referenceCuration && typeof settings.referenceCuration === 'object'
    ? settings.referenceCuration : {};
  const interval = Number(raw.intervalMs);
  const threshold = Number(raw.unreviewedThreshold);
  return {
    // Follows the existing reference-delta master switch: turning that off
    // turns the curated path off with it, rather than creating a second toggle
    // an operator has to discover.
    enabled: settings?.referenceDeltaEnabled !== false && raw.enabled !== false,
    intervalMs: Number.isFinite(interval) && interval > 0
      ? Math.max(CURATION_MIN_INTERVAL_MS, interval)
      : CURATION_DEFAULT_INTERVAL_MS,
    unreviewedThreshold: Number.isFinite(threshold) && threshold > 0
      ? Math.floor(threshold)
      : CURATION_DEFAULT_UNREVIEWED_THRESHOLD,
    batchSize: Number(raw.batchSize) > 0 ? Math.floor(Number(raw.batchSize)) : undefined,
    maxBatches: Number(raw.maxBatches) > 0 ? Math.floor(Number(raw.maxBatches)) : undefined,
  };
}

/**
 * Decide whether a curation run is due.
 *
 * @returns {{due: boolean, trigger: string|null, reason: string, nextEligibleAt: number|null}}
 */
export function evaluateCurationSchedule({
  now = Date.now(),
  schedule = {},
  unreviewedCount = 0,
  settings = {},
  force = false,
} = {}) {
  const resolved = resolveCurationSettings(settings);
  if (force) {
    return { due: true, trigger: 'manual', reason: 'manual_trigger', nextEligibleAt: null, resolved };
  }
  if (!resolved.enabled) {
    return { due: false, trigger: null, reason: 'disabled', nextEligibleAt: null, resolved };
  }

  const pending = Math.max(0, Number(unreviewedCount) || 0);
  if (pending === 0) {
    // Clean no-op. Nothing to review means nothing to spend on.
    return { due: false, trigger: null, reason: 'no_unreviewed_candidates', nextEligibleAt: null, resolved };
  }

  const lastRunAt = toMillis(schedule.lastRunAt);
  const inputsChangedAt = toMillis(schedule.lastInputsChangedAt);

  // Backlog pressure jumps the daily clock, but it must not jump the clock on
  // every single tick once a project's backlog sits at or above the
  // threshold. Without a floor here, a project that reaches the threshold
  // once stays "due" forever and re-fires on every scheduler tick — this is
  // the exact shape of the #7156 spend incident (Orbit ran 125 times,
  // imagestudio 60, cadenze 89, on this branch alone). A run that has never
  // happened is still allowed through immediately: there is no prior run to
  // measure spacing from.
  if (pending >= resolved.unreviewedThreshold) {
    const floorEligibleAt = lastRunAt ? lastRunAt + CURATION_MIN_INTERVAL_MS : now;
    if (lastRunAt && now < floorEligibleAt) {
      return { due: false, trigger: null, reason: 'threshold_floor_not_elapsed', nextEligibleAt: floorEligibleAt, resolved };
    }
    return { due: true, trigger: 'unreviewed_threshold', reason: `unreviewed>=${resolved.unreviewedThreshold}`, nextEligibleAt: null, resolved };
  }

  const nextEligibleAt = lastRunAt ? lastRunAt + resolved.intervalMs : now;
  if (lastRunAt && now < nextEligibleAt) {
    return { due: false, trigger: null, reason: 'interval_not_elapsed', nextEligibleAt, resolved };
  }
  // Daily, but only when the inputs actually moved since the last run.
  if (lastRunAt && inputsChangedAt && inputsChangedAt <= lastRunAt) {
    return { due: false, trigger: null, reason: 'no_input_change_since_last_run', nextEligibleAt, resolved };
  }
  return { due: true, trigger: 'daily_inputs_changed', reason: 'interval_elapsed_with_changed_inputs', nextEligibleAt: null, resolved };
}

/**
 * Coalesce overlapping triggers. Many completions arriving at once must produce
 * one pending run, not one run each.
 */
export function coalesceCurationTrigger(schedule = {}, trigger, { now = new Date().toISOString() } = {}) {
  const requested = CURATION_TRIGGERS.includes(trigger) ? trigger : 'daily_inputs_changed';
  const pending = schedule.pendingTrigger;
  if (pending && pending.trigger === 'manual') return { ...schedule, pendingTrigger: { ...pending, count: Number(pending.count || 1) + 1, lastAt: now } };
  if (pending) {
    return {
      ...schedule,
      pendingTrigger: {
        trigger: requested === 'manual' ? 'manual' : pending.trigger,
        firstAt: pending.firstAt || now,
        lastAt: now,
        count: Number(pending.count || 1) + 1,
      },
    };
  }
  return { ...schedule, pendingTrigger: { trigger: requested, firstAt: now, lastAt: now, count: 1 } };
}

export function clearCurationTrigger(schedule = {}) {
  return { ...schedule, pendingTrigger: null };
}

export function describeCurationSchedule(schedule = {}, settings = {}) {
  const resolved = resolveCurationSettings(settings);
  const lastRunAt = toMillis(schedule.lastRunAt);
  return {
    enabled: resolved.enabled,
    intervalHours: Math.round(resolved.intervalMs / 3_600_000),
    unreviewedThreshold: resolved.unreviewedThreshold,
    lastRunAt: schedule.lastRunAt || null,
    lastSuccessAt: schedule.lastSuccessAt || null,
    lastReviewModel: schedule.lastReviewModel || null,
    lastError: schedule.lastError || null,
    nextEligibleAt: lastRunAt ? new Date(lastRunAt + resolved.intervalMs).toISOString() : null,
    pendingTrigger: schedule.pendingTrigger || null,
    runCount: Number(schedule.runCount || 0),
  };
}
