// #5443 STEP 2 (report ingestion) + adjacent leak fixes for the q9509/q9519 canary.
//
// Pure, dependency-light helpers so every runner exit route can:
//   1. recover the agent's structured <completion_report> (PTY #5440 parser OR the
//      durable log tail) and turn it into an agent_report-rank verdict BEFORE any
//      generic exit classifier runs (the classifier is reachable only when no report
//      was recovered);
//   2. refuse to treat an orbit-auto "chore: completion log" commit as implementation
//      / recovery evidence (that upgraded phantom twin q9519 to Shipped);
//   3. keep TUI/PTY prompt chrome and report/summary text OUT of the error field.
//
// verdictFromAgentReport (the agent_report mapper) lives in completion-verdict-authority.js;
// this module recovers/normalizes the report and guards the evidence.

import { verdictFromAgentReport, COMPLETION_VERDICT_SOURCES, completionReportDimensions } from './completion-verdict-authority.js';
import { hasCursorPositioningEscapes, renderTerminalScreen } from './terminal-screen-render.js';
import { isExactCompletionReportTemplate } from './completion-report-integrity.js';
import { hasUnsubstitutedCompletionReportPlaceholder } from './pty-completion-observer-policy.js';
import { parseCompletionReport } from './completion-log.js';
import { digestAgentReport, observeJobLifecycleEvent } from './job-lifecycle-ledger.js';
import { checkCommitAgainstCanonicalBranch, INTEGRATION_CONTENT_STATES } from './integration-content-audit.js';
import {
  canonicalReportStatusToken,
  printedReportRejectionReason,
  REQUIRED_REPORT_KEYS,
} from './run-report-file.js';

export { isExactCompletionReportTemplate } from './completion-report-integrity.js';

// ── STEP 3: chore commits are never ownership/implementation evidence ────────────
// Matches Orbit's own auto-written completion-log commits, e.g.
//   "chore: completion log for prompt #5415 [orbit-auto]"
//   "chore: completion log for prompt #projection-reconcile [orbit-auto]"
// A chore commit proves a log write, not implementation.
export const CHORE_COMPLETION_LOG_COMMIT_RE =
  /^\s*chore:\s*completion log for prompt\b|\[orbit-auto\]\s*$/i;

export function isChoreCompletionLogCommit(commitSubject) {
  const subject = String(commitSubject ?? '').trim();
  if (!subject) return false;
  return CHORE_COMPLETION_LOG_COMMIT_RE.test(subject);
}

// ── STEP 1: durable-log fallback parser for a <completion_report> block ──────────
const HASH_RE = /\b([0-9a-f]{7,64})\b/i;

// A completion report is a summary, not a transcript. Nothing used to bound it
// here: individual writers once applied inconsistent bounds while the ingest
// UPDATE, setReportSummaryIfEmpty, the coordinator write, and the canonical
// completion write stored whatever the agent emitted. blc #1130 landed 18,428
// characters in report_summary and the pipeline card rendered every line.
// Bounding in the normalizer is what makes the clamp unforgettable: it is the
// one funnel all of those writers already pass through.
export const MAX_REPORT_FIELD_CHARS = 2000;

// PTY capture reads a scrollback that may have been REDRAWN, so the same report
// can appear several times in one extraction — #1130 carried its report three
// times over. Best-effort and deliberately conservative: only an exact repeat of
// a long leading probe counts, so ordinary prose that reuses a phrase is never
// truncated. Anything this misses is still caught by the clamp above.
const REPEAT_PROBE_CHARS = 120;

function collapseRepeatedCapture(text) {
  if (text.length < REPEAT_PROBE_CHARS * 3) return text;
  const probe = text.slice(0, REPEAT_PROBE_CHARS);
  // The repeat must begin a LINE. A redraw replays the report from its start, so
  // the second copy always lands at a line boundary; requiring that stops text
  // with a short repeating cycle (where the probe re-matches part-way through a
  // pattern) from being cut at an arbitrary offset.
  for (let at = text.indexOf(probe, REPEAT_PROBE_CHARS); at > 0; at = text.indexOf(probe, at + 1)) {
    if (text[at - 1] === '\n') return text.slice(0, at).trimEnd();
  }
  return text;
}

function normalizeText(value) {
  if (value == null) return null;
  const text = String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) return null;
  const deduped = collapseRepeatedCapture(text);
  return deduped.length > MAX_REPORT_FIELD_CHARS
    ? `${deduped.slice(0, MAX_REPORT_FIELD_CHARS).trimEnd()}…`
    : deduped;
}

// A PTY-sourced summary is "mangled" when a raw ANSI escape survived stripping as a
// bare parameter+final-byte fragment glued directly onto a surrounding word — e.g. the
// tail of `ESC[76G` becomes literal "76G" when the ESC byte lands in a different PTY
// chunk than its parameters and the escape is stripped per-chunk instead of on the
// reassembled stream (#5914: q164's "unseen(76Grows"). Real prose never produces this
// shape, so treat it as failed extraction rather than store it — better no summary than
// a mangled one.
const MANGLED_ESCAPE_FRAGMENT_RE = /\d[\d;]{0,10}[ABCDEFGHJKSTfmn](?=[a-z])/;

