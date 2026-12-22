import { stripTerminalChrome } from './completion-report-ingestion.js';

// What the live path kept before this existed: a flat rolling tail, sized for "the last bit
// of output" rather than for holding a report.
export const DEFAULT_BASE_BYTES = 8192;

// The ceiling the design rests on. #1004 opened a report and never closed it, then kept
// emitting for another 1.5 MB; #1012 ran to 2.8 MB. An unbounded window would hold an
// entire run in memory. 1 MB comfortably exceeds any report that did close (#1003's, the
// largest observed, is under 11 KB) while bounding the ones that did not.
export const DEFAULT_MAX_BYTES = 1024 * 1024;

// The lead-in every anchored window inherits.
//
// Sized far above "enough to catch a tag split across a chunk boundary" for a reason the
// fixtures made unmissable: the TUI REPAINTS the report region, so `<completion_report>` is
// re-emitted several times while the report is on screen and the window re-anchors
// mid-report. This lead is what puts the report's true beginning back inside the window
// when that happens. At 8 KB the recovered status varied with PTY chunk size — #1003 read
// `Shipptd` at 4 KB chunks and #1011 vanished entirely at 1 KB — which is exactly the kind
// of load-dependent flakiness that makes a verdict bug irreproducible.
const LEAD_BYTES = 64 * 1024;

// How much of the previous chunk the tag scanner re-reads. Only needs to cover a tag
// straddling a chunk boundary, escapes included — kept deliberately far smaller than
// LEAD_BYTES because this is the one buffer that gets ANSI-stripped on every chunk, and
// stripping the full lead instead cost 18.9 s of capture on a 2.8 MB run at 512-byte
// chunks. This runs on the live PTY path; it has to stay cheap.
const SCAN_OVERLAP_BYTES = 4096;

const OPEN_TAG_RE = /<completi[a-z_]{0,12}>/i;
const CLOSE_TAG_RE = /<\/completi[a-z_]{0,12}>/i;
const CLOSE_TAG_RE_G = /<\/completi[a-z_]{0,12}>/gi;

/**
 * Cut a closed window to end at its closing tag.
 *
 * Everything after the tag is trailing TUI chrome, and it is not merely useless — it is
 * actively destructive. The verdict path RENDERS this text, and the TUI repaints its frame
 * in place, so ~6 KB of trailing redraw paints over the report that was just captured.
 * That is what turned a correctly captured #1003 into `Shipptd`: the window was right and
 * the replay simply ran six kilobytes too long.
 */
function cutAtClosingTag(text) {
  let end = -1;
  for (const match of text.matchAll(CLOSE_TAG_RE_G)) end = match.index + match[0].length;
  return end > 0 ? text.slice(0, end) : text;
}

/**
 * A capture buffer that rolls cheaply until a completion report starts, then holds it.
 *
 * The defect this replaces: the live path kept a flat 8 KB rolling tail, so whether a
 * report survived to the verdict depended on how much output happened to follow it. #1003
 * emitted a correct report and then ~6 KB of trailing TUI chrome, which pushed the opening
 * tag out of the window; the run was recorded FAILED with the truth six kilobytes out of
 * reach. A byte count cannot express "keep the report" — only a semantic bound can.
 *
 * ## Why it anchors on the LAST tag, and keeps closed windows separately
 *
 * The naive version — latch on the first opening tag, then stop discarding — is worse than
 * useless. Orbit's prompt *contains the report template*, so `<completion_report>` is
 * echoed into the PTY within the first few kilobytes of every run. A first-match latch arms
 * at 8 KB every time and degenerates into "keep the first megabyte", which is precisely
 * backwards: the report is at the END. Measured across all six fixtures, that version lost
 * the report on both runs that exceeded the ceiling.
 *
 * So the scanner re-anchors on each new opening tag, and separately remembers the most
 * recent window that actually CLOSED, recorded once at the moment of closing. A report that
 * completed is never displaced by a later repaint, and one still in flight keeps
 * accumulating under the ceiling.
 *
 * This is deliberately NOT a replacement for the rolling `stdoutTail`. That buffer feeds
 * auth-loss detection, failure sniffing and the session-result fallback, which all want
 * recent output; a held report window would be wrong for every one of them.
 */
export function createReportCaptureWindow({
  baseBytes = DEFAULT_BASE_BYTES,
  maxBytes = DEFAULT_MAX_BYTES,
  leadBytes = LEAD_BYTES,
} = {}) {
  let tail = '';        // always-current rolling fallback
  let lead = '';        // rolling last `leadBytes`, the anchor's lead-in
  let window = null;    // the report currently accumulating, from its opening tag
  let completed = null; // the most recent window that opened AND closed
  let scanCarry = '';
  let frozen = false;
  let recorded = false; // this window's close has already been banked
  let anchors = 0;

  const append = (chunk, cleanChunk = null) => {
    if (chunk == null) return;
    const text = String(chunk);
    if (!text) return;

    tail = (tail + text).slice(-baseBytes);
    lead = (lead + text).slice(-leadBytes);

    // Stripping work per chunk is bounded by the new chunk itself — never re-stripping
    // the historical carry or rolling lead.
    const clean = cleanChunk != null ? String(cleanChunk) : stripTerminalChrome(text);
    const scan = scanCarry + clean;
    scanCarry = scan.slice(-SCAN_OVERLAP_BYTES);
    const opensHere = OPEN_TAG_RE.test(scan);
    const closesHere = CLOSE_TAG_RE.test(scan);

    if (opensHere) {
      // Anchor on the rolling lead, which ends at the current position and therefore
      // contains the tag with `leadBytes` of preceding stream in front of it.
      window = lead.length > maxBytes ? lead.slice(-maxBytes) : lead;
      frozen = window.length >= maxBytes;
      recorded = false;
      anchors += 1;
    } else if (window !== null && !frozen && !recorded) {
      window += text;
      if (window.length > maxBytes) {
        // Keep the HEAD. Trimming the front would discard the opening tag that gives the
        // window its meaning, and a report is parsed from its start.
        window = window.slice(0, maxBytes);
        frozen = true;
      }
    }

    // Bank ONCE, at the moment of closing. Continuing to extend a closed window is what
    // let trailing repaints back into it.
    if (closesHere && window !== null && !recorded) {
      completed = cutAtClosingTag(window);
      recorded = true;
    }
  };

  return {
    append,
    /** The best available report text, falling back to the plain rolling tail. */
    value: () => completed || window || tail,
    get latched() { return window !== null; },
    get frozen() { return frozen; },
    /** True once a report has both opened and closed — the run reported cleanly. */
    get closed() { return completed !== null; },
    stats: () => ({
      bytes: (completed || window || tail).length,
      latched: window !== null,
      frozen,
      closed: completed !== null,
      anchors,
    }),
  };
}
