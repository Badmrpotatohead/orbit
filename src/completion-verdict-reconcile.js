import { statusForTerminalState } from './terminal-reason.js';
import { isInferredExitGrade } from './push-reconciliation.js';

// The resolver still owns verdict semantics. This module only decides when to
// invoke it and enforces cooperative scheduling around each invocation.
export const DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS = Object.freeze({
  yieldEveryRows: 25,
  yieldAfterMs: 50,
  maxResolveWorkMs: 350,
  maxResolves: 25,
});

// An evidence timeout is a parked state, not a terminal trap. Keep it eligible
// for the lightweight completion-log sweep long enough for delayed durable
// evidence to arrive, then let it rest for explicit manual resolution.
export const EVIDENCE_INCOMPLETE_RECHECK_WINDOW_MS = 30 * 60 * 1000;

export function evidenceIncompleteRecheckDeadline(row, {
  recheckWindowMs = EVIDENCE_INCOMPLETE_RECHECK_WINDOW_MS,
} = {}) {
  if (String(row?.status || '').trim().toLowerCase() !== 'evidence_incomplete') return null;
  let reason = row?.terminal_reason;
  if (typeof reason === 'string') {
    try { reason = JSON.parse(reason); } catch { reason = null; }
  }
  const parkedAt = Date.parse(String(
    reason?.evidence?.finalizingDeadlineAt
    || row?.verdict_written_at
    || row?.completed_at
    || '',
  ));
  if (!Number.isFinite(parkedAt)) return null;
  return parkedAt + recheckWindowMs;
}

export function isEvidenceIncompleteRecheckEligible(row, now = Date.now(), options = {}) {
  const deadline = evidenceIncompleteRecheckDeadline(row, options);
  return deadline != null && Number(now) <= deadline;
}

function boundedPositiveInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function completionVerdictReconcileOptionsFromEnv(env = process.env) {
  return {
    yieldEveryRows: boundedPositiveInteger(
      env.ORBIT_COMPLETION_VERDICT_YIELD_ROWS,
      DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.yieldEveryRows,
      1,
      250,
    ),
    yieldAfterMs: boundedPositiveInteger(
      env.ORBIT_COMPLETION_VERDICT_YIELD_MS,
      DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.yieldAfterMs,
      1,
      1000,
    ),
    maxResolveWorkMs: boundedPositiveInteger(
      env.ORBIT_COMPLETION_VERDICT_BUDGET_MS,
      DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.maxResolveWorkMs,
      25,
      5000,
    ),
    maxResolves: boundedPositiveInteger(
      env.ORBIT_COMPLETION_VERDICT_MAX_RESOLVES,
      DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.maxResolves,
      1,
      500,
    ),
    fullScan: /^(?:1|true|yes)$/i.test(String(env.ORBIT_COMPLETION_VERDICT_FULL_SCAN || '').trim()),
  };
}

export function storedTerminalReason(row) {
  let reason = row?.terminal_reason ?? row?.terminalReason ?? null;
  if (typeof reason === 'string') {
    try { reason = JSON.parse(reason); } catch { reason = null; }
  }
  return reason && typeof reason === 'object' ? reason : null;
}

// #7187 — states whose publication observation is still open. They are never
// terminal, whatever verdict happens to sit beside them.
export const PUBLICATION_UNRESOLVED_STATES = new Set([
  'WORK_NOT_INTEGRATED',
  'REMOTE_STATUS_UNKNOWN',
  'LOCAL_REACHABILITY_UNKNOWN',
  'INTEGRATED_NOT_PUBLISHED',
  'INTEGRATED_NOT_PUSHED',
  'COMMITTED_NOT_PUSHED',
  'COMMITTED_LOCAL_UNPUSHED',
  'COMMITTED_NO_UPSTREAM',
  'ACCEPTANCE_EVIDENCE_MISSING',
]);