export function looksLikeMangledPtyText(text) {
  const s = String(text ?? '');
  return !!s && MANGLED_ESCAPE_FRAGMENT_RE.test(s);
}

function normalizeFilesChanged(value) {
  const source = Array.isArray(value) ? value : (value == null ? [] : String(value).split(','));
  return source.map(item => String(item || '').trim()).filter(Boolean);
}

// CSI cursor/erase codes can reach here with the ESC byte already stripped by an
// earlier capture layer, leaving a bare `[<params><final>` fragment glued directly
// onto the reported status word — e.g. "Shipped[92C" (#7144), "Partial[K" (#7150),
// "Shipped[203C" (Cadenze API #46). Strip these the same as a proper ESC-prefixed
// CSI sequence would be, whether or not the ESC byte survived.
const BARE_CSI_FRAGMENT_RE = /\[[0-9;]*[A-HJKSTfmn]\b/g;

// The completion-report template's STATUS line has exactly one of these three
// words (#7189). report_status must never carry anything else — not a CSI
// remnant that survived stripping, not a hallucinated synonym — so a token that
// still doesn't match after cleanup is unmappable, not a status to display.
// The rule itself lives in run-report-file.js, shared with the delivery helper.

function extractCanonicalReportStatus(rawStatus) {
  const text = normalizeText(rawStatus)?.replace(/\*/g, '').replace(/^✅\s*/u, '').trim();
  if (!text) return null;
  const cleaned = stripTerminalChrome(text).replace(BARE_CSI_FRAGMENT_RE, '').trim();
  return canonicalReportStatusToken(cleaned);
}

// ── #7576: a report the agent PRINTED and Orbit refused is never silent ──────
//
// Measured 2026-09-16 on q12209 (#7568): the agent printed a complete
// <completion_report> into its terminal instead of delivering it, the PTY scan
// rejected it (missing NOTES), and NOTHING was recorded — no log line naming
// the fault, no Needs You entry, no row field. The operator saw a `running` row
// for ~45 minutes and killed it. Same failure class as cadenze #326.
//
// The reason below is the one place a scanned block is turned into words. It
// names keys by the same names the delivery helper (#7562 / 38c3a564e) uses,
// from the same shared list the canonical parser requires, so every intake path
// describes a rejection identically.

/**
 * True when this block is not an agent's report at all: the queued prompt's own
 * text echoing past. Two existing definitions decide that, and this function
 * invents none of its own —
 *  1. the canonical parser's template/instruction leak (`trusted === false`),
 *     which is what a documented example report looks like in a stream, and
 *  2. `hasUnsubstitutedCompletionReportPlaceholder`, the placeholder rule
 *     `planPtyCompletionReportObservation` already uses to ignore report-shaped
 *     instructions in a PTY.
 *
 * Riding on (2) is load-bearing: the queued prompt's STEP 5 template is a
 * COMPLETE report block, so TUI prompt echo reaches the latch as one, and
 * parking a working run on its own instructions would be a false alarm on every
 * single run — worse than the silence this prompt exists to end.
 */
function isPromptEchoNotPrintedReport(parsed, rawReport) {
  if (parsed.trusted === false || parsed.templateLeak === true) return true;
  return hasUnsubstitutedCompletionReportPlaceholder(rawReport, parsed.report || {});
}

// Identity of one distinct report text, so the same block seen on many scans is
// one reason, not one per scan. Two accumulators over one pass: a collision would
// only ever merge two distinct texts, never split one.
function digestReportText(text) {
  const value = String(text ?? '');
  let forward = 0x811c9dc5;
  let backward = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    forward = Math.imul(forward ^ value.charCodeAt(index), 16777619) >>> 0;
    backward = (Math.imul(backward, 31) + value.charCodeAt(index)) >>> 0;
  }
  return `r${value.length.toString(36)}-${forward.toString(36)}-${backward.toString(36)}`;
}

/**
 * Name why a scanned completion-report block was refused, or null when the
 * block is the prompt's own text rather than a report an agent printed about
 * work it did. Pure: it takes the parse result `parseCompletionReport` already
 * produced for the same block, plus that block's text.
 */
