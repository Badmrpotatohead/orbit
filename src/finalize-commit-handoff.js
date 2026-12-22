export function persistFinalizeCommitHandoff({
  queueRowId,
  commitHash,
  status = null,
  summary = null,
  isCommitReachable,
  setReportSignal,
  setCommitVerifiedSignal,
  log = () => {},
} = {}) {
  const normalized = String(commitHash || '').trim();
  if (!queueRowId || !/^[a-f0-9]{7,64}$/i.test(normalized)) {
    return { reported: false, verified: false };
  }

  try {
    if (typeof setReportSignal === 'function') {
      setReportSignal(queueRowId, {
        commitHash: normalized,
        status,
        summary: String(summary || '').trim().slice(0, 2000) || null,
      });
    }
  } catch (err) {
    try { log(`[completion-log] failed to persist q${queueRowId} reported commit ${normalized} - ${err?.message || err}`); } catch { /* ignore */ }
    return { reported: false, verified: false };
  }

  let reachable = false;
  try {
    reachable = typeof isCommitReachable === 'function' && !!isCommitReachable(normalized);
  } catch (err) {
    try { log(`[completion-log] q${queueRowId} commit verification failed for ${normalized} - ${err?.message || err}`); } catch { /* ignore */ }
    return { reported: true, verified: false };
  }

  if (!reachable) return { reported: true, verified: false };

  try {
    if (typeof setCommitVerifiedSignal === 'function') {
      setCommitVerifiedSignal(queueRowId, { commitHash: normalized });
    }
    // Evidence handoff only. Terminal publication belongs to the completion
    // finalization coordinator after the durable row-bound entry is observable.
    return { reported: true, verified: true };
  } catch (err) {
    try { log(`[completion-log] failed to persist q${queueRowId} verified commit ${normalized} - ${err?.message || err}`); } catch { /* ignore */ }
    return { reported: true, verified: false };
  }
}