const RECHECKABLE_NEGATIVE_STATES = new Set([
  'FAILED',
  // A held commit is a waiting state; it must never be treated as settled.
  'COMMIT_HELD',
  'WORK_NOT_COMMITTED',
  'ATTRIBUTION_NONE',
  'ATTRIBUTION_AMBIGUOUS',
  'ATTRIBUTION_CONFLICT',
]);

// Expansion-triggered rechecks are allowed only while a verdict is unresolved,
// provisional, or has genuinely new commit evidence. A stable terminal verdict
// is already the answer; repeatedly re-running its git/log resolver can monopolize
// the event loop without changing any durable state.
export function shouldRecheckTerminalRow(row) {
  const reason = storedTerminalReason(row);
  if (!reason?.state) return true;
  if (String(row?.verdict_source || row?.verdictSource || '').trim().toLowerCase() === 'manual') {
    return false;
  }
  if (reason.provisional === true) return true;
  const status = String(row?.status || '').trim().toLowerCase();
  // #6059 — finalizing_blocked is a PARKED state like finalizing: the work is
  // committed on its run branch and can still land (operator retry, or the same
  // change cherry-picked onto canonical under a rewritten hash). Excluding it
  // here meant a row whose work had already shipped could never self-correct.
  if (status === 'finalizing' || status === 'evidence_incomplete' || status === 'finalizing_blocked') return true;

  const state = String(reason.state).trim().toUpperCase();
  // COMMIT_HELD is a WAITING state, not a settled one: the commit was held because
  // another live run owned the file, and it becomes committable the moment that run
  // finishes. The commit-gated branch below cannot release it, because nothing commits
  // a held row on its own — currentCommit stays empty forever and the row would read
  // "Holding" permanently even after its work landed.
  //
  // Always recheckable, like finalizing/evidence_incomplete. Recheck is idempotent
  // classification: if the work later lands by any route (swept into a sibling commit,
  // committed by hand, or re-run) the row self-corrects to SHIPPED; if it is still
  // held, it re-resolves to COMMIT_HELD and nothing changes.
  if (state === 'COMMIT_HELD') return true;
  // #7187 — publication was never observed, so nothing about this row is
  // settled. Treating REMOTE_STATUS_UNKNOWN as terminal is how #7155, #7171 and
  // #7175 sat on remote master while their rows still read as incomplete: the
  // recheck refused to look, and the repair then failed because the verdict
  // itself had not changed. These states stay open until the publication
  // destination answers.
  if (PUBLICATION_UNRESOLVED_STATES.has(state)) return true;
  const currentCommit = String(
    row?.commit_verified_hash
    || row?.reported_commit_hash
    || row?.integrated_commit_hash
    || row?.run_commit_hash
    || row?.commit
    || '',
  ).trim().toLowerCase();
  if (currentCommit && isInferredExitGrade(row)) return true;
  const resolvedCommit = String(
    reason?.resolvedForCommit
    || reason?.evidence?.commit
    || reason?.evidence?.shortHash
    || '',
  ).trim().toLowerCase();
  if (RECHECKABLE_NEGATIVE_STATES.has(state)
      && currentCommit
      && currentCommit !== resolvedCommit) {
    return true;
  }
  return false;
}

export function storedCompletionVerdict(row, completionLogSource) {
  if (String(row?.verdict_source || '').trim().toLowerCase() !== completionLogSource) return null;
  const reason = storedTerminalReason(row);
  const state = String(reason?.state || '').trim().toUpperCase();
  if (!state) return null;
  if (String(reason?.evidence?.source || '').trim().toLowerCase() !== completionLogSource) return null;
  return { reason, state, canonicalStatus: statusForTerminalState(state) };
}

export function isStoredCompletionVerdictSettled(row, completionLogSource) {
  const stored = storedCompletionVerdict(row, completionLogSource);
  return !!stored
    && String(row?.status || '').trim().toLowerCase() === stored.canonicalStatus;
}

