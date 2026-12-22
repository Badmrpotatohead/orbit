function positiveInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function finiteTimestamp(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

/**
 * Decide whether terminal evidence should defer to this generation's normal
 * stream teardown or invoke the durable verified-process authority.
 *
 * `_child` alone is deliberately insufficient. Hydrated/adopted entries may
 * carry a child-shaped handle without owning the stream lifecycle that armed
 * the normal post-report reap in this server generation.
 */
export function planAdoptedEvidenceTeardown({
  entry,
  terminalGradeEvidence,
  evidenceAtMs,
  nowMs = Date.now(),
  backstopMs,
}) {
  if (!entry) return { action: 'ignore', reason: 'entry-missing' };
  if (!terminalGradeEvidence) return { action: 'ignore', reason: 'terminal-evidence-missing' };

  const boundedBackstopMs = Math.max(1, Number(backstopMs) || 1);
  const evidenceTimestampMs = finiteTimestamp(evidenceAtMs);
  const evidenceAgeMs = evidenceTimestampMs === null
    ? null
    : Math.max(0, Number(nowMs) - evidenceTimestampMs);
  const backstopExpired = evidenceAgeMs !== null && evidenceAgeMs >= boundedBackstopMs;
  const adopted = entry._recoveredFromPidRegistry === true;
  const detectorCloseLatched = entry._ptyDetectorCloseRequested === true;
  const detectorExhausted = entry._ptyDetectorCloseExhausted === true;
  const sameGenerationTeardownOwner = !!entry._child
    && !adopted
    && !detectorCloseLatched
    && !detectorExhausted
    && entry.exitCode === null;

  if (sameGenerationTeardownOwner && !backstopExpired) {
    return {
      action: 'defer',
      reason: 'same-generation-stream-teardown-owner',
      evidenceAgeMs,
      backstopMs: boundedBackstopMs,
    };
  }

  const reason = backstopExpired
    ? 'terminal-evidence-backstop-expired'
    : adopted
      ? 'adopted-entry-has-no-generation-teardown-owner'
      : detectorCloseLatched
        ? 'parked-detector-close-already-latched'
        : detectorExhausted
          ? 'parked-detector-close-exhausted'
          : 'same-generation-stream-teardown-owner-absent';
  return {
    action: 'terminate',
    reason,
    evidenceAgeMs,
    backstopMs: boundedBackstopMs,
  };
}

/**
 * Request teardown through durable queue-row/PID ownership. Settlement remains
 * exclusively owned by the ordinary process-exit/stall recovery path.
 */
export async function requestTerminalEvidenceTeardown({
  row,
  entry,
  sessionId,
  terminalGradeEvidence,
  evidenceAtMs,
  nowMs = Date.now(),
  backstopMs,
  requested,
  db,
  terminateIdentity,
  signalVerifiedRunner,
  graceMs,
  log = () => {},
}) {
  const plan = planAdoptedEvidenceTeardown({
    entry,
    terminalGradeEvidence,
    evidenceAtMs,
    nowMs,
    backstopMs,
  });
  if (plan.action === 'ignore') return { ok: false, ...plan };

  const queueRowId = positiveInteger(row?.id);
  const pid = positiveInteger(entry?.pid) || positiveInteger(entry?._child?.pid);
  if (!queueRowId || !pid) {
    log(`[adopted-evidence-teardown] q${row?.id ?? 'n/a'}: decision=refuse reason=durable-runner-identity-required queue_row_id=${queueRowId || 'missing'} pid=${pid || 'missing'}`);
    return { ok: false, action: 'refuse', reason: 'durable-runner-identity-required' };
  }

  const age = plan.evidenceAgeMs === null ? 'unknown' : plan.evidenceAgeMs;
  if (plan.action === 'defer') {
    log(`[adopted-evidence-teardown] q${queueRowId}: decision=defer reason=${plan.reason} pid=${pid} evidence_age_ms=${age} backstop_ms=${plan.backstopMs}`);
    return { ok: false, ...plan };
  }

  const key = `${queueRowId}|${pid}`;
  if (requested?.has(key)) {
    log(`[adopted-evidence-teardown] q${queueRowId}: decision=teardown-already-requested reason=${plan.reason} pid=${pid} evidence_age_ms=${age}`);
    return { ok: true, ...plan, reason: 'teardown-already-requested' };
  }
  requested?.add(key);
  log(`[adopted-evidence-teardown] q${queueRowId}: decision=teardown reason=${plan.reason} pid=${pid} evidence_age_ms=${age} backstop_ms=${plan.backstopMs}`);

  try {
    const result = await terminateIdentity(db, { queueRowId, pid }, {
      reason: `terminal evidence teardown (${plan.reason}): ${sessionId}`,
      policy: 'adopted-evidence-teardown',
      graceMs,
      log,
      killImpl: (ownedPid, signal) => signalVerifiedRunner(
        entry,
        ownedPid,
        signal,
        `adopted-evidence-teardown:${plan.reason}`,
      ),
    });
    if (!result?.ok) {
      requested?.delete(key);
      log(`[adopted-evidence-teardown] q${queueRowId}: decision=teardown-refused reason=${result?.reason || 'unknown'} trigger=${plan.reason}`);
      return { ok: false, ...plan, result };
    }
    log(`[adopted-evidence-teardown] q${queueRowId}: decision=teardown-accepted reason=${plan.reason}; process exit owns settlement`);
    return { ok: true, ...plan, result };
  } catch (error) {
    requested?.delete(key);
    log(`[adopted-evidence-teardown] q${queueRowId}: decision=teardown-threw reason=${error?.message || error} trigger=${plan.reason}`);
    return { ok: false, ...plan, error };
  }
}
