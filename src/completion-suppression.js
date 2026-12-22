// Deterministic, node-independent completion suppression + next-number resolution.
//
// Why this exists (#6519): HereForIt's completion history diverged between the
// Mac and the PC. The two nodes returned different totals (1764 vs 1919) and
// different next numbers (1599 vs 1454) from the SAME endpoint against the SAME
// git history, because suppression was resolved differently per surface:
//
//   - `prompt-number-correction-ledger.js` derives ranges from the repo ledger
//     file PLUS the machine-local config (`suppressedNumberRanges`).
//   - #6517 added a THIRD source, the `prompt_number_corrections` DB mirror,
//     but wired it into only two of the Completions view's paths (and that
//     commit never reached master).
//   - The MCP completions tool read only the first source; the dashboard's
//     first-paint, fast-first-paint, direct-lookup and refresh paths each
//     applied a different subset.
//
// The result was source-dependent and node-dependent suppression: an entry
// suppressed on one path stayed visible on another, and a failed smoke-test
// queue stub that survived one path went on to set `nextNumber`.
//
// Single-choke-point rule: this module merges EVERY suppression source into one
// normalized range set, and exposes ONE filter that every completion source
// (projection entries, completion-log spine, archive overlays, other-node
// entries, local queue stubs) must pass through BEFORE anything is counted,
// sorted, paginated, focused, or used to derive a next number. Suppression is a
// presentation/numbering rule only — no historical record is ever deleted.

import { _isSuppressed } from './completion-projection.js';

/**
 * Normalize an arbitrary list of `[start, end]` pairs into sorted, deduped,
 * coalesced integer ranges. Invalid shapes are dropped, never guessed.
 * @param {Array<Array<number>>} ranges
 * @returns {Array<[number, number]>}
 */
