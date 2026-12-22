function object(value) {
  try { return typeof value === 'string' ? JSON.parse(value) : value || {}; } catch { return {}; }
}

// Agent evidence, not prompt text alone, decides this. A transient failure with
// no commit must remain retryable; an explicit no-work stop needs an owner.
export function deliberatePreconditionStopFromReport(report, content = '') {
  if (!report) return null;
  const commit = report.commit ?? report.COMMIT;
  const files = report.filesChanged ?? report.files ?? report.FILES;
  if (commit && !/^(?:none|null|n\/a)$/i.test(String(commit).trim())) return null;
  if (Array.isArray(files) && files.length) return null;
  if (typeof files === 'string' && files.trim() && !/^(?:none|null|n\/a)$/i.test(files.trim())) return null;
  const evidence = [report.summary ?? report.SUMMARY, report.notes ?? report.NOTES].filter(Boolean).join('\n');
  const noChanges = /\b(?:no (?:code |file )?changes(?: made)?|made no changes|without (?:making )?(?:any )?changes|no files (?:were )?(?:modified|changed))\b/i.test(evidence)
    || String(report.implementation ?? report.IMPLEMENTATION ?? '').toLowerCase() === 'none';
  const stopped = /\b(?:stopped|halted|aborted|declined to (?:proceed|implement)|did not proceed)\b/i.test(evidence);
  const precondition = /\b(?:precondition|prerequisite)\b.{0,160}\b(?:failed|not met|unmet|missing|absent|cannot|could not|not satisfied)\b/i.test(evidence)
    || /\b(?:failed|unmet|missing)\s+(?:precondition|prerequisite)\b/i.test(evidence);
  const instruction = /\bstop\s+(?:and|&)\s+report\b/i.test(evidence)
    && /\bstop\s+(?:and|&)\s+report\b/i.test(content);
  if (!noChanges || !stopped || !(precondition || instruction)) return null;
  return { code: 'DELIBERATE_PRECONDITION_STOP', reason: evidence, retryable: false, requiresHumanDecision: true };
}

export function deliberatePreconditionStopFromRow(row) {
  if (row?.reported_commit_hash || row?.commit_verified_hash) return null;
  const recorded = object(row?.metadata).deliberatePreconditionStop;
  if (recorded?.code === 'DELIBERATE_PRECONDITION_STOP') return recorded;
  if (!row?.report_seen_at) return null;
  return deliberatePreconditionStopFromReport({ summary: row.report_summary }, row.content);
}
