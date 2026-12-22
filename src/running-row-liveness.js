const DEFAULT_LOG_GROWTH_OBSERVATION_MS = 2_000;

function unknown(reason, observedAtMs) {
  return { verdict: 'unknown', reason, observedAtMs };
}

function alive(signal, observedAtMs) {
  return { verdict: 'alive', signal, observedAtMs };
}

function fileIdentityMatches(before, after) {
  const identityFields = ['dev', 'ino', 'birthtimeMs'];
  const comparable = identityFields.filter((field) => before?.[field] != null && after?.[field] != null);
  return comparable.length === 0 || comparable.every((field) => before[field] === after[field]);
}

function formatProbeLog(queueRowId, result, elapsedMs) {
  const detail = result.verdict === 'alive'
    ? `signal=${result.signal}`
    : `reason=${result.reason}`;
  return `[running-row-liveness] queue_row_id=${queueRowId} verdict=${result.verdict} ${detail} elapsed_ms=${Math.max(0, Math.round(elapsedMs))}`;
}

/**
 * Builds the durable running-row liveness probe. Dependencies are injected so
 * PID identity, filesystem transitions, deadlines, and clocks remain
 * deterministic in focused tests.
 */
export function createRunningRowLivenessProbe({
  getActiveProcessRow,
  compareIdentity,
  resolvePromptLogPath,
  statFile,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
  observationMs = DEFAULT_LOG_GROWTH_OBSERVATION_MS,
  maxProbeMs = 10_000,
} = {}) {
  if (typeof getActiveProcessRow !== 'function') throw new TypeError('getActiveProcessRow is required');
  if (typeof compareIdentity !== 'function') throw new TypeError('compareIdentity is required');
  if (typeof resolvePromptLogPath !== 'function') throw new TypeError('resolvePromptLogPath is required');
  if (typeof statFile !== 'function') throw new TypeError('statFile is required');

  const inFlight = new Map();

  async function observe(row) {
    const queueRowId = Number(row?.id);
    try {
      const processRow = await getActiveProcessRow(queueRowId);
      if (!processRow) {
        return unknown('no-active-process-row', now());
      }

      const identity = await compareIdentity(processRow.pid, processRow.os_start_identity);
      if (identity?.verdict === 'alive') {
        return alive('pid-identity', now());
      }

      let promptLogPath;
      try {
        promptLogPath = await resolvePromptLogPath(row, processRow);
      } catch {
        return unknown('prompt-log-unavailable', now());
      }
      if (!promptLogPath) {
        return unknown('prompt-log-missing', now());
      }

      let before;
      try {
        before = await statFile(promptLogPath);
      } catch {
        return unknown('prompt-log-missing', now());
      }

      await sleep(Math.max(0, Number(observationMs) || 0));

      let after;
      try {
        after = await statFile(promptLogPath);
      } catch {
        return unknown('prompt-log-missing', now());
      }

      if (!fileIdentityMatches(before, after)) {
        return unknown('prompt-log-replaced', now());
      } else if (Number(after.size) > Number(before.size)
          && Number(after.mtimeMs) >= Number(before.mtimeMs)) {
        return alive('prompt-log-growth', now());
      } else if (Number(after.size) < Number(before.size)
          || Number(after.mtimeMs) < Number(before.mtimeMs)) {
        return unknown('prompt-log-rotated', now());
      }
      return unknown('prompt-log-no-growth', now());
    } catch {
      return unknown('probe-unavailable', now());
    }
  }

  function sharedProbe(row, deadlineAtMs) {
    const queueRowId = Number(row?.id);
    if (inFlight.has(queueRowId)) return inFlight.get(queueRowId);
    const startedAtMs = now();
    const configuredDeadlineAtMs = Number.isFinite(maxProbeMs)
      ? startedAtMs + Math.max(0, Number(maxProbeMs))
      : Infinity;
    const effectiveDeadlineAtMs = Number.isFinite(deadlineAtMs)
      ? Math.min(deadlineAtMs, configuredDeadlineAtMs)
      : configuredDeadlineAtMs;
    const remainingMs = Math.max(0, effectiveDeadlineAtMs - now());
    let timer = null;
    const observation = remainingMs > 0
      ? observe(row)
      : Promise.resolve(unknown('sweep-deadline', now()));
    const deadline = Number.isFinite(effectiveDeadlineAtMs) && remainingMs > 0
      ? new Promise((resolve) => {
          timer = setTimer(() => resolve(unknown('sweep-deadline', now())), remainingMs);
          timer?.unref?.();
        })
      : null;
    const pending = (deadline ? Promise.race([observation, deadline]) : observation)
      .then((result) => {
        log(formatProbeLog(queueRowId, result, now() - startedAtMs));
        return result;
      })
      .finally(() => {
        if (timer != null) clearTimer(timer);
        if (inFlight.get(queueRowId) === pending) inFlight.delete(queueRowId);
      });
    inFlight.set(queueRowId, pending);
    return pending;
  }

  async function probe(row, { deadlineAtMs = null } = {}) {
    return sharedProbe(row, deadlineAtMs);
  }

  return { probe };
}

export { DEFAULT_LOG_GROWTH_OBSERVATION_MS };
