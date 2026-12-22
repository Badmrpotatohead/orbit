// Orbit displayed-outcome resolver (#5066)
//
// A verified, owned task commit plus a Shipped completion report is the
// authoritative user-facing verdict. terminal_reason remains diagnostic evidence
// about the runner session, but it cannot override that durable delivery fact.

import { resolveVerdict, statusForVerdict } from './queue.js';
import { canonicalCompletionEvidenceFromRow } from './canonical-completion-resolver.js';
import { canonicalVerdictResultFromRow, legacyVerdictFromCanonicalResult, isExactReachableAttributedCommit } from './local-commit-verdict.js';
import { resolveAuthoritativeNoChange } from './authoritative-no-change.js';
import { resolvePromptOutcomeRow } from './prompt-outcome-row.js';

function isIntegratedSuccess(verdict) {
  return verdict === 'shipped' || verdict === 'integrated_not_published';
}

// Every verdict in VERDICT_STATUS needs its own terminal state here. A verdict
// that falls through to FAILED is not merely mislabelled: pipeline-error-authority
// reads finalState, so `cancelled` and `superseded` were being projected as
// actionable failures and counted in the red Errors badge. Measured 2026-08-17
// on a live /queue/all: 68 of 108 "errors" were cancelled rows and 8 were
// superseded, each rendering "What happened: Failed" over a CANCELLED badge.
function stateForVerdict(verdict) {
  if (verdict === 'shipped') return 'SHIPPED';
  if (verdict === 'integrated_not_published') return 'INTEGRATED_NOT_PUBLISHED';
  if (verdict === 'evidence_incomplete') return 'EVIDENCE_INCOMPLETE';
  if (verdict === 'cancelled') return 'CANCELLED';
  if (verdict === 'superseded') return 'SUPERSEDED';
  return verdict === 'partial' ? 'WORK_NOT_COMMITTED' : 'FAILED';
}

function headlineForVerdict(verdict, shortHash = null, manualOverride = false) {
  if (verdict === 'shipped') return shortHash ? `Shipped · ${shortHash}` : (manualOverride ? 'Manually marked shipped' : 'Shipped');
  if (verdict === 'integrated_not_published') return shortHash ? `Integrated, not published · ${shortHash}` : 'Integrated, not published';
  if (verdict === 'evidence_incomplete') return 'Evidence incomplete';
  if (verdict === 'cancelled') return 'Cancelled';
  if (verdict === 'superseded') return 'Superseded';
  return verdict === 'partial' ? 'Partial' : 'Failed';
}

// A run is judged by the agent that performed it.
//
// If the agent filed a report, its word IS the verdict: "Shipped" means
// shipped, and only the agent can say partial. Orbit's own uncertainty about
// publication is not evidence of failure. Measured 2026-08-15: `inferred` --
// the lowest-ranked verdict source there is -- decided 174 of the last 300
// verdicts, because nothing ever wrote the agent's. Of 40 rows sitting in
// `integrated-awaiting-push`, 22 were already on origin/master, 8 of those
// with a `push_confirmed_at` timestamp Orbit had written itself. #6388's agent
// reported Shipped with notes and a commit hash, the commit was on origin, and
// the card read PARTIAL with the reason "Remote status unavailable".
//
// Publication remains an ATTRIBUTE, derivable at any moment from the remote.
// It is not a verdict, and not knowing it is not a failure.
const AGENT_REPORT_VERDICTS = Object.freeze({
  shipped: 'shipped',
  complete: 'shipped',
  completed: 'shipped',
  success: 'shipped',
  partial: 'partial',
  failed: 'failed',
  failure: 'failed',
});

function parsedField(row, key) {
  const raw = row?.[key];
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '')); } catch { return null; }
}

