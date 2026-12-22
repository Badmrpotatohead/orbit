// Evidence-backed reference curation (#7156).
//
// The historical reference-delta path made two structural mistakes that this
// module exists to remove:
//
//   1. A model failure (timeout, empty body, truncated JSON, a candidate the
//      model simply did not mention) became a TERMINAL `classifier_rejected`
//      outcome. The candidate was gone forever.
//   2. Rejection was driven by wording — a parent-area noun anywhere in the
//      text, or an ordinary verb such as "detects" or "persists" in the
//      summary — rather than by what the change actually was.
//
// Everything here is pure. The store, the scheduler and the server own I/O.
// The single rule that governs the whole file: every candidate that enters a
// review batch leaves it with exactly one attributed disposition, and any
// disposition caused by the machinery rather than by the evidence is
// retryable.

import { createHash } from 'node:crypto';

export const REFERENCE_CURATION_VERSION = 1;
export const REFERENCE_CURATION_MARKER = 'orbit-curated';

// Semantic decisions. These describe what the change IS, never how it was
// worded. `defer` is a first-class outcome, not a failure.
export const CURATION_DECISIONS = Object.freeze([
  'add_new_capability',
  'merge_existing_capability',
  'reject',
  'defer',
]);

// Candidate lifecycle states.
export const CURATION_STATES = Object.freeze([
  'provisional',      // intake complete, awaiting review
  'deferred',         // reviewed or attempted; needs evidence or a retry
  'accepted_new',     // reviewer said new capability; not yet written
  'accepted_merge',   // reviewer said update an existing capability
  'rejected',         // decided against on meaning, with an allowed reason
  'published',        // written into the delta under a curated marker
  'flagged_removal',  // historical published entry the reviewer disputes
]);

export const CURATION_TERMINAL_STATES = Object.freeze([
  'rejected', 'published', 'flagged_removal',
]);

// A rejection may only cite a reason about the substance of the change. This
// list is the direct guard against FAILURE CONDITION "a new capability is
// rejected solely for a parent-area mention or ordinary verb": no wording,
// vocabulary or parent-area reason can appear here, so no such rejection can
// ever be recorded.
export const CURATION_REJECT_REASONS = Object.freeze([
  'not_user_facing',
  'bug_fix_only',
  'cosmetic_only',
  'audit_or_investigation',
  'internal_only',
  'duplicate_of_existing',
]);

// Reasons a candidate may be deferred. Every one of these is retryable and
// none of them is a judgement about the candidate's merit.
export const CURATION_DEFER_REASONS = Object.freeze([
  'insufficient_evidence',
  'conflicting_evidence',
  'deployed_availability_unverified',
  'merge_target_unknown',
  'unsupported_reject_reason',
  'incomplete_entry_fields',
  'model_timeout',
  'model_error',
  'paid_calls_disabled',
  'budget_exhausted',
  'empty_output',
  'malformed_output',
  'truncated_output',
  'missing_decision',
  'output_budget_overflow',
  'unknown_decision_value',
  'identity_mismatch',
  'duplicate_decision',
  'writer_busy',
  'append_failed',
  'commit_failed',
  'inputs_changed',
]);

// Machinery failures. These may NEVER become a permanent rejection.
export const CURATION_MACHINERY_REASONS = Object.freeze([
  'model_timeout', 'model_error', 'paid_calls_disabled', 'budget_exhausted',
  'empty_output', 'malformed_output', 'truncated_output', 'missing_decision',
  'output_budget_overflow', 'unknown_decision_value', 'identity_mismatch',
  'duplicate_decision', 'writer_busy', 'append_failed', 'commit_failed',
  'inputs_changed',
]);

export function isRetryableCurationReason(reason) {
  return CURATION_DEFER_REASONS.includes(String(reason || ''));
}

export function isCurationMachineryFailure(reason) {
  return CURATION_MACHINERY_REASONS.includes(String(reason || ''));
}

function sha256(value) {
  return createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex');
}

export function curationHash(value) {
  return sha256(value);
}

function collapse(value, limit = 2000) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, limit);
}

export function normalizeCurationTitle(value) {
  return collapse(value).toLowerCase();
}

// ── Candidate identity ────────────────────────────────────────────────────

export const CURATION_ORIGINS = Object.freeze([
  'automatic_extraction',
  'agent_proposal',
  'historical_delta',
]);

/**
 * A candidate's identity is stable across restarts, re-scans and re-imports so
 * a re-run recognises work it has already decided instead of duplicating it.
 */