export function describePrintedReportRejection(parsed, rawReport = '') {
  if (!parsed || typeof parsed !== 'object') return null;
  const reportDigest = digestReportText(rawReport);
  if (parsed.found === false) {
    return {
      reason: printedReportRejectionReason({ found: false }),
      code: 'malformed-report',
      missingKeys: [],
      statusValue: '',
      reportDigest,
    };
  }
  if (isPromptEchoNotPrintedReport(parsed, rawReport)) return null;

  const report = parsed.report || {};
  const missingKeys = REQUIRED_REPORT_KEYS.filter(key => !String(report[key] ?? '').trim());
  const statusValue = String(report.STATUS ?? '').trim();
  const statusIsCanonical = !!canonicalReportStatusToken(statusValue);
  return {
    reason: printedReportRejectionReason({ found: true, missingKeys, statusValue, statusIsCanonical }),
    // The delivery helper's own named reasons: a status it cannot map is
    // `malformed-status`, anything else it cannot read is `malformed-report`.
    code: missingKeys.includes('STATUS') || !statusIsCanonical ? 'malformed-status' : 'malformed-report',
    missingKeys: [...missingKeys],
    statusValue: statusValue.slice(0, 80),
    reportDigest,
  };
}

/** The metadata field a printed-report rejection is recorded under. */
export const PRINTED_REPORT_REJECTION_METADATA_KEY = 'printedReportRejection';

/** The Needs You source tag for a run parked on a rejected printed report. */
export const PRINTED_REPORT_REJECTION_SOURCE = 'printed-report-rejected';

// The operator sees this string and nothing else, so it states the fault, why
// the run cannot settle by itself, and what a human can do — the same shape the
// existing automatic-continuation park uses.
function printedReportRejectionQuestion(reason) {
  return `${reason}. The report was printed into the terminal instead of delivered, so Orbit did not settle the run; `
    + 'it needs a human decision - fix the report in the session (deliver it with the helper), or cancel the run.';
}

function rowMetadataObject(row) {
  const value = row?.metadata;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Decide what a rejected printed report does to a LIVE row: record the named
 * reason once, and hand it to the operator once through the existing Needs You
 * park. Returns null when there is nothing left to do — the same report text was
 * already recorded for this attempt, or the row is no longer live.
 *
 * The dedupe is the whole point: a TUI repaint re-emits the same block on many
 * scans, and the reason must not be re-logged, re-recorded, or re-parked for
 * every one of them. `reportDigest` is the identity of one distinct report text,
 * and `launchAttemptId` scopes it to one attempt, so a retry can raise its own.
 */
export function planPrintedReportRejectionApplication({
  row = null,
  rejection = null,
  launchAttemptId = null,
  recordedAt = null,
} = {}) {
  if (!row?.id || !rejection?.reason || !rejection?.reportDigest) return null;
  const status = String(row.status || '').toLowerCase();
  if (!['launching', 'running', 'awaiting_input'].includes(status)) return null;
  const attempt = launchAttemptId == null ? null : String(launchAttemptId);
  const stored = rowMetadataObject(row)[PRINTED_REPORT_REJECTION_METADATA_KEY];
  if (stored && typeof stored === 'object'
      && String(stored.reportDigest || '') === String(rejection.reportDigest)
      && String(stored.launchAttemptId ?? '') === String(attempt ?? '')) {
    return null;
  }
  return {
    record: {
      reason: rejection.reason,
      code: rejection.code || null,
      missingKeys: Array.isArray(rejection.missingKeys) ? [...rejection.missingKeys] : [],
      statusValue: rejection.statusValue || null,
      reportDigest: String(rejection.reportDigest),
      launchAttemptId: attempt,
      recordedAt: recordedAt || new Date().toISOString(),
    },
    // #8029: the PTY also prints numbered diffs of the report draft. For runs
    // with a delivery contract, only delivery/exit owns whether input is needed;
    // a refused terminal rendering is diagnostic evidence, not failed delivery.
    park: rowMetadataObject(row).reportDelivery?.path ? null : {
      question: printedReportRejectionQuestion(rejection.reason),
      source: PRINTED_REPORT_REJECTION_SOURCE,
    },
  };
}

/**
 * Apply a plan to the live row and the operator surfaces. Every dependency is
 * injected, so the server keeps only the wiring (see the `latch_rejected` branch
 * in src/server.js) and this module stays database-free and unit-testable.
 *
 * Returns the plan it applied, or null when there was nothing to apply: the same
 * report text was already recorded for this attempt, or the row is not live.
 */
export function applyPrintedReportRejection({
  rejection = null,
  row = null,
  launchAttemptId = null,
  setMetadata = null,
  park = null,
  log = () => {},
} = {}) {
  if (!rejection?.reason) return null;
  let plan = null;
  try {
    plan = planPrintedReportRejectionApplication({ row, rejection, launchAttemptId });
  } catch (err) {
    log(`printed-report rejection plan failed: ${err?.message || err}`);
    return null;
  }
  // Same report text, already recorded for this attempt: every later scan of a
  // repaint repeats nothing — no second log line, no second Needs You entry.
  if (!plan) return null;
  log(`${rejection.reason} for q${row?.id ?? 'n/a'} — ${plan.park ? 'recorded on the row and parked for the operator' : 'terminal candidate recorded; bound report delivery remains authoritative'}`);
  if (typeof setMetadata === 'function' && row?.id != null) {
    try {
      setMetadata({ [PRINTED_REPORT_REJECTION_METADATA_KEY]: plan.record });
    } catch (err) {
      log(`printed-report rejection record failed for q${row.id}: ${err?.message || err}`);
    }
  }
  if (plan.park && typeof park === 'function') park(plan.park.question, null, plan.park.source);
  return plan;
}

/**
 * The single completion-report shape boundary. Raw parsers may return the legacy
 * uppercase wrapper, but every persistence/finalization consumer receives only
 * these lowercase keys.
 */
export function normalizeCompletionReport(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if ('report' in raw || raw.found !== undefined) {
    if (raw.found === false || raw.trusted === false || raw.templateLeak === true || raw.partial === true) return null;
    raw = raw.report && typeof raw.report === 'object' ? raw.report : raw;
  }
  if (isExactCompletionReportTemplate(raw)) return null;

  const rawStatus = raw.status ?? raw.STATUS ?? raw.reportedStatus ?? null;
  const rawCommit = raw.commit ?? raw.COMMIT ?? raw.commitHash ?? null;
  const commitMatch = normalizeText(rawCommit)?.match(HASH_RE)?.[1] || null;
  const rawSummary = normalizeText(raw.summary ?? raw.SUMMARY);
  const verification = raw.verification ?? raw.VERIFICATION ?? raw.verificationResults ?? raw.verification_results;
  const normalized = {
    ...completionReportDimensions(raw),
    originalReport: raw.originalReport ?? raw,
    status: extractCanonicalReportStatus(rawStatus),
    summary: looksLikeMangledPtyText(rawSummary) ? null : rawSummary,
    commit: commitMatch ? commitMatch.toLowerCase() : null,
    filesChanged: normalizeFilesChanged(raw.filesChanged ?? raw.files ?? raw.FILES),
    tests: normalizeText(raw.tests ?? raw.TESTS),
    notes: normalizeText(raw.notes ?? raw.NOTES),
    ...(verification == null ? {} : {
      verification: typeof verification === 'string' ? verification.trim() : verification,
    }),
  };
  return Object.entries(normalized).some(([key, value]) => key !== 'originalReport' && (Array.isArray(value) ? value.length > 0 : value != null))
    ? normalized
    : null;
}

// Strip ANSI/escape sequences and terminal control bytes so PTY-rendered reports
// parse the same as a clean stdout report.
export function stripTerminalChrome(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')   // OSC
    .replace(/\x1b[@-Z\\-_]/g, '')                    // Fe escapes
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')        // CSI
    .replace(/\x1b[=>]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f]/g, '');            // stray control bytes
}

