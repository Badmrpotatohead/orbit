import { randomUUID } from 'node:crypto';

// Blocking, single-flight report recovery for terminal writers.
// A row is classified only after recovery has resolved to either a valid report
// or an explicit no-report result. Recovery errors remain blocking.

export function createTerminalReportRecoveryGate({ createAttemptId = randomUUID } = {}) {
  const records = new Map();

  const keyFor = (rowId, runState = null, runKey = null) => {
    const value = Number(rowId);
    if (!Number.isFinite(value) || value <= 0) return null;
    const identity = runKey ?? runState?.runKey ?? runState?.startedAt ?? runState?.startTime ?? null;
    return identity == null ? String(value) : `${value}:${String(identity)}`;
  };

  const attach = (runState, record) => {
    if (runState && typeof runState === 'object') runState._terminalReportRecovery = record;
  };

  function prime(rowId, runState, result, runKey = null) {
    const key = keyFor(rowId, runState, runKey);
    if (key === null) throw new TypeError('rowId is required');
    const normalized = normalizeRecoveryResult(result);
    const record = {
      key,
      attemptId: null,
      state: 'resolved',
      result: normalized,
      promise: Promise.resolve(normalized),
    };
    records.set(key, record);
    attach(runState, record);
    return normalized;
  }

  function ensure({ rowId, runState = null, runKey = null, recover }) {
    const key = keyFor(rowId, runState, runKey);
    if (key === null) return Promise.resolve({ resolved: false, kind: 'invalid-row', allowTerminalWriter: false });
    const attached = runState?._terminalReportRecovery;
    if (attached?.promise && attached.key === key) return attached.promise;
    const cached = records.get(key);
    if (cached?.promise) {
      attach(runState, cached);
      return cached.promise;
    }
    if (typeof recover !== 'function') {
      return Promise.resolve({ resolved: false, kind: 'missing-recovery', allowTerminalWriter: false });
    }

    const record = { key, attemptId: String(createAttemptId()), state: 'pending', result: null, promise: null };
    record.promise = Promise.resolve()
      .then(() => recover({ attemptId: record.attemptId }))
      .then((result) => normalizeRecoveryResult(result))
      .catch((error) => ({
        resolved: true,
        kind: 'recovery-error',
        allowTerminalWriter: false,
        error: String(error?.message || error),
      }))
      .then((result) => {
        record.state = 'resolved';
        record.result = result;
        // recovery-blocked is an observation, not a terminal cache entry. Drop
        // it after the current single-flight settles so the next coordinator
        // invocation receives a fresh attempt_id while concurrent observers of
        // this invocation still share the same promise/attempt.
        if (result?.kind === 'recovery-blocked') {
          if (records.get(key) === record) records.delete(key);
          if (runState?._terminalReportRecovery === record) delete runState._terminalReportRecovery;
        }
        return result;
      });
    records.set(key, record);
    attach(runState, record);
    return record.promise;
  }

  function get(rowId, runState = null, runKey = null) {
    const key = keyFor(rowId, runState, runKey);
    const attached = runState?._terminalReportRecovery;
    if (attached?.key === key) return attached.result || null;
    return records.get(key)?.result || null;
  }

  return { ensure, get, prime };
}

export function normalizeRecoveryResult(result) {
  if (result?.kind === 'valid-report') {
    return { ...result, resolved: true, allowTerminalWriter: true };
  }
  if (result?.kind === 'no-report') {
    return { ...result, resolved: true, allowTerminalWriter: true };
  }
  return {
    ...(result && typeof result === 'object' ? result : {}),
    resolved: result?.resolved === true,
    kind: result?.kind || 'recovery-unresolved',
    allowTerminalWriter: false,
  };
}

export function selectNewestSessionInRun(matches, {
  startedAt,
  endedAt = null,
  timestampMs,
} = {}) {
  const parse = typeof timestampMs === 'function' ? timestampMs : (value) => Date.parse(value);
  const startMs = parse(startedAt);
  const endMs = endedAt == null ? NaN : parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const inside = (Array.isArray(matches) ? matches : [])
    .filter((match) => Number.isFinite(match?.startTimestampMs)
      && match.startTimestampMs >= startMs
      && match.startTimestampMs <= endMs);
  // The export name is retained for callers, but recency is no longer an
  // attribution tie-breaker. A run anchor is unique; ambiguity is an error.
  return inside.length === 1 ? inside[0] : null;
}

export function completionAppendSatisfied({ appendResult, existingEntry = false } = {}) {
  return appendResult === true
    || appendResult?.appendSatisfied === true
    || appendResult?.alreadyPresent === true
    || existingEntry === true;
}

export function shouldDowngradeForCompletionLogFailure({ recoveryResult, appendSatisfied, hasAgentReport = false } = {}) {
  if (appendSatisfied || hasAgentReport || recoveryResult?.kind === 'valid-report') return false;
  return recoveryResult?.kind === 'no-report';
}