export function curationCandidateId(candidate = {}) {
  const origin = CURATION_ORIGINS.includes(candidate.origin) ? candidate.origin : 'automatic_extraction';
  const anchor = collapse(candidate.rowIdentity)
    || (candidate.promptNumber ? `prompt:${collapse(candidate.promptNumber).toLowerCase()}` : '')
    || `title:${normalizeCurationTitle(candidate.title)}`;
  const slug = collapse(candidate.projectSlug).toLowerCase();
  return `c_${sha256(`${slug}|${origin}|${anchor}`).slice(0, 20)}`;
}

/**
 * Hash of everything a reviewer is shown. When this changes the candidate is
 * genuinely different and an already-completed review must be reconsidered;
 * when it does not change, a completed review is idempotent and costs nothing.
 */
export function curationInputHash(candidate = {}) {
  const evidence = candidate.evidence && typeof candidate.evidence === 'object' ? candidate.evidence : {};
  return sha256([
    collapse(candidate.title, 400),
    collapse(candidate.summary, 4000),
    collapse(candidate.promptNumber),
    collapse(evidence.shipmentState),
    collapse(evidence.commit),
    collapse(evidence.reportStatus),
    collapse(evidence.completedAt),
    collapse(candidate.origin),
  ].join(''));
}

export function normalizeCurationCandidate(input = {}, { now = new Date().toISOString() } = {}) {
  const origin = CURATION_ORIGINS.includes(input.origin) ? input.origin : 'automatic_extraction';
  const evidenceIn = input.evidence && typeof input.evidence === 'object' ? input.evidence : {};
  const candidate = {
    origin,
    projectSlug: collapse(input.projectSlug).toLowerCase(),
    rowIdentity: collapse(input.rowIdentity, 120),
    promptNumber: collapse(input.promptNumber, 24),
    title: collapse(input.title, 400),
    // Deliberately generous. The 700-character cap was a real cause of
    // "insufficient evidence" reviews on substantial prompts.
    summary: collapse(input.summary, 4000),
    evidence: {
      shipmentState: collapse(evidenceIn.shipmentState, 60) || 'unknown',
      shipmentRule: collapse(evidenceIn.shipmentRule, 200),
      commit: collapse(evidenceIn.commit, 80),
      reportStatus: collapse(evidenceIn.reportStatus, 60),
      completedAt: collapse(evidenceIn.completedAt, 40),
      sourcePath: collapse(evidenceIn.sourcePath, 300),
      proposedBy: collapse(evidenceIn.proposedBy, 120),
    },
    publishedBlock: input.publishedBlock === true,
    firstSeenAt: input.firstSeenAt || now,
    updatedAt: now,
    state: CURATION_STATES.includes(input.state) ? input.state : 'provisional',
    attempts: Number.isFinite(Number(input.attempts)) ? Number(input.attempts) : 0,
    // The hash a candidate was last ATTEMPTED against, recorded on every
    // attempt regardless of outcome — unlike `reviewedInputHash`, which only
    // a real decision may set. Carried through here so it survives a
    // load/save round trip the same way every other persisted field does.
    attemptedInputHash: collapse(input.attemptedInputHash, 80) || null,
  };
  candidate.candidateId = collapse(input.candidateId, 64) || curationCandidateId(candidate);
  candidate.inputHash = curationInputHash(candidate);
  return candidate;
}

// ── Batching ──────────────────────────────────────────────────────────────

export const CURATION_DEFAULT_BATCH_SIZE = 12;
export const CURATION_DEFAULT_MAX_BATCHES = 10;

// A deferred candidate is retryable by design — but "retryable" cannot mean
// "billed forever". Real store data behind the #7156 spend incident showed
// 738 candidates sitting in `deferred`, one of them re-sent to the model 58
// times against identical inputs. This is the budget for how many paid
// reviews a single unchanged input gets before it is parked pending new
// evidence. Measured against the live store: a cap of 5 cost up to $20.97 in
// further worst-case spend, a cap of 2 cuts that to about $6.76, and a cap of
// 1 only saves another thirteen calls beyond that — the marginal saving falls
// off a cliff right at 2, which is why 2 is the number and not 1 or 5.
export const CURATION_MAX_DEFERRED_ATTEMPTS = 2;

/**
 * Bounded batches, ordered oldest-first so a large backlog drains in a stable
 * order instead of a tail-only window. Anything past the per-run ceiling stays
 * provisional and is picked up by the next run — it is never dropped.
 */