// Lines that are terminal status-line chrome, never report content. Kept narrow so
// genuine failure text is never dropped.
const CHROME_LINE_RE = /^(?:[›»••\s]*Run \/review on my current changes|[a-z0-9.\-]+ (?:high|low|medium)\s+·|❯|›\s*$)/i;

function isChromeLine(line) {
  const t = String(line || '').trim();
  return !t || CHROME_LINE_RE.test(t);
}

/**
 * Parse a structured completion report out of raw text (a PTY tail or a durable log
 * tail). Returns { status, commit, summary, files, notes, tokens } or null when no
 * recognizable report is present. Tolerant of interleaved TUI chrome on report lines.
 */
export function parseCompletionReportText(rawText) {
  // Completion-log owns the one canonical parser.  Keeping this boundary lets
  // durable-log callers retain their lowercase public return shape without
  // maintaining a second, subtly different set of parsing rules.
  const parsed = parseCompletionReport(rawText);
  // Ingestion has historically accepted partial reports (for example a report
  // with just STATUS and COMMIT).  Preserve that public behavior while still
  // using the canonical parser's extracted fields and template-leak verdict.
  if (!parsed?.found || parsed.trusted === false || parsed.templateLeak === true) return null;
  return normalizeCompletionReport(parsed.report);
}

// Ceiling on the transcript slice handed to the renderer. Bounds #1004, whose report
// opened and never closed, without truncating any report that did close.
const REPORT_WINDOW_MAX_BYTES = 1024 * 1024;

// Tolerates the corruption the closing tag itself suffers — #1004's transcript carries
// several mangled forms (`</completio_report>`, `</compltion_report>`) because the
// cursor-positioning escapes chew the tag as readily as the body.
const CLOSING_TAG_RE = /<\/completi[a-z_]{0,12}>/gi;

/**
 * Bound a transcript to the window that can contain the completion report.
 *
 * A fixed byte window either clips the report out (#1003: the opening tag sits 6 KB back,
 * outside the live 8 KB window) or never terminates (#1004: the report opens and the run
 * keeps emitting). Anchoring the END of the window at the last closing tag and extending
 * backwards under a hard ceiling handles both: a report that closed is captured whole, and
 * one that never closed is bounded by the ceiling rather than by the transcript.
 */
