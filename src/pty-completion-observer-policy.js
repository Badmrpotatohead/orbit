import { isCompletionReportTemplateResidue } from './completion-report-integrity.js';

const COMPLETION_REPORT_FIELD_PLACEHOLDER_RE = /^\s*(?:STATUS|SUMMARY|FILES|COMMIT|NOTES|VERIFICATION|TOKENS)\s*:\s*(?:<[^>\r\n]+>|\[[^\]\r\n]*(?:actual|status|summary|files|commit|notes|verification|tokens)[^\]\r\n]*\])\s*$/im;

export function hasUnsubstitutedCompletionReportPlaceholder(rawReport, parsedReport = null) {
  const raw = String(rawReport || '');
  if (COMPLETION_REPORT_FIELD_PLACEHOLDER_RE.test(raw)) return true;
  return isCompletionReportTemplateResidue(raw, parsedReport || {});
}

// Freeze the scan-stream byte offset of the first-turn boundary. Worker
// delivery is asynchronous, so a live first-turn flag is not enough: an
// event queued from the prompt echo can arrive after the launcher flips
// that flag. The frozen offset is the arbiter.
export function freezeCodexFirstTurnScanOffset({
  alreadyFrozen = null,
  detected = false,
  scanStreamBytes = 0,
} = {}) {
  if (alreadyFrozen != null && Number.isFinite(Number(alreadyFrozen))) {
    return Number(alreadyFrozen);
  }
  if (detected === true) return Math.max(0, Number(scanStreamBytes) || 0);
  return null;
}

// A Codex PTY renders its submitted prompt before it paints its first actual
// turn. Completion-report-shaped bytes in that pre-turn window are instructions,
// never agent output, so they must neither latch nor start a refusal timer.
// Interactive-prompt, quota, and needs-input markers are not gated here.
export function planPtyCompletionReportObservation({
  agentLabel,
  codexFirstTurnDetected = false,
  rawReport,
  parsedReport = null,
  reportStreamEndOffset = null,
  firstTurnScanOffset = null,
} = {}) {
  if (String(agentLabel || '').toLowerCase() === 'codex') {
    const boundary = firstTurnScanOffset != null && Number.isFinite(Number(firstTurnScanOffset))
      ? Number(firstTurnScanOffset)
      : null;
    const reportEnd = reportStreamEndOffset != null && Number.isFinite(Number(reportStreamEndOffset))
      ? Number(reportStreamEndOffset)
      : null;
    if (boundary != null) {
      if (reportEnd == null || reportEnd <= boundary) {
        return { accept: false, refuse: false, armSettleTimer: false, reason: 'codex-pre-first-turn' };
      }
    } else if (codexFirstTurnDetected !== true) {
      return { accept: false, refuse: false, armSettleTimer: false, reason: 'codex-pre-first-turn' };
    }
  }
  if (hasUnsubstitutedCompletionReportPlaceholder(rawReport, parsedReport)) {
    return { accept: false, refuse: false, armSettleTimer: false, reason: 'template-placeholder' };
  }
  return { accept: true, refuse: true, armSettleTimer: true, reason: 'eligible' };
}

// A quiet PTY can still own a live process. Never tear down its I/O in that
// state: request the existing verified termination path so exit finalization
// remains attached to the runner instead of orphaning it.
export function planRefusedReportQuietSettlement({ processAlive = false } = {}) {
  return processAlive === true
    ? { action: 'terminate-live-runner', closePty: false }
    : { action: 'settle-after-exit', closePty: false };
}