// Every place a delivered commit is recorded. The column set alone is not
// enough: BLC #1145 rendered PARTIAL with its commit (63abf09b) living only in
// terminal_reason.evidence.commit and verdict_evidence.evidence.integrationCommit,
// so a column-only check called delivered work undelivered.
//
// CORRECTION (2026-08-21, the stranded-batch autopsy): most of those places
// prove only that a commit EXISTS — not that it reached canonical. Five of six
// failed prompts in the 2026-08-20 batch displayed COMPLETED because
// run_commit_hash / reported_commit_hash / bare evidence.commit satisfied this
// function while their work sat unintegrated on run branches. A hash proves
// LANDING only when:
//
//   1. integrated_commit_hash recorded it (the integration transaction), or
//   2. integration-NAMED evidence recorded it (evidence.integrationCommit /
//      evidence.integratedCommitHash — written by settlement paths that ran
//      the integration they describe; the bare evidence.commit key is NOT
//      trusted, it names no transaction), or
//   3. persisted canonical verdict evidence proves it reachable from the
//      authoritative canonical ref (commit-only projects ship here — they
//      never push, so reachability under a commit-only policy IS delivery;
//      demanding integrated_commit_hash from them would invert the error).
function landedCommitFor(row = {}) {
  row = row || {};
  const firstHash = (value) => {
    const hash = String(value || '').trim();
    return /^[0-9a-f]{7,64}$/i.test(hash) ? hash : null;
  };
  const integrated = firstHash(row.integrated_commit_hash);
  if (integrated) return integrated;
  const terminal = parsedField(row, 'terminal_reason') || parsedField(row, 'terminalReason');
  const verdictEvidence = parsedField(row, 'verdict_evidence');
  for (const value of [
    terminal?.evidence?.integrationCommit,
    terminal?.evidence?.integratedCommitHash,
    verdictEvidence?.evidence?.integrationCommit,
  ]) {
    const hash = firstHash(value);
    if (hash) return hash;
  }
  const canonical = canonicalVerdictResultFromRow(row);
  if (isExactReachableAttributedCommit(canonical?.commitEvidence)) {
    return String(canonical.commitEvidence.hash).trim();
  }
  // commit_verified_hash, reported_commit_hash, run_commit_hash and bare
  // evidence.commit are deliberately NOT trusted here: they locate a commit,
  // they do not testify that canonical contains it.
  return null;
}

// A run Orbit settled from a verified prompt-owned commit while no completion
// report ever existed. Written by the spawn-armed git-evidence evaluator
// (src/server.js) and by dead-run run-branch adoption.
function gitEvidenceSettlementFor(row = {}) {
  const metadata = parsedField(row, 'metadata') || {};
  const settlement = metadata?.gitEvidenceSettlement;
  const commit = String(settlement?.commit || '').trim();
  return /^[0-9a-f]{7,64}$/i.test(commit) ? settlement : null;
}

function agentNotesFor(row = {}) {
  const metadata = parsedField(row, 'metadata') || {};
  return [
    row?.report_summary,
    metadata?.notes,
    metadata?.summary,
  ].some(value => String(value || '').trim().length > 0);
}

// CORRECTION (2026-08-15, same day): `report_status` is NOT the agent's word.
// queue.js:14663 overwrites it. When remote containment is not proven it forces
// `requestedVerdict = 'partial'`, blanks the report status, and files the real
// conclusion away as `terminal_reason.evidence.claimedVerdict`. Reading
// report_status therefore propagates the very downgrade this is meant to undo.
//
// Measured on #6390, #6386, #6385 and BLC #1145: every one carried
// `claimedVerdict: 'shipped'` from `git_truth_reconciler` or
// `integration_evidence` -- ranks 45 and 44, the two highest automatic
// authorities Orbit has -- while `report_status` read "Partial". Every Orbit
// commit among them was on origin/master at the time. And `publish.state` was
// empty with `fetchOk: undefined`: the containment check never ran. The work
// was demoted over a question nobody asked.
//
// The preserved claim is read first because it predates the overwrite.
function preservedClaim(row = {}) {
  const raw = row?.terminal_reason ?? row?.terminalReason;
  const parsed = raw && typeof raw === 'object' ? raw : (() => {
    try { return JSON.parse(String(raw || '')); } catch { return null; }
  })();
  // Older completion-log backfills recorded the original conclusion as
  // `claimedTerminalState` rather than `claimedVerdict`.  Those rows also keep
  // their agent notes in metadata, so ignoring this alias turns a real shipped
  // commit into Partial whenever the later remote fetch times out.
  const claimed = String(
    parsed?.evidence?.claimedVerdict
      || parsed?.evidence?.claimedTerminalState
      || '',
  ).trim().toLowerCase();
  return AGENT_REPORT_VERDICTS[claimed] || null;
}

/**
 * THE RULE. Did the work land, and did the agent leave notes? Then it shipped.
 *
 * The one exception is the agent declaring a shortfall itself. Nothing else --
 * not an unchecked remote, not a failed publish, not a scan that could not read
 * a tree -- may call a delivered, documented run partial.
 *
 * `report_status` is deliberately NOT the shortfall signal: queue.js:14663
 * OVERWRITES it to "Partial" whenever remote containment is unproven, filing
 * the real conclusion away as evidence.claimedVerdict. Reading it would
 * re-import the downgrade. The agent's own claim is read instead.
 *
 * Measured 2026-08-15: 24 of the 27 partials in the operator's recent history
 * had both a commit and notes.
 */