export function boundReportWindow(text, { maxBytes = REPORT_WINDOW_MAX_BYTES } = {}) {
  const source = String(text ?? '');
  if (source.length <= maxBytes) return source;
  CLOSING_TAG_RE.lastIndex = 0;
  let end = source.length;
  for (const match of source.matchAll(CLOSING_TAG_RE)) {
    end = match.index + match[0].length;
  }
  return source.slice(Math.max(0, end - maxBytes), end);
}

function parseOrNull(text) {
  try {
    return parseCompletionReportText(text);
  } catch {
    return null;
  }
}

/**
 * Parse a report out of a durable log tail, rendering it first when it carries cursor
 * moves.
 *
 * The stripped-text parse is kept as the fallback, never as the preferred answer: it is
 * what produced `Shipped6#` on #1003 while the run had genuinely shipped. When the
 * transcript repaints, the rendered screen is the only faithful reading of it.
 */
async function recoverFromTranscript(logTailText, render) {
  const text = String(logTailText ?? '');
  if (!text) return null;
  const stripped = parseOrNull(text);
  if (!hasCursorPositioningEscapes(text)) return stripped;
  let rendered = null;
  try {
    const screen = await render(boundReportWindow(text));
    rendered = screen ? parseOrNull(screen) : null;
  } catch {
    rendered = null;
  }
  // All-or-nothing. Merging fields across the two readings is how a clean COMMIT ends up
  // paired with a corrupted STATUS — they are two different documents, not two halves.
  return rendered || stripped;
}

/**
 * Recover a structured report for a session, preferring the already-parsed PTY
 * final-report (#5440) and falling back to parsing the durable log tail. Returns a
 * normalized report or null. Never throws.
 *
 * Asynchronous since #1003: the log-tail path renders the transcript through a headless
 * terminal, and there is no synchronous drain for that. `render` is injectable so tests
 * can bypass the emulator.
 */
export async function recoverStructuredReport({
  ptyReport = null,
  logTailText = null,
  render = renderTerminalScreen,
  isCommitResolvable = null,
} = {}) {
  const fromPty = normalizeCompletionReport(ptyReport);
  const fromLog = await recoverFromTranscript(logTailText, render);
  const logWouldOutrankPty = fromPty && fromLog
    && String(fromPty.status || '').toLowerCase() !== String(fromLog.status || '').toLowerCase()
    && /^shipped$/i.test(String(fromLog.status || ''))
    && /^[0-9a-f]{7,64}$/i.test(String(fromLog.commit || ''));
  if (logWouldOutrankPty) {
    let logCommitResolves = false;
    if (typeof isCommitResolvable === 'function') {
      try { logCommitResolves = await isCommitResolvable(fromLog.commit) === true; } catch { logCommitResolves = false; }
    }
    if (logCommitResolves) return fromLog;
  }
  const selected = fromPty || fromLog;
  return selected && (selected.status || selected.commit) ? selected : null;
}

/**
 * The mandatory pre-classification decision. Given a recovered report, produce the
 * agent_report-rank verdict + the (non-chore) commit to attribute. Callers persist
 * this via applyCanonicalVerdict at agent_report rank BEFORE running the classifier,
 * and skip the classifier entirely when ingested === true.
 *
 * `isChoreCommit(hash)` is an optional lookup (subject → boolean) used to keep a
 * chore commit out of the ATTRIBUTED commit, without discarding the report itself.
 */
export function buildReportIngestion({ report, expectedOutcome = null, isChoreCommit = null } = {}) {
  const recovered = normalizeCompletionReport(report);
  const r = recovered;
  if (!r || !r.status) return { ingested: false, reason: 'no-report' };
  const verdict = verdictFromAgentReport({ ...r, expectedOutcome });
  if (!verdict.authoritative) return { ingested: false, reason: 'unmappable-report', report: r };

  let attributedCommit = r.commit || null;
  let choreRejected = false;
  if (attributedCommit && typeof isChoreCommit === 'function' && isChoreCommit(attributedCommit)) {
    attributedCommit = null;      // report stands, but a chore commit is not attributable
    choreRejected = true;
  }
  return {
    ingested: true,
    verdict,
    source: verdict.source,               // 'agent_report'
    status: verdict.status,               // completed/partial/failed
    attributedCommit,
    choreRejected,
    summary: r.summary || null,
    report: r,
  };
}

