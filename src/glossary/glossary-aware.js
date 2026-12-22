// ============================================================
// Orbit Glossary — GlossaryAware segmentation core (Subtask C)
// ============================================================
//
// Pure-logic segmentation: given a string of plain text and a
// glossary matcher, return an ordered list of segments where
// each segment is either a stretch of plain text or a matched
// glossary term annotated with its entry.
//
// Per glossary-system-spec-v1.md §"Performance and Implementation
// Constraints" / §"Scan boundaries":
//   "Scanning happens at logical content chunks, not character-
//    by-character or token-by-token... A 500-word Apollo response
//    should produce a single sub-5ms scan, not continuous
//    re-scanning during streaming."
//
// And from the integration prompt:
//   "Streaming behavior: matcher runs at logical content boundaries
//    during Apollo streaming. A 'logical boundary' means: end of
//    paragraph, end of list item, end of code block, or end of
//    stream. Do NOT run the matcher mid-paragraph during streaming."
//
// This module owns the boundary heuristic. The renderer-side DOM
// walker (in src/modules/glossary-ui.js) consumes it.

const PARAGRAPH_BREAK = /\n\n+/g;
const FENCE_RE = /^```/m;

/**
 * @typedef {Object} Segment
 * @property {'text' | 'term'} kind
 * @property {string} text
 * @property {number} start  inclusive start in original text
 * @property {number} end    exclusive end in original text
 * @property {Object} [entry] glossary entry (term segments only)
 * @property {boolean} [unscanned] true for the streaming tail
 */

/**
 * Scan `text` with `matcher` and emit segments. Stable ordering: in
 * original text order, no overlaps (matcher already enforced
 * longest-match-wins).
 *
 * @param {string} text
 * @param {{scan:(t:string)=>any[]}} matcher GlossaryMatcher instance
 * @param {Object} [options]
 * @param {boolean} [options.streaming=false]
 * @param {boolean} [options.streamingDone=false] true when the stream has
 *        finished — overrides streaming truncation.
 * @returns {Segment[]}
 */
export function segmentText(text, matcher, options = {}) {
  if (typeof text !== 'string' || !text) return [];
  if (!matcher || typeof matcher.scan !== 'function') {
    return [{ kind: 'text', text, start: 0, end: text.length }];
  }

  const { streaming = false, streamingDone = false } = options;

  let scanLimit = text.length;
  if (streaming && !streamingDone) {
    scanLimit = lastSafeBoundary(text);
    if (scanLimit <= 0) {
      // No completed boundary yet — emit the whole text as one
      // unscanned segment so the renderer can show the partial
      // stream without highlighting.
      return [{ kind: 'text', text, start: 0, end: text.length, unscanned: true }];
    }
  }

  const scanText = scanLimit < text.length ? text.slice(0, scanLimit) : text;
  const matches = matcher.scan(scanText);

  /** @type {Segment[]} */
  const segments = [];
  let cursor = 0;
  for (const m of matches) {
    if (m.start > cursor) {
      segments.push({
        kind: 'text',
        text: scanText.slice(cursor, m.start),
        start: cursor,
        end: m.start,
      });
    }
    segments.push({
      kind: 'term',
      text: m.matchText,
      entry: m.entry,
      start: m.start,
      end: m.end,
    });
    cursor = m.end;
  }
  if (cursor < scanText.length) {
    segments.push({
      kind: 'text',
      text: scanText.slice(cursor),
      start: cursor,
      end: scanText.length,
    });
  }

  if (scanLimit < text.length) {
    segments.push({
      kind: 'text',
      text: text.slice(scanLimit),
      start: scanLimit,
      end: text.length,
      unscanned: true,
    });
  }

  return segments;
}

/**
 * Returns the offset of the last "safe" boundary before `text.length`
 * during streaming, meaning the offset up through which we can scan
 * without crossing a mid-paragraph cursor.
 *
 * Boundaries (in priority order):
 *   1. After the most recent paragraph break (\n\n)
 *   2. End of the most recent completed list item / line that is
 *      followed by another newline
 *   3. End of a closed fenced code block (```)
 *
 * Returns 0 if no boundary is found in the buffer (caller should not
 * scan yet during streaming).
 */
export function lastSafeBoundary(text) {
  if (typeof text !== 'string' || !text) return 0;

  // Paragraph break is the strongest signal.
  const pbMatches = [...text.matchAll(PARAGRAPH_BREAK)];
  if (pbMatches.length > 0) {
    const last = pbMatches[pbMatches.length - 1];
    return last.index + last[0].length;
  }

  // Closed fenced code block — count fences. If even, the last fence
  // closed a block; treat its newline as a boundary.
  const fenceCount = countOccurrences(text, '```');
  if (fenceCount > 0 && fenceCount % 2 === 0) {
    const lastFenceEnd = lastIndexOfAfter(text, '```');
    if (lastFenceEnd >= 0) {
      // Move past the fence and any trailing newline.
      let end = lastFenceEnd + 3;
      while (end < text.length && (text[end] === '\n' || text[end] === '\r')) end++;
      return end;
    }
  }

  // Trailing newline: if the text ends with a newline, the line above
  // is complete enough to scan.
  if (text.endsWith('\n')) return text.length;

  return 0;
}

/**
 * Returns true when `text` is at a logical boundary, meaning it's
 * safe to run the matcher even mid-stream.
 */
export function endsAtBoundary(text) {
  return lastSafeBoundary(text) === (text || '').length;
}

/**
 * Cheap content fingerprint suitable for the renderer's WeakMap cache.
 * Not cryptographically meaningful — only needs to differ when the
 * text changed. We hash length + first/last 32 chars + total char
 * sum. Collisions on real content are vanishingly rare.
 */
export function contentHash(text) {
  const s = String(text == null ? '' : text);
  const n = s.length;
  if (n === 0) return '0:0:0';
  let sum = 0;
  // Limit the loop for very long content; cap at 4096 chars walked.
  const step = Math.max(1, Math.floor(n / 4096));
  for (let i = 0; i < n; i += step) sum = (sum * 31 + s.charCodeAt(i)) | 0;
  const head = s.slice(0, 32).replace(/\s+/g, ' ');
  const tail = s.slice(Math.max(0, n - 32)).replace(/\s+/g, ' ');
  return `${n}:${sum}:${head}:${tail}`;
}

/* ------------------------------------------------------------------ */
function countOccurrences(haystack, needle) {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function lastIndexOfAfter(haystack, needle) {
  return haystack.lastIndexOf(needle);
}
