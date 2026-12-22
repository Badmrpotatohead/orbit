import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same ceiling as the PTY stream latch; shared by the publisher and intake.
export const MAX_RUN_REPORT_BYTES = 4_000_000;

// The one definition of an accepted report STATUS. The server intake
// (completion-report-ingestion.js) and the agent-side delivery helper
// (scripts/deliver-report.mjs) both read it, so the helper can never accept a
// status the server rejects. Keep this file dependency-free: packaged builds
// unpack it beside the helper (package.json build.asarUnpack).
export const CANONICAL_REPORT_STATUS_RE = /^(shipped|partial|failed)$/i;

// A bare CSI remnant (ESC already stripped) glued to the word, e.g. "Shipped[92C"
// (#7144), is terminal chrome, not part of the status.
const BARE_CSI_FRAGMENT_RE = /\[[0-9;]*[A-HJKSTfmn]\b/g;

export function canonicalReportStatusToken(value) {
  const text = String(value ?? '').replace(/\*/g, '').trim().replace(/^\u2705\s*/u, '').replace(BARE_CSI_FRAGMENT_RE, '').trim();
  const token = text.split(/\s+/)[0] || '';
  return CANONICAL_REPORT_STATUS_RE.test(token) ? token : null;
}

const DELIVERY_CHECK_ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

// ── The required-key vocabulary every intake path names (#7576) ──────────────
//
// A completion report is required to carry these five keys, in the order the
// queued prompt's STEP 5 template prints them (src/prompt-preamble.js). The
// canonical parser (completion-log.js parseCompletionReport) requires exactly
// this set, the delivery helper refuses what the server refuses, and the
// printed-report rejection reason below names the same keys — so no intake path
// can describe a rejection in a different vocabulary than another.
//
// LIMITATIONS — or any other key an agent invents — is deliberately NOT in this
// set. An unknown key is parsed as its own field, is never required, and is
// never treated as NOTES (q12209 flooded its COMMIT value with a LIMITATIONS
// line that way).
export const REQUIRED_REPORT_KEYS = Object.freeze(['STATUS', 'SUMMARY', 'FILES', 'COMMIT', 'NOTES']);

// Legacy contracts remain readable. A dimensioned report must carry both
// dimensions, and an incomplete implementation must name the missing scope.
export function completionDimensionReportError(report = {}) {
  if (!['IMPLEMENTATION', 'MISSING_SCOPE', 'VERIFICATION_STATUS'].some(key => key in report)) return null;
  const implementation = String(report.IMPLEMENTATION || '').trim().toLowerCase();
  const verification = String(report.VERIFICATION_STATUS || '').trim().toLowerCase();
  if (!['complete', 'incomplete', 'none'].includes(implementation)) return 'IMPLEMENTATION must be complete, incomplete, or none';
  if (!['verified', 'pending', 'blocked', 'failed', 'not_applicable'].includes(verification)) return 'VERIFICATION_STATUS must be verified, pending, blocked, failed, or not_applicable';
  if (implementation === 'incomplete' && (!String(report.MISSING_SCOPE || '').trim() || /^(none|n\/a)$/i.test(String(report.MISSING_SCOPE).trim()))) return 'MISSING_SCOPE must name the required implementation scope still missing';
  if (implementation === 'complete' && /^partial$/i.test(String(report.STATUS || '').trim())) return 'Partial is reserved for incomplete implementation; report complete implementation as Shipped and verification separately';
  if (implementation === 'incomplete' && !/^partial$/i.test(String(report.STATUS || '').trim())) return 'Incomplete required implementation must report STATUS: Partial';
  return null;
}

// The one STATUS rule, phrased once. #7562/#38c3a564e refuse a delivered draft
// with this sentence in the agent's own terminal; the printed-report reason
// below reuses it verbatim so both intakes describe the same fault identically.
export const REPORT_STATUS_REQUIRED_PHRASE = 'STATUS must be Shipped, Partial or Failed';

// Every operator-facing rejection reason this project records starts with this
// prefix, whether it came from the delivery helper or from a report the agent
// printed into its terminal.
export const PRINTED_REPORT_REJECTION_PREFIX = 'printed report rejected: ';

/**
 * Join key names the way a person reads them: 'NOTES', 'SUMMARY and NOTES',
 * 'SUMMARY, FILES and NOTES'. Order is the caller's (the template's) order.
 */
export function describeReportKeyList(keys) {
  const list = [...new Set((Array.isArray(keys) ? keys : [keys])
    .map(key => String(key ?? '').trim())
    .filter(Boolean))];
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** 'missing NOTES' / 'missing SUMMARY and NOTES', or '' when nothing is missing. */
export function describeMissingReportKeys(missingKeys) {
  const phrase = describeReportKeyList(missingKeys);
  return phrase ? `missing ${phrase}` : '';
}

/**
 * The one printed-report rejection sentence. Names the missing or malformed
 * required keys, using the same key names and the same STATUS wording the
 * delivery helper uses, so an operator reading a row, a log, or an agent's
 * terminal reads the same words for the same fault.
 *
 * `statusIsCanonical` is the caller's decision (it holds the normalized report);
 * `statusValue` is only ever quoted back, trimmed and bounded.
 */
export function printedReportRejectionReason({
  found = true,
  missingKeys = [],
  statusValue = '',
  statusIsCanonical = true,
} = {}) {
  if (!found) return `${PRINTED_REPORT_REJECTION_PREFIX}no <completion_report> block was found`;
  const missing = describeMissingReportKeys(missingKeys);
  if (missing) return `${PRINTED_REPORT_REJECTION_PREFIX}${missing}`;
  if (!statusIsCanonical) {
    const shown = String(statusValue ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return shown
      ? `${PRINTED_REPORT_REJECTION_PREFIX}${REPORT_STATUS_REQUIRED_PHRASE}, but the report says "${shown}"`
      : `${PRINTED_REPORT_REJECTION_PREFIX}${REPORT_STATUS_REQUIRED_PHRASE}`;
  }
  return `${PRINTED_REPORT_REJECTION_PREFIX}the report could not be read as a completion report`;
}

// Agent-side delivery check (2026-09-12). A report the server intake will refuse
// used to be published anyway: the helper exited 0, the server rejected it in its
// own log, and the agent sat idle believing it had delivered (#855, #7415). This
// refuses only what the server certainly refuses, so it can never block a report
// the server would accept:
//   - no <completion_report tag at all (the server finds nothing), or
//   - the final <completion_report> block has no normalized STATUS value, or
//     every status value names something other than Shipped, Partial or Failed.
// Fuzzy label spellings (State:, STATU:), a value on the following line, and every
// other parse rule stay with the server, which remains the authority. The small
// amount of status-line handling below preserves those already-supported forms;
// canonicalReportStatusToken remains the one status normalization rule.
export function checkRunReportForDelivery(text) {
  const source = String(text ?? '').replace(DELIVERY_CHECK_ANSI_RE, '');
  if (!source.toLowerCase().includes('<completion_report')) {
    return {
      ok: false,
      reason: 'malformed-report',
      message: 'Report not delivered: no <completion_report> block was found in the draft file. Write the full completion report block to the draft and run this command again.',
    };
  }
  const blocks = [...source.matchAll(/<completion_report\b[^>]*>([\s\S]*?)(?:<\/completion_report>|$)/gi)];
  const reportSource = blocks.length > 0 ? blocks[blocks.length - 1][1] : source;
  const lines = reportSource.split(/\r?\n/);
  const dimensionReport = Object.fromEntries(lines.map(line => /^\s*(STATUS|IMPLEMENTATION|MISSING_SCOPE|VERIFICATION_STATUS)\s*:\s*(.*)$/i.exec(line)).filter(Boolean).map(match => [match[1].toUpperCase(), match[2]]));
  const dimensionError = completionDimensionReportError(dimensionReport);
  if (dimensionError) return { ok: false, reason: 'malformed-dimensions', message: `Report not delivered: ${dimensionError}. Fix the draft file and run this command again.` };
  const statusLineRe = /^\s*(?:STATUS|STATE|STATU)\s*:\s*(.*)$/i;
  const statuses = lines
    .map((line, index) => {
      const match = statusLineRe.exec(line);
      if (!match) return null;
      const value = match[1].trim();
      if (value) return value;
      const continuation = lines[index + 1] || '';
      return /^\s*[A-Za-z_ -]{3,24}\s*:/.test(continuation) ? '' : continuation.trim();
    })
    .filter((status) => status !== null);
  if (statuses.some((status) => canonicalReportStatusToken(status))) return { ok: true };
  if (statuses.length === 0) {
    return {
      ok: false,
      reason: 'malformed-status',
      message: 'Report not delivered: the report has no STATUS line. Add `STATUS: Shipped`, `STATUS: Partial` or `STATUS: Failed` as the first line inside <completion_report> in the draft file and run this command again.',
    };
  }
  const found = statuses[statuses.length - 1].replace(/\s+/g, ' ').slice(0, 80);
  return {
    ok: false,
    reason: 'malformed-status',
    message: `Report not delivered: ${REPORT_STATUS_REQUIRED_PHRASE}, but the report says "${found}". Fix the STATUS line in the draft file and run this command again.`,
  };
}

export function reportHelperPath(name) {
  return fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url)).replace(/\.asar([\\/])/, '.asar.unpacked$1');
}

export function publishRunReport(path, text, identity) {
  if (!path.endsWith('.report.md')) throw new Error('Expected an attempt report path');
  if (Buffer.byteLength(text, 'utf8') > MAX_RUN_REPORT_BYTES) throw new Error('Report exceeds PTY report limit');
  const envelope = `<!-- orbit-report ${JSON.stringify(identity)} -->\n${text}`;
  const tmp = `${path}.tmp`;
  fs.mkdirSync(dirname(path), { recursive: true });
  const fd = fs.openSync(tmp, 'wx');
  try { fs.writeFileSync(fd, envelope, 'utf8'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  // Publication is the runner's terminal commit point. No callback can observe
  // the final pathname until the complete bytes have been synced and closed.
  fs.renameSync(tmp, path);
}

export function readRunReport(path) {
  if (!path.endsWith('.report.md')) return null;
  try {
    if (fs.statSync(path).size > MAX_RUN_REPORT_BYTES + 4096) return null;
    const raw = fs.readFileSync(path, 'utf8');
    const match = raw.match(/^<!-- orbit-report (.+) -->\r?\n/);
    if (!match) return null;
    return { ...JSON.parse(match[1]), text: raw.slice(match[0].length) };
  } catch { return null; }
}

export function runReportPaths(root, queueRowId, launchAttemptId) {
  if (!/^\d+$/.test(String(queueRowId)) || !/^[a-zA-Z0-9_-]+$/.test(String(launchAttemptId))) throw new Error('Invalid report attempt identity');
  const directory = resolve(root, '.orbit', 'runs', String(queueRowId));
  const path = resolve(directory, `${launchAttemptId}.report.md`);
  return { directory, path, heartbeat: resolve(directory, `${launchAttemptId}.heartbeat`) };
}
