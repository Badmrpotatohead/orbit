// Structured report evidence is written alongside the existing report/verdict
// transactions. Terminal status is still written only by applyCanonicalVerdict.
import { completionVerdictForRow, completionReportDimensions } from './completion-verdict-authority.js';
import { attachVerificationRunOutcomes } from './verification-answers.js';
import { notMergedDisplay } from './not-merged-display.js';

export function completionDimensionProjection(row) {
  const result = completionVerdictForRow(row);
  const dimensions = Object.fromEntries(['implementationCompleteness', 'missingScope', 'deliveryStatus', 'verificationStatus',
    'deliveryLabel', 'verificationLabel', 'outcomeLabel', 'legacyStatusExplanation'].map(key => [key, result[key]]));
  // #8640: display only; no verdict or delivery field is altered.
  const notMerged = notMergedDisplay(row);
  return notMerged ? { ...dimensions, notMerged } : dimensions;
}

export const VERIFICATION_ONLY_RECONCILIATIONS = Object.freeze([
  { project: 'studioanchor-store', number: '254e', commit: '12d28f3590057188ef79ebacdb83810bec5dc38c' },
  { project: 'people', number: '45z', commit: '877d09d7deac8ed7743d4713888f96e0f599e152' },
]);

export function knownVerificationOnlyReconciliation(row, { allowApplied = false } = {}) {
  let prior;
  try { prior = JSON.parse(row.completion_dimension_evidence || '{}'); } catch { prior = {}; }
  // Apply the task-author correction once. Later check results own verification.
  if (!allowApplied && prior.reconciliation?.source === 'prompt-7944') return null;
  const project = String(row.project || '').toLowerCase();
  const match = VERIFICATION_ONLY_RECONCILIATIONS.find(item => (item.project === project || (item.project === 'studioanchor-store' && project === 'store'))
    && item.number === String(row.prompt_number ?? row.promptNumber ?? '').replace(/^#/, '').toLowerCase()
    && item.commit === (row.integrated_commit_hash ?? row.integratedCommitHash));
  if (!match || !(row.push_confirmed_at ?? row.pushConfirmedAt)
    || completionReportDimensions(row).implementationCompleteness === 'incomplete'
    || ['cancelled', 'superseded'].includes(row.verdict)) return null;
  return {
    implementationCompleteness: 'complete', verificationStatus: 'blocked',
    reconciliation: { source: 'prompt-7944', ...match, reason: 'Task-author confirmed complete implementation with environment-blocked acceptance checks; original report retained.' },
  };
}

export function persistCompletionDimensions(db, id, { report = null, rawReport = '', archived = false } = {}) {
  const table = archived ? 'prompts_archive' : 'prompts';
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!row) return null;
  const dimensions = report ? completionReportDimensions(report) : {};
  const next = { ...row,
    implementation_completeness: dimensions.implementationCompleteness ?? row.implementation_completeness,
    verification_status: dimensions.verificationStatus ?? row.verification_status,
    missing_scope: dimensions.missingScope ?? row.missing_scope,
  };
  const correction = report ? null : knownVerificationOnlyReconciliation(next);
  if (correction) {
    next.implementation_completeness = correction.implementationCompleteness;
    next.verification_status = correction.verificationStatus;
  }
  const outcome = completionVerdictForRow(next);
  let prior;
  try { prior = JSON.parse(row.completion_dimension_evidence || '{}'); } catch { prior = {}; }
  db.prepare(`UPDATE ${table} SET implementation_completeness = ?, missing_scope = ?,
    delivery_status = ?, verification_status = ?, completion_original_report = COALESCE(completion_original_report, ?),
    completion_dimension_evidence = ? WHERE id = ?`).run(
    next.implementation_completeness || null, next.missing_scope || null,
    outcome.deliveryStatus, outcome.verificationStatus,
    report ? JSON.stringify({ report: report.originalReport ?? report, rawReport: rawReport || null })
      : correction ? JSON.stringify({ status: row.report_status, summary: row.report_summary, terminalReason: row.terminal_reason, metadata: row.metadata }) : null,
    JSON.stringify({ ...prior, legacyStatusExplanation: outcome.legacyStatusExplanation, ...(correction ? { reconciliation: correction.reconciliation } : {}) }), id,
  );
  if (!archived && report) attachVerificationRunOutcomes(db, id, report, rawReport);
  return outcome;
}

export function reconcileVerificationOnlyCompletions(db, applyVerdict) {
  const results = [];
  for (const row of db.prepare("SELECT * FROM prompts WHERE LOWER(project) IN ('store', 'studioanchor-store', 'people') AND LOWER(prompt_number) IN ('254e', '45z')").all()) {
    const correction = knownVerificationOnlyReconciliation(row);
    // A previous dimensional write may precede the terminal writer on recovery.
    let prior;
    try { prior = JSON.parse(row.completion_dimension_evidence || '{}'); } catch { prior = {}; }
    const evidence = correction || (row.verdict !== 'shipped' && row.implementation_completeness === 'complete'
      && prior.reconciliation?.source === 'prompt-7944' && knownVerificationOnlyReconciliation(row, { allowApplied: true })
      ? { reconciliation: prior.reconciliation } : null);
    if (!evidence) continue;
    persistCompletionDimensions(db, row.id);
    let originalReason;
    try { originalReason = JSON.parse(row.terminal_reason || '{}'); } catch { originalReason = {}; }
    const canonicalVerdict = { terminalState: 'SHIPPED', publishState: 'PUSHED',
      commitEvidence: { hash: row.integrated_commit_hash, attributed: true, reachable: true } };
    const result = applyVerdict(row.id, { verdict: 'shipped', source: 'git_commit', correctionReason: 'remote_reverification',
      terminalReason: { state: 'SHIPPED', headline: 'Shipped · Verification blocked', evidence: {
        ...(originalReason.evidence || {}), ...evidence, originalTerminalReason: row.terminal_reason, canonicalVerdict,
      } },
      evidence: { remoteReverification: true, commit: row.integrated_commit_hash, ...evidence, canonicalVerdict },
    });
    results.push({ project: row.project, promptNumber: row.prompt_number, result });
  }
  // Cold history uses the same canonical reader. Preserve its terminal snapshot;
  // only add the task-author evidence needed to resolve the two legacy reports.
  for (const row of db.prepare("SELECT * FROM prompts_archive WHERE LOWER(project) IN ('store', 'studioanchor-store', 'people') AND LOWER(prompt_number) IN ('254e', '45z')").all()) {
    if (!knownVerificationOnlyReconciliation(row)) continue;
    results.push({ project: row.project, promptNumber: row.prompt_number, archived: true,
      result: persistCompletionDimensions(db, row.id, { archived: true }) });
  }
  return results;
}
