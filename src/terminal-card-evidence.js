import { parseCompletionReport } from './completion-log.js';
import { normalizeCompletionReport } from './completion-report-ingestion.js';
import { sanitizeTerminalHeadlineLine } from './terminal-headline.js';

export const TERMINAL_LOG_TAIL_BYTES = 8 * 1024;

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[DENOM78]/g;
const BOX_DRAWING_RE = /^[\u2500-\u257f]/u;
const TUI_CHROME_RE = /^(?:›|❯|»|Tip:|You have\s+\d+\s+usage limit|[•·]\s*(?:Tip:|You have\s+\d+\s+usage limit)|(?:OpenAI\s+)?Codex\b|(?:Model|Engine):\s|[a-z0-9][\w.-]*\s+(?:high|medium|low|default)\s*[·|])/i;

function tailUtf8(value, maxBytes = TERMINAL_LOG_TAIL_BYTES) {
  const buffer = Buffer.from(String(value ?? ''), 'utf8');
  if (buffer.byteLength <= maxBytes) return buffer.toString('utf8');
  return buffer.subarray(buffer.byteLength - maxBytes).toString('utf8').replace(/^\uFFFD+/, '');
}

export function isTerminalTuiChromeLine(line) {
  const clean = String(line ?? '').replace(ANSI_RE, '').trim();
  const candidate = clean
    .replace(/^(?:Failed[:—-]\s*)/i, '')
    .replace(/^\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s*/, '')
    .trim();
  return !candidate || BOX_DRAWING_RE.test(candidate) || TUI_CHROME_RE.test(candidate);
}