export function agentReportAuthority({ row = {}, reportStatus = null } = {}) {
  row = row || {};
  const commit = landedCommitFor(row);
  const notes = agentNotesFor(row);
  const claim = preservedClaim(row);

  // The agent, and only the agent, may declare a shortfall.
  if (claim && claim !== 'shipped') return { verdict: claim, commit, reason: `agent declared ${claim}` };

  if (commit && notes) {
    return { verdict: 'shipped', commit, reason: 'the work landed and the agent documented it' };
  }

  // Stage C2 (q10754 Scenario L): a run settled on COMMIT EVIDENCE never had an
  // agent report, so it can never satisfy the notes test above. Requiring notes
  // there would render delivered, verified work as a failure — and inventing an
  // agent report to satisfy the test would be a lie. Say what actually happened.
  if (commit && gitEvidenceSettlementFor(row)) {
    return { verdict: 'shipped', commit, reason: 'settled on commit evidence; no agent report' };
  }

  // A recorded shipped claim plus a landed commit is delivery, notes or not.
  // Falling through here would hand the decision to report_status -- the field
  // the downgrade rewrote -- and re-import the very demotion being undone.
  if (claim === 'shipped' && commit) {
    return { verdict: 'shipped', commit, reason: 'delivery established before publication was checked' };
  }

  // No landed commit, or nothing written down: fall back to what was reported,
  // and failing that to the derivation below. A delivery that left no trace is
  // never asserted here.
  const reported = String(reportStatus ?? row?.report_status ?? '').trim().toLowerCase();
  const verdict = AGENT_REPORT_VERDICTS[reported];
  if (!verdict) return null;
  if (verdict !== 'shipped') return { verdict, commit, reason: `agent reported ${reported}` };
  return commit ? { verdict: 'shipped', commit, reason: 'agent reported shipped and the work landed' } : null;
}

