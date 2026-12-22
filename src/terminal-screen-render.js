import xtermHeadless from '@xterm/headless';

const { Terminal: HeadlessTerminal } = xtermHeadless;

// Worker PTYs are spawned at 220x50 (`_agentPtyImpl.spawn`, src/server.js). Replaying a
// transcript at a different WIDTH re-wraps every line, so cols must match the producer or
// the rendered screen is a different document to the one the agent drew.
export const WORKER_PTY_COLS = 220;
export const WORKER_PTY_ROWS = 50;

// Bytes fed to the emulator per snapshot. Smaller keeps more repainted-away content, at
// linear cost. 4 KB replays a 1 MB window in roughly 300 ms — measured against the #1003
// and #1005 fixtures.
const DEFAULT_CHUNK_BYTES = 4096;

// Ceiling on the reconstructed document. 1 MB of 220-col PTY output renders to ~11k lines,
// so this is generous headroom that still bounds a pathological transcript.
const MAX_DOCUMENT_LINES = 60000;

// Hard ceiling on replay input, independent of any caller's window.
const MAX_REPLAY_BYTES = 4 * 1024 * 1024;

/**
 * True when `text` carries escapes that MOVE the cursor rather than merely style it.
 *
 * This is the discriminator for whether stripping is safe. Deleting a colour code loses
 * nothing; deleting `\x1b[10;5H` silently merges repositioned text onto one line — the
 * defect that turned #1003's `Shipped` into `Shipped6#` and its `COMMIT:` into `CMMIT:`.
 * Absolute positioning (H/f), relative moves (A/B/C/D/E/F/G), erases (J/K) and bare
 * carriage returns all repaint in place.
 */
export function hasCursorPositioningEscapes(text) {
  const s = String(text ?? '');
  return /\x1b\[[0-9;]*[HfABCDEFGJK]/.test(s) || /\r(?!\n)/.test(s);
}

function readFrame(term) {
  const buffer = term?.buffer?.active;
  if (!buffer) return [];
  const lines = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    lines.push(line ? line.translateToString(true) : '');
  }
  // Trailing blank rows are unused viewport, never content.
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines;
}

/**
 * Append the parts of `frame` that the document does not already end with.
 *
 * Consecutive frames overlap heavily — the TUI redraws a mostly-unchanged screen — so the
 * longest suffix of `doc` that is also a prefix of `frame` is the seam. Cost is bounded by
 * frame height (50), not document length.
 */
function mergeFrame(doc, frame) {
  if (!frame.length) return;
  if (!doc.length) { doc.push(...frame); return; }
  let seam = 0;
  for (let k = Math.min(doc.length, frame.length); k > 0; k--) {
    let matches = true;
    for (let i = 0; i < k; i++) {
      if (doc[doc.length - k + i] !== frame[i]) { matches = false; break; }
    }
    if (matches) { seam = k; break; }
  }
  for (let i = seam; i < frame.length; i++) doc.push(frame[i]);
}

/**
 * Replay PTY bytes through a display-less terminal and return what the agent actually
 * DREW, as plain text.
 *
 * This is the category 2 primitive. The verdict path previously read regex-stripped text,
 * which deletes cursor moves instead of applying them and corrupts the very fields the
 * verdict depends on. Rendering applies them. It mirrors the in-tree `_renderClaudeScreen`
 * pattern (server.js) but operates on a stored transcript rather than a live session.
 *
 * Why progressive rather than one write-then-read: the Claude TUI repaints its 50-row
 * frame in place and never scrolls (`baseY` stays 0 across a whole session), so xterm's
 * scrollback captures nothing and a single final snapshot returns only the last frame.
 * A report taller than the viewport — #1003's is ~30 lines of NOTES alone — has its
 * opening tag and STATUS overwritten before the transcript ends. Snapshotting as the
 * replay advances and stitching frames at their overlap reconstructs the scrollback the
 * application painted away. This is what recovers #1003's true `Shipped` / `6e127b2`.
 *
 * Asynchronous because `@xterm/headless` parses writes off the caller's stack; there is no
 * synchronous drain. Resolves to `null` — never throws — when rendering is impossible, so
 * callers can fall back to the stripped-text path.
 */
export async function renderTerminalScreen(text, {
  cols = WORKER_PTY_COLS,
  rows = WORKER_PTY_ROWS,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  maxBytes = MAX_REPLAY_BYTES,
  maxLines = MAX_DOCUMENT_LINES,
} = {}) {
  const source = String(text ?? '');
  if (!source) return null;
  const payload = source.length > maxBytes ? source.slice(-maxBytes) : source;
  const step = Math.max(512, Math.floor(Number(chunkBytes) || DEFAULT_CHUNK_BYTES));

  let term = null;
  try {
    // A little scrollback covers a burst that scrolls more than one viewport inside a
    // single chunk; the frame merge dedups the overlap. Kept small because each frame is
    // compared against the document tail, so frame height drives merge cost.
    term = new HeadlessTerminal({ cols, rows, scrollback: 200, allowProposedApi: true });
    const doc = [];
    for (let offset = 0; offset < payload.length; offset += step) {
      const slice = payload.slice(offset, offset + step);
      // eslint-disable-next-line no-await-in-loop -- writes must be ordered and drained
      await new Promise((resolve, reject) => {
        try { term.write(slice, resolve); } catch (err) { reject(err); }
      });
      mergeFrame(doc, readFrame(term));
      if (doc.length > maxLines) {
        // Keep the TAIL: the completion report is emitted at the end of a run.
        doc.splice(0, doc.length - maxLines);
      }
    }
    return doc.join('\n');
  } catch {
    return null;
  } finally {
    try { term?.dispose?.(); } catch { /* fail-open teardown */ }
  }
}
