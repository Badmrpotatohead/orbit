import { MAX_RUN_REPORT_BYTES } from './run-report-file.js';
import { compareCompletionCaptures } from './completion-capture-quality.js';
import { parseCompletionReport } from './completion-log.js';
import { normalizeCompletionReport, describePrintedReportRejection } from './completion-report-ingestion.js';
import { isTerminalReportStatus } from './pty-two-signal.js';

const DEFAULT_ANSI_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])/g;

const PTY_COMPLETION_REPORT_RE = /<completion_report>[\s\S]*?<\/completion_report>/i;
const PTY_C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PTY_COMPLETION_REPORT_OPEN_TAG = '<completion_report>';
const PTY_COMPLETION_REPORT_CLOSE_TAG = '</completion_report>';
const DEFAULT_STREAM_LATCH_MAX_BYTES = MAX_RUN_REPORT_BYTES;

// #7576 — how many DISTINCT refused report texts one session names. A repainting
// agent re-emits the same block on every repaint: measured 2026-09-16 by replaying
// the q12209 printed report through the real latch, 3000 pushes of one refused
// block counted 3000 rejections and produced exactly 1 recorded reason (0.12 ms
// per push, block 1445b). Distinct texts are a genuinely different fault, so the
// bound is headroom rather than a measured ceiling — it exists only to keep the
// map finite.
const MAX_RECORDED_REJECTIONS = 32;

/**
 * Extract a complete report block and decide whether it closes the run. When a
 * block is FOUND and not terminal, `rejection` names why (null when the block is
 * not a printed report at all — see describePrintedReportRejection).
 *
 * `describeRejection` is opt-in because the window fallback in
 * pty-stream-scan-core.js re-scans overlapping bytes on every push; only the
 * stream latch, which sees each byte once, needs the reason in the text.
 * Measured 2026-09-16: naming the reason on a refused 1445-byte block costs
 * 111 us/scan against 86 us/scan without it (3000 scans), and the refusing path
 * is the only one that pays — a healthy report short-circuits before this.
 */
export function scanPtyCompletionReportTail(tail, { ansiRegex = DEFAULT_ANSI_RE, describeRejection = false } = {}) {
  const raw = String(tail || '');
  if (!raw.includes('completion_report')) {
    return { shouldClose: false, parsedReport: null, status: '', clean: '', rejection: null };
  }

  const withoutAnsi = ansiRegex ? raw.replace(ansiRegex, '') : raw;
  const clean = withoutAnsi.replace(PTY_C0_RE, '');

  if (!PTY_COMPLETION_REPORT_RE.test(clean)) {
    return { shouldClose: false, parsedReport: null, status: '', clean, rejection: null };
  }

  const parsed = parseCompletionReport(clean);
  const parsedReport = normalizeCompletionReport(parsed);
  // The normalized report carries only the three words a card may display (#7189:
  // shipped|partial|failed), but the question this scanner answers — does this
  // block close the run — belongs to isTerminalReportStatus, whose terminal set
  // still accepts Unchanged (pty-two-signal.js). parked-pty-clean-report.js
  // already asks it about the report's own STATUS for exactly that reason.
  // Reading only the normalized status made a printed "STATUS: Unchanged /
  // COMMIT: none" report unmappable: the status came back empty, shouldClose was
  // false, and the run could never close on the one word the terminal set accepts.
  const reportedStatus = String(parsed?.report?.STATUS || '').trim();
  const status = String(parsedReport?.status || reportedStatus || '').trim();
  if (!/^(?:✅\s*)?(Shipped|Completed|Unchanged|Partial|Failed)$/i.test(status.trim())) {
    console.log(`[report-scan] template-rejection: raw="${status}" trimmed="${status.trim()}"`);
  }
  const shouldClose = !!(parsedReport && isTerminalReportStatus(status));
  return {
    shouldClose,
    parsedReport,
    status,
    clean,
    rejection: shouldClose || !describeRejection ? null : describePrintedReportRejection(parsed, clean),
  };
}

const PTY_WELL_FORMED_STATUS_RE = /^(?:✅\s*)?(?:shipped|completed|unchanged|partial|failed)$/i;
const PTY_CANDIDATE_COMMIT_REF_RE = /^[0-9a-f]{7,64}$/i;
const PTY_DELIBERATE_COMMITLESS_RE = /^(?:none|null|n\/a|no commit)$/i;

/** A syntactically useful candidate is not an authoritative Git verdict. */
export function ptyCompletionCaptureIsProvisional(status, parsedReport) {
  const rawStatus = String(status ?? '').trim();
  if (!PTY_WELL_FORMED_STATUS_RE.test(rawStatus)) return true;
  const commit = String(parsedReport?.commit ?? '').trim();
  if (PTY_CANDIDATE_COMMIT_REF_RE.test(commit)) return false;
  if (PTY_DELIBERATE_COMMITLESS_RE.test(commit)) return false;
  return true;
}