export function cleanTerminalLogTail(value, { maxBytes = TERMINAL_LOG_TAIL_BYTES } = {}) {
  const stripped = String(value ?? '')
    .replace(ANSI_RE, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const meaningful = stripped
    .split('\n')
    .filter(line => !isTerminalTuiChromeLine(line))
    .join('\n')
    .trim();
  return tailUtf8(meaningful, maxBytes).trim();
}

function normalizeResultReport(resultFile) {
  const completionReport = resultFile?.completionReport ?? resultFile?.completion_report ?? null;
  if (typeof completionReport === 'string') {
    const parsed = parseCompletionReport(completionReport, { notesLimit: 8_000 });
    const normalized = normalizeCompletionReport(parsed);
    if (normalized) {
      return {
        ...normalized,
        summary: String(parsed.report?.SUMMARY || normalized.summary || '').trim() || null,
        notes: String(parsed.report?.NOTES || normalized.notes || '').trim() || null,
      };
    }
  } else {
    const normalized = normalizeCompletionReport(completionReport);
    if (normalized) return normalized;
  }

  const agentSummary = resultFile?.agentSummary ?? resultFile?.agent_summary ?? null;
  if (typeof agentSummary === 'string') {
    const parsed = parseCompletionReport(agentSummary, { notesLimit: 8_000 });
    const normalized = normalizeCompletionReport(parsed);
    if (normalized) return normalized;
    const summary = agentSummary.trim();
    if (summary) return { status: null, summary, notes: null, filesChanged: [], commit: null };
  }
  return normalizeCompletionReport(agentSummary);
}

function presentationStatus(reportStatus, terminalReason) {
  const status = String(reportStatus || '').trim();
  if (status) return status[0].toUpperCase() + status.slice(1).toLowerCase();
  const state = String(terminalReason?.state || '').trim().toUpperCase();
  if (state === 'SHIPPED' || state === 'COMPLETED') return 'Shipped';
  if (state === 'FAILED' || state.includes('FAIL')) return 'Failed';
  return 'Partial';
}

function firstReportLine(value) {
  return String(value || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
}

function truncateHeadline(value, max = 140) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function structuredReason(terminalReason) {
  const evidence = terminalReason?.evidence || {};
  const state = String(terminalReason?.state || '').trim().toUpperCase();
  const parts = [];
  if (evidence.signal) parts.push(`signal ${evidence.signal}`);
  if (evidence.exitCode != null) parts.push(`exit code ${evidence.exitCode}`);
  if (evidence.needsSafeCommit || evidence.blockedAttempts || evidence.unrelatedStagedPaths?.length) parts.push('commit guard evidence');
  if (evidence.attributionCode) parts.push(`commit check ${evidence.attributionCode}`);
  if (evidence.commit && state !== 'SHIPPED') parts.push('commit verification evidence');
  if (!parts.length && !['FAILED', 'PARTIAL', 'WORK_NOT_COMMITTED'].includes(state) && terminalReason?.headline) {
    parts.push(`structured ${state.toLowerCase()} state`);
  }
  return parts;
}

function reportPresentation(report, source, fallbackStatus, terminalReason) {
  const status = presentationStatus(report?.status || fallbackStatus, terminalReason);
  const summary = String(report?.summary || '').trim() || null;
  const notes = String(report?.notes || '').trim() || null;
  const lead = firstReportLine(summary || notes);
  return {
    headline: truncateHeadline(lead ? `${status} — ${lead}` : `${status} — agent completion report`),
    agentReport: {
      status,
      summary,
      notes,
      source,
    },
    summarySource: 'agent',
    verdictEvidenceSource: source === 'result-file' ? 'result-file-completion-report' : 'database-report-summary',
    verdictReason: source === 'result-file'
      ? `Agent completion report from result.json determined ${status}.`
      : `Persisted agent report determined ${status}.`,
    logExcerpt: null,
  };
}

export function resolveTerminalCardEvidence({
  resultFile = null,
  reportStatus = null,
  reportSummary = null,
  terminalReason = null,
  logText = null,
} = {}) {
  const resultReport = normalizeResultReport(resultFile);
  if (resultReport && (resultReport.summary || resultReport.notes || resultReport.status)) {
    return reportPresentation(resultReport, 'result-file', reportStatus, terminalReason);
  }

  const persistedSummary = String(reportSummary || '').trim();
  if (persistedSummary) {
    return reportPresentation({ status: reportStatus, summary: persistedSummary, notes: null }, 'database', reportStatus, terminalReason);
  }

  const state = String(terminalReason?.state || '').trim().toUpperCase();
  if (state === 'EVIDENCE_INCOMPLETE') {
    const evidence = terminalReason?.evidence || {};
    const terminal = evidence.verificationTerminal === true;
    return {
      headline: terminal
        ? 'Verification could not complete — needs manual review'
        : 'Orbit is collecting evidence — a verification check is scheduled',
      agentReport: null,
      summarySource: 'none',
      verdictEvidenceSource: 'structured-terminal-reason',
      verdictReason: terminal
        ? `Missing evidence: ${evidence.verificationMissingEvidence || 'a run-bound completion-log entry or verified task commit'}.`
        : 'Orbit is collecting final evidence and will resolve this row automatically when it arrives.',
      logExcerpt: null,
    };
  }

  const structured = structuredReason(terminalReason);
  if (structured.length) {
    const status = presentationStatus(reportStatus, terminalReason);
    const existingHeadline = String(terminalReason?.headline || '').trim();
    const safeHeadline = existingHeadline && !isTerminalTuiChromeLine(existingHeadline)
      ? existingHeadline
      : `${status} — ${structured.join(', ')}`;
    return {
      headline: truncateHeadline(safeHeadline),
      agentReport: null,
      summarySource: 'none',
      verdictEvidenceSource: 'structured-terminal-reason',
      verdictReason: `Structured terminal evidence determined ${status}: ${structured.join(', ')}.`,
      logExcerpt: cleanTerminalLogTail(terminalReason?.evidence?.logTail || ''),
    };
  }

  const logExcerpt = cleanTerminalLogTail(logText ?? terminalReason?.evidence?.logTail ?? '');
  const lines = logExcerpt.split('\n').map(line => line.trim()).filter(Boolean);
  const lastLine = [...lines].reverse().find(line => !isTerminalTuiChromeLine(line)) || '';
  const status = presentationStatus(reportStatus, terminalReason);
  const safeLine = sanitizeTerminalHeadlineLine(lastLine);
  return {
    headline: truncateHeadline(safeLine ? `${status} — ${safeLine}` : `${status} — no structured completion report was captured`),
    agentReport: null,
    summarySource: 'none',
    verdictEvidenceSource: logExcerpt ? 'clean-log-tail' : 'none',
    verdictReason: logExcerpt
      ? `The final clean-log excerpt determined ${status}; no structured report was available.`
      : `No completion report or structured terminal evidence was available; the stored lifecycle state determined ${status}.`,
    logExcerpt: logExcerpt || null,
  };
}

export function sanitizeTerminalReasonForCard(terminalReason, headline = null, logExcerpt = null) {
  if (!terminalReason || typeof terminalReason !== 'object') return terminalReason;
  const evidence = { ...(terminalReason.evidence || {}) };
  if ('logTail' in evidence) evidence.logTail = (logExcerpt ?? cleanTerminalLogTail(evidence.logTail || '')) || null;
  if (evidence.claimedTerminalHeadline && isTerminalTuiChromeLine(evidence.claimedTerminalHeadline)) {
    delete evidence.claimedTerminalHeadline;
  }
  const nested = terminalReason.sessionDiagnostics || evidence.sessionDiagnostics || null;
  const cleanNested = nested ? sanitizeTerminalReasonForCard(nested) : null;
  if (cleanNested) evidence.sessionDiagnostics = cleanNested;
  if (evidence.previousReason && typeof evidence.previousReason === 'object') {
    evidence.previousReason = sanitizeTerminalReasonForCard(evidence.previousReason);
  }
  const previousReason = terminalReason.previousReason && typeof terminalReason.previousReason === 'object'
    ? sanitizeTerminalReasonForCard(terminalReason.previousReason)
    : null;
  return {
    ...terminalReason,
    headline: headline || (isTerminalTuiChromeLine(terminalReason.headline) ? null : terminalReason.headline),
    evidence,
    ...(cleanNested ? { sessionDiagnostics: cleanNested } : {}),
    ...(previousReason ? { previousReason } : {}),
  };
}