/**
 * Settle from git at completion-report time.
 *
 * A normalized report is evidence, not a verdict — terminal publication
 * belongs to the completion finalization coordinator EXCEPT in exactly one
 * case: the report says Shipped and names a commit whose CONTENT (never hash
 * ancestry — cherry-pick/rebase legitimately rewrites hashes) replays clean
 * against the project's canonical branch. That is durable, row-independent
 * evidence the work landed, and there is no reason to make the row wait for
 * a completion-log write that, since the completion-log markdown writer was
 * retired (#5861, 2026-07-25), nothing produces anymore.
 *
 * This runs BEFORE any process/session/ownership/liveness state is
 * consulted — it is the first thing `ingestReportBeforeClassification` does
 * with a freshly-recovered report, ahead of the classifier and every sweep.
 * Every other outcome (Partial/Failed/Cancelled/no-commit/unmerged/
 * undetermined/already-terminal) is untouched: the row is left exactly as
 * before, deferred to the existing evidence coordinator.
 *
 * `queueSetVerdict` and the project's repo path are dependency-injected
 * (never imported from server.js) so this module stays server-free and
 * unit-testable with a fake queue and a temp git fixture. Accepts the
 * queueSetVerdict function either as the 3rd positional argument (legacy
 * call shape used by existing callers/tests) or inside `deps`.
 *
 * Deliberately NOT declared `async`: every legacy caller invokes this
 * synchronously without awaiting the result (it always used to return a
 * plain object), and that contract is preserved for every outcome except
 * the one genuinely new async path — a git content-replay check — which
 * only runs once every earlier synchronous gate has already decided this
 * row IS eligible. `ingestReportBeforeClassification` always awaits its
 * result, so both shapes resolve correctly there either way.
 */
export function applyAgentReportVerdict(row, decision, queueSetVerdictArg = null, deps = {}) {
  if (!row?.id || !decision) return { changed: false, reason: 'no-decision' };

  const fallback = {
    changed: false,
    deferred: true,
    // Not 'awaiting-completion-log-evidence': step-zero of #7081-settle-from-git
    // confirmed nothing writes COMPLETION_VERDICT_SOURCES.COMPLETION_LOG from an
    // actual completion-log markdown file anymore (the writer was retired by
    // #5861, 2026-07-25; completion-markdown.js's renderIngestedCompletionEntry
    // is a downstream projection FROM an already-settled verdict, never an
    // input the settler waits on). The row is genuinely just waiting on the
    // existing completion finalization coordinator's other evidence sources
    // (result-file recovery, process-exit attribution, git truth reconciliation).
    reason: 'awaiting-completion-evidence',
    report: decision.report,
    attributedCommit: decision.attributedCommit || null,
  };

  // Only a genuine "Shipped" report naming a resolvable commit is eligible.
  // verdictFromAgentReport's terminalReason.state distinguishes SHIPPED from
  // the "no changes needed" ALREADY_DONE case, so a no-op completion is never
  // mistaken for shipped work. Partial/Failed reports never reach this branch
  // (decision.status is not 'completed' for them).
  const terminalState = String(decision?.verdict?.terminalReason?.state || '').toUpperCase();
  const commit = String(decision.attributedCommit || decision?.report?.commit || '').trim().toLowerCase();
  if (decision.status !== 'completed' || terminalState !== 'SHIPPED' || !/^[a-f0-9]{7,64}$/i.test(commit)) {
    return fallback;
  }

  // Never downgrade or un-ship a row that already carries a terminal verdict.
  const currentVerdict = String(row?.verdict ?? '').trim().toLowerCase();
  if (currentVerdict) return fallback;

  const queueSetVerdict = typeof queueSetVerdictArg === 'function'
    ? queueSetVerdictArg
    : (typeof deps.queueSetVerdict === 'function' ? deps.queueSetVerdict : null);
  const projectRoot = deps.projectRoot || null;
  if (typeof queueSetVerdict !== 'function' || !projectRoot) return fallback;

  return _settleAgentReportFromGitContent({ row, commit, decision, queueSetVerdict, deps, fallback });
}

async function _settleAgentReportFromGitContent({ row, commit, decision, queueSetVerdict, deps, fallback }) {
  let replay;
  try {
    replay = await checkCommitAgainstCanonicalBranch({
      projectRoot: deps.projectRoot,
      commitHash: commit,
      project: deps.project || {},
      ...(typeof deps.runGit === 'function' ? { runGit: deps.runGit } : {}),
      ...(Number.isFinite(deps.timeoutMs) ? { timeoutMs: deps.timeoutMs } : {}),
    });
  } catch {
    return fallback;
  }
  if (!replay || replay.state !== INTEGRATION_CONTENT_STATES.MERGED) return fallback;

  const settled = queueSetVerdict(row.id, 'shipped', {
    source: COMPLETION_VERDICT_SOURCES.INTEGRATION_EVIDENCE, // 'integration_evidence' — a valid, persistable canonical source
    evidence: {
      writer: 'report-time-git-settler',
      integrationMethod: 'content_replay_merged',
      reportedCommit: commit,
      targetRef: replay.targetRef,
      targetHash: replay.targetHash,
      commit,
      canonicalVerdict: {
        terminalState: 'SHIPPED',
        commitEvidence: { attributed: true, reachable: true, hash: commit },
      },
    },
    terminalReason: {
      state: 'SHIPPED',
      headline: `Shipped — settled from git at report time (${commit.slice(0, 8)})`,
      evidence: {
        source: 'report-time-git-settler',
        integrationMethod: 'content_replay_merged',
        reportedCommit: commit,
        targetRef: replay.targetRef,
        targetHash: replay.targetHash,
      },
    },
  });

  if (!settled || settled.rejected || settled.dropped || settled.changed === false) {
    return fallback;
  }
  return {
    changed: true,
    deferred: false,
    reason: 'settled-from-git-at-report',
    report: decision.report,
    attributedCommit: commit,
    settled,
  };
}