export function normalizeSuppressedRanges(ranges) {
  const clean = [];
  for (const range of Array.isArray(ranges) ? ranges : []) {
    if (!Array.isArray(range) || range.length !== 2) continue;
    const start = Number(range[0]);
    const end = Number(range[1]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
    if (start < 1 || end < start) continue;
    clean.push([start, end]);
  }
  if (!clean.length) return [];
  clean.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [clean[0]];
  for (const [start, end] of clean.slice(1)) {
    const tail = merged[merged.length - 1];
    // Coalesce overlapping AND adjacent ranges so [1,2],[3,4] becomes [1,4].
    // Adjacency matters: it keeps the signature stable regardless of which
    // source contributed which fragment, which is what makes two nodes with
    // differently-split-but-equivalent ledgers produce an identical result.
    if (start <= tail[1] + 1) tail[1] = Math.max(tail[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * Merge every suppression source into one canonical range set.
 *
 * All sources are additive: suppression is a retraction, and a retraction
 * recorded on ANY authority must hold everywhere. Taking the union is what
 * makes the outcome node-independent — a node missing one source can only ever
 * under-suppress, and the union removes that asymmetry once the sources are
 * present. Ordering and splitting of the inputs cannot change the output.
 *
 * @param {object} opts
 * @param {object|null} opts.correctionState  `projectPromptNumberCorrectionState()` output
 *                                            (repo ledger + legacy config).
 * @param {Array<Array<number>>} opts.mirrorRanges  ranges derived from the DB mirror.
 * @param {Array<Array<number>>} opts.extraRanges   any additional caller-supplied ranges.
 * @returns {Array<[number, number]>}
 */
export function mergeSuppressionSources({
  correctionState = null,
  mirrorRanges = [],
  extraRanges = [],
} = {}) {
  return normalizeSuppressedRanges([
    ...(correctionState?.suppressedRanges || []),
    ...(Array.isArray(mirrorRanges) ? mirrorRanges : []),
    ...(Array.isArray(extraRanges) ? extraRanges : []),
  ]);
}

/**
 * A stable signature for a merged range set. Two nodes that agree on
 * suppression produce the same string, so caches and cross-node assertions can
 * compare cheaply.
 * @param {Array<Array<number>>} ranges
 * @returns {string}
 */
export function suppressionSignature(ranges) {
  return JSON.stringify(normalizeSuppressedRanges(ranges));
}

/**
 * Every label a single completion entry can be addressed by. A suppressed
 * number must disappear no matter which of its labels a surface happens to
 * render — the canonical number, the raw pre-renumber label, or a suffix
 * variant like "1594~2" / "1594b" (the legacy duplicate shape).
 * @param {object} entry
 * @returns {string[]}
 */
function entryLabels(entry) {
  const labels = [];
  for (const value of [entry?.number, entry?.originalNumber, entry?.rawNumber, entry?.canonicalNumber]) {
    const label = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
    if (label) labels.push(label);
  }
  return labels;
}

/**
 * Is this entry suppressed by the merged ranges? Checks every label the entry
 * carries, so a duplicate recorded under a suffixed variant is suppressed with
 * its base number.
 * @param {object} entry
 * @param {Array<Array<number>>} ranges
 * @returns {boolean}
 */
export function isEntrySuppressed(entry, ranges) {
  if (!ranges || !ranges.length) return false;
  for (const label of entryLabels(entry)) {
    if (_isSuppressed(label, ranges)) return true;
  }
  return false;
}

/**
 * THE choke point. Drop every suppressed entry from a completion list,
 * regardless of which source produced it (projection, completion-log spine,
 * archive overlay, another node's spine entry, or a local queue stub).
 *
 * Call this BEFORE counting, sorting, paginating, focusing, or deriving a next
 * number — never after. Returns the input array unchanged when nothing is
 * suppressed so the common path allocates nothing.
 *
 * @param {Array<object>} entries
 * @param {Array<Array<number>>} ranges
 * @returns {Array<object>}
 */
export function filterSuppressedCompletionEntries(entries, ranges) {
  const list = Array.isArray(entries) ? entries : [];
  if (!ranges || !ranges.length) return list;
  return list.filter(entry => !isEntrySuppressed(entry, ranges));
}

/**
 * Derive the next prompt number from the AUTHORITATIVE project sequence rather
 * than from the maximum visible or historical label.
 *
 * Precedence:
 *   1. the durable assignment counter (`prompt_number_assignment_counters`) —
 *      the reseat-managed sequence that actually hands numbers out;
 *   2. the suppression-filtered completion spine + 1.
 *
 * Why tier 2 is the spine and NOT the local assignment high-water mark: the
 * `prompt_number_assignments` table is node-local. HereForIt's Mac holds rows
 * for 3800/1447/1454 that the other node does not, so deriving from it would
 * reintroduce exactly the node-dependent answer this change removes. The
 * completion-log spine is committed to the project repository, so it is
 * byte-identical on every clone — it is the only cross-node-durable fallback.
 *
 * Suppressed numbers are excluded from tier 2. That is deliberately the ONLY
 * exclusion: a failed attempt still spends its number (reissuing it would
 * collide), so HereForIt's failed smoke-test stubs #1595–#1598 are kept out
 * because they fall inside the project's suppressed range — not because they
 * failed. Restoring correct suppression is what turns 1599 back into 1454.
 *
 * @param {object} opts
 * @param {{nextNumber: number|null}|null} opts.counterState
 * @param {Array<object>} opts.entries       completion entries (spine + local)
 * @param {Array<Array<number>>} opts.ranges merged suppression ranges
 * @param {(entries: Array<object>) => number} opts.fallbackFn  spine derivation
 * @returns {{nextNumber: number, source: string}}
 */
export function resolveNextPromptNumber({
  counterState = null,
  entries = [],
  ranges = [],
  fallbackFn = null,
} = {}) {
  const counter = Number(counterState?.nextNumber);
  if (Number.isSafeInteger(counter) && counter > 0) {
    return { nextNumber: counter, source: 'authority-counter' };
  }
  // No durable counter for this project yet: fall back to the replicated spine,
  // with suppression applied first.
  const usable = filterSuppressedCompletionEntries(entries, ranges);
  const fallback = typeof fallbackFn === 'function' ? Number(fallbackFn(usable)) : 1;
  return {
    nextNumber: Number.isSafeInteger(fallback) && fallback > 0 ? fallback : 1,
    source: 'completion-spine',
  };
}
