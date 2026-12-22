import { completionReportSummaryOrNotes, parseCompletionReport } from './completion-log.js';
import { isTerminalReportStatus } from './pty-two-signal.js';

const PTY_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const COMPLETION_REPORT_BLOCK_RE = /<completion_report>[\s\S]*?<\/completion_report>/i;

function cleanPtyReportText(text, ansiRegex = null) {
  const raw = String(text || '');
  const withoutAnsi = ansiRegex ? raw.replace(ansiRegex, '') : raw;
  return withoutAnsi.replace(PTY_CONTROL_RE, '');
}

export function validateParkedPtyCompletionReport(text, { ansiRegex = null } = {}) {
  const clean = cleanPtyReportText(text, ansiRegex);
  if (!clean.includes('</completion_report>')) {
    return { ok: false, reason: 'missing completion_report close tag' };
  }
  const parsed = parseCompletionReport(clean);
  if (!parsed?.found) return { ok: false, reason: 'completion_report not found' };
  if (parsed.templateLeak) return { ok: false, reason: 'completion_report template leak' };
  if (!isTerminalReportStatus(parsed.report?.STATUS)) {
    return { ok: false, reason: 'completion_report status not terminal' };
  }
  const block = clean.match(COMPLETION_REPORT_BLOCK_RE)?.[0] || clean;
  return {
    ok: true,
    text: block,
    parsed,
    summary: completionReportSummaryOrNotes(parsed),
  };
}

function readParkedScrollback(entry) {
  const scrollFn = (typeof entry?._child?._ptyScrollback === 'function') ? entry._child._ptyScrollback
    : (typeof entry?._ptyScrollback === 'function') ? entry._ptyScrollback
      : null;
  return scrollFn ? scrollFn({ includeCapturedReport: true }) : '';
}

export async function recoverParkedPtyCleanReportEvidence({
  entry,
  runner,
  currentSummary = null,
  recoverCodexCleanCompletionReport = null,
  codexRecoveryArgs = null,
  ansiRegex = null,
  waitMs = 0,
  pollMs = 250,
  delay = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  log = null,
} = {}) {
  const normalizedRunner = String(runner || '').trim().toLowerCase();
  // A scrollback summary does NOT preempt Codex's clean channel: PTY
  // line-wrapping can mangle the FILES paths inside a "successfully" parsed
  // scrollback report, so the verdict's artifact check cannot resolve them and
  // a shipped commitless audit still derives session-failed (#4798/q8525 —
  // recurrence of #4780 with the summary present instead of missing). The
  // verdict needs clean report TEXT; for codex always try the clean channel.
  if (currentSummary && normalizedRunner !== 'codex') {
    return {
      recovered: false,
      source: 'existing-summary',
      summary: currentSummary,
      completionReport: null,
      parsed: null,
    };
  }
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  let codexTried = false;
  let lastReason = 'no report evidence checked';

  do {
    if (normalizedRunner === 'codex' && !codexTried && typeof recoverCodexCleanCompletionReport === 'function') {
      codexTried = true;
      try {
        const clean = await recoverCodexCleanCompletionReport(codexRecoveryArgs || {});
        const validated = clean?.ok ? validateParkedPtyCompletionReport(clean.text, { ansiRegex }) : null;
        if (validated?.ok) {
          return {
            recovered: true,
            source: clean.source || 'codex-clean-channel',
            summary: validated.summary,
            completionReport: validated.text,
            parsed: validated.parsed,
          };
        }
        lastReason = validated?.reason || clean?.reason || lastReason;
      } catch (err) {
        lastReason = err?.message || String(err || lastReason);
      }
    }

    try {
      const scrollback = readParkedScrollback(entry);
      const validated = validateParkedPtyCompletionReport(scrollback, { ansiRegex });
      if (validated.ok) {
        return {
          recovered: true,
          source: 'pty-scrollback',
          summary: validated.summary,
          completionReport: validated.text,
          parsed: validated.parsed,
        };
      }
      lastReason = validated.reason || lastReason;
    } catch (err) {
      lastReason = err?.message || String(err || lastReason);
    }

    if (Date.now() < deadline) await delay(pollMs);
  } while (Date.now() < deadline);

  try { log?.(`parked PTY clean-report recovery unavailable (${lastReason})`); } catch {}
  return {
    recovered: false,
    source: null,
    summary: null,
    completionReport: null,
    parsed: null,
    reason: lastReason,
  };
}
