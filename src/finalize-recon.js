// src/finalize-recon.js — Pipeline finalization Phase 1b (#2981a)
//
// OBSERVE-ONLY parity instrument. Pure helpers for the report-only
// reconciliation sweep that compares the would-be verdict computed from a run's
// result file (`.orbit/runs/<queueRowId>.result.json`, written by #2975) against
// the verdict the LEGACY finalizer actually recorded. Nothing here mutates a
// queue row, a completion-log entry, or queue state — the sweep only reads and
// classifies so Phase-2 finalizeRun can be validated BEFORE it is allowed to
// decide anything.
//
// The would-be status/commit are computed by calling the canonical pure
// finalization decider, then adapted into the report-only comparison shape.

import { computeFinalVerdict, resolveAttributedCommit } from './queue-finalization.js';

export const RESULT_FILE_EPOCH = 5360;
export const DEFAULT_FINALIZE_RECON_LIMIT = 200;

// Commit tokens that mean "no commit was attributed" across both the result file
// (resolveAttributedCommit returns null → we store 'none') and the legacy log
// (`**Commit:** none`, `(none)`, `(pending)`, etc.).
const NO_COMMIT_TOKENS = new Set([
  '', 'none', '(none)', 'n/a', 'pending', '(pending)', 'no commit detected',
]);

/**
 * Map a result file to the raw runner status Phase-2 finalizeRun would start
 * from, BEFORE deriveCompletionStatus adjusts it. Mirrors the runner's terminal
 * mapping: a pending question → needs_input; a signal or non-zero exit → failed;
 * otherwise completed.
 * @param {object|null} result
 * @returns {'completed'|'failed'|'needs_input'}
 */
export function rawStatusFromResult(result) {
  if (result && result.needsInput && result.needsInput.pending) return 'needs_input';
  if (result && result.signal) return 'failed';
  const code = result ? result.exitCode : null;
  if (typeof code === 'number' && Number.isFinite(code) && code !== 0) return 'failed';
  return 'completed';
}

/**
 * Canonicalize a status — raw token ('completed'), runner status ('partial'),
 * or a logged label/icon ('✅ Shipped', '⚠️ Partial') — to a single comparison
 * bucket. needs_input collapses into the 'partial' (⚠️) bucket because the
 * compact log cannot distinguish them; the needsInput field is compared
 * separately so that real difference is never lost.
 * @param {string} status
 * @returns {'completed'|'partial'|'failed'|'cancelled'|'unknown'}
 */
export function statusCanonical(status) {
  const s = String(status || '').toLowerCase();
  if (!s) return 'unknown';
  if (s.includes('✅') || /shipped|completed/.test(s)) return 'completed';
  if (s.includes('❌') || /failed/.test(s)) return 'failed';
  if (s.includes('🚫') || /cancelled/.test(s)) return 'cancelled';
  if (s.includes('⚠') || /partial|needs.?input/.test(s)) return 'partial';
  return 'unknown';
}

/**
 * Normalize a commit token for equivalence comparison.
 * @param {string|null} commit
 * @returns {string} lowercased hash, or '' for any no-commit sentinel
 */
export function normalizeCommitToken(commit) {
  const v = String(commit == null ? '' : commit).trim().replace(/^\(|\)$/g, '').toLowerCase();
  return NO_COMMIT_TOKENS.has(v) ? '' : v;
}

/**
 * Compare a legacy-logged commit (often an 8-char short hash) with a would-be
 * commit (a full hash from the result file's commit range). Prefix-tolerant so
 * `abc12345` matches `abc12345def...`.
 * @param {string|null} legacy
 * @param {string|null} wouldBe
 * @returns {boolean}
 */
