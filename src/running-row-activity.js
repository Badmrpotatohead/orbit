export const PTY_STREAM_ACTIVITY_THROTTLE_MS = 2000;
export const RUNNING_ROW_ACTIVITY_SOURCE_STREAM = 'stream';
export const RUNNING_ROW_ACTIVITY_SOURCE_PROMPT_LOG = 'prompt-log';
export const RUNNING_ROW_DEAD_PROCESS_GRACE_MS = 45 * 1000;
export const RUNNING_ROW_MIN_RECOVERY_AGE_MS = 2 * 60 * 1000;
export const RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS = 15 * 60 * 1000;

const RUNNING_ROW_SPAWN_WINDOW_MS = 30 * 1000;

function recentActivity(activityMs, nowMs, stallTimeoutMs) {
  const activity = Number(activityMs);
  const now = Number(nowMs);
  const timeout = Number(stallTimeoutMs);
  return Number.isFinite(activity)
    && activity > 0
    && Number.isFinite(now)
    && Number.isFinite(timeout)
    && timeout > 0
    && activity <= now + 60_000
    && now - activity < timeout;
}

export function markPtyStreamActivity(entry, nowMs = Date.now(), throttleMs = PTY_STREAM_ACTIVITY_THROTTLE_MS) {
  if (!entry || entry.pid === null || entry.exitCode !== null) return false;
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return false;
  entry._hadOutput = true;
  entry.lastActivityTime = now;
  const throttle = Number(throttleMs);
  const previousPersist = Number(entry._lastPtyActivityPersistMs) || 0;
  if (previousPersist && now - previousPersist <= throttle) return false;
  entry._lastPtyActivityPersistMs = now;
  return true;
}

export function resolveRunningRowProcessState(entry, {
  nowMs = Date.now(),
  isProcessAlive = () => true,
} = {}) {
  if (!entry) {
    return { state: 'unknown', deadObservedAtMs: 0, reason: 'missing-entry' };
  }

  const exitObserved = entry.exitCode !== null && entry.exitCode !== undefined;
  if (exitObserved) {
    return {
      state: 'confirmed_dead',
      deadObservedAtMs: Number(entry._tombstonedAt) || Number(entry._deadObservedAt) || Number(nowMs) || 0,
      reason: 'exit-code',
    };
  }

  if (entry._tombstonedAt) {
    return {
      state: 'confirmed_dead',
      deadObservedAtMs: Number(entry._tombstonedAt) || 0,
      reason: 'tombstone',
    };
  }

  // Missing-PID subprocesses get the same short spawn window as
  // server.js::_entryExecutionLive and are not PID-probed.
  const pid = Number(entry.pid);
  const startedAtMs = Number(entry.startTime) || 0;
  const spawnAgeMs = Number(nowMs) - startedAtMs;
  if ((!Number.isSafeInteger(pid) || pid <= 0)
      && startedAtMs > 0
      && Number.isFinite(spawnAgeMs)
      && spawnAgeMs >= 0
      && spawnAgeMs < RUNNING_ROW_SPAWN_WINDOW_MS) {
    return { state: 'alive', deadObservedAtMs: 0, reason: 'in-process' };
  }

  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { state: 'unknown', deadObservedAtMs: 0, reason: 'missing-pid' };
  }

  let alive;
  try {
    alive = isProcessAlive(pid);
  } catch {
    return { state: 'unknown', deadObservedAtMs: 0, reason: 'probe-error' };
  }
  if (alive) {
    return { state: 'alive', deadObservedAtMs: 0, reason: 'in-process' };
  }
  if ((Number(entry._deadProbes) || 0) >= 2) {
    return {
      state: 'confirmed_dead',
      deadObservedAtMs: Number(entry._deadObservedAt) || Number(nowMs) || 0,
      reason: 'pid-probe-confirmed',
    };
  }
  return { state: 'suspected_dead', deadObservedAtMs: 0, reason: 'pid-probe' };
}

