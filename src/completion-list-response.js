function completionListCheck(check) {
  if (!check || typeof check !== 'object') return null;
  return {
    source: check.source ?? null,
    status: check.status ?? null,
    outcome: check.outcome ?? null,
    findingCount: Number(check.findingCount || 0),
    severity: check.severity ?? null,
    didNotRun: check.didNotRun === true,
    disabledInSettings: check.disabledInSettings === true,
    ...(check.aiAccessOff === true ? { aiAccessOff: true } : {}),
  };
}

// Keep only data rendered by a collapsed completion row or its focus rail.
// The existing ?number= response remains the authoritative expanded detail.
export function completionListEntry(entry) {
  const treeDebt = entry?.treeDebt && typeof entry.treeDebt === 'object'
    ? {
        detected: Number(entry.treeDebt.detected || 0),
        ...(Number(entry.treeDebt.orbitWrittenDetected || 0) > 0
          ? { orbitWrittenDetected: Number(entry.treeDebt.orbitWrittenDetected) }
          : {}),
        truncated: entry.treeDebt.truncated === true,
        treeDebtStatus: entry.treeDebt.treeDebtStatus ?? null,
        artifact: entry.treeDebt.artifact ?? null,
      }
    : null;
  const terminalReason = entry?.terminalReason && typeof entry.terminalReason === 'object'
    ? (() => {
        const reason = entry.terminalReason;
        const evidence = reason.evidence || {};
        const listReason = {
          state: reason.state ?? null,
          headline: reason.headline ?? null,
          provisional: reason.provisional === true,
          evidence: {
            canonicalVerdict: evidence.canonicalVerdict ?? null,
            commit: evidence.commit ?? null,
          },
        };
        if (reason.noCommit === true) listReason.noCommit = true;
        if (reason.claimIntegrity != null) listReason.claimIntegrity = reason.claimIntegrity;
        if (Array.isArray(reason.claimedNotModified) && reason.claimedNotModified.length) {
          listReason.claimedNotModified = reason.claimedNotModified;
        }
        if (reason.resolvedForCommit != null) listReason.resolvedForCommit = reason.resolvedForCommit;
        if (evidence.shortHash != null) listReason.evidence.shortHash = evidence.shortHash;
        const upstream = evidence.upstream ?? evidence.upstreamRef;
        if (upstream != null) listReason.evidence.upstream = upstream;
        if (Number(evidence.fileCount || 0) > 0) listReason.evidence.fileCount = Number(evidence.fileCount);
        return listReason;
      })()
    : null;
  // The focus rail is rendered alongside a collapsed row. Keep its small scalar
  // check summaries for every severity; omitting non-high checks made that rail
  // incorrectly show its "not run" placeholders. Detail text remains omitted.
  const checks = entry?.checks && typeof entry.checks === 'object'
    ? {
        highFindings: Number(entry.checks.highFindings || 0),
        worstSeverity: entry.checks.worstSeverity ?? null,
        semantic_diff: completionListCheck(entry.checks.semantic_diff),
        presence_check: completionListCheck(entry.checks.presence_check),
        ...(entry.checks.aiChecksOff ? { aiChecksOff: String(entry.checks.aiChecksOff) } : {}),
      }
    : null;
  return { ...entry, treeDebt, terminalReason, checks };
}
