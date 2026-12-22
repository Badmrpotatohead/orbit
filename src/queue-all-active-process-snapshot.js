const MAX_ERROR_LENGTH = 512;

function boundedError(value) {
  if (value == null) return null;
  const text = typeof value === 'object' && value !== null
    ? String(value.code || value.message || value.name || 'process error')
    : String(value);
  return text.slice(0, MAX_ERROR_LENGTH);
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Serialize the only live-process fields needed by /queue/all.
 * Deliberately constructs a fresh null-prototype-free object: never spread an
 * activeCodeProcesses entry because it can own ChildProcess, socket and PTY handles.
 */
export function serializeActiveProcessForQueueAll(entry, sessionId, nowMs = Date.now()) {
  const startedMs = finiteNumber(entry?.startTime ?? entry?.startedAt);
  return {
    sessionId: sessionId == null ? null : String(sessionId),
    queueRowId: finiteNumber(entry?.queueRowId),
    pid: finiteNumber(entry?.pid),
    exitCode: entry?.exitCode == null ? null : finiteNumber(entry.exitCode),
    slug: entry?.slug == null ? null : String(entry.slug),
    runner: entry?.runner == null ? null : String(entry.runner),
    resolvedModel: entry?.resolvedModel == null ? null : String(entry.resolvedModel),
    error: boundedError(entry?.error),
    startedAt: startedMs == null ? null : new Date(startedMs).toISOString(),
    elapsed: startedMs == null ? null : Math.max(0, Math.round((nowMs - startedMs) / 1000)),
  };
}

export function snapshotActiveProcessesForQueueAll(activeCodeProcesses, nowMs = Date.now()) {
  const snapshot = [];
  for (const [sessionId, entry] of activeCodeProcesses || []) {
    snapshot.push(serializeActiveProcessForQueueAll(entry, sessionId, nowMs));
  }
  return snapshot;
}
