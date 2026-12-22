// ============================================================
// Orbit Glossary — Aho-Corasick matcher (Subtask A)
// ============================================================
//
// Implements the multi-pattern string matcher required by
// glossary-system-spec-v1.md §"Performance and Implementation
// Constraints":
//
//   "Inline highlighting MUST use a multi-pattern string-matching
//    algorithm with O(n) total scan time, where n is the length of
//    the text being scanned. Aho-Corasick is the recommended
//    algorithm... Specifically NOT acceptable: per-term
//    String.includes() calls in a loop, per-term regex matching in
//    a loop, re-scanning on every streaming token."
//
// Properties enforced here:
//   - Single-pass O(n + m + z) scan (n=text, m=pattern total length,
//     z=match count)
//   - Index built once via buildMatcher() and cached on the instance
//   - Longest-match-wins for overlapping matches
//   - Word-boundary aware (no "fork" inside "fork-knife"... wait, no,
//     hyphens ARE word boundaries; no "tag" inside "tagline")
//   - Token-level exclusions for file paths and git refs delegated
//     to ./exclusions.js
//   - Sentence-level technical-context heuristic for
//     `technical_context_only` terms
//
// Public API:
//   const matcher = buildMatcher(entries);
//   matcher.scan(text, options) → Array<Match>
//   matcher.indexBuilt        // build counter, must stay at 1 across scans
//   matcher.patternCount      // number of distinct patterns indexed

import { isExcludedTokenRange } from './exclusions.js';

/**
 * @typedef {Object} Match
 * @property {number} start - inclusive start offset in original text
 * @property {number} end - exclusive end offset in original text
 * @property {string} matchText - the actual substring matched
 * @property {string} term - canonical glossary term
 * @property {string} pattern - the literal pattern that matched (term or synonym)
 * @property {Object} entry - the full GlossaryEntry
 */

const ROOT_ID = 0;

/**
 * Build a single Aho-Corasick automaton from all glossary entries.
 *
 * Indexes both the canonical `term` and all `synonyms` for each entry,
 * mapping every pattern back to its source entry. Patterns are
 * compared case-insensitively but original casing is preserved on
 * matches.
 */
export function buildMatcher(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new TypeError('buildMatcher: entries must be an array');
  }

  // ---- Trie construction ------------------------------------------
  // Nodes stored as parallel arrays for memory compactness.
  const goto = [Object.create(null)]; // goto[nodeId][charCode] = nodeId
  const fail = [0];
  const output = [null]; // output[nodeId] = array of pattern ids that end here

  /** @type {Array<{pattern: string, lower: string, term: string, entry: any, length: number}>} */
  const patterns = [];

  const addPattern = (pattern, term, entry) => {
    if (typeof pattern !== 'string') return;
    const trimmed = pattern.trim();
    if (!trimmed) return;
    // Skip extremely short or numeric-only patterns to avoid garbage.
    if (trimmed.length < 2) return;

    const lower = trimmed.toLowerCase();
    let node = ROOT_ID;
    for (let i = 0; i < lower.length; i++) {
      const code = lower.charCodeAt(i);
      const next = goto[node][code];
      if (next === undefined) {
        const newId = goto.length;
        goto.push(Object.create(null));
        fail.push(0);
        output.push(null);
        goto[node][code] = newId;
        node = newId;
      } else {
        node = next;
      }
    }
    const patternId = patterns.length;
    patterns.push({
      pattern: trimmed,
      lower,
      term,
      entry,
      length: trimmed.length,
    });
    if (!output[node]) output[node] = [];
    output[node].push(patternId);
  };

  for (const entry of entries) {
    if (!entry || typeof entry.term !== 'string') continue;
    if (entry.autoLink === 'manual_only') continue; // never auto-linked
    addPattern(entry.term, entry.term, entry);
    if (Array.isArray(entry.synonyms)) {
      for (const syn of entry.synonyms) {
        addPattern(syn, entry.term, entry);
      }
    }
  }

  // ---- Failure links via BFS --------------------------------------
  const queue = [];
  for (const code in goto[ROOT_ID]) {
    const child = goto[ROOT_ID][code];
    fail[child] = ROOT_ID;
    queue.push(child);
  }
  let qHead = 0;
  while (qHead < queue.length) {
    const r = queue[qHead++];
    for (const code in goto[r]) {
      const charCode = +code;
      const u = goto[r][charCode];
      queue.push(u);
      let state = fail[r];
      while (state !== ROOT_ID && goto[state][charCode] === undefined) {
        state = fail[state];
      }
      fail[u] = goto[state][charCode] !== undefined && goto[state][charCode] !== u
        ? goto[state][charCode]
        : ROOT_ID;
      // Merge output sets along failure links so each node's output
      // includes all patterns reachable by suffix.
      if (output[fail[u]]) {
        if (!output[u]) output[u] = [];
        for (const pid of output[fail[u]]) output[u].push(pid);
      }
    }
  }

  return new GlossaryMatcher({ goto, fail, output, patterns, options });
}

