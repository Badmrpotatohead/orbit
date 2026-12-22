const TERMINAL_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
  'evidence_incomplete',
  'evidence_conflict',
  'needs_input',
  'cancelled',
  'superseded',
  'stuck',
  'timeout',
]);

export function isTerminalSweepRow(row) {
  return TERMINAL_STATUSES.has(String(row?.status || '').toLowerCase());
}

export async function confirmRecoveredReportTerminalWrite({
  queueRowId,
  appendCompletionEntry,
  finalizeCompletionEvidence,
  getRow,
}) {
  const appended = await appendCompletionEntry();
  let row = getRow(queueRowId);
  if (isTerminalSweepRow(row)) {
    return { finalized: true, appended, rowStatus: row.status };
  }

  const evidenceResult = await finalizeCompletionEvidence();
  row = getRow(queueRowId);
  if (isTerminalSweepRow(row)) {
    return { finalized: true, appended, rowStatus: row.status, evidenceResult };
  }

  return {
    finalized: false,
    appended,
    rowStatus: row?.status || 'missing',
    reason: evidenceResult?.reason
      || (appended === false ? 'completion-entry-append-failed' : 'terminal-write-not-landed'),
    evidenceResult,
  };
}

export async function runAnnouncedSweepFinalization({
  row,
  reportLocation,
  reportStatus,
  log,
  finalize,
  getRow,
}) {
  log(`[sweep] q${row.id}: found completion report in ${reportLocation} — finalizing as ${reportStatus}`);

  let outcome;
  try {
    outcome = await finalize();
  } catch (error) {
    const reason = `exception:${String(error?.message || error).replace(/\s+/g, ' ').trim() || 'unknown'}`;
    log(`[finalize-blocked] q${row.id} source=${reportLocation.replace(/\s+/g, '-')} reason=${reason} rowStatus=${getRow(row.id)?.status || 'missing'}`);
    return { finalized: false, reason };
  }

  const finalRow = getRow(row.id);
  if (isTerminalSweepRow(finalRow)) {
    return { finalized: true, rowStatus: finalRow.status, outcome };
  }

  const reason = outcome?.reason
    || (outcome === false ? 'terminal-write-rejected' : 'terminal-write-not-landed');
  log(`[finalize-blocked] q${row.id} source=${reportLocation.replace(/\s+/g, '-')} reason=${reason} rowStatus=${finalRow?.status || outcome?.rowStatus || 'missing'}`);
  return { finalized: false, reason, rowStatus: finalRow?.status || outcome?.rowStatus || 'missing', outcome };
}
