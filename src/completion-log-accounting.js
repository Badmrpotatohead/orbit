import { recordCompletionParse } from './completion-parse-telemetry.js';
import {
  COMPLETION_LOG_MISSING_ENTRY_CLASS,
  INTEGRITY_FLAG_RECORD_ONLY_POSTURE,
} from './integrity-flag-schema.js';

export { COMPLETION_LOG_MISSING_ENTRY_CLASS };
// June 2026 is the first consistently disciplined completion-log era. Keeping
// this as a project-configurable date preserves live June+ regressions (notably
// August) without continuously re-scanning permanently actionless April/May rows.
export const DEFAULT_COMPLETION_LOG_ACCOUNTING_CUTOFF = '2026-06-01';

export function normalizeCompletionLogAccountingCutoff(value) {
  const candidate = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return DEFAULT_COMPLETION_LOG_ACCOUNTING_CUTOFF;
  const parsed = Date.parse(`${candidate}T00:00:00.000Z`);
  return Number.isFinite(parsed) ? candidate : DEFAULT_COMPLETION_LOG_ACCOUNTING_CUTOFF;
}

function completionRowIsOnOrAfterCutoff(row, cutoff) {
  const createdAt = row?.created_at ?? row?.createdAt;
  const createdAtMs = Date.parse(String(createdAt || ''));
  // Missing/malformed creation evidence must remain visible instead of being
  // silently hidden by the historical boundary.
  if (!Number.isFinite(createdAtMs)) return true;
  return createdAtMs >= Date.parse(`${normalizeCompletionLogAccountingCutoff(cutoff)}T00:00:00.000Z`);
}

export function normalizeCompletionPromptNumber(value) {
  return String(value ?? '').trim().replace(/^#/, '').toLowerCase();
}

export function completionLogPromptNumbers(content, telemetry = {}) {
  recordCompletionParse({ caller: 'prompt-number-accounting', parser: 'prompt-numbers',
    filesParsed: 1, bytesParsed: Buffer.byteLength(String(content || '')), ...telemetry });
  const numbers = new Set();
  const text = String(content || '');
  for (const match of text.matchAll(/^\s*\|\s*#([^|\s]+)\s*\|/gm)) {
    const number = normalizeCompletionPromptNumber(match[1]);
    if (number) numbers.add(number);
  }
  for (const match of text.matchAll(/^#{1,4}\s*(?:PROMPT\s*)?#([^\s—|]+)/gim)) {
    const number = normalizeCompletionPromptNumber(match[1]);
    if (number) numbers.add(number);
  }
  return numbers;
}

export function completedRowsMissingFromCompletionLog(rows, content, {
  cutoff = DEFAULT_COMPLETION_LOG_ACCOUNTING_CUTOFF,
} = {}) {
  const present = completionLogPromptNumbers(content);
  return (Array.isArray(rows) ? rows : [])
    .filter(row => ['completed', 'partial'].includes(String(row?.status || '').trim().toLowerCase()))
    .filter(row => completionRowIsOnOrAfterCutoff(row, cutoff))
    .filter(row => {
      const number = normalizeCompletionPromptNumber(row?.prompt_number ?? row?.promptNumber);
      return number && !present.has(number);
    });
}

// #7189 — no longer called from either writer below (see the comments on
// recordTerminalCompletionLogDisposition / reconcileCompletionLogAccounting):
// nothing has written COMPLETION_LOG.md for any project since the markdown
// writer's last confirmed write predates #5861 (2026-07-25), so this flag had
// become a permanent false positive on every completed row rather than a
// signal of anything actionable. It fired on #7144, #7145, #7150, #7151,
// #7160 and Cadenze API #46 for exactly that reason. The constructor itself
// is kept (the class stays a recognized, LLM-triage-exempt flag shape for any
// row still carrying one from before the retirement, and for a project that
// regains a real completion-log writer to wire a gated re-enable against)
// rather than deleted outright.
export function completionLogMissingFlag({ reason, project, promptNumber, queueRowId, trigger }) {
  const number = normalizeCompletionPromptNumber(promptNumber);
  const detail = `Prompt #${number || '?'} reached a terminal state without an entry in the configured completion log. ${reason}`;
  return {
    class: COMPLETION_LOG_MISSING_ENTRY_CLASS,
    severity: 'high',
    posture: INTEGRITY_FLAG_RECORD_ONLY_POSTURE,
    detail,
    evidence: {
      project: project || null,
      promptNumber: number || null,
      queueRowId: queueRowId == null ? null : Number(queueRowId),
      reason,
      trigger: trigger || null,
    },
  };
}

export function recordTerminalCompletionLogDisposition({
  written,
  project,
  promptNumber,
  queueRowId,
  reason = 'configured shared completion log did not contain the prompt after finalization',
  record = () => {},
  log = () => {},
} = {}) {
  const number = normalizeCompletionPromptNumber(promptNumber);
  record([], [COMPLETION_LOG_MISSING_ENTRY_CLASS]);
  if (written === true) {
    log(`[completion-log-accounting] ${project || 'unknown'} q${queueRowId ?? '?'} #${number || '?'}: entry written; terminal verdict unchanged`);
    return { written: true, concernRecorded: false, reason: null };
  }
  log(`[completion-log-accounting] ${project || 'unknown'} q${queueRowId ?? '?'} #${number || '?'}: DID NOT WRITE — ${reason}; retired flag not raised (no project has an active completion-log writer); terminal verdict unchanged`);
  return { written: false, concernRecorded: false, reason };
}

export function reconcileCompletionLogAccounting({
  project,
  rows,
  content,
  cutoff = DEFAULT_COMPLETION_LOG_ACCOUNTING_CUTOFF,
  trigger = 'manual',
  reason = 'Configured completion log does not contain this prompt number.',
  record = () => {},
  log = () => {},
} = {}) {
  const terminalRows = (Array.isArray(rows) ? rows : [])
    .filter(row => ['completed', 'partial'].includes(String(row?.status || '').trim().toLowerCase()))
    .filter(row => normalizeCompletionPromptNumber(row?.prompt_number ?? row?.promptNumber));
  const eligibleRows = terminalRows.filter(row => completionRowIsOnOrAfterCutoff(row, cutoff));
  const missing = completedRowsMissingFromCompletionLog(eligibleRows, content, { cutoff });
  const missingIds = new Set(missing.map(row => Number(row.id ?? row.queueRowId)).filter(Number.isFinite));

  // #7189 — the flag itself is retired (see completionLogMissingFlag above):
  // no project has an active completion-log writer, so "missing" is the
  // permanent state for every row, not a signal. `missingIds` still drives the
  // log line below for operator visibility, but every row is reconciled with
  // an empty flags list so reconcileRowIntegrityFlags() resolves (rather than
  // re-raises) any flag of this class still open from before the retirement.
  for (const row of terminalRows) {
    record(row, [], [COMPLETION_LOG_MISSING_ENTRY_CLASS]);
  }

  const numbers = missing
    .map(row => `#${normalizeCompletionPromptNumber(row.prompt_number ?? row.promptNumber)}`)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  log(`[completion-log-drift] ${project || 'unknown'}: ${missing.length} completed rows have no log entry${numbers.length ? ` — ${numbers.join(', ')}` : ''} (trigger=${trigger})`);
  return { checked: eligibleRows.length, missing: missing.length, numbers, rows: missing };
}