/**
 * Rebuild a completion report from the fields already persisted on the row.
 *
 * The recovery gate's cached-agent-report branch returns `kind: 'valid-report'`
 * but no `ingestion.decision`, because the point of that branch is "we already
 * ingested this once". The downstream coordinator finalizer then looked only at
 * `decision.report`, found nothing, and bailed — so a row whose report Orbit had
 * genuinely captured could never reach a terminal state and sat at "running"
 * forever while the sweep re-announced "finalizing as Partial" every few seconds.
 *
 * Observed 2026-07-21 on q9903/#5661: report_seen_at set, a real report_summary,
 * reported_commit_hash d8321403 — everything needed was on the row, and the card
 * still counted up for 27 minutes after the agent had exited.
 *
 * hasAgentReportVerdict() is the same predicate that sends the gate down that
 * branch, so anything it accepts can be reconstructed here.
 */
export function agentReportFromRow(row) {
  if (!hasAgentReportVerdict(row)) return null;
  return normalizeCompletionReport({
    implementationCompleteness: row.implementation_completeness,
    missingScope: row.missing_scope,
    verificationStatus: row.verification_status,
    status: row.report_status ?? null,
    summary: row.report_summary ?? null,
    // A verified commit outranks a merely reported one; normalizeCompletionReport
    // drops anything that is not hash-shaped (e.g. "none").
    commit: row.commit_verified_hash || row.reported_commit_hash || null,
  });
}

export function hasAgentReportVerdict(row) {
  if (!row) return false;
  if (row.report_seen_at && (row.report_summary || row.reported_commit_hash)) return true;
  try {
    const decoded = typeof row.verdict_evidence === 'string'
      ? JSON.parse(row.verdict_evidence)
      : row.verdict_evidence;
    return decoded?.source === 'agent_report';
  } catch {
    return false;
  }
}

// The PTY wrapper can be torn down with a diagnostic shell code after the agent has
// already emitted and attributed its terminal report. Fresh agent/marker evidence
// always wins over that wrapper code; without either, the caller must keep waiting.
export function resolveParkedPtyAgentExitCode({
  realExitCode = null,
  markerExitCode = null,
  reportRecovered = false,
  attributedCommit = null,
} = {}) {
  if (Number.isInteger(realExitCode)) return { ready: true, exitCode: realExitCode, source: 'agent-exit' };
  if (reportRecovered && /^[a-f0-9]{7,64}$/i.test(String(attributedCommit || '').trim())) {
    return { ready: true, exitCode: 0, source: 'agent-report' };
  }
  if (Number.isInteger(markerExitCode)) return { ready: true, exitCode: markerExitCode, source: 'marker' };
  return { ready: false, exitCode: null, source: 'pending' };
}

/**
 * The mandatory pre-classification step every runner exit route calls (#5447 canary).
 * Recovers the structured report (PTY #5440 parser → durable log tail), and if one is
 * found, persists it as normalized report evidence BEFORE the generic exit
 * classifier runs. Returns { ingested:true } to tell the route to SKIP
 * the classifier; { ingested:false } means no recoverable report → the classifier is
 * reachable. Dependency-injected (applyAgentReportVerdict / lookupCommitSubject / log)
 * so it stays server-free and unit-testable with mocked recovery.
 *
 * The 90s two-signal backstop must call this and honor `ingested` rather than racing
 * a timer against the report.
 */
