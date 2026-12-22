// Read-only completion-log review parser.
//
// The historical export names are retained for one compatibility release, but
// this module no longer grants write authority. It can match an exact Markdown
// row and map its display status for audits/projections; terminal settlement is
// owned by the canonical completion coordinator and queue verdict gate.

import { resolveAuthoritativeNoChange } from './authoritative-no-change.js';
import completionVerdictReader from './completion-verdict-reader.cjs';

export const {
  completionVerdictForRow,
  normalizeCompletionVerdict,
  completionReportDimensions,
  completionVerificationForRow,
  completionDeliveryProjection,
} = completionVerdictReader;

// Keep the row non-terminal until the canonical evidence coordinator has
// evaluated it; this budget is only the honest fallback.
// Ten minutes is enough for a reconciler to evaluate a completed run; this is
// only the honest fallback, never a substitute for reconciliation.
export const COMPLETION_RECONCILIATION_BUDGET_MS = 10 * 60 * 1000;

export const COMPLETION_VERDICT_SOURCES = Object.freeze({
  MANUAL: 'manual',
  GIT_TRUTH_RECONCILER: 'git_truth_reconciler',
  INTEGRATION_EVIDENCE: 'integration_evidence',
  AGENT_REPORT: 'agent_report',
  COMPLETION_LOG: 'completion_log',
  CANONICAL_GIT_EVIDENCE: 'canonical_git_evidence',
  INFERRED: 'inferred',
  // Added to close the gap with queue.js's own enforced precedence ladder
  // (VERDICT_SOURCE_PRECEDENCE) — these two are genuinely distinct provenance,
  // not aliases of anything above.
  RESULT_FILE_RECOVERY: 'result_file_recovery',
  EVIDENCE_TIMEOUT: 'evidence_timeout',
});

// queue.js's `source` option to setVerdict/applyCanonicalVerdict is the real,
// enforced production vocabulary (see VERDICT_SOURCE_PRECEDENCE and
// _normalizeVerdictSource in queue.js, which already rejects anything outside
// it). Several of its members are spelled differently from — but are
// semantically identical to — a COMPLETION_VERDICT_SOURCES member above; this
// table is the map from "call-site literal" to "canonical audit label" so
// this module's assertion recognizes every value queue.js already accepts,
// without re-litigating queue.js's own precedence/rank (both left unchanged —
// this module is display/audit authority, not the settlement gate).
// Keep in sync with VERDICT_SOURCE_PRECEDENCE / CANONICAL_SOURCE_TO_LEGACY_SOURCE
// in queue.js.
const VERDICT_SOURCE_ALIASES = Object.freeze({
  // git_commit/phantom_reconcile are queue.js's names for a settle backed by
  // observed git evidence (a resolved, reachable commit) — the same thing
  // this module calls canonical_git_evidence.
  git_commit: 'canonical_git_evidence',
  phantom_reconcile: 'canonical_git_evidence',
  // classifier/stall_sweep are queue.js's names for the generic exit
  // classifier / sweep guess tier — no git evidence consulted, the same
  // thing this module calls inferred.
  classifier: 'inferred',
  stall_sweep: 'inferred',
  // Descriptive evidence sub-labels recorded alongside a canonicalSource of
  // 'git_commit' (session-death-evidence-gate in server.js, the coordinator
  // merge path in queue.js) or 'classifier' (the coordinator non-merge
  // terminal path in queue.js). These are never themselves the top-level
  // `source` option, but are audited here so the vocabulary they draw from
  // stays a closed, honest set.
  'session-death-with-verified-commit': 'canonical_git_evidence',
  'coordinator-merge': 'canonical_git_evidence',
  'coordinator-terminal': 'inferred',
});