export function planCurationBatches(candidates, {
  batchSize = CURATION_DEFAULT_BATCH_SIZE,
  maxBatches = CURATION_DEFAULT_MAX_BATCHES,
} = {}) {
  const size = Math.max(1, Number(batchSize) || CURATION_DEFAULT_BATCH_SIZE);
  const ceiling = Math.max(1, Number(maxBatches) || CURATION_DEFAULT_MAX_BATCHES);
  const ordered = (Array.isArray(candidates) ? candidates : [])
    .filter(candidate => candidate && candidate.candidateId)
    .slice()
    .sort((left, right) => String(left.firstSeenAt || '').localeCompare(String(right.firstSeenAt || ''))
      || String(left.candidateId).localeCompare(String(right.candidateId)));
  const batches = [];
  for (let index = 0; index < ordered.length; index += size) {
    if (batches.length >= ceiling) break;
    batches.push(ordered.slice(index, index + size));
  }
  const covered = batches.reduce((total, batch) => total + batch.length, 0);
  return { batches, deferredForNextRun: ordered.slice(covered), total: ordered.length };
}

/**
 * Candidates whose completed review no longer matches their current inputs, or
 * that never reached a decision. Unchanged completed reviews are absent, which
 * is what makes an unchanged run a genuine no-op rather than repeat spend.
 *
 * `forwardOnly` is the #7156 backlog write-off: an automatic run must look at
 * recent prompts and be done, not drain a store that can accumulate years of
 * candidates. When it is on, a candidate is eligible only if it is new since
 * `sinceCursor` — compared against `firstSeenAt`, which is stamped once when
 * a candidate first enters the store and never rewritten by a later
 * re-extraction of the same row (unlike `updatedAt`, which moves on every
 * upsert and would let an old row keep re-qualifying forever). Everything
 * older is excluded from automatic review outright, regardless of its state —
 * that is the point: the historical backlog is written off, not drained a
 * window at a time. `forwardOnly` defaults to off so every existing caller
 * (and the manual/forced backfill path) keeps reviewing the full eligible
 * set exactly as before.
 */
export function selectCurationReviewQueue(candidates, { includeHistorical = true, forwardOnly = false, sinceCursor = null } = {}) {
  const cursorMs = forwardOnly ? Date.parse(String(sinceCursor || '')) : NaN;
  const hasCursor = Number.isFinite(cursorMs);
  return (Array.isArray(candidates) ? candidates : []).filter(candidate => {
    if (!candidate || !candidate.candidateId) return false;
    if (!includeHistorical && candidate.origin === 'historical_delta') return false;
    if (forwardOnly && hasCursor) {
      // Age the candidate by WHEN ITS PROMPT COMPLETED, not by when this store
      // first happened to file it. `firstSeenAt` is stamped at insert, so a
      // prompt from months ago that intake re-files today — which is exactly
      // what a policy-version bump does, re-scanning every historical row —
      // would look like brand new work and earn a paid review. Keying off the
      // completion timestamp makes the window mean what it says: recent
      // prompts. `firstSeenAt` remains the fallback for a candidate that
      // carries no completion evidence at all.
      const completedMs = Date.parse(String(candidate.evidence?.completedAt || ''));
      const ageMs = Number.isFinite(completedMs)
        ? completedMs
        : Date.parse(String(candidate.firstSeenAt || ''));
      // A candidate that can prove neither age is treated as old — the safe
      // direction for a write-off.
      if (!Number.isFinite(ageMs) || ageMs <= cursorMs) return false;
    }
    if (candidate.state === 'provisional') return true;
    if (candidate.state === 'deferred') {
      const attempts = Number.isFinite(Number(candidate.attempts)) ? Number(candidate.attempts) : 0;
      if (attempts < CURATION_MAX_DEFERRED_ATTEMPTS) return true;
      // Attempt budget spent on this evidence. `reviewedInputHash` cannot be
      // the signal here the way it is for a terminal decision below: a
      // deferral is retryable by definition, so `reconcileCurationBatch`
      // always records `reviewedInputHash: null` for one — every deferred
      // candidate would look identical to "never reviewed" and the escape
      // hatch could never fire. `attemptedInputHash` is recorded on every
      // attempt regardless of outcome, so it is the field that actually
      // answers "has this been looked at since its current evidence arrived".
      const attemptedHash = collapse(candidate.attemptedInputHash, 80);
      if (attemptedHash) return attemptedHash !== collapse(candidate.inputHash, 80);
      // Migration: a candidate that reached the cap before this field existed
      // has no attempted-hash on record at all (this is the live #7156 store:
      // 116 candidates over the cap, zero with anything recorded). Treating
      // "nothing on record" as "assume it matches" would bury those 116 for
      // good, because a `deferred` candidate never leaves that state on new
      // evidence — `upsertCurationCandidates` updates its `inputHash` in
      // place without resetting `attempts` — so nothing would ever again
      // record a hash for it to compare against. Treat an absent record as
      // an implicit mismatch instead: it earns exactly one more attempt,
      // which records a real `attemptedInputHash` and lets the cap govern it
      // correctly — excluding it again unless the evidence has truly moved —
      // from that point on.
      return true;
    }
    if (candidate.state === 'accepted_new' || candidate.state === 'accepted_merge') return false;
    // A terminal decision is reconsidered only when the evidence it was made
    // against has actually changed.
    const reviewedHash = collapse(candidate.reviewedInputHash, 80);
    return Boolean(reviewedHash) && reviewedHash !== collapse(candidate.inputHash, 80);
  });
}