export async function ingestReportBeforeClassification({
  row = null,
  route = 'unknown',
  ptyReport = null,
  logTailText = null,
  applyAgentReportVerdict = null,
  lookupCommitSubject = null,
  isCommitResolvable = null,
  render = undefined,
  log = () => {},
} = {}) {
  // #e2e-audit F5 (END THE SILENCE) — every recovery outcome logs one line, on
  // success AND failure, so a dead channel can never again read as "no report existed".
  const _logLine = (msg) => { try { log(`[report-ingest] ${route}: ${msg}`); } catch { /* best-effort */ } };
  const _ptyKind = ptyReport ? 'present' : 'absent';
  const _tailLen = (logTailText || '').length;

  const report = await recoverStructuredReport({
    ptyReport,
    logTailText,
    isCommitResolvable,
    ...(render ? { render } : {}),
  });
  if (!report || !report.status) {
    if (row?.id) observeJobLifecycleEvent({
      queueRowId: row.id, projectSlug: row.project, runToken: row.run_token,
      eventType: 'agent_report_unavailable',
      idempotencyKey: `report-unavailable:${row.id}:${route}`,
      sourceSubsystem: 'completion-report-ingestion', reason: 'no-report',
    });
    _logLine(`no report recovered (ptyReport=${_ptyKind}, logTail=${_tailLen}b) — classifier reachable`);
    return { ingested: false, reason: 'no-report', route };
  }

  const isChoreCommit = typeof lookupCommitSubject === 'function'
    ? (hash) => isChoreCompletionLogCommit(lookupCommitSubject(hash))
    : null;
  const decision = {
    ...buildReportIngestion({ report, expectedOutcome: row?.expected_outcome ?? row?.expectedOutcome, isChoreCommit }),
    // Preserve the original completion-report text for the verification
    // evaluator. This module maps the report envelope only; PASS/FAIL/NOT-RUN
    // parsing remains exclusively in completion-report-integrity.js.
    rawReport: typeof ptyReport === 'string' ? ptyReport : String(logTailText || ''),
  };
  if (!decision.ingested) {
    if (row?.id) observeJobLifecycleEvent({
      queueRowId: row.id, projectSlug: row.project, runToken: row.run_token,
      eventType: 'agent_report_unavailable',
      idempotencyKey: `report-unavailable:${row.id}:${route}:${decision.reason || 'unmappable'}`,
      sourceSubsystem: 'completion-report-ingestion', reason: decision.reason || 'unmappable-report',
    });
    _logLine(`report recovered (ptyReport=${_ptyKind}) but unmappable (${decision.reason || 'unknown'}) — classifier reachable`);
    return { ingested: false, reason: decision.reason || 'unmappable-report', route };
  }

  let applyResult = null;
  if (typeof applyAgentReportVerdict === 'function') {
    try {
      applyResult = await applyAgentReportVerdict(row, decision);
    } catch (err) {
      // Persistence failure must NOT silently fall through to the classifier writing a
      // wrong verdict over a run that actually reported success — skip the classifier
      // and leave the row for reconcile to retry ingestion.
      _logLine(`persist FAILED for q${row?.id ?? '?'} (${String(err?.message || err)}) — classifier skipped, left for reconcile`);
      return { ingested: false, skipClassifier: true, reason: 'persist-failed', error: String(err?.message || err), route, decision };
    }
  }
  try {
    log(`[report-ingest] ${route}: agent_report ${decision.status} for q${row?.id ?? '?'} commit=${decision.attributedCommit || '(none)'}${decision.choreRejected ? ' (chore-commit rejected)' : ''}`);
  } catch { /* logging is best-effort */ }
  if (row?.id) {
    const digest = digestAgentReport(report);
    observeJobLifecycleEvent({
      queueRowId: row.id, projectSlug: row.project, runToken: row.run_token,
      eventType: 'agent_report_captured', idempotencyKey: `report:${row.id}:${digest}`,
      sourceSubsystem: 'completion-report-ingestion', agentReportDigest: digest,
      agentDeclaredResult: decision.status, evidence: { route, choreRejected: decision.choreRejected === true },
    });
    observeJobLifecycleEvent({
      queueRowId: row.id, projectSlug: row.project, runToken: row.run_token,
      eventType: 'agent_outcome', idempotencyKey: `agent-outcome:${row.id}:${digest}:${decision.status}`,
      sourceSubsystem: 'completion-report-ingestion', agentReportDigest: digest,
      agentDeclaredResult: decision.status, reason: 'structured-agent-report',
    });
  }
  return { ingested: true, skipClassifier: true, ...decision, route, applyResult };
}

// ── STEP 4: error-field hygiene ─────────────────────────────────────────────────
/**
 * Return failure text suitable for the error/stderr column, or null. TUI/PTY chrome,
 * empty content, and text that merely echoes the report/summary are never failure
 * evidence — they must be stored as NULL, not stuffed into error (the q9509 leak,
 * where "Run /review on my current changes" landed in the error field).
 */
export function sanitizeTerminalError(rawText, { reportText = null, isFailure = false } = {}) {
  if (rawText == null) return null;
  const stripped = stripTerminalChrome(rawText);
  const residual = stripped
    .split(/\r?\n/)
    .filter(line => !isChromeLine(line))
    .join('\n')
    .trim();
  if (!residual) return null;
  // If what's left is just an echo of the agent's own report/summary, it is not an error.
  const reports = [reportText, ...(Array.isArray(reportText) ? [] : [])].filter(Boolean).map(String);
  for (const rep of reports) {
    const repClean = stripTerminalChrome(rep).trim();
    if (repClean && (residual === repClean || repClean.includes(residual) || residual.includes(repClean))) return null;
  }
  // Only surface as error when the run actually failed; a successful run's noisy PTY
  // tail is not an error.
  if (!isFailure) return null;
  return residual;
}