/** Incremental, bounded candidate capture with monotonic evidence upgrades. */
export function createPtyCompletionReportStreamLatch({
  ansiRegex = DEFAULT_ANSI_RE,
  maxPendingBytes = DEFAULT_STREAM_LATCH_MAX_BYTES,
} = {}) {
  const maxBytes = Number.isFinite(Number(maxPendingBytes)) && Number(maxPendingBytes) > 0
    ? Number(maxPendingBytes)
    : DEFAULT_STREAM_LATCH_MAX_BYTES;
  let pendingChunks = [];
  let pendingLength = 0;
  let openSearchCarry = '';
  let closeSearchCarry = '';
  let latched = null;
  let rejectedCount = 0;
  // Distinct refused report texts this session has already named, keyed by digest
  // (#7576). Bounded; see MAX_RECORDED_REJECTIONS.
  const rejectedReports = new Map();
  const conflicts = [];
  let tagSearchCharacters = 0;
  const openTagRegex = /<completion_report>/ig;
  const closeTagRegex = /<\/completion_report>/ig;
  const openOverlapLength = PTY_COMPLETION_REPORT_OPEN_TAG.length - 1;
  const closeOverlapLength = PTY_COMPLETION_REPORT_CLOSE_TAG.length - 1;
  const pendingChunkCompactCount = 8_192;

  let escapeCarry = '';
  const cleanPtyText = (value) => {
    let raw = escapeCarry + String(value || '');
    escapeCarry = '';
    const incomplete = raw.match(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07]*|)$/);
    if (incomplete && incomplete[0].length < 4096) {
      escapeCarry = incomplete[0];
      raw = raw.slice(0, incomplete.index);
    }
    const withoutAnsi = ansiRegex ? raw.replace(ansiRegex, '') : raw;
    return withoutAnsi.replace(PTY_C0_RE, '');
  };

  const findTag = (regex, value, fromIndex = 0) => {
    const searchStart = Math.max(0, Number(fromIndex) || 0);
    regex.lastIndex = searchStart;
    const match = regex.exec(value);
    const searchEnd = match ? match.index + match[0].length : value.length;
    tagSearchCharacters += Math.max(0, searchEnd - searchStart);
    regex.lastIndex = 0;
    return match?.index ?? -1;
  };

  const trimPending = (value) => {
    if (value.length <= maxBytes) return value;
    const lower = value.toLowerCase();
    const lastOpen = lower.lastIndexOf(PTY_COMPLETION_REPORT_OPEN_TAG);
    if (lastOpen >= 0 && value.length - lastOpen <= maxBytes) return value.slice(lastOpen);
    return value.slice(-maxBytes);
  };

  const joinedPending = () => {
    if (pendingChunks.length === 0) return '';
    if (pendingChunks.length === 1) return pendingChunks[0];
    const joined = pendingChunks.join('');
    pendingChunks = [joined];
    return joined;
  };

  const setPending = (value) => {
    const text = String(value || '');
    pendingChunks = text ? [text] : [];
    pendingLength = text.length;
    closeSearchCarry = text.slice(-closeOverlapLength);
    openSearchCarry = '';
  };

  const appendPending = (value) => {
    const text = String(value || '');
    if (!text) return;
    pendingChunks.push(text);
    pendingLength += text.length;
    if (pendingChunks.length >= pendingChunkCompactCount) joinedPending();
  };

  const clearPending = (carry = '') => {
    pendingChunks = [];
    pendingLength = 0;
    closeSearchCarry = '';
    openSearchCarry = String(carry || '').slice(-openOverlapLength);
  };

  const push = (chunk) => {
    // Once an opening tag is seen, retain chunks without joining them. Searching
    // or concatenating the entire incomplete candidate on every tiny TUI repaint
    // made this quadratic and kept the server at a full CPU core. Only the small
    // boundary overlap is scanned until a close tag actually arrives.
    const cleanedChunk = cleanPtyText(chunk);
    let rejectedThisPush = 0;
    let newlyRejectedThisPush = null;
    let closeObserved = false;
    let newlyLatchedThisPush = false;
    let supersededThisPush = false;
    const idle = () => ({
      newlyLatched: newlyLatchedThisPush,
      latched,
      rejectedCount: rejectedThisPush,
      superseded: supersededThisPush,
      // The named reason for a refused PRINTED report, reported once per distinct
      // report text (not once per scan — a repaint re-emits the same block).
      rejection: newlyRejectedThisPush,
      conflicts: conflicts.slice(),
    });

    if (pendingLength === 0) {
      const openScan = openSearchCarry + cleanedChunk;
      const openIndex = findTag(openTagRegex, openScan);
      if (openIndex < 0) {
        openSearchCarry = openScan.slice(-openOverlapLength);
        return idle();
      }
      const candidate = openScan.slice(openIndex);
      setPending(candidate);
      closeObserved = findTag(
        closeTagRegex,
        candidate,
        PTY_COMPLETION_REPORT_OPEN_TAG.length,
      ) >= 0;
    } else {
      const closeScan = closeSearchCarry + cleanedChunk;
      appendPending(cleanedChunk);
      closeObserved = findTag(closeTagRegex, closeScan) >= 0;
      closeSearchCarry = closeScan.slice(-closeOverlapLength);
    }

    if (pendingLength > maxBytes) {
      const bounded = trimPending(joinedPending());
      const openIndex = findTag(openTagRegex, bounded);
      if (openIndex < 0) {
        clearPending(bounded);
        return idle();
      }
      setPending(bounded.slice(openIndex));
      closeObserved = findTag(
        closeTagRegex,
        joinedPending(),
        PTY_COMPLETION_REPORT_OPEN_TAG.length,
      ) >= 0;
    }

    if (!closeObserved) {
      return idle();
    }

    let pending = joinedPending();

    while (pending) {
      const openIndex = findTag(openTagRegex, pending);
      if (openIndex < 0) {
        clearPending(pending);
        break;
      }

      const closeIndex = findTag(
        closeTagRegex,
        pending,
        openIndex + PTY_COMPLETION_REPORT_OPEN_TAG.length,
      );
      if (closeIndex < 0) {
        setPending(trimPending(pending.slice(openIndex)));
        break;
      }

      const blockEnd = closeIndex + PTY_COMPLETION_REPORT_CLOSE_TAG.length;
      const rawReport = pending.slice(openIndex, blockEnd);
      const scan = scanPtyCompletionReportTail(rawReport, { describeRejection: true });
      if (scan.shouldClose) {
        const provisional = ptyCompletionCaptureIsProvisional(scan.status, scan.parsedReport);
        const capture = Object.freeze({
          rawReport,
          parsedReport: scan.parsedReport,
          status: scan.status,
          latchedAt: new Date().toISOString(),
          provisional,
        });
        if (!latched) {
          latched = capture;
          newlyLatchedThisPush = true;
        } else {
          const quality = compareCompletionCaptures(latched, capture);
          if (quality.action === 'upgrade') {
            latched = Object.freeze({ ...capture, supersededProvisional: latched.provisional,
              commitClaims: [...new Set([...(latched.commitClaims || []), latched.parsedReport?.commit, capture.parsedReport?.commit].filter(Boolean))],
            });
            newlyLatchedThisPush = true;
            supersededThisPush = true;
          } else if (quality.action === 'conflict' && conflicts.length < 16) {
            if (!conflicts.some(item => item.rawReport === rawReport)) {
              conflicts.push({ reason: quality.reason, rawReport });
            }
          }
        }
        // Keep listening after every candidate, including complete reports. Advance past this open tag only — see the note on
        // the rejection path below for why skipping to blockEnd loses reports.
        pending = pending.slice(openIndex + PTY_COMPLETION_REPORT_OPEN_TAG.length);
        continue;
      }

      rejectedCount += 1;
      rejectedThisPush += 1;
      // A refused report the agent actually PRINTED gets one named reason per
      // distinct report text. Once a real report has latched, later rejected
      // candidates are redraw noise, not the run's answer, so they stay silent.
      if (scan.rejection && !latched && rejectedReports.size < MAX_RECORDED_REJECTIONS) {
        const { reportDigest } = scan.rejection;
        if (!rejectedReports.has(reportDigest)) {
          const rejection = Object.freeze({
            reason: scan.rejection.reason,
            code: scan.rejection.code || null,
            missingKeys: Object.freeze([...(scan.rejection.missingKeys || [])]),
            statusValue: scan.rejection.statusValue || null,
            reportDigest,
          });
          rejectedReports.set(reportDigest, rejection);
          newlyRejectedThisPush = rejection;
        }
      }
      // Deliberately NOT retained for renderer rescue. Everything reaching this
      // point has been through cleanPtyText, so the cursor-positioning escapes
      // are already gone and a rescue built on it could never see the repaint it
      // exists to undo. The raw window is carried by the caller instead — see
      // pty-stream-scan-core.js `rejectedRawWindow`.
      // Do NOT skip to blockEnd. A TUI agent repaints its screen, so the stream
      // holds partial/echoed report blocks (the prompt's own template included).
      // An early open tag therefore pairs with a LATER block's close tag, and
      // skipping to that close swallows every valid report inside the rejected
      // span — the run then never latches and the session hangs at its prompt
      // forever (q9896: 8 candidates rejected, real "STATUS: Partial" report
      // eaten, session idle 20+ minutes). Advancing just past this open tag lets
      // each subsequent open be judged on its own.
      pending = pending.slice(openIndex + PTY_COMPLETION_REPORT_OPEN_TAG.length);
    }

    return idle();
  };

  return Object.freeze({
    push,
    getLatched: () => latched,
    getPendingLength: () => pendingLength,
    getRejectedCount: () => rejectedCount,
    getRejections: () => [...rejectedReports.values()],
    getScanStats: () => ({ tagSearchCharacters, pendingCharacters: pendingLength }),
    resetPending: () => {
      if (!latched) clearPending();
      return latched;
    },
  });
}