// ── Structured model output ───────────────────────────────────────────────

function looksTruncated(raw) {
  const text = String(raw || '').trim();
  if (!text) return false;
  const opens = (text.match(/[{[]/g) || []).length;
  const closes = (text.match(/[}\]]/g) || []).length;
  return opens > closes || !/[}\]]\s*$/.test(text);
}

function extractJsonPayload(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^```(?:json|js|javascript)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return text;
}

/**
 * Parse the reviewer's structured response. Failure modes are separated so the
 * caller can attribute each one: an empty body, a body that will not parse, a
 * body cut off by the output budget, and a well-formed body that simply omitted
 * some candidates are four different things and must not collapse into one
 * "rejected".
 */
export function parseCurationResponse(raw, { expectedIds = [] } = {}) {
  const expected = new Set((Array.isArray(expectedIds) ? expectedIds : []).map(id => collapse(id, 64)));
  const text = String(raw || '').trim();
  const base = {
    ok: false,
    failureReason: null,
    decisions: [],
    unknownIds: [],
    duplicateIds: [],
    missingIds: [...expected],
    raw: text.slice(0, 4000),
  };

  if (!text) return { ...base, failureReason: 'empty_output' };

  let parsed = null;
  try {
    parsed = JSON.parse(extractJsonPayload(text));
  } catch {
    return { ...base, failureReason: looksTruncated(text) ? 'truncated_output' : 'malformed_output' };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.decisions)) {
    return { ...base, failureReason: 'malformed_output' };
  }
  if (parsed.truncated === true) return { ...base, failureReason: 'output_budget_overflow' };

  const seen = new Set();
  const decisions = [];
  const unknownIds = [];
  const duplicateIds = [];
  for (const entry of parsed.decisions) {
    if (!entry || typeof entry !== 'object') continue;
    const candidateId = collapse(entry.candidate_id ?? entry.candidateId, 64);
    if (!candidateId) continue;
    if (!expected.has(candidateId)) {
      // Never applied to anything. An invented id must not silently land on a
      // real candidate.
      unknownIds.push(candidateId);
      continue;
    }
    if (seen.has(candidateId)) {
      duplicateIds.push(candidateId);
      continue;
    }
    seen.add(candidateId);
    decisions.push({
      candidateId,
      decision: collapse(entry.decision, 40),
      capabilityTitle: collapse(entry.capability_title ?? entry.capabilityTitle, 200),
      uiLocation: collapse(entry.ui_location ?? entry.uiLocation, 200),
      mcpTool: collapse(entry.mcp_tool ?? entry.mcpTool, 120) || 'none',
      summary: collapse(entry.summary, 600),
      deepDive: collapse(entry.deep_dive ?? entry.deepDive, 300) || 'spec needed',
      mergeTarget: collapse(entry.merge_target ?? entry.mergeTarget, 200),
      mergeUpdate: collapse(entry.merge_update ?? entry.mergeUpdate, 600),
      reason: collapse(entry.reason, 120),
      rationale: collapse(entry.rationale, 600),
      availability: collapse(entry.availability, 40).toLowerCase() || 'source',
      evidence: (Array.isArray(entry.evidence) ? entry.evidence : [])
        .map(item => collapse(item, 300)).filter(Boolean).slice(0, 8),
    });
  }

  return {
    ok: true,
    failureReason: null,
    decisions,
    unknownIds,
    duplicateIds,
    missingIds: [...expected].filter(id => !seen.has(id)),
    raw: base.raw,
  };
}

// ── Semantic adjudication ─────────────────────────────────────────────────

function hasUsableUiLocation(value) {
  const text = collapse(value, 200);
  if (!text) return false;
  // Absence of a surface is a substantive fact about the change, not a wording
  // rule: a capability the user cannot reach is not yet a capability.
  return !/^(?:none|n\/?a|none yet|tbd|unknown|backend only|no ui)\b/i.test(text);
}

function registryMatch(title, registryFeatureNames) {
  const key = normalizeCurationTitle(title);
  if (!key) return null;
  return (Array.isArray(registryFeatureNames) ? registryFeatureNames : [])
    .find(name => normalizeCurationTitle(name) === key) || null;
}

/**
 * Turn one reviewer decision into a disposition.
 *
 * Note what is NOT here: no parent-area lookup, no verb list, no noun list.
 * A decision is downgraded only when a required piece of EVIDENCE is missing,
 * and a downgrade is always `defer` (retryable), never `reject`.
 */
export function evaluateCurationDecision(decision = {}, { registryFeatureNames = [] } = {}) {
  const kind = collapse(decision.decision, 40);
  if (!CURATION_DECISIONS.includes(kind)) {
    return { state: 'deferred', decision: 'defer', reason: 'unknown_decision_value', retryable: true };
  }

  if (kind === 'defer') {
    const reason = CURATION_DEFER_REASONS.includes(decision.reason) ? decision.reason : 'insufficient_evidence';
    return { state: 'deferred', decision: 'defer', reason, retryable: true };
  }

  if (kind === 'reject') {
    // A reject reason outside the substantive list is not honoured. It becomes
    // a deferral so the candidate stays alive and visible.
    if (!CURATION_REJECT_REASONS.includes(decision.reason)) {
      return { state: 'deferred', decision: 'defer', reason: 'unsupported_reject_reason', retryable: true };
    }
    return { state: 'rejected', decision: 'reject', reason: decision.reason, retryable: false };
  }

  if (kind === 'merge_existing_capability') {
    const target = registryMatch(decision.mergeTarget, registryFeatureNames) || collapse(decision.mergeTarget, 200);
    if (!target) {
      return { state: 'deferred', decision: 'defer', reason: 'merge_target_unknown', retryable: true };
    }
    if (!collapse(decision.mergeUpdate, 600)) {
      return { state: 'deferred', decision: 'defer', reason: 'incomplete_entry_fields', retryable: true };
    }
    // The update itself is retained, never discarded, which is the whole point
    // of having this decision at all.
    return { state: 'accepted_merge', decision: 'merge_existing_capability', reason: 'existing_capability_update', mergeTarget: target, retryable: false };
  }

  // add_new_capability
  if (!collapse(decision.capabilityTitle, 200) || !collapse(decision.summary, 600)) {
    return { state: 'deferred', decision: 'defer', reason: 'incomplete_entry_fields', retryable: true };
  }
  if (!hasUsableUiLocation(decision.uiLocation)) {
    return { state: 'deferred', decision: 'defer', reason: 'insufficient_evidence', retryable: true };
  }
  // Source presence is not deployed availability. A claim that something is
  // live must carry evidence; otherwise it waits rather than being published.
  if (decision.availability === 'deployed' && !(decision.evidence || []).length) {
    return { state: 'deferred', decision: 'defer', reason: 'deployed_availability_unverified', retryable: true };
  }
  const existing = registryMatch(decision.capabilityTitle, registryFeatureNames);
  if (existing) {
    // Deterministic de-duplication on an exact registry name. This keeps the
    // update instead of throwing it away.
    return {
      state: 'accepted_merge',
      decision: 'merge_existing_capability',
      reason: 'exact_registry_title_match',
      mergeTarget: existing,
      retryable: false,
    };
  }
  return { state: 'accepted_new', decision: 'add_new_capability', reason: 'distinct_new_capability', retryable: false };
}

/**
 * Reconcile one review batch. Post-condition: `dispositions.length` equals the
 * batch size and every candidateId appears exactly once.
 */
export function reconcileCurationBatch({
  candidates = [],
  parsed = null,
  reviewModel = 'unknown',
  reviewId = '',
  registryFeatureNames = [],
  now = new Date().toISOString(),
} = {}) {
  const batch = (Array.isArray(candidates) ? candidates : []).filter(candidate => candidate?.candidateId);
  const attribution = { reviewedAt: now, reviewModel: collapse(reviewModel, 120) || 'unknown', reviewId: collapse(reviewId, 64) };

  const fail = (reason) => ({
    dispositions: batch.map(candidate => ({
      candidateId: candidate.candidateId,
      state: 'deferred',
      decision: 'defer',
      reason,
      retryable: true,
      decidedBy: 'machinery',
      reviewedInputHash: null,
      // Recorded on every attempt, unlike `reviewedInputHash` above — this is
      // what lets the deferred-cap escape hatch in `selectCurationReviewQueue`
      // tell "attempted since this evidence arrived" from "never looked at
      // again" for a candidate whose deferrals are, by definition, retryable.
      attemptedInputHash: candidate.inputHash || null,
      ...attribution,
    })),
    unknownIds: [],
    duplicateIds: [],
    batchFailureReason: reason,
  });

  if (!parsed) return fail('model_error');
  if (!parsed.ok) return fail(parsed.failureReason || 'malformed_output');

  const byId = new Map(parsed.decisions.map(decision => [decision.candidateId, decision]));
  const duplicates = new Set(parsed.duplicateIds || []);

  const dispositions = batch.map(candidate => {
    const decision = byId.get(candidate.candidateId);
    if (!decision) {
      // The single most important line in this module: an omitted candidate is
      // deferred and retried, never rejected.
      return {
        candidateId: candidate.candidateId,
        state: 'deferred',
        decision: 'defer',
        reason: duplicates.has(candidate.candidateId) ? 'duplicate_decision' : 'missing_decision',
        retryable: true,
        decidedBy: 'machinery',
        reviewedInputHash: null,
        attemptedInputHash: candidate.inputHash || null,
        ...attribution,
      };
    }
    const evaluated = evaluateCurationDecision(decision, { registryFeatureNames });
    return {
      candidateId: candidate.candidateId,
      state: evaluated.state,
      decision: evaluated.decision,
      reason: evaluated.reason,
      retryable: evaluated.retryable === true,
      decidedBy: evaluated.retryable ? 'evidence_gap' : 'reviewer',
      mergeTarget: evaluated.mergeTarget || null,
      entry: {
        capabilityTitle: decision.capabilityTitle,
        uiLocation: decision.uiLocation,
        mcpTool: decision.mcpTool,
        summary: decision.summary,
        deepDive: decision.deepDive,
        mergeUpdate: decision.mergeUpdate,
        availability: decision.availability,
        evidence: decision.evidence,
        rationale: decision.rationale,
      },
      // Only a decision actually made against these inputs records the hash.
      // A machinery deferral records none, so it can never look "already
      // reviewed" on the next pass.
      reviewedInputHash: evaluated.retryable ? null : candidate.inputHash || null,
      // Recorded here regardless of `retryable`, including on a retryable
      // deferral — that is the whole point of this field. It tracks "what was
      // this candidate last attempted against", a separate question from
      // "was it actually reviewed", so the deferred-cap escape hatch in
      // `selectCurationReviewQueue` has something real to compare against.
      attemptedInputHash: candidate.inputHash || null,
      ...attribution,
    };
  });

  return {
    dispositions,
    unknownIds: parsed.unknownIds || [],
    duplicateIds: parsed.duplicateIds || [],
    batchFailureReason: null,
  };
}

export function summarizeCurationAccounting(candidates) {
  const counts = {
    total: 0, provisional: 0, deferred: 0, accepted_new: 0, accepted_merge: 0,
    rejected: 0, published: 0, flagged_removal: 0,
  };
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (!candidate?.candidateId) continue;
    counts.total += 1;
    if (Object.prototype.hasOwnProperty.call(counts, candidate.state)) counts[candidate.state] += 1;
  }
  return counts;
}

export function summarizeCurationDispositions(dispositions) {
  const counts = { reviewed: 0, accepted_new: 0, accepted_merge: 0, rejected: 0, deferred: 0 };
  const deferReasons = {};
  for (const disposition of Array.isArray(dispositions) ? dispositions : []) {
    counts.reviewed += 1;
    if (Object.prototype.hasOwnProperty.call(counts, disposition.state)) counts[disposition.state] += 1;
    if (disposition.state === 'deferred') {
      deferReasons[disposition.reason] = (deferReasons[disposition.reason] || 0) + 1;
    }
  }
  return { ...counts, deferReasons };
}