export function evaluateRunningRowRecovery({
  nowMs = Date.now(),
  activityMs = 0,
  stallTimeoutMs,
  promptLogStats = [],
  processConfirmedDead = false,
  processDeadAtMs = 0,
  deadProcessGraceMs = 0,
} = {}) {
  if (processConfirmedDead) {
    const deadForMs = nowMs - processDeadAtMs;
    if (!Number.isFinite(processDeadAtMs) || processDeadAtMs <= 0 || deadForMs < deadProcessGraceMs) {
      return { recover: false, source: 'dead-process-settle' };
    }
    return { recover: true, source: 'confirmed-dead-process' };
  }

  if (recentActivity(activityMs, nowMs, stallTimeoutMs)) {
    return { recover: false, source: RUNNING_ROW_ACTIVITY_SOURCE_STREAM, activityMs: Number(activityMs) };
  }

  for (const stat of promptLogStats || []) {
    const size = Number(stat?.size) || 0;
    const previousSize = Number(stat?.previousSize);
    const changedAtMs = Number(stat?.mtimeMs) || 0;
    const grew = Number.isFinite(previousSize)
      ? size > previousSize
      : size > 0 && changedAtMs > (Number(activityMs) || 0);
    if (grew && recentActivity(changedAtMs, nowMs, stallTimeoutMs)) {
      return {
        recover: false,
        source: RUNNING_ROW_ACTIVITY_SOURCE_PROMPT_LOG,
        activityMs: changedAtMs,
        detail: stat?.path || null,
      };
    }
  }

  return { recover: true, source: null, activityMs: Number(activityMs) || 0 };
}

export function evaluateTrackedRunningRowRecovery({
  entry = null,
  runningMs = 0,
  nowMs = Date.now(),
  activityMs = 0,
  stallTimeoutMs,
  promptLogStats = [],
  isProcessAlive = () => true,
  minRecoveryAgeMs = RUNNING_ROW_MIN_RECOVERY_AGE_MS,
  deadProcessGraceMs = RUNNING_ROW_DEAD_PROCESS_GRACE_MS,
  liveZeroOutputRecoveryMs = RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS,
} = {}) {
  const processState = resolveRunningRowProcessState(entry, { nowMs, isProcessAlive });
  const runningAgeMs = Number(runningMs);
  const deadFastPathEligible = processState.state === 'confirmed_dead'
    && Number.isFinite(runningAgeMs)
    && runningAgeMs >= minRecoveryAgeMs;
  let decision = evaluateRunningRowRecovery({
    nowMs,
    activityMs,
    stallTimeoutMs,
    promptLogStats,
    processConfirmedDead: deadFastPathEligible,
    processDeadAtMs: processState.deadObservedAtMs,
    deadProcessGraceMs,
  });
  let liveRecoveryEligible = false;
  if (processState.state === 'alive') {
    const hadPtyOutput = entry?._hadOutput === true;
    const promptLogOutputBytes = (promptLogStats || []).reduce((total, stat) => total + Math.max(0, Number(stat?.size) || 0), 0);
    const conservativeWindowMs = Math.max(
      Number(stallTimeoutMs) * 3 || 0,
      Number(liveZeroOutputRecoveryMs) || 0,
    );
    liveRecoveryEligible = !hadPtyOutput
      && promptLogOutputBytes === 0
      && Number.isFinite(runningAgeMs)
      && runningAgeMs >= conservativeWindowMs;
    if (!liveRecoveryEligible) {
      const source = hadPtyOutput
        ? 'live-pty-output-protected'
        : promptLogOutputBytes > 0
          ? 'live-prompt-log-output-protected'
          : 'live-zero-output-grace';
      decision = {
        recover: false,
        source,
        activityMs: Number(activityMs) || 0,
        conservativeWindowMs,
        runningMs: Number.isFinite(runningAgeMs) ? runningAgeMs : 0,
        hadPtyOutput,
        promptLogOutputBytes,
      };
    } else if (decision.recover) {
      decision = {
        ...decision,
        source: 'live-zero-output-timeout',
        conservativeWindowMs,
        runningMs: runningAgeMs,
        hadPtyOutput: false,
        promptLogOutputBytes: 0,
      };
    }
  }
  return { decision, processState, deadFastPathEligible, liveRecoveryEligible };
}