// Normalize any verdict-source literal actually observed at a call site (the
// canonical COMPLETION_VERDICT_SOURCES spelling, or one of its queue.js
// aliases above) down to its canonical member. Returns null — never throws —
// for anything unrecognized, so callers on a hot write path can choose their
// own safe fallback instead of aborting a settlement. Non-throwing.
export function canonicalizeVerdictSource(source) {
  const normalized = String(source ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (Object.values(COMPLETION_VERDICT_SOURCES).includes(normalized)) return normalized;
  return VERDICT_SOURCE_ALIASES[normalized] || null;
}

// Verdict provenance is an authority contract, not free-form telemetry.  Keep
// endpoint writers from discovering a typo only after they have persisted a
// related state transition. Throws for anything outside the closed
// (enum ∪ alias) vocabulary above.
export function assertCompletionVerdictSource(source) {
  const canonical = canonicalizeVerdictSource(source);
  if (canonical) return canonical;
  throw new Error(`Invalid completion verdict source: ${String(source ?? '').trim() || '(missing)'}`);
}

// Legacy display/source ranks. Production settlement uses queue.js's canonical
// source precedence; COMPLETION_LOG remains here only to interpret old rows.
export const COMPLETION_VERDICT_RANKS = completionVerdictReader.COMPLETION_VERDICT_RANKS;

// Best-effort canonical source for a queue row, for display/audit only.
// Prefers the explicit verdict_source_canonical column (written atomically by
// queue.js's applyCanonicalVerdict); for rows written before that column
// existed, falls back to a coarse derivation from the persisted verdict_rank
// (queue.js's PERSISTED_VERDICT_RANK), which was already being written
// atomically with every verdict. Returns null for a row with no verdict yet.
export function deriveCanonicalVerdictSource(row = {}) {
  const explicit = canonicalizeVerdictSource(row?.verdict_source_canonical ?? row?.verdictSourceCanonical ?? null);
  if (explicit) return explicit;
  const rank = Number(row?.verdict_rank ?? row?.verdictRank);
  if (!Number.isFinite(rank) || rank <= 0) return null;
  if (rank >= 50) return COMPLETION_VERDICT_SOURCES.MANUAL;
  if (rank >= 44) return COMPLETION_VERDICT_SOURCES.CANONICAL_GIT_EVIDENCE;
  if (rank >= 40) return COMPLETION_VERDICT_SOURCES.AGENT_REPORT;
  if (rank >= 35) return COMPLETION_VERDICT_SOURCES.RESULT_FILE_RECOVERY;
  if (rank >= 15) return COMPLETION_VERDICT_SOURCES.EVIDENCE_TIMEOUT;
  return COMPLETION_VERDICT_SOURCES.INFERRED;
}

export function verdictRankForSource(source) {
  const key = String(source ?? '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(COMPLETION_VERDICT_RANKS, key)
    ? COMPLETION_VERDICT_RANKS[key]
    : 0;
}

// Read the currently-persisted verdict authority off a queue row. Prefers the
// stored verdict_rank; falls back to deriving it from verdict_source so rows
// written before the rank column existed still gate correctly.
export function persistedVerdictFromRow(row = {}) {
  const resolved = completionVerdictForRow(row);
  if (!resolved.source) return null;
  return {
    source: resolved.source,
    rank: resolved.rank,
    verdict: resolved.verdict,
    evidence: resolved.evidence,
    writtenAt: row?.verdict_written_at ?? null,
  };
}

// Build the authority fields to persist ATOMICALLY with a terminal status write.
export function buildVerdictAuthority({ source, verdict, evidence = null } = {}) {
  const normalizedSource = String(source ?? '').trim().toLowerCase() || COMPLETION_VERDICT_SOURCES.INFERRED;
  return {
    verdict_source: normalizedSource,
    verdict_rank: verdictRankForSource(normalizedSource),
    verdict: verdict != null ? String(verdict).trim().toLowerCase() : null,
    verdict_evidence: evidence == null
      ? null
      : typeof evidence === 'string' ? evidence : JSON.stringify({ source: normalizedSource, evidence }),
  };
}

/**
 * THE single write gate. Every terminal-status writer (queue finalization,
 * completion-projection reconciliation, push-reconciliation, the recheck path,
 * Apollo outcome review, and the generic exit classifier) must route its verdict
 * through this before persisting. Returns { allowed } plus a structured audit
 * record. This is a HARD gate: callers must not apply a rejected write.
 *
 *  - No persisted verdict yet  → allowed (first write wins).
 *  - Persisted source is manual → only another manual write may change it.
 *  - Incoming rank < persisted  → rejected (lower-precedence-verdict-dropped).
 *  - Incoming rank >= persisted  → allowed (equal rank = a newer write from an
 *    equally-authoritative source, e.g. manual-over-manual, may update).
 */
export function gateTerminalVerdictWrite({ persisted = null, incoming = {}, context = {} } = {}) {
  const incomingSource = String(incoming?.source ?? '').trim().toLowerCase() || COMPLETION_VERDICT_SOURCES.INFERRED;
  const incomingRank = verdictRankForSource(incomingSource);
  const base = {
    incomingSource,
    incomingRank,
    incomingVerdict: incoming?.verdict != null ? String(incoming.verdict).trim().toLowerCase() : null,
    writer: context?.writer || incoming?.writer || null,
    queueRowId: context?.queueRowId ?? null,
  };

  if (!persisted || !persisted.source) {
    return { allowed: true, reason: 'first-verdict', ...base, persistedSource: null, persistedRank: 0 };
  }

  const persistedSource = String(persisted.source).trim().toLowerCase();
  const persistedRank = Number.isFinite(Number(persisted.rank)) && Number(persisted.rank) > 0
    ? Number(persisted.rank)
    : verdictRankForSource(persistedSource);
  const audit = { ...base, persistedSource, persistedRank, persistedVerdict: persisted?.verdict ?? null };

  // A manual decision may only be changed by another manual action.
  if (persistedSource === COMPLETION_VERDICT_SOURCES.MANUAL && incomingSource !== COMPLETION_VERDICT_SOURCES.MANUAL) {
    return { allowed: false, reason: 'manual-locked', ...audit };
  }

  if (incomingRank < persistedRank) {
    return { allowed: false, reason: 'lower-precedence-verdict-dropped', ...audit };
  }

  return { allowed: true, reason: incomingRank === persistedRank ? 'equal-precedence-updated' : 'higher-precedence-applied', ...audit };
}

/**
 * Map a parsed structured agent completion report to an agent_report-rank verdict.
 * Used by the exit-path ingestion pre-step (#5443 STEP 2) so a real report is
 * persisted as authoritative evidence BEFORE any generic classifier can run.
 * Returns { authoritative:false } when no usable report status is present, so the
 * caller only falls through to classification when there is genuinely no report.
 */
export function verdictFromAgentReport(report = {}) {
  if (!report || typeof report !== 'object') return { authoritative: false, reason: 'no-report' };
  const dimensions = completionReportDimensions(report);
  const rawStatus = dimensions.implementationCompleteness === 'incomplete' ? 'Partial'
    : dimensions.implementationCompleteness === 'complete' ? 'Shipped'
      : report.status ?? report.reportedStatus ?? report.reportStatus;
  const normalized = normalizeStatus(rawStatus);
  if (!normalized) return { authoritative: false, reason: 'no-report-status' };
  const commit = String(report.commit ?? report.reportedCommit ?? report.commitHash ?? '').trim() || null;
  const evidence = {
    ...dimensions,
    source: COMPLETION_VERDICT_SOURCES.AGENT_REPORT,
    reportId: report.reportId ?? report.id ?? null,
    reportedStatus: String(rawStatus ?? '').trim() || null,
    summary: report.summary ?? report.summaryText ?? null,
    commit: commit && !/^(?:none|null|n\/a|pending)$/i.test(commit) ? commit : null,
    sessionId: report.sessionId ?? report.runSessionId ?? null,
    normalizedStatus: normalized,
  };
  const mapped = verdictFromCompletionLogStatus(rawStatus, { commit: evidence.commit, expectedOutcome: report.expectedOutcome });
  if (!mapped.authoritative) {
    return {
      authoritative: false,
      reason: 'unmappable-report-status',
      normalizedStatus: normalized,
      evidence: mapped.evidence || evidence,
    };
  }
  return {
    authoritative: true,
    source: COMPLETION_VERDICT_SOURCES.AGENT_REPORT,
    status: mapped.status,
    verdictLabel: mapped.verdictLabel,
    terminalReason: {
      ...mapped.terminalReason,
      evidence: { ...mapped.terminalReason.evidence, ...evidence, source: COMPLETION_VERDICT_SOURCES.AGENT_REPORT },
    },
    evidence,
  };
}

export const COMPLETION_PROMPT_IDENTIFIER_RE = /^\d+(?:[a-z]+)?(?:~\d+)?$/i;

export function normalizeCompletionPromptIdentifier(value) {
  const normalized = String(value ?? '').replace(/^#/, '').trim().toLowerCase();
  return COMPLETION_PROMPT_IDENTIFIER_RE.test(normalized) ? normalized : null;
}

function normalizeQueueRowId(value) {
  if (value == null || value === '') return null;
  const normalized = String(value).trim().replace(/^q/i, '');
  if (!/^\d+$/.test(normalized)) return null;
  const number = Number(normalized);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function normalizeStatus(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[✅⚠❌🚫⏭]/gu, ' ')
    .replace(/\uFE0F/g, '')
    .replace(/[()\[\]{}:;,.!]/g, ' ')
    .replace(/[_–—-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function completionEvidence(entry, normalizedStatus) {
  const commit = String(entry?.commit || '').trim();
  return {
    source: COMPLETION_VERDICT_SOURCES.COMPLETION_LOG,
    completionLogEntryId: entry?.entryId || entry?.id || null,
    promptIdentifier: normalizeCompletionPromptIdentifier(entry?.number ?? entry?.promptNumber ?? entry?.prompt_number),
    normalizedStatus,
    commit: commit && !/^(?:none|null|n\/a|pending)$/i.test(commit) ? commit.toLowerCase() : null,
    commitReachable: entry?.commitReachable === true ? true : entry?.commitReachable === false ? false : null,
    sourceTimestamp: entry?.sourceTimestamp || entry?.timestamp || entry?.date || null,
    launchAttemptId: entry?.launchAttemptId || null,
    launchAttemptIdFieldCount: Number(entry?.launchAttemptIdFieldCount || 0),
    launchAttemptIdConflict: entry?.launchAttemptIdConflict === true,
  };
}

function authoritativeVerdict({ status, verdictLabel, state, headline, evidence }) {
  return {
    authoritative: true,
    status,
    verdictLabel,
    terminalReason: {
      state,
      headline,
      evidence: { ...evidence, queueStatus: status },
    },
  };
}

/**
 * Full completion-log status mapping. Unknown/malformed values deliberately
 * return authoritative:false so the shared resolver can fall through to its
 * legacy inference without allowing prompt-number coincidence to override a
 * cancellation or hard failure.
 */
export function verdictFromCompletionLogStatus(status, entry = {}) {
  const normalized = normalizeStatus(status);
  if (!normalized) return { authoritative: false, reason: 'missing-status' };

  const evidence = completionEvidence({ ...entry, status }, normalized);
  // Cancellation wins over a trailing "no changes" qualifier. Existing writers
  // have emitted both "Cancelled — no changes" and "applied_cancelled" forms.
  if (/\b(?:cancelled|canceled|cancel)\b/.test(normalized)) {
    return authoritativeVerdict({
      status: 'cancelled',
      verdictLabel: 'Cancelled',
      state: 'CANCELLED',
      headline: 'Cancelled — recorded completion result',
      evidence,
    });
  }

  const noChange = /\b(?:no changes?|no (?:code|file) changes?|no change needed|nothing (?:to change|changed)|already (?:done|complete)|no op|noop|skipped|unchanged)\b/.test(normalized);
  if (noChange) {
    return authoritativeVerdict({
      status: 'completed',
      verdictLabel: 'No change',
      state: 'ALREADY_DONE',
      headline: 'Completed — no changes were needed',
      evidence,
    });
  }

  if (/^(?:shipped|completed|done|success|successful)(?:\b|$)/.test(normalized)) {
    // "Shipped" with no commit is a claim carrying no evidence, and an agent can write
    // it moments before dying without producing anything. BLC #1026 on 2026-07-25 self
    // reported "✅ ... | none |" at 02:26:07; the process never registered a session and
    // the reconciler ruled it FAILED at 02:31:17 — yet the log row stayed authoritative
    // SHIPPED and remained the evidence any later resolution would read.
    //
    // Refusing authority here is not a guess about the outcome; it defers to git truth,
    // the only thing that can actually say whether work landed. The row falls through to
    // inference exactly like a malformed entry, and the git reconciler can still promote
    // it once a commit is attributable.
    //
    // Measured before changing: across 950 shipped rows in blc-app and orbit, exactly one
    // had no commit — #1026 itself. This is not a shape real completions rely on. Note
    // the "no changes" case is handled by the ALREADY_DONE branch above and is untouched.
    if (!evidence.commit && String(entry.expectedOutcome || '').trim().toLowerCase() !== 'none') {
      return {
        authoritative: false,
        reason: 'shipped-without-commit',
        normalizedStatus: normalized,
        evidence,
      };
    }
    const shortHash = evidence.commit ? evidence.commit.slice(0, 8) : null;
    return authoritativeVerdict({
      status: 'completed',
      verdictLabel: 'Shipped',
      state: 'SHIPPED',
      headline: shortHash ? `Shipped — ${shortHash}` : 'Shipped — recorded completion result',
      evidence,
    });
  }

  if (/^(?:partial|partially completed)(?:\b|$)/.test(normalized)) {
    return authoritativeVerdict({
      status: 'partial',
      verdictLabel: 'Partial',
      state: 'WORK_NOT_COMMITTED',
      headline: 'Partial — recorded completion result',
      evidence,
    });
  }

  if (/^(?:committed locally|local commit|committed local)(?:\b|$)/.test(normalized)) {
    return authoritativeVerdict({
      status: 'partial',
      verdictLabel: 'Committed Locally',
      state: 'COMMITTED_LOCAL_UNPUSHED',
      headline: 'Committed locally — push not confirmed',
      evidence,
    });
  }

  if (/^(?:failed|failure|error)(?:\b|$)/.test(normalized)) {
    return authoritativeVerdict({
      status: 'failed',
      verdictLabel: 'Failed',
      state: 'FAILED',
      headline: 'Failed — recorded completion result',
      evidence,
    });
  }

  if (/^(?:needs input|need input|waiting for input|waiting on you)(?:\b|$)/.test(normalized)) {
    return authoritativeVerdict({
      status: 'needs_input',
      verdictLabel: 'Needs Input',
      state: 'WAITING_ON_YOU',
      headline: 'Needs input — recorded completion result',
      evidence,
    });
  }

  return { authoritative: false, reason: 'unknown-status', normalizedStatus: normalized };
}

function entryQueueRowId(entry) {
  return normalizeQueueRowId(entry?.queueRowId ?? entry?.queue_row_id);
}

function entryPromptIdentifier(entry) {
  return normalizeCompletionPromptIdentifier(entry?.number ?? entry?.promptNumber ?? entry?.prompt_number);
}

function commitMatches(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  return left.length >= 7 && right.length >= 7
    && (left === right || left.startsWith(right) || right.startsWith(left));
}

function completionEntryMatchesRunCommit(entry, row) {
  const entryCommit = String(entry?.commit || '').trim().toLowerCase();
  const verifiedCommit = String(row?.commit_verified_hash || row?.commitVerifiedHash || '').trim().toLowerCase();
  const reportedCommit = String(row?.reported_commit_hash || row?.reportedCommitHash || '').trim().toLowerCase();
  const attributedCommit = verifiedCommit || reportedCommit || null;
  const expectedOutcome = String(row?.expected_outcome || row?.expectedOutcome || 'commit').trim().toLowerCase();
  const commitless = ['none', 'deploy', 'db_change', 'file_write'].includes(expectedOutcome);
  const hasEntryCommit = /^[a-f0-9]{7,64}$/i.test(entryCommit);

  if (attributedCommit) return hasEntryCommit && commitMatches(entryCommit, attributedCommit);
  if (commitless) return !hasEntryCommit;
  // Exact queue-row identity attributes a newly observed hash to this run. Its
  // reachability is still proven by the server before a Shipped verdict lands.
  return hasEntryCommit;
}

function hasParseableStartedAt(value) {
  const raw = String(value || '').trim();
  if (!raw) return false;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  return Number.isFinite(Date.parse(normalized));
}

export function resolveCompletionAttemptAnchor(row = {}) {
  const retries = Number(row?.retries || 0);
  if (!(retries > 0)) {
    return { isRetry: false, valid: true, launchAttemptId: null };
  }
  const launchAttemptId = String(row?.launch_attempt_id ?? row?.launchAttemptId ?? '').trim() || null;
  const startedAt = row?.started_at ?? row?.startedAt ?? null;
  return {
    isRetry: true,
    valid: !!launchAttemptId && hasParseableStartedAt(startedAt),
    launchAttemptId,
  };
}

export function completionEntryMatchesCurrentAttempt(entry, row) {
  const anchor = resolveCompletionAttemptAnchor(row);
  if (!anchor.isRetry) return true;
  if (!anchor.valid) return false;
  const fieldCount = Number(entry?.launchAttemptIdFieldCount || 0);
  return fieldCount === 1
    && entry?.launchAttemptIdConflict !== true
    && String(entry?.launchAttemptId || '').trim() === anchor.launchAttemptId;
}

function collision(kind, candidates, promptIdentifier, queueRowId) {
  return {
    authoritative: false,
    conflict: true,
    conflictKind: kind,
    promptIdentifier,
    queueRowId,
    candidateEntryIds: candidates.map(entry => entry?.entryId || entry?.id || 'unknown'),
  };
}

/**
 * Strict identity order:
 *   1. exact queue-row id;
 *   2. exact prompt identifier (suffix included), only when unique;
 *   3. any collision preserves the stored verdict.
 */
// A group of completion-log entries matching the same row/prompt is NOT an
// integrity conflict when they all resolve to the SAME terminal verdict. Writers
// double-log the same prompt — the compact main-file row PLUS one or more verbose
// archive entries (and multiple heading formats) — so agreeing duplicates are the
// COMMON case, not corruption. The prior code blanket-treated any multi-match (or a
// duplicate-marker) as a conflict, which preserved the stale status and blocked
// EVERY heal: every shipped prompt carries 2-3 identical "✅ Shipped" entries, so
// they all read as ambiguous and never promoted (this is the false-FAILED root).
// Only a genuine DISAGREEMENT between recorded verdicts is a true conflict.
function _verdictForRunCompletionEntry(entry, row) {
  const expectedOutcome = String(row?.expected_outcome || row?.expectedOutcome || 'commit').trim().toLowerCase();
  let metadata = row?.metadata ?? row?.meta ?? {};
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
  }
  const expectedOutcomeSource = String(
    metadata?.expectedOutcomeSource ?? metadata?.expected_outcome_source ?? '',
  ).trim().toLowerCase();
  const explicitCommitlessOutcome = expectedOutcomeSource === 'explicit'
    && ['none', 'deploy', 'db_change', 'file_write'].includes(expectedOutcome);
  const durableUnchangedReport = !!(row?.report_seen_at || row?.reportSeenAt)
    && /^unchanged$/i.test(String(row?.report_status || row?.reportStatus || '').trim());
  const entryCommit = String(entry?.commit || '').trim();
  if (explicitCommitlessOutcome
    && durableUnchangedReport
    && !/^[a-f0-9]{7,64}$/i.test(entryCommit)) {
    return verdictFromCompletionLogStatus('Unchanged', entry);
  }
  const mapped = verdictFromCompletionLogStatus(entry?.status, entry);
  if (String(mapped?.terminalReason?.state || '').toUpperCase() === 'ALREADY_DONE') {
    const noChange = resolveAuthoritativeNoChange({ row });
    if (!noChange.authoritative) {
      return {
        authoritative: false,
        reason: 'no-change-structural-evidence-required',
        normalizedStatus: mapped?.terminalReason?.evidence?.normalizedStatus || null,
      };
    }
    return { ...mapped, ...noChange, terminalReason: noChange.terminalReason };
  }
  return mapped;
}

function _resolveAgreeingCompletionMatches(matches, kind, promptIdentifier, queueRowId, row) {
  const matchKind = kind === 'queue-row-id' ? 'queueRowId' : 'promptIdentifier';
  const mapped = matches.map(entry => ({ entry, verdict: _verdictForRunCompletionEntry(entry, row) }));
  const authoritative = mapped.filter(m => m.verdict?.authoritative);
  const distinctStatuses = new Set(authoritative.map(m => m.verdict.status));
  if (distinctStatuses.size > 1) {
    // Recorded verdicts genuinely disagree — ambiguous; preserve current status.
    return collision(kind, matches, promptIdentifier, queueRowId);
  }
  if (authoritative.length === 0) {
    // Every matched entry is malformed/unmappable — fall through to inference.
    const firstReason = mapped[0]?.verdict?.reason || 'no-authoritative-status';
    return { authoritative: false, reason: firstReason, matchKind, promptIdentifier, queueRowId };
  }
  const chosen = authoritative[0];
  return { ...chosen.verdict, matchKind, entry: chosen.entry, promptIdentifier, queueRowId };
}

export function resolveCompletionVerdictAuthority({ row = {}, entries = [], duplicatePromptIdentifiers = null } = {}) {
  void duplicatePromptIdentifiers; // superseded by verdict-agreement check below
  const noChange = resolveAuthoritativeNoChange({ row });
  if (noChange.authoritative) {
    return {
      ...noChange,
      source: COMPLETION_VERDICT_SOURCES.AGENT_REPORT,
      matchKind: 'authoritative-no-change',
      entry: null,
      promptIdentifier: normalizeCompletionPromptIdentifier(
        row?.authoritative_prompt_number ?? row?.prompt_number ?? row?.promptNumber ?? row?.number,
      ),
      queueRowId: normalizeQueueRowId(row?.id ?? row?.queueRowId ?? row?.queue_row_id),
    };
  }
  const candidates = Array.isArray(entries) ? entries : [];
  const queueRowId = normalizeQueueRowId(row?.id ?? row?.queueRowId ?? row?.queue_row_id);
  const promptIdentifier = normalizeCompletionPromptIdentifier(
    row?.authoritative_prompt_number ?? row?.prompt_number ?? row?.promptNumber ?? row?.number,
  );

  if (queueRowId != null) {
    const exactRowMatches = candidates.filter(entry => entryQueueRowId(entry) === queueRowId);
    if (exactRowMatches.length >= 1) {
      const attemptCompatibleMatches = exactRowMatches.filter(entry =>
        completionEntryMatchesCurrentAttempt(entry, row));
      if (attemptCompatibleMatches.length === 0) {
        return {
          authoritative: false,
          reason: 'attempt-attribution-mismatch',
          promptIdentifier,
          queueRowId,
          candidateEntryIds: exactRowMatches.map(entry => entry?.entryId || entry?.id || 'unknown'),
        };
      }
      const commitCompatibleMatches = attemptCompatibleMatches.filter(entry => {
        const mapped = _verdictForRunCompletionEntry(entry, row);
        const terminalState = String(mapped?.terminalReason?.state || mapped?.state || '').toUpperCase();
        const commitIndependentTerminal = [
          'WORK_NOT_COMMITTED',
          'FAILED',
          'CANCELLED',
          'WAITING_ON_YOU',
        ].includes(terminalState);
        return !mapped.authoritative
          || commitIndependentTerminal
          || completionEntryMatchesRunCommit(entry, row);
      });
      if (commitCompatibleMatches.length === 0) {
        return {
          authoritative: false,
          reason: 'commit-attribution-mismatch',
          promptIdentifier,
          queueRowId,
          candidateEntryIds: attemptCompatibleMatches.map(entry => entry?.entryId || entry?.id || 'unknown'),
        };
      }
      return _resolveAgreeingCompletionMatches(commitCompatibleMatches, 'queue-row-id', promptIdentifier, queueRowId, row);
    }
  }

  // Prompt numbers are reusable across retries, suffix collisions, projects and
  // imported histories. They are discovery hints, never run identity.
  return {
    authoritative: false,
    reason: queueRowId == null ? 'missing-queue-row-identity' : 'no-queue-row-match',
    promptIdentifier,
    queueRowId,
  };
}

export function verdictLabelFromRow(row = {}, terminalReason = null) {
  const state = String(terminalReason?.state || '').toUpperCase();
  const status = String(row?.status || '').trim().toLowerCase();
  if (state === 'ALREADY_DONE') return 'No change';
  // Prefer the machine status when the stored pair is internally contradictory;
  // the history sentence should describe what the user actually saw corrected.
  if (status === 'failed' && state !== 'FAILED') return 'Failed';
  if (status === 'cancelled' && state !== 'CANCELLED') return 'Cancelled';
  if (status === 'partial' && state === 'SHIPPED') return 'Partial';
  if (state === 'SHIPPED') return 'Shipped';
  if (state === 'FAILED') return 'Failed';
  if (state === 'WAITING_ON_YOU') return 'Needs Input';
  if (state === 'CANCELLED') return 'Cancelled';
  if (state === 'COMMITTED_LOCAL_UNPUSHED') return 'Committed Locally';
  if (state === 'WORK_NOT_COMMITTED') return 'Partial';
  if (state === 'COMPLETED_UNVERIFIED') return 'Completed Unverified';
  if (state === 'EVIDENCE_INCOMPLETE') return 'Evidence Incomplete';
  if (status === 'completed') return 'Completed';
  if (status === 'failed') return 'Failed';
  if (status === 'partial') return 'Partial';
  if (status === 'needs_input') return 'Needs Input';
  if (status === 'cancelled') return 'Cancelled';
  return status ? status.replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase()) : 'Unknown';
}

export function completionVerdictCorrectionMessage(oldLabel, newLabel) {
  return `Status corrected from ${oldLabel} to ${newLabel} using the recorded completion result.`;
}