export function rowsAfterCursor(rows, cursorId = 0) {
  const candidates = Array.isArray(rows) ? rows : [];
  if (!candidates.length) return [];
  const cursor = Number(cursorId) || 0;
  if (cursor <= 0) return candidates;
  return candidates.filter(row => Number(row?.id) > cursor);
}

export async function runCompletionVerdictReconcileRows({
  rows,
  cursorId = 0,
  fullScan = false,
  classifyRow,
  resolveRow,
  applyResolvedRow,
  yieldEveryRows = DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.yieldEveryRows,
  yieldAfterMs = DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.yieldAfterMs,
  maxResolveWorkMs = DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.maxResolveWorkMs,
  maxResolves = DEFAULT_COMPLETION_VERDICT_RECONCILE_OPTIONS.maxResolves,
  now = Date.now,
  yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve)),
} = {}) {
  if (typeof classifyRow !== 'function' || typeof resolveRow !== 'function' || typeof applyResolvedRow !== 'function') {
    throw new TypeError('Completion-verdict reconcile requires classifyRow, resolveRow, and applyResolvedRow callbacks');
  }

  const orderedRows = fullScan ? (Array.isArray(rows) ? rows : []) : rowsAfterCursor(rows, cursorId);
  const metrics = {
    totalRows: orderedRows.length,
    scanned: 0,
    resolved: 0,
    skippedSettled: 0,
    skippedNoAuthority: 0,
    corrected: 0,
    linked: 0,
    resolveWorkMs: 0,
    longestUninterruptedMs: 0,
    yields: 0,
    hasMore: false,
    remaining: 0,
    nextCursorId: 0,
    fullScan: !!fullScan,
  };
  let lastVisitedId = Number(cursorId) || 0;
  let rowsSinceYield = 0;
  let uninterruptedStartedAt = now();

  const recordUninterrupted = () => {
    metrics.longestUninterruptedMs = Math.max(
      metrics.longestUninterruptedMs,
      Math.max(0, now() - uninterruptedStartedAt),
    );
  };
  const yieldIfNeeded = async () => {
    const elapsed = Math.max(0, now() - uninterruptedStartedAt);
    if (rowsSinceYield < yieldEveryRows && elapsed < yieldAfterMs) return;
    recordUninterrupted();
    await yieldToEventLoop();
    metrics.yields++;
    rowsSinceYield = 0;
    uninterruptedStartedAt = now();
  };

  // Cursoring never wraps inside one drain cycle. A completed cycle clears the
  // cursor; the next periodic sweep starts at the oldest row again.
  for (let index = 0; index < orderedRows.length; index++) {
    const row = orderedRows[index];
    const classification = fullScan ? 'resolve' : classifyRow(row);
    if (!fullScan && classification !== 'resolve') {
      metrics.scanned++;
      if (classification === 'settled') metrics.skippedSettled++;
      else metrics.skippedNoAuthority++;
      rowsSinceYield++;
      lastVisitedId = Number(row?.id) || lastVisitedId;
      await yieldIfNeeded();
      continue;
    }

    const budgetReached = !fullScan && (
      metrics.resolved >= maxResolves
      || (metrics.resolved > 0 && metrics.resolveWorkMs >= maxResolveWorkMs)
    );
    if (budgetReached) {
      metrics.hasMore = true;
      metrics.remaining = orderedRows.length - index;
      break;
    }

    metrics.scanned++;
    rowsSinceYield++;
    const resolveStartedAt = now();
    const resolved = await resolveRow(row);
    metrics.resolveWorkMs += Math.max(0, now() - resolveStartedAt);
    metrics.resolved++;
    lastVisitedId = Number(row?.id) || lastVisitedId;
    const applied = await applyResolvedRow(row, resolved);
    metrics.corrected += Number(applied?.corrected || 0);
    metrics.linked += Number(applied?.linked || 0);
    await yieldIfNeeded();
  }

  recordUninterrupted();
  metrics.nextCursorId = metrics.hasMore ? lastVisitedId : 0;
  return metrics;
}