export function commitsEquivalent(legacy, wouldBe) {
  const a = normalizeCommitToken(legacy);
  const b = normalizeCommitToken(wouldBe);
  if (!a && !b) return true;       // both no-commit
  if (!a || !b) return false;      // one has a commit, the other doesn't
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/**
 * Compute the would-be verdict from a result file using the canonical pure
 * finalization decider. The sweep only has prompt number and started_at today,
 * so audit-artifact verification that depends on prompt content/projectPath
 * cannot run from this adapter.
 *
 * @param {object} a
 * @param {object|null} a.result            parsed result-file object (schemaVersion 1)
 * @param {string|number} a.promptNumber
 * @param {string|null} [a.spawnTimeIso]    prompts.started_at (for the run-window tier)
 * @returns {Promise<{status:string, commit:string, needsInputPending:boolean}>}
 */
export async function computeWouldBeVerdict({
  result,
  promptNumber,
  spawnTimeIso = null,
  isClaimedByOther = () => false,
  isTagOwnerKnown = () => false,
}) {
  const finalVerdict = await computeFinalVerdict({
    result,
    prompt: {
      number: promptNumber,
      startedAt: spawnTimeIso,
    },
    isClaimedByOther,
    isTagOwnerKnown,
  });
  return {
    status: finalVerdict.status,
    commit: finalVerdict.attributedCommit,
    needsInputPending: !!(result && result.needsInput && result.needsInput.pending),
  };
}

/**
 * Diff a would-be verdict against the legacy-recorded verdict. Returns one entry
 * per DIFFERING field; an empty array means full agreement (a `match`).
 *
 * @param {object} a
 * @param {{status:string, commit:string, needsInputPending:boolean}} a.wouldBe
 * @param {{status:string, commit:string|null, needsInputPending:boolean}} a.legacy
 *        legacy.commit === null means "not determinable" → the commit field is skipped.
 * @returns {Array<{field:'status'|'commit'|'needsInput', legacy:any, result:any}>}
 */
export function compareVerdict({ wouldBe, legacy }) {
  const diffs = [];
  if (statusCanonical(wouldBe.status) !== statusCanonical(legacy.status)) {
    diffs.push({ field: 'status', legacy: legacy.status, result: wouldBe.status });
  }
  if (legacy.commit !== null && !commitsEquivalent(legacy.commit, wouldBe.commit)) {
    diffs.push({ field: 'commit', legacy: legacy.commit, result: wouldBe.commit });
  }
  if (!!legacy.needsInputPending !== !!wouldBe.needsInputPending) {
    diffs.push({ field: 'needsInput', legacy: !!legacy.needsInputPending, result: !!wouldBe.needsInputPending });
  }
  return diffs;
}

/**
 * Classify a single row's parity outcome.
 *   - superseded row    → 'superseded' (retry attempt, excluded from scoring)
 *   - result absent      → 'absent'  (coverage gap, NOT a divergence)
 *   - present, no diffs  → 'match'
 *   - present, ≥1 diff   → 'divergent'
 * @param {object} a
 * @param {{authoritative?:boolean}} [a.annotation]
 * @param {boolean} a.resultPresent
 * @param {Array} [a.diffs]
 * @returns {'superseded'|'absent'|'match'|'divergent'}
 */
export function classifyFinalizeRecon({ resultPresent, diffs = [], annotation = null }) {
  if (annotation && annotation.authoritative === false) return 'superseded';
  if (!resultPresent) return 'absent';
  return diffs.length ? 'divergent' : 'match';
}

/**
 * Detect duplicated completion-log prompt entries without mutating the input.
 * Completion-log parser callers pass entries newest-first, so the first-written
 * authoritative entry for a duplicated prompt is the lowest chronological entry:
 * the highest array index within that prompt's group.
 *
 * @param {Array<object>} logEntries
 * @returns {Map<string,{authoritativeEntry:object,duplicateEntries:Array<object>}>}
 */
export function detectDuplicateLogEntries(logEntries) {
  const groups = new Map();
  for (let index = 0; index < (Array.isArray(logEntries) ? logEntries.length : 0); index++) {
    const entry = logEntries[index];
    const promptNumber = String(entry?.prompt_number ?? entry?.promptNumber ?? entry?.number ?? '')
      .replace(/^#/, '')
      .trim()
      .toLowerCase();
    if (!promptNumber) continue;
    if (!groups.has(promptNumber)) groups.set(promptNumber, []);
    groups.get(promptNumber).push({ entry, index });
  }

  const duplicates = new Map();
  for (const [promptNumber, group] of groups) {
    if (group.length <= 1) continue;
    const ordered = [...group].sort((a, b) => a.index - b.index);
    duplicates.set(promptNumber, {
      authoritativeEntry: ordered[ordered.length - 1].entry,
      duplicateEntries: ordered.slice(0, -1).map(item => item.entry),
    });
  }
  return duplicates;
}

function rowId(row) {
  return Number(row && row.id);
}

function promptKey(row) {
  return String((row && row.prompt_number) || '').trim();
}

function isTerminalSuccess(row) {
  return String((row && row.status) || '').trim().toLowerCase() === 'completed';
}

/**
 * Group selected rows by exact prompt_number string and mark the authoritative
 * attempt. A shipped/completed row wins over a later failed retry; otherwise the
 * highest queue-row id wins.
 * @param {Array<object>} rows
 * @returns {Map<number,{authoritative:boolean,supersededBy:number|null,promptNumber:string}>}
 */
export function annotateFinalizeReconAttempts(rows) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = rowId(row);
    const key = promptKey(row);
    if (!Number.isFinite(id) || !key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const annotations = new Map();
  for (const [key, group] of groups) {
    const successes = group.filter(isTerminalSuccess);
    const candidates = successes.length ? successes : group;
    const authoritativeRow = candidates.reduce((best, row) => {
      if (!best) return row;
      return rowId(row) > rowId(best) ? row : best;
    }, null);
    const authoritativeId = rowId(authoritativeRow);
    for (const row of group) {
      const id = rowId(row);
      annotations.set(id, {
        authoritative: id === authoritativeId,
        supersededBy: id === authoritativeId ? null : authoritativeId,
        promptNumber: key,
      });
    }
  }
  return annotations;
}

function normalizeResultLookup(resultByRowId) {
  if (resultByRowId instanceof Map) return resultByRowId;
  const out = new Map();
  if (resultByRowId && typeof resultByRowId === 'object') {
    for (const [k, v] of Object.entries(resultByRowId)) out.set(Number(k), v);
  }
  return out;
}

function normalizeHash(hash) {
  return String(hash || '').trim();
}

function normalizeSpawnTime(value) {
  if (!value) return null;
  const text = String(value);
  return /Z|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`;
}

function taggedPromptNumber(message) {
  const match = String(message || '').match(/(?:^|\W)(?:Prompt\s*#|#)(\d+[a-z]*)(?![a-z\d])/i);
  return match ? match[1].toLowerCase() : null;
}

function commitSourceRank(source) {
  if (source === 'confirmed') return 4;
  if (source === 'tag') return 3;
  if (source === 'run-window') return 2;
  return 0;
}

/**
 * Build the batch-level commit ownership index used by the observe-only sweep.
 * Commits are claimed once, by the row selected through the same attribution
 * precedence as resolveAttributedCommit.
 *
 * @param {object} a
 * @param {Array<object>} a.rows
 * @param {Map<number,object>|object} a.resultByRowId
 * @returns {{
 *   claimsByHash: Map<string,{rowId:number,promptNumber:string,hash:string,source:string,tagOwnerKnown:boolean}>,
 *   tagOwnersByHash: Map<string,string>,
 *   knownPromptNumbers: Set<string>
 * }}
 */
export function buildFinalizeReconClaimIndex({ rows, resultByRowId }) {
  const results = normalizeResultLookup(resultByRowId);
  const claimsByHash = new Map();
  const tagOwnersByHash = new Map();
  const knownPromptNumbers = new Set();

  for (const row of Array.isArray(rows) ? rows : []) {
    const key = promptKey(row);
    if (key) knownPromptNumbers.add(key.toLowerCase());
  }

  for (const row of Array.isArray(rows) ? rows : []) {
    const id = rowId(row);
    const key = promptKey(row);
    const result = results.get(id);
    if (!Number.isFinite(id) || !key || !result) continue;
    const commitsOldestFirst = Array.isArray(result.commits) ? result.commits : [];
    for (const commit of commitsOldestFirst) {
      const hash = normalizeHash(commit && commit.hash);
      const tag = taggedPromptNumber(commit && commit.message);
      if (hash && tag) tagOwnersByHash.set(hash, tag);
    }

    const recentNewestFirst = [...commitsOldestFirst].reverse();
    const spawnTimeIso = normalizeSpawnTime(row.started_at);
    const attr = resolveAttributedCommit({
      promptNumber: key,
      launchAttemptId: row.launch_attempt_id,
      recentCommits: recentNewestFirst,
      spawnTimeIso: spawnTimeIso || (commitsOldestFirst.length ? commitsOldestFirst[0]?.committedAt : null),
      isClaimedByOther: () => false,
      isTagOwnerKnown: (value) => knownPromptNumbers.has(String(value || '').trim().toLowerCase()),
    });
    const hash = normalizeHash(attr && attr.hash);
    if (!hash) continue;
    const candidate = {
      rowId: id,
      promptNumber: key,
      hash,
      source: attr.source,
      tagOwnerKnown: tagOwnersByHash.has(hash),
    };
    const existing = claimsByHash.get(hash);
    if (!existing || commitSourceRank(candidate.source) > commitSourceRank(existing.source)) {
      claimsByHash.set(hash, candidate);
    }
  }

  return { claimsByHash, tagOwnersByHash, knownPromptNumbers };
}

/**
 * Create canonical verdict callbacks for one row from a batch claim index.
 * @param {object} claimIndex
 * @param {number|string} currentRowId
 */
export function finalizeReconCallbacksForRow(claimIndex, currentRowId) {
  const id = Number(currentRowId);
  const claimsByHash = claimIndex?.claimsByHash instanceof Map ? claimIndex.claimsByHash : new Map();
  const tagOwnersByHash = claimIndex?.tagOwnersByHash instanceof Map ? claimIndex.tagOwnersByHash : new Map();
  const knownPromptNumbers = claimIndex?.knownPromptNumbers instanceof Set ? claimIndex.knownPromptNumbers : new Set();
  return {
    isClaimedByOther(hash) {
      const claim = claimsByHash.get(normalizeHash(hash));
      return !!claim && Number(claim.rowId) !== id;
    },
    isTagOwnerKnown(value) {
      const text = String(value || '').trim().toLowerCase();
      return tagOwnersByHash.has(normalizeHash(value)) || knownPromptNumbers.has(text);
    },
  };
}

/**
 * A legacy completion-log commit that is owned by a sibling retry should not be
 * scored as this authoritative row's missing-commit divergence.
 * @param {object} a
 * @param {object} a.row
 * @param {string|null} a.legacyCommit
 * @param {Map<number,{promptNumber:string}>} a.annotations
 * @param {object} a.claimIndex
 */
export function legacyCommitClaimedBySibling({ row, legacyCommit, annotations, claimIndex }) {
  const normalizedLegacy = normalizeCommitToken(legacyCommit);
  if (!normalizedLegacy) return false;
  const rowAnnotation = annotations instanceof Map ? annotations.get(rowId(row)) : null;
  const claim = claimIndex?.claimsByHash instanceof Map
    ? [...claimIndex.claimsByHash.values()].find((entry) => commitsEquivalent(entry.hash, normalizedLegacy))
    : null;
  if (!rowAnnotation || !claim || Number(claim.rowId) === rowId(row)) return false;
  return String(claim.promptNumber || '').trim() === String(rowAnnotation.promptNumber || '').trim();
}

/**
 * Apply the observe-only sweep's row-selection contract to fixtures. The live
 * sweep enforces the same predicate in SQL so pre-result-file rows are outside
 * the coverage denominator instead of being counted as absent.
 * @param {Array<object>} rows
 * @param {object} [options]
 * @param {number} [options.epoch]
 * @param {number} [options.limit]
 * @returns {Array<object>}
 */
export function selectFinalizeReconRows(rows, { epoch = RESULT_FILE_EPOCH, limit = DEFAULT_FINALIZE_RECON_LIMIT } = {}) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => {
      const id = Number(row && row.id);
      const promptNumber = String((row && row.prompt_number) || '').trim();
      return Number.isFinite(id)
        && id >= epoch
        && ['completed', 'partial', 'failed'].includes(String((row && row.status) || ''))
        && !!promptNumber;
    })
    .sort((a, b) => Number(b.id) - Number(a.id))
    .slice(0, limit);
}
