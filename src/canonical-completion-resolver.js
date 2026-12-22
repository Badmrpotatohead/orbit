import { buildCanonicalVerdictResult, canonicalPublishState } from './local-commit-verdict.js';

const HASH_RE = /^[a-f0-9]{7,64}$/i;
const SUCCESS_WORDING_RE = /\b(shipped|completed|success(?:ful(?:ly)?)?|done)\b/i;
const STATUS_BY_VERDICT = Object.freeze({
  shipped: 'completed',
  integrated_not_published: 'integrated_not_published',
  partial: 'partial',
  failed: 'failed',
  evidence_incomplete: 'evidence_incomplete',
});

function text(value) {
  return String(value ?? '').trim();
}

function promptLabel(value) {
  return text(value).replace(/^#/, '').toLowerCase() || null;
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sameIdentity(left, right) {
  const a = text(left).toLowerCase();
  const b = text(right).toLowerCase();
  return !!a && !!b && a === b;
}

// Exported: SQLite CURRENT_TIMESTAMP stores bare UTC ('YYYY-MM-DD HH:MM:SS'),
// which new Date()/Date.parse treat as LOCAL time — a 4h skew on this machine
// that made the #5443c run-window scan physically unable to see any commit
// (canary q9596, 2026-07-18). Every consumer of prompts.started_at/completed_at
// must parse through this.
export function timestampMs(value) {
  let raw = text(value);
  if (!raw) return NaN;
  if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(raw)) {
    raw = `${raw.replace(' ', 'T')}Z`;
  }
  return Date.parse(raw);
}

function timeInsideWindow(committedAt, startedAt, completedAt) {
  const commitMs = timestampMs(committedAt);
  const startMs = timestampMs(startedAt);
  const endMs = timestampMs(completedAt);
  if (!Number.isFinite(commitMs) || !Number.isFinite(startMs)) return false;
  if (commitMs < startMs) return false;
  return !Number.isFinite(endMs) || commitMs <= endMs + 5 * 60_000;
}

function reason(state, headline, evidence = {}) {
  return { state, headline, evidence };
}

function normalizedResult({
  verdict,
  state,
  headline,
  lifecycle,
  identity,
  candidate,
  summary,
  error,
  stderr,
  rawEvidence,
  reasonCode,
  publishState = 'PUSH_UNKNOWN',
  reachability = null,
}) {
  const terminalReason = reason(state, headline, {
    source: 'canonical-completion-resolver',
    reasonCode,
    lifecycle,
    identity,
    commit: candidate?.hash || null,
  });
  const canonicalVerdict = buildCanonicalVerdictResult({
    terminalState: state,
    commitEvidence: {
      hash: candidate?.hash || null,
      attributed: candidate?.exactAttribution === true || candidate?.attribution?.durableQueueRowAttribution === true,
      reachable: reachability ?? (candidate?.reachableFromCanonicalRef === true ? true : false),
      authoritativeRef: identity?.canonicalRef || null,
    },
    publishEvidence: publishState,
    reconciliationUncertainty: reachability === 'unknown' ? 'local-commit-reachability-unknown' : null,
  });
  return {
    schemaVersion: 1,
    verdict,
    status: STATUS_BY_VERDICT[verdict] || verdict,
    displayStatus: verdict,
    finalState: state,
    reason: reasonCode,
    terminalReason,
    lifecycle,
    identity,
    commit: candidate?.hash || null,
    summary: summary || null,
    error: error || null,
    stderr: stderr || null,
    rawEvidence,
    ...canonicalVerdict,
  };
}

/**
 * Completion evidence inventory (#5436): server finalization and the periodic
 * commit-evidence finalizer write through queue.applyCanonicalVerdict /
 * applyNormalizedCompletionEvidence. Those transactional writers own status,
 * verdict, terminal_reason, commit hashes, finalState and the canonical evidence
 * stored in metadata; raw summary/error/stderr and prior claims stay preserved.
 * queue-finalization and displayed-outcome are the readers used by completion
 * projection, reconciliation, integrity, queue/completion APIs and their desktop
 * and mobile renderers. canonicalRunIdentity carries project/row/prompt,
 * source node, baseline and canonical ref; lifecycle keeps created, integrated
 * and upstream-pushed evidence separate. No consumer may re-derive a verdict
 * from completion-log wording, raw process fields or commit existence alone.
 */
export function resolveCanonicalCompletionEvidence(input = {}) {
  const identity = {
    project: text(input.identity?.project || input.project) || null,
    queueRowId: Number(input.identity?.queueRowId ?? input.queueRowId) || null,
    promptNumber: promptLabel(input.identity?.promptNumber ?? input.promptNumber),
    canonicalRef: text(input.identity?.canonicalRef ?? input.canonicalRef) || null,
    baselineCommit: text(input.identity?.baselineCommit ?? input.baselineCommit) || null,
    sourceNode: text(input.identity?.sourceNode ?? input.sourceNode) || null,
    startedAt: text(input.identity?.startedAt ?? input.startedAt) || null,
    completedAt: text(input.identity?.completedAt ?? input.completedAt) || null,
  };
  const candidate = input.candidate && typeof input.candidate === 'object'
    ? { ...input.candidate, hash: text(input.candidate.hash).toLowerCase() || null }
    : null;
  const upstream = input.upstream || {};
  const runtime = input.runtime || {};
  const agent = input.agent || {};
  const rawEvidence = input.rawEvidence || {
    candidate: candidate || null,
    upstream,
    runtime,
    agent,
  };
  const summary = text(agent.summary || input.summary) || null;
  let error = text(runtime.error ?? input.error) || null;
  let stderr = text(runtime.stderr ?? input.stderr) || null;
  const agentClaimsSuccess = SUCCESS_WORDING_RE.test(text(agent.status || agent.completionLogStatus || summary));
  const populatedFailureFields = [error, stderr].filter(Boolean);
  const pollutedSuccessFields = agentClaimsSuccess && !!summary
    && populatedFailureFields.length > 0
    && populatedFailureFields.every(value => value === summary);
  if (pollutedSuccessFields) {
    error = null;
    stderr = null;
  }

  const hashValid = !!candidate?.hash && HASH_RE.test(candidate.hash);
  const created = hashValid && candidate.exists !== false;
  const lifecycle = { created, integrated: false, pushed: false, state: created ? 'CREATED' : null };
  const conflict = candidate?.contaminated === true
    || candidate?.conflictingOwnership === true
    || candidate?.competingSessionOwner === true
    || candidate?.unrelatedReversal === true;
  if (conflict) {
    const code = candidate?.contaminated || candidate?.unrelatedReversal
      ? 'CONTAMINATION_OR_REVERSAL'
      : 'ATTRIBUTION_CONFLICT';
    return normalizedResult({ verdict: 'partial', state: code, headline: 'Commit evidence is contaminated or has conflicting ownership', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: code });
  }

  if (!identity.queueRowId || !identity.promptNumber || !identity.canonicalRef
      || !identity.baselineCommit || !identity.sourceNode || !identity.startedAt) {
    const code = 'MISSING_CANONICAL_IDENTITY';
    return normalizedResult({ verdict: 'partial', state: code, headline: 'The run lacks complete persisted canonical identity', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: code });
  }

  if (!created) {
    const processFailed = runtime.failed === true || Number(runtime.exitCode) > 0 || !!error;
    const code = processFailed ? 'RUNTIME_FAILURE_NO_COMMIT' : 'NO_ATTRIBUTABLE_COMMIT';
    return normalizedResult({ verdict: processFailed ? 'failed' : 'partial', state: code, headline: processFailed ? 'Run failed without an attributable commit' : 'No attributable commit was proven', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: code });
  }

  const attribution = candidate.attribution || {};
  const promptMatches = sameIdentity(attribution.promptNumber, identity.promptNumber);
  const durableRowAttribution = attribution.durableQueueRowAttribution === true;
  const windowMatches = attribution.timeWindowMatches === true
    || timeInsideWindow(candidate.committedAt, identity.startedAt, identity.completedAt);
  const sourceMatches = sameIdentity(attribution.sourceNode, identity.sourceNode)
    || attribution.sourceNodeReconciled === true;
  const patchMatches = attribution.ownedPatchMatches === true
    || attribution.treeMatchesOwnedWork === true;
  if (!promptMatches) return normalizedResult({ verdict: 'partial', state: 'PROMPT_IDENTITY_MISMATCH', headline: 'The commit prompt tag does not match this run', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: 'PROMPT_IDENTITY_MISMATCH' });
  if (!durableRowAttribution) return normalizedResult({ verdict: 'partial', state: 'QUEUE_ROW_OWNERSHIP_UNPROVEN', headline: 'No durable commit ownership record proves this queue row', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: 'QUEUE_ROW_OWNERSHIP_UNPROVEN' });
  if (!windowMatches) return normalizedResult({ verdict: 'partial', state: 'COMMIT_OUTSIDE_RUN_WINDOW', headline: 'The commit time is not inside the bounded run window', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: 'COMMIT_OUTSIDE_RUN_WINDOW' });
  if (!sourceMatches) return normalizedResult({ verdict: 'partial', state: 'SOURCE_NODE_UNPROVEN', headline: 'The commit source node is not proven for this run', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: 'SOURCE_NODE_UNPROVEN' });
  if (!patchMatches) return normalizedResult({ verdict: 'partial', state: 'PATCH_OWNERSHIP_UNPROVEN', headline: 'The prompt-owned patch is not proven on the canonical reference', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: 'PATCH_OWNERSHIP_UNPROVEN' });

  const exactAttribution = candidate.exactAttribution === true || durableRowAttribution;
  if (!exactAttribution) return normalizedResult({ verdict: 'partial', state: 'EXACT_ATTRIBUTION_UNPROVEN', headline: 'No exact commit hash is tied to this prompt identity', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: 'EXACT_ATTRIBUTION_UNPROVEN' });
  const reachable = candidate.reachableFromCanonicalRef === 'unknown'
    ? 'unknown'
    : candidate.reachableFromCanonicalRef === true;
  if (reachable === 'unknown') {
    const preservesPriorOutcome = ['partial', 'failed'].includes(input.existingVerdict);
    const preservedVerdict = preservesPriorOutcome ? input.existingVerdict : 'evidence_incomplete';
    const preservedState = preservesPriorOutcome
      ? text(input.existingTerminalState) || (preservedVerdict === 'failed' ? 'FAILED' : 'WORK_NOT_COMMITTED')
      : 'LOCAL_REACHABILITY_UNKNOWN';
    const headline = preservesPriorOutcome
      ? text(input.existingHeadline) || 'Existing non-success verdict preserved because local commit reachability is uncertain'
      : 'Local commit reachability is unknown; publication cannot be proven';
    return normalizedResult({ verdict: preservedVerdict, state: preservedState, headline, lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: 'LOCAL_REACHABILITY_UNKNOWN', publishState: 'PUSH_UNKNOWN', reachability: 'unknown' });
  }
  const patchPresent = candidate.ownedPatchPresentOnCanonicalRef === true
    && candidate.reverted !== true;
  if (!reachable || !patchPresent) {
    const code = reachable ? 'OWNED_PATCH_REVERTED' : 'COMMIT_NOT_IN_CANONICAL_REF';
    return normalizedResult({ verdict: 'partial', state: code, headline: reachable ? 'The attributable work was later reverted' : 'The attributable commit is not integrated into the canonical reference', lifecycle, identity, candidate, summary, error, stderr, rawEvidence, reasonCode: code });
  }

  lifecycle.integrated = true;
  lifecycle.state = 'INTEGRATED';
  const pushRequired = upstream.required === true;
  if (!pushRequired && upstream.required === false) {
    const publishState = canonicalPublishState({ state: 'POLICY_NOT_REQUIRED', upstream });
    return normalizedResult({
      verdict: 'shipped',
      state: 'SHIPPED',
      headline: `Shipped · ${candidate.hash.slice(0, 8)}`,
      lifecycle,
      identity,
      candidate,
      summary,
      error: null,
      stderr: null,
      rawEvidence,
      reasonCode: 'POLICY_LOCAL_DELIVERY',
      publishState,
      reachability: true,
    });
  }
  const publishState = canonicalPublishState({
    state: upstream.containsCommit === true ? 'SHIPPED' : upstream.fetchOk === true ? 'COMMITTED_NOT_PUSHED' : 'REMOTE_STATUS_UNKNOWN',
    upstream,
  });
  lifecycle.pushed = publishState === 'PUSHED';
  lifecycle.state = lifecycle.pushed ? 'PUSHED' : 'INTEGRATED';
  if (lifecycle.pushed) {
    return normalizedResult({ verdict: 'shipped', state: 'SHIPPED', headline: `Shipped · ${candidate.hash.slice(0, 8)}`, lifecycle, identity, candidate, summary, error: null, stderr: null, rawEvidence, reasonCode: 'AUTHORITATIVE_REMOTE_COMMIT_REACHABILITY', publishState, reachability: true });
  }
  return normalizedResult({ verdict: 'integrated_not_published', state: 'INTEGRATED_NOT_PUBLISHED', headline: `Integrated, not published · ${candidate.hash.slice(0, 8)}`, lifecycle, identity, candidate, summary, error: null, stderr: null, rawEvidence, reasonCode: 'INTEGRATED_NOT_PUBLISHED', publishState, reachability: true });
}

export function canonicalCompletionEvidenceFromRow(row) {
  if (!row || typeof row !== 'object') return null;
  const direct = parseObject(row.canonical_completion_evidence ?? row.canonicalCompletionEvidence);
  if (direct) return direct;
  const metadata = parseObject(row.metadata) || row.metadata || {};
  return parseObject(metadata.canonicalCompletionEvidence) || null;
}

export function canonicalRunIdentityFromRow(row) {
  if (!row || typeof row !== 'object') return null;
  const metadata = parseObject(row.metadata) || row.metadata || {};
  const identity = metadata.canonicalRunIdentity || {};
  const isolated = metadata.worktreeRunIsolation?.baselineCommit
    ? metadata.worktreeRunIsolation
    : metadata.worktreeRunOwnership?.baselineCommit
      ? metadata.worktreeRunOwnership
      : {};
  return {
    project: row.project || identity.project || null,
    queueRowId: row.id || identity.queueRowId || null,
    promptNumber: row.authoritative_prompt_number || row.prompt_number || identity.promptNumber || null,
    launchAttemptId: isolated.launchAttemptId || identity.launchAttemptId || row.launch_attempt_id || null,
    runToken: isolated.runToken || identity.runToken || null,
    runBranch: isolated.runBranch || identity.runBranch || null,
    worktreePath: isolated.worktreePath || identity.worktreePath || null,
    canonicalRef: isolated.canonicalRef || identity.canonicalRef || null,
    baselineCommit: isolated.baselineCommit || identity.baselineCommit || row.initial_head || null,
    sourceNode: metadata.sourceNode || identity.sourceNode || null,
    startedAt: row.started_at || identity.startedAt || null,
    completedAt: row.completed_at || identity.completedAt || null,
  };
}