function parseTerminalReason(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const MANUAL_TERMINAL_STATE_VERDICTS = Object.freeze({
  SHIPPED: 'shipped',
  COMPLETED: 'shipped',
  ALREADY_DONE: 'shipped',
  INTEGRATED_NOT_PUBLISHED: 'integrated_not_published',
  WORK_NOT_COMMITTED: 'partial',
  PARTIAL: 'partial',
  FAILED: 'failed',
  EVIDENCE_INCOMPLETE: 'evidence_incomplete',
  EVIDENCE_CONFLICT: 'evidence_conflict',
  CANCELLED: 'cancelled',
  SUPERSEDED: 'superseded',
});

function manualTerminalOverrideOutcome(row, terminalReason) {
  const terminal = parseTerminalReason(terminalReason);
  const actor = terminal?.evidence?.actor;
  if (terminal?.evidence?.manualOverride !== true
      || typeof actor !== 'string'
      || actor.trim().length === 0) {
    return null;
  }
  const verdict = MANUAL_TERMINAL_STATE_VERDICTS[String(terminal.state || '').trim().toUpperCase()] || null;
  if (!verdict) return null;
  const commit = terminal.evidence?.commitVerified === true
    && /^[0-9a-f]{7,64}$/i.test(String(terminal.evidence?.commit || '').trim())
    ? String(terminal.evidence.commit).trim()
    : null;
  const status = statusForVerdict(verdict);
  return {
    verdict,
    state: stateForVerdict(verdict),
    headline: terminal.headline || headlineForVerdict(verdict, commit ? commit.slice(0, 8) : null, true),
    displayStatus: status,
    status,
    terminalReason: terminal,
    sessionDiagnostics: null,
    authoritativeShipped: verdict === 'shipped',
    verifiedOwnedTaskCommit: isIntegratedSuccess(verdict) ? commit : null,
    authoritativeQueueRowId: row?.id ?? null,
    authoritativeModel: row?.model || null,
    manualOverride: true,
    retryable: !isIntegratedSuccess(verdict),
    canonicalVerdict: null,
    normalizedCompletion: null,
    verdictSource: 'manual_terminal_override',
    verdictReason: `manual terminal decision by ${actor.trim()}`,
  };
}

function sameHash(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  return !!left && !!right && (left === right || left.startsWith(right) || right.startsWith(left));
}

// A verified commit stranded on its isolated run branch is delivered work, not
// partial work.  Keep this deliberately narrower than the unverified-report
// path: the exact verified commit must still be the run commit and no canonical
// integration may have been recorded.
function pendingIntegrationOutcome({ row, terminalReason, hasVerifiedOwnedTaskCommit, ownership }) {
  const reason = parseTerminalReason(terminalReason ?? row?.terminal_reason ?? row?.terminalReason);
  const state = String(reason?.state || '').toUpperCase();
  const isIntegrationFailure = state === 'WORKTREE_INTEGRATION_ERROR'
    || (state === 'FINALIZING_BLOCKED' && reason?.reason === 'run_branch_conflict');
  const runCommit = String(row?.run_commit_hash ?? row?.runCommitHash ?? '').trim();
  const verifiedCommit = String(row?.commit_verified_hash ?? row?.commitVerifiedHash ?? '').trim();
  const integratedCommit = String(row?.integrated_commit_hash ?? row?.integratedCommitHash ?? '').trim();
  const owned = hasVerifiedOwnedTaskCommit === true || Number(hasVerifiedOwnedTaskCommit) === 1
    || ownershipMatchesRow(row, ownership, verifiedCommit);
  if (!isIntegrationFailure || !runCommit || !verifiedCommit || integratedCommit
      || !sameHash(runCommit, verifiedCommit) || !owned) return null;
  const conflictingPaths = Array.isArray(reason?.evidence?.conflictingPaths)
    ? reason.evidence.conflictingPaths.map(String).filter(Boolean) : [];
  const retryable = reason?.retryable === true;
  const runBranch = String(reason?.evidence?.runBranch || reason?.evidence?.run_branch || '').trim() || null;
  const headline = 'Work complete — awaiting integration';
  return {
    verdict: 'pending_integration',
    state: 'PENDING_INTEGRATION',
    headline,
    displayStatus: 'pending_integration',
    status: 'pending_integration',
    terminalReason: {
      ...reason,
      state: 'PENDING_INTEGRATION',
      headline,
      retryable,
      evidence: { ...(reason?.evidence || {}), commit: verifiedCommit, runCommit, runBranch, conflictingPaths },
    },
    sessionDiagnostics: reason,
    authoritativeShipped: false,
    verifiedOwnedTaskCommit: verifiedCommit,
    authoritativeQueueRowId: row?.id ?? null,
    authoritativeModel: row?.model || null,
    manualOverride: false,
    retryable,
    pendingIntegration: true,
    runBranch,
    conflictingPaths,
  };
}

function ownershipMatchesRow(row, ownership, verifiedHash) {
  if (!ownership || Number(ownership.is_task_commit) !== 1) return false;
  if (!sameHash(ownership.commit_hash, verifiedHash)) return false;
  const rowId = Number(row?.id);
  const ownerRowId = Number(ownership.queue_row_id);
  const sameRow = Number.isInteger(rowId) && rowId > 0
    && Number.isInteger(ownerRowId) && ownerRowId > 0
    && ownerRowId === rowId;
  const rowRoot = Number(row?.root_queue_row_id || row?.rootQueueRowId || row?.id);
  const ownerRoot = Number(ownership.root_queue_row_id || ownership.rootQueueRowId || ownership.queue_row_id);
  const sameLineage = Number.isInteger(rowRoot) && rowRoot > 0
    && Number.isInteger(ownerRoot) && ownerRoot > 0
    && rowRoot === ownerRoot;
  return sameRow || sameLineage;
}

/**
 * Resolve the one displayed verdict shared by completions, history, recheck,
 * and startup repair. Callers may supply a precomputed ownership boolean for
 * batch queries, or the ownership row for a single-row lookup.
 */
function publishPolicyFrom(row, explicit) {
  if (explicit && typeof explicit === 'object') return explicit;
  if (typeof explicit === 'string') return { mode: explicit };
  if (row?.gitPublish && typeof row.gitPublish === 'object') return row.gitPublish;
  if (row?.publishPolicy && typeof row.publishPolicy === 'object') return row.publishPolicy;
  const metadata = parsedField(row, 'metadata') || {};
  if (metadata.gitPublish && typeof metadata.gitPublish === 'object') return metadata.gitPublish;
  if (metadata.publishPolicy && typeof metadata.publishPolicy === 'object') return metadata.publishPolicy;
  return null;
}

function remotePublicationProven(row = {}) {
  const pushState = String(row?.integration_push_state || row?.integrationPushState || '').trim().toLowerCase();
  if (pushState === 'pushed' && (row?.push_confirmed_at || row?.pushConfirmedAt)) return true;
  const canonical = canonicalCompletionEvidenceFromRow(row);
  if (canonical?.lifecycle?.pushed === true) return true;
  const publishState = String(canonical?.publishState || '').toUpperCase();
  if (publishState === 'PUSHED') return true;
  const upstream = canonical?.rawEvidence?.upstream || canonical?.upstream;
  return upstream?.containsCommit === true;
}

// #7189 — a row that never reached registered_running (no agent registration,
// no commit, no completion report — the #7142/q11608 shape: two provisioning
// timeouts and nothing else) has produced no evidence a run ever started,
// let alone that it ran partway. Displaying "Partial" implies the opposite:
// that an agent worked and left something behind.
//
// Deliberately narrow on two axes:
//   1. Every one of commit/report/registration must be absent — a genuinely
//      partial run (e.g. WORKTREE_INTEGRATION_ERROR after real execution)
//      always leaves at least one, and must never be relabeled.
//   2. The row must carry positive evidence of a LAUNCH/provisioning attempt
//      specifically (recordLaunchAttemptFailure's launch_failure_count or
//      metadata.launchRetry) — not just "no evidence of anything", which
//      would also match a row that settled partial through some entirely
//      unrelated path this check has no business relabeling.
function neverReachedRegisteredRunning(row = {}) {
  const hasCommit = [
    row?.run_commit_hash, row?.runCommitHash,
    row?.reported_commit_hash, row?.reportedCommitHash,
    row?.commit_verified_hash, row?.commitVerifiedHash,
    row?.integrated_commit_hash, row?.integratedCommitHash,
  ].some(value => /^[0-9a-f]{7,64}$/i.test(String(value || '').trim()));
  const hasReport = Boolean(
    row?.report_seen_at || row?.reportSeenAt
    || String(row?.report_summary || row?.reportSummary || '').trim(),
  );
  const hasRegistration = Boolean(
    row?.owner_pid || row?.ownerPid || row?.owner_session_id || row?.ownerSessionId,
  );
  if (hasCommit || hasReport || hasRegistration) return false;
  const launchFailureCount = Number(row?.launch_failure_count ?? row?.launchFailureCount ?? 0);
  const metadata = parsedField(row, 'metadata') || {};
  const launchRetry = metadata?.launchRetry;
  const hasLaunchRetryEvidence = launchRetry && typeof launchRetry === 'object' && Object.keys(launchRetry).length > 0;
  return launchFailureCount > 0 || hasLaunchRetryEvidence;
}

function launchFailedPresentationForNeverRegistered(row) {
  const headline = 'Launch failed — no run ever reached a registered process';
  return {
    verdict: 'launch_failed',
    state: 'LAUNCH_FAILED',
    headline,
    displayStatus: 'launch_failed',
    status: 'launch_failed',
    terminalReason: {
      state: 'LAUNCH_FAILED',
      headline,
      retryable: true,
      evidence: {
        source: 'displayed-outcome-never-registered-guard',
        reason: 'no launch attempt reached registered_running',
      },
    },
    sessionDiagnostics: null,
    authoritativeShipped: false,
    verifiedOwnedTaskCommit: null,
    authoritativeQueueRowId: row?.id ?? null,
    authoritativeModel: row?.model || null,
    manualOverride: false,
    retryable: true,
    canonicalVerdict: null,
    normalizedCompletion: null,
  };
}

export function resolveDisplayedOutcome(args = {}) {
  const outcome = _resolveDisplayedOutcomeInner(args);
  // A manual decision is a deliberate human call and must never be
  // second-guessed by this evidence check.
  if (outcome?.verdict === 'partial' && !outcome.manualOverride && neverReachedRegisteredRunning(args.row || {})) {
    return launchFailedPresentationForNeverRegistered(args.row);
  }
  return outcome;
}

function _resolveDisplayedOutcomeInner({
  row = null,
  lineageRows = [],
  terminalReason = null,
  reportStatus = null,
  verifiedCommitHash = null,
  hasVerifiedOwnedTaskCommit = null,
  ownership = null,
  lineageOwnership = [],
  gitPublish = null,
  publishPolicy = null,
} = {}) {
  const outcome = resolvePromptOutcomeRow({ row, rows: lineageRows });
  if (outcome.row && outcome.row !== row) {
    row = outcome.row;
    terminalReason = null;
  }
  const pendingIntegration = pendingIntegrationOutcome({ row, terminalReason, hasVerifiedOwnedTaskCommit, ownership });
  if (pendingIntegration) return pendingIntegration;
  const noChange = resolveAuthoritativeNoChange({ row: row || {}, terminalReason });
  if (noChange.authoritative) {
    return {
      verdict: 'shipped',
      state: 'ALREADY_DONE',
      headline: noChange.headline,
      displayStatus: 'completed',
      status: 'completed',
      terminalReason: noChange.terminalReason,
      sessionDiagnostics: null,
      authoritativeShipped: false,
      authoritativeNoChange: true,
      verifiedOwnedTaskCommit: null,
      authoritativeQueueRowId: row?.id ?? null,
      authoritativeModel: row?.model || null,
      manualOverride: false,
      retryable: false,
      canonicalVerdict: null,
      normalizedCompletion: null,
    };
  }
  // A manual terminal reason is a deliberate human decision, not runner
  // diagnostics. It therefore outranks the stale agent report below. Require
  // both the explicit override bit and a named actor so ordinary terminal
  // reasons cannot suppress genuine failures.
  const manualTerminalDecision = manualTerminalOverrideOutcome(
    row || {},
    terminalReason ?? row?.terminal_reason ?? row?.terminalReason ?? null,
  );
  if (manualTerminalDecision) return manualTerminalDecision;
  // The agent's own report outranks every derivation below it. Placed after
  // the pending-integration, no-change, and explicit manual-decision gates,
  // then before the Git-only resolution, which cannot see what the agent
  // observed. This report-status branch used to run before manual resolution,
  // allowing a stale report_status=Failed to discard terminal SHIPPED.
  const agentAuthority = agentReportAuthority({ row: row || {}, reportStatus });
  if (agentAuthority) {
    let { verdict, commit } = agentAuthority;
    const policy = publishPolicyFrom(row, publishPolicy || gitPublish);
    // Publication truth is derived, but only for push-upstream projects, and
    // only from persisted evidence — never a git spawn on this render path.
    if (verdict === 'shipped' && policy && String(policy.mode || '') === 'push-upstream' && !remotePublicationProven(row || {})) {
      verdict = 'integrated_not_published';
    }
    const status = statusForVerdict(verdict);
    const shortHash = commit ? commit.slice(0, 8) : null;
    const terminal = parseTerminalReason(terminalReason ?? row?.terminal_reason ?? row?.terminalReason) || null;
    return {
      verdict,
      state: stateForVerdict(verdict),
      headline: headlineForVerdict(verdict, verdict === 'shipped' ? shortHash : null),
      displayStatus: status,
      status,
      terminalReason: terminal,
      sessionDiagnostics: null,
      authoritativeShipped: verdict === 'shipped',
      verifiedOwnedTaskCommit: isIntegratedSuccess(verdict) ? commit : null,
      authoritativeQueueRowId: row?.id ?? null,
      authoritativeModel: row?.model || null,
      manualOverride: false,
      retryable: !isIntegratedSuccess(verdict),
      canonicalVerdict: null,
      normalizedCompletion: null,
      verdictSource: verdict === 'integrated_not_published' ? 'publication_policy' : 'agent_report',
      verdictReason: verdict === 'integrated_not_published'
        ? 'push-upstream policy requires remote containment'
        : agentAuthority.reason,
    };
  }

  const persistedCanonicalCompletion = canonicalCompletionEvidenceFromRow(row);
  const canonicalResult = canonicalVerdictResultFromRow({
    ...(row || {}),
    terminal_reason: terminalReason ?? row?.terminal_reason ?? row?.terminalReason ?? null,
  });
  const canonicalResultVerdict = legacyVerdictFromCanonicalResult(canonicalResult);
  if (canonicalResult && canonicalResultVerdict) {
    const status = statusForVerdict(canonicalResultVerdict);
    const commit = canonicalResult.commitEvidence?.attributed === true
      ? canonicalResult.commitEvidence?.hash || null
      : null;
    const terminal = parseTerminalReason(terminalReason ?? row?.terminal_reason ?? row?.terminalReason) || {
      state: canonicalResult.terminalState,
      headline: headlineForVerdict(canonicalResultVerdict),
      evidence: { canonicalVerdict: canonicalResult },
    };
    return {
      verdict: canonicalResultVerdict,
      state: canonicalResult.terminalState,
      headline: terminal.headline || null,
      displayStatus: status,
      status,
      terminalReason: terminal,
      sessionDiagnostics: null,
      authoritativeShipped: canonicalResultVerdict === 'shipped',
      verifiedOwnedTaskCommit: isIntegratedSuccess(canonicalResultVerdict) ? commit : null,
      authoritativeQueueRowId: row?.id ?? null,
      authoritativeModel: row?.model || null,
      manualOverride: false,
      retryable: !isIntegratedSuccess(canonicalResultVerdict),
      canonicalVerdict: canonicalResult,
      normalizedCompletion: persistedCanonicalCompletion,
    };
  }
  const canonical = canonicalCompletionEvidenceFromRow(row);
  if (canonical?.verdict && canonical?.terminalReason) {
    return {
      verdict: canonical.verdict,
      state: canonical.finalState,
      headline: canonical.terminalReason.headline || null,
      displayStatus: canonical.status,
      status: canonical.status,
      terminalReason: canonical.terminalReason,
      sessionDiagnostics: parseTerminalReason(terminalReason ?? row?.terminal_reason ?? row?.terminalReason ?? null),
      authoritativeShipped: canonical.verdict === 'shipped',
      verifiedOwnedTaskCommit: isIntegratedSuccess(canonical.verdict) ? canonical.commit || null : null,
      authoritativeQueueRowId: row?.id ?? null,
      authoritativeModel: row?.model || null,
      manualOverride: false,
      retryable: !isIntegratedSuccess(canonical.verdict),
      canonicalLifecycle: canonical.lifecycle || null,
      normalizedCompletion: canonical,
      canonicalVerdict: canonical?.terminalState ? {
        terminalState: canonical.terminalState,
        commitEvidence: canonical.commitEvidence,
        publishState: canonical.publishState,
      } : null,
    };
  }
  const diagnostics = parseTerminalReason(
    terminalReason ?? row?.terminal_reason ?? row?.terminalReason ?? null,
  );
  const resolvedRow = reportStatus != null ? { ...row, report_status: reportStatus } : row;
  const verdict = resolveVerdict(resolvedRow);
  const commit = String(verifiedCommitHash ?? row?.commit_verified_hash ?? row?.commitVerifiedHash ?? '').trim() || null;
  const ownershipRows = [ownership, ...(Array.isArray(lineageOwnership) ? lineageOwnership : [])].filter(Boolean);
  const precomputedOwnership = hasVerifiedOwnedTaskCommit ?? row?.has_verified_owned_task_commit ?? row?.hasVerifiedOwnedTaskCommit ?? false;
  const resolved = verdict ? {
    row,
    verdict,
    commit,
    owned: !!commit && (precomputedOwnership === true || Number(precomputedOwnership) === 1
      || ownershipRows.some(entry => ownershipMatchesRow(row, entry, commit))),
  } : null;
  if (!resolved) {
    const lifecycleStatus = String(row?.status || '').trim().toLowerCase() || null;
    return {
      verdict: null,
      state: null,
      headline: null,
      displayStatus: lifecycleStatus,
      status: lifecycleStatus,
      terminalReason: diagnostics,
      sessionDiagnostics: null,
      authoritativeShipped: false,
      verifiedOwnedTaskCommit: null,
      authoritativeQueueRowId: null,
      authoritativeModel: null,
      manualOverride: false,
      retryable: typeof diagnostics?.retryable === 'boolean' ? diagnostics.retryable : false,
    };
  }

  const selectedDiagnostics = resolved.row === row
    ? diagnostics
    : parseTerminalReason(resolved.row?.terminal_reason ?? resolved.row?.terminalReason ?? null);
  const verdictSource = String(resolved.row?.verdict_source ?? resolved.row?.verdictSource ?? '').trim().toLowerCase();
  const manualOverride = verdictSource === 'manual';
  const previousState = String(selectedDiagnostics?.state || '').trim().toUpperCase();
  if (isIntegratedSuccess(resolved.verdict)
      && !resolved.owned
      && !manualOverride) {
    const lifecycleStatus = String(resolved.row?.status || row?.status || '').trim().toLowerCase() || null;
    return {
      verdict: null,
      state: previousState || null,
      headline: selectedDiagnostics?.headline || null,
      displayStatus: lifecycleStatus,
      status: lifecycleStatus,
      terminalReason: selectedDiagnostics,
      sessionDiagnostics: null,
      authoritativeShipped: false,
      verifiedOwnedTaskCommit: null,
      authoritativeQueueRowId: resolved.row?.id ?? null,
      authoritativeModel: resolved.row?.model || null,
      manualOverride: false,
      retryable: false,
    };
  }
  const displayStatus = statusForVerdict(resolved.verdict);
  const state = stateForVerdict(resolved.verdict);
  const previousDiagnostics = previousState && previousState !== state
    ? selectedDiagnostics
    : (selectedDiagnostics?.sessionDiagnostics || selectedDiagnostics?.evidence?.sessionDiagnostics || null);
  const verifiedCommit = resolved.owned ? resolved.commit : null;
  const shortHash = verifiedCommit ? verifiedCommit.slice(0, 8) : null;
  const defaultHeadline = headlineForVerdict(resolved.verdict, shortHash, manualOverride);
  const resolvedReason = {
    ...(previousState === state ? selectedDiagnostics || {} : {}),
    state,
    headline: previousState === state && selectedDiagnostics?.headline
      ? selectedDiagnostics.headline
      : defaultHeadline,
    evidence: {
      ...(previousState === state ? selectedDiagnostics?.evidence || {} : {}),
      source: manualOverride ? 'manual' : 'verdict-resolver',
      ...(manualOverride ? { manualOverride: true } : {}),
      ...(verifiedCommit ? { commit: verifiedCommit, shortHash } : {}),
      ...(previousDiagnostics ? { sessionDiagnostics: previousDiagnostics } : {}),
    },
    ...(previousDiagnostics ? { sessionDiagnostics: previousDiagnostics } : {}),
  };
  return {
    verdict: resolved.verdict,
    state,
    headline: resolvedReason.headline,
    displayStatus,
    status: displayStatus,
    terminalReason: resolvedReason,
    sessionDiagnostics: previousDiagnostics,
    authoritativeShipped: resolved.verdict === 'shipped',
    verifiedOwnedTaskCommit: verifiedCommit,
    authoritativeQueueRowId: resolved.row?.id ?? null,
    authoritativeModel: resolved.row?.model || null,
    manualOverride,
    retryable: !isIntegratedSuccess(resolved.verdict),
    canonicalVerdict: canonicalVerdictResultFromRow(resolved.row),
  };
}

// ── Verification disclaimers (#6406) ────────────────────────────────────────
//
// A run can land a commit, write good notes, and still say plainly that it did
// not perform some verification the prompt asked for. That is not a failure and
// must never render red -- but it is worth a second look, and the reconciler
// will happily stamp SHIPPED straight over the admission because a commit
// exists and is attributed to the row.
//
// Measured 2026-08-15: of 120 recent reports, 4 contained an explicit "was not
// run / could not verify" and ALL 4 were graded shipped. Examples: "follow-up
// hold verification were not run because explicit operator authorization was
// not provided" (#6391); "physical iPhone validation could not be performed in
// this Windows worktree" (hereforit #1436).
//
// This reads the agent's own sentence and nothing else. It never changes the
// verdict -- a flagged run is still Completed -- it only asks for eyes.
const VERIFICATION_DISCLAIMERS = Object.freeze([
  /\b(?:were|was)\s+not\s+(?:run|performed|executed|verified|confirmed|tested)\b/i,
  /\bcould\s+not\s+(?:be\s+)?(?:verified|confirmed|reproduced|run|tested|performed)\b/i,
  /\bunable\s+to\s+(?:verify|confirm|run|test|reproduce)\b/i,
  /\bnot\s+yet\s+verified\b/i,
  /\bno\s+live\s+[\w-]+\s+could\s+be\s+confirmed\b/i,
  /\bremains?\s+unverified\b/i,
]);

/**
 * The agent's own admission that something went unverified, or null.
 * Returns the sentence it appears in so the operator sees why it was flagged.
 */
export function verificationDisclaimer(row = {}) {
  const summary = String(row?.report_summary || '').trim();
  if (!summary) return null;
  const pattern = VERIFICATION_DISCLAIMERS.find(rx => rx.test(summary));
  if (!pattern) return null;
  const at = summary.search(pattern);
  // Widen to the surrounding sentence so the quote is readable on its own.
  const start = Math.max(0, summary.lastIndexOf('.', at) + 1);
  const endDot = summary.indexOf('.', at);
  const end = endDot === -1 ? summary.length : endDot + 1;
  return { quote: summary.slice(start, end).trim(), match: String(summary.match(pattern)?.[0] || '') };
}

/** True when a delivered run said it left something unverified. */
export function needsVerificationLook(row = {}, verdict = null) {
  const outcome = String(verdict || row?.verdict || '').trim().toLowerCase();
  if (outcome && outcome !== 'shipped' && outcome !== 'completed') return false;
  return verificationDisclaimer(row) != null;
}
