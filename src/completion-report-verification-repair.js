// Repairs verification evidence written before durable-log ingestion delegated
// to the canonical completion-report parser.  This module is deliberately
// narrow: it never classifies a run or changes its history, only replaces a
// known-unreported checklist with evidence recovered from that row's own log.

import { parseCompletionReport } from './completion-log.js';
import { normalizeCompletionReport } from './completion-report-ingestion.js';
import {
  evaluatePromptVerification,
  verificationReviewRequiredForState,
} from './completion-report-integrity.js';

function reasonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isVerificationEvidenceRepairCandidate(row = {}) {
  const reason = reasonObject(row.terminal_reason ?? row.terminalReason);
  const evidence = reason?.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  return !!(
    String(row.log_path ?? row.logPath ?? '').trim()
    && (row.report_seen_at ?? row.reportSeenAt ?? row.report_status ?? row.reportStatus)
    && String(evidence.verificationState || '').toLowerCase() === 'verification_unreported'
  );
}

export function buildVerificationRepairEvidence(evidence = {}, evaluation = {}) {
  return {
    ...evidence,
    verificationChecklist: Array.isArray(evaluation.items) ? evaluation.items : [],
    verificationComplete: evaluation.complete === true,
    verificationState: evaluation.state || null,
    verificationReviewRequired: verificationReviewRequiredForState(evaluation.state),
  };
}

export function repairVerificationEvidenceFromDurableLog(row = {}, logText = '') {
  if (!isVerificationEvidenceRepairCandidate(row) || !String(logText || '').trim()) return null;
  const parsed = parseCompletionReport(logText);
  const report = normalizeCompletionReport(parsed);
  if (!report?.verification) return null;

  const evaluation = evaluatePromptVerification({
    promptText: row.content ?? row.prompt ?? row.promptContent ?? '',
    report,
    rawReport: report.verification,
  });
  if (!evaluation.required || evaluation.state === 'verification_unreported') return null;

  const current = reasonObject(row.terminal_reason ?? row.terminalReason);
  if (!current) return null;
  const evidence = current.evidence && typeof current.evidence === 'object' ? current.evidence : {};
  const nextEvidence = buildVerificationRepairEvidence(evidence, evaluation);
  delete nextEvidence.verificationParseDiagnostic;
  delete nextEvidence.verificationAdvisory;
  delete nextEvidence.verificationAdvisoryReason;

  const next = { ...current, evidence: nextEvidence };
  return JSON.stringify(next) === JSON.stringify(current) ? null : next;
}