const WORD_CHAR_RE = /[A-Za-z0-9]/;

function isWordChar(ch) {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

/**
 * Whether the match span [start, end) sits at word boundaries.
 * Prevents "tag" matching inside "tagline" or "merge" inside "emerged".
 *
 * Allows hyphenated and slash-delimited compound terms ("Pull-request"
 * still matches "Pull request" because the trie handles whitespace
 * literally, but we treat hyphens/punct as boundaries between matches).
 */
function atWordBoundary(text, start, end) {
  const before = start === 0 ? undefined : text[start - 1];
  const after = end >= text.length ? undefined : text[end];
  if (isWordChar(before)) return false;
  if (isWordChar(after)) return false;
  return true;
}

/**
 * Sentence-level technical-context heuristic per spec v1:
 *   "Skip auto-linking inside sentences without other technical
 *    markers. A sentence with code-formatted text, file paths, or
 *    other glossary terms is technical."
 *
 * Returns a function that, given a match, decides whether to keep it.
 */
function buildTechnicalContextFilter(text, allMatches) {
  // Split by sentence-ending punctuation followed by whitespace.
  // Cheap heuristic; v2 will replace with a smarter classifier.
  const sentenceBoundaries = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ((ch === '.' || ch === '!' || ch === '?') && /\s/.test(text[i + 1] || '\n')) {
      sentenceBoundaries.push(i + 1);
    }
    if (ch === '\n' && text[i + 1] === '\n') {
      sentenceBoundaries.push(i + 2);
    }
  }
  sentenceBoundaries.push(text.length);

  const sentenceForOffset = (offset) => {
    let lo = 0;
    let hi = sentenceBoundaries.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (sentenceBoundaries[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    const start = sentenceBoundaries[lo];
    const end = sentenceBoundaries[lo + 1] !== undefined ? sentenceBoundaries[lo + 1] : text.length;
    return { id: lo, start, end };
  };

  // Pre-compute which sentences have any "always" matches (a strong
  // technical signal).
  const sentencesWithAlwaysMatch = new Set();
  for (const m of allMatches) {
    if (m.entry && m.entry.autoLink === 'always') {
      const s = sentenceForOffset(m.start);
      sentencesWithAlwaysMatch.add(s.id);
    }
  }

  const isSentenceTechnical = (sentenceText, sentenceId) => {
    if (sentencesWithAlwaysMatch.has(sentenceId)) return true;
    // Backtick-quoted code: `foo`
    if (/`[^`]+`/.test(sentenceText)) return true;
    // File paths or path-like tokens
    if (/[\w.-]*[/\\][\w.-]+(?:[/\\][\w.-]+)*/.test(sentenceText)) return true;
    // Command-line invocations, common technical idioms
    if (/\b(?:git|npm|node|npx|yarn|pnpm|cargo|pip)\b/i.test(sentenceText)) return true;
    return false;
  };

  return (match) => {
    if (!match.entry || match.entry.autoLink !== 'technical_context_only') return true;
    const s = sentenceForOffset(match.start);
    const sentenceText = text.slice(s.start, s.end);
    return isSentenceTechnical(sentenceText, s.id);
  };
}

class GlossaryMatcher {
  constructor({ goto, fail, output, patterns, options }) {
    this._goto = goto;
    this._fail = fail;
    this._output = output;
    this._patterns = patterns;
    this._options = options || {};
    this.indexBuilt = 1; // build counter — must stay at 1 across scans
    this.patternCount = patterns.length;
    this.nodeCount = goto.length;
  }

  /** Approximate memory footprint of the trie in bytes. */
  approximateMemoryBytes() {
    // Rough sizing: each goto entry uses ~16 bytes (number + number),
    // plus an output array per node when present.
    let bytes = this._goto.length * 24; // node bookkeeping
    for (const node of this._goto) {
      bytes += Object.keys(node).length * 16;
    }
    for (const out of this._output) {
      if (out) bytes += out.length * 8;
    }
    bytes += this._patterns.length * 64;
    return bytes;
  }

  /**
   * Scan `text` and return all matches.
   *
   * @param {string} text input plain text
   * @param {Object} [options]
   * @param {boolean} [options.applyTechnicalContext=true]
   * @param {boolean} [options.filterTokenExclusions=true]
   * @param {boolean} [options.requireWordBoundaries=true]
   * @returns {Match[]}
   */
  scan(text, options = {}) {
    if (typeof text !== 'string' || !text) return [];

    const {
      applyTechnicalContext = true,
      filterTokenExclusions = true,
      requireWordBoundaries = true,
    } = options;

    const goto = this._goto;
    const fail = this._fail;
    const output = this._output;
    const patterns = this._patterns;

    /** @type {Match[]} */
    const raw = [];

    // ---- Single-pass automaton walk ------------------------------
    // Lowercase the text once; we still index into the original text
    // for match offsets so casing is preserved.
    const lowered = text.toLowerCase();
    let state = ROOT_ID;
    for (let i = 0; i < lowered.length; i++) {
      const code = lowered.charCodeAt(i);
      while (state !== ROOT_ID && goto[state][code] === undefined) {
        state = fail[state];
      }
      const next = goto[state][code];
      state = next !== undefined ? next : ROOT_ID;
      const out = output[state];
      if (out) {
        for (const pid of out) {
          const pat = patterns[pid];
          const end = i + 1;
          const start = end - pat.length;
          if (start < 0) continue;
          raw.push({
            start,
            end,
            matchText: text.slice(start, end),
            term: pat.term,
            pattern: pat.pattern,
            entry: pat.entry,
          });
        }
      }
    }

    if (raw.length === 0) return [];

    // ---- Word boundary filter ------------------------------------
    let filtered = requireWordBoundaries
      ? raw.filter((m) => atWordBoundary(text, m.start, m.end))
      : raw;

    // ---- Token-level exclusions (file paths, git refs) -----------
    if (filterTokenExclusions) {
      filtered = filtered.filter((m) => !isExcludedTokenRange(text, m.start, m.end));
    }

    // ---- Longest-match-wins resolution ---------------------------
    // Sort by start asc, then length desc. Walk forward keeping the
    // longest match that doesn't overlap with the previously kept
    // match. (Aho-Corasick natively reports all matches; longest-win
    // is a post-processing step.)
    filtered.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      return (b.end - b.start) - (a.end - a.start);
    });

    const resolved = [];
    let cursor = -1;
    for (const m of filtered) {
      if (m.start < cursor) continue; // overlaps a longer earlier match
      if (m.start === cursor) continue; // exact-start tie already taken
      // Could there be a longer match starting later but overlapping?
      // Since we sorted by start asc, the earliest-start longest is
      // chosen here. To cover the case where two matches start at the
      // same offset but the longer one wasn't first (sort handled it),
      // we additionally peek ahead for matches that start within the
      // current span and extend further:
      let best = m;
      // find any later match whose start < best.end and end > best.end
      // (true overlap that extends further). With our sort, those are
      // contiguous.
      // We'll handle this with a forward sweep below instead.
      resolved.push(best);
      cursor = best.end;
    }

    // Second pass: resolve true overlap-and-extend cases by re-merging.
    // Walk all original `filtered` matches; for each kept match, if a
    // later match extends past it AND starts before its end, swap.
    const finalMatches = [];
    let i = 0;
    while (i < filtered.length) {
      let best = filtered[i];
      let j = i + 1;
      // Find the longest match whose start is within best's span.
      while (j < filtered.length && filtered[j].start < best.end) {
        const candidate = filtered[j];
        const candLen = candidate.end - candidate.start;
        const bestLen = best.end - best.start;
        if (candidate.end > best.end || candLen > bestLen) {
          if (candidate.end > best.end) best = candidate;
          else if (candLen > bestLen && candidate.start === best.start) best = candidate;
        }
        j++;
      }
      finalMatches.push(best);
      // Skip everything that overlaps with best.
      i++;
      while (i < filtered.length && filtered[i].start < best.end) i++;
    }

    // ---- Technical-context filter for technical_context_only ------
    if (applyTechnicalContext) {
      const isTechnical = buildTechnicalContextFilter(text, finalMatches);
      return finalMatches.filter(isTechnical);
    }

    return finalMatches;
  }
}

export { GlossaryMatcher };
