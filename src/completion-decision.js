/**
 * #7187 — the single completion decision pass.
 *
 * The authoritative settlement writer is `applyCanonicalVerdict` in queue.js
 * (public name `setVerdict`). It stays the only writer of status, verdict and
 * terminal_reason. This module is the one place that DERIVES what to ask it
 * for: normal settlement, automatic recheck, repair and manual correction all
 * enter through `settleCompletionDecision`, so there is exactly one decision
 * owner and no competing writer.
 *
 * Shape of a pass:
 *   1. resolve the publication destination ONCE (completion-publication-destination.js)
 *   2. submit collected facts to the ledger, which fences stale observations
 *   3. read the CURRENT accepted facts
 *   4. derive the verdict from those facts alone
 *   5. hand exactly one verdict request to the injected authoritative writer
 *
 * Implementation, integration, publication, deployment and acceptance are kept
 * separate on purpose. Proving publication can never erase a missing or failed
 * acceptance verification: it updates the publication fact and the row still
 * reads as not fully verified.
 */

import {
  EVIDENCE_KEYS,
  FACT_STATUS,
  ensureCompletionFactSchema,
  readCurrentFacts,
  submitCompletionFact,
  scheduleEvidenceRetry,
  readEvidenceRetry,
  resolveEvidenceRetry,
  claimDueEvidenceRetries,
} from './completion-fact-ledger.js';
import { resolvePublicationDestination, describePublicationDestination } from './completion-publication-destination.js';
import { resolvePublicationContract, projectConfigForPublicationContract } from './publication-contract.js';
import { awaitDeferredPublicationWriterIdentity } from './publication-writer-gate.js';
import { agentReportedSettlementVerdict } from './push-reconciliation.js';
import { completionVerificationForRow, completionDeliveryProjection } from './completion-verdict-authority.js';

export const DECISION_STATES = Object.freeze({
  SHIPPED: 'SHIPPED',
  INTEGRATED_NOT_PUBLISHED: 'INTEGRATED_NOT_PUBLISHED',
  ACCEPTANCE_EVIDENCE_MISSING: 'ACCEPTANCE_EVIDENCE_MISSING',
  ACCEPTANCE_TESTS_FAILED: 'ACCEPTANCE_TESTS_FAILED',
  // Distinct from the pre-existing REMOTE_STATUS_UNKNOWN, which this codebase
  // also stamps on rows whose verdict stays shipped. This one means the
  // publication destination could not be OBSERVED, and it publishes
  // evidence_incomplete.
  PUBLICATION_EVIDENCE_UNAVAILABLE: 'PUBLICATION_EVIDENCE_UNAVAILABLE',
  PUBLICATION_CONFLICT: 'PUBLICATION_CONFLICT',
  WORK_NOT_COMMITTED: 'WORK_NOT_COMMITTED',
  WORK_NOT_INTEGRATED: 'WORK_NOT_INTEGRATED',
  FAILED: 'FAILED',
  PARTIAL_IMPLEMENTATION: 'PARTIAL_IMPLEMENTATION',
});

const VERDICT_BY_STATE = Object.freeze({
  [DECISION_STATES.SHIPPED]: 'shipped',
  [DECISION_STATES.INTEGRATED_NOT_PUBLISHED]: 'integrated_not_published',
  [DECISION_STATES.ACCEPTANCE_EVIDENCE_MISSING]: 'evidence_incomplete',
  [DECISION_STATES.ACCEPTANCE_TESTS_FAILED]: 'failed',
  [DECISION_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE]: 'evidence_incomplete',
  [DECISION_STATES.PUBLICATION_CONFLICT]: 'partial',
  [DECISION_STATES.WORK_NOT_COMMITTED]: 'failed',
  [DECISION_STATES.WORK_NOT_INTEGRATED]: 'failed',
  [DECISION_STATES.FAILED]: 'failed',
  [DECISION_STATES.PARTIAL_IMPLEMENTATION]: 'partial',
});

// States whose only missing input is a Git observation that was unavailable.
// They are retryable; everything else needs a human or a new run.
const RETRYABLE_STATES = new Set([DECISION_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE]);

function text(value) {
  return String(value ?? '').trim();
}

function hashOrNull(value) {
  const normalized = text(value).toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(normalized) ? normalized : null;
}

function statusOf(fact) {
  return fact ? fact.status : null;
}

function shortHash(value) {
  const hash = hashOrNull(value);
  return hash ? hash.slice(0, 8) : null;
}

/**
 * Derive the verdict from the CURRENT accepted facts. Pure: no I/O, no writes,
 * no reading of agent notes text. A missing fact is missing evidence, never an
 * inferred failure.
 */
export function deriveCompletionDecision({
  facts = {},
  destination = null,
  row = null,
  adjudication = null,
} = {}) {
  const implementation = facts[EVIDENCE_KEYS.IMPLEMENTATION] || null;
  const integration = facts[EVIDENCE_KEYS.INTEGRATION] || null;
  const publication = facts[EVIDENCE_KEYS.PUBLICATION] || null;
  const acceptance = facts[EVIDENCE_KEYS.ACCEPTANCE] || null;
  const deployment = facts[EVIDENCE_KEYS.DEPLOYMENT] || null;
  const pushRequired = destination?.pushRequired === true;
  const commit = hashOrNull(
    implementation?.sourceCommit
      || integration?.sourceCommit
      || publication?.sourceCommit
      || row?.commit_verified_hash
      || row?.reported_commit_hash,
  );

  const observations = {
    implementation: statusOf(implementation),
    integration: statusOf(integration),
    publication: statusOf(publication),
    acceptance: statusOf(acceptance),
    deployment: statusOf(deployment),
  };

  let state = null;
  let headline = null;
  let retryEvidenceKey = null;

  if (statusOf(implementation) === FACT_STATUS.FAILED) {
    state = DECISION_STATES.FAILED;
    headline = 'The run failed before producing an attributable commit';
  } else if (statusOf(implementation) === FACT_STATUS.ABSENT) {
    state = DECISION_STATES.WORK_NOT_COMMITTED;
    headline = 'No attributable commit was produced';
  } else if (statusOf(integration) === FACT_STATUS.CONFLICT || statusOf(publication) === FACT_STATUS.CONFLICT) {
    // A genuine conflict is actionable, not retryable. Automatic retries here
    // would spin forever against a state only a person can resolve.
    state = DECISION_STATES.PUBLICATION_CONFLICT;
    headline = `Publication to ${describePublicationDestination(destination)} conflicts and needs resolution`;
  } else if (statusOf(implementation) === FACT_STATUS.UNAVAILABLE
    || statusOf(integration) === FACT_STATUS.UNAVAILABLE) {
    state = DECISION_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE;
    headline = 'Integration evidence is unavailable';
    retryEvidenceKey = statusOf(implementation) === FACT_STATUS.UNAVAILABLE
      ? EVIDENCE_KEYS.IMPLEMENTATION
      : EVIDENCE_KEYS.INTEGRATION;
  } else if (statusOf(integration) === FACT_STATUS.ABSENT) {
    state = DECISION_STATES.WORK_NOT_INTEGRATED;
    headline = `Attributed work is not on ${describePublicationDestination(destination)}`;
  } else if (pushRequired && statusOf(publication) === FACT_STATUS.UNAVAILABLE) {
    state = DECISION_STATES.PUBLICATION_EVIDENCE_UNAVAILABLE;
    headline = `Publication to ${describePublicationDestination(destination)} could not be observed`;
    retryEvidenceKey = EVIDENCE_KEYS.PUBLICATION;
  } else if (pushRequired && statusOf(publication) !== FACT_STATUS.PRESENT) {
    state = DECISION_STATES.INTEGRATED_NOT_PUBLISHED;
    headline = commit
      ? `Integrated, not published · ${shortHash(commit)}`
      : 'Integrated, not published';
  } else if (agentReportedSettlementVerdict(row) === 'partial') {
    state = DECISION_STATES.PARTIAL_IMPLEMENTATION;
    headline = 'Partial — publication does not replace the agent report';
  } else {
    state = DECISION_STATES.SHIPPED;
    headline = commit ? `Shipped · ${shortHash(commit)}` : 'Shipped';
  }

  const derivedVerdict = VERDICT_BY_STATE[state] || 'partial';
  const decision = {
    ...completionDeliveryProjection(row || {}, derivedVerdict, { observations }),
    verificationStatus: completionVerificationForRow(row || {}, { observations }),
    state,
    verdict: derivedVerdict,
    headline,
    commit,
    observations,
    destination: destination
      ? {
        remote: destination.remote,
        branch: destination.branch,
        branchSource: destination.branchSource,
        ref: destination.remoteRef,
        localRef: destination.localRef,
        label: destination.label,
        pushRequired,
      }
      : null,
    retryable: RETRYABLE_STATES.has(state),
    retryEvidenceKey,
    adjudicated: false,
    factVersions: Object.fromEntries(
      Object.entries(facts).map(([key, fact]) => [key, fact?.observationVersion ?? null]),
    ),
  };

  if (!adjudication) return decision;

  // An explicit operator adjudication replaces the headline verdict. It cannot
  // delete evidence: the derived state, the failing/missing acceptance fact and
  // the adjudication's provenance all stay on the record.
  const adjudicatedVerdict = text(adjudication.verdict).toLowerCase();
  if (!adjudicatedVerdict) return decision;
  const acceptanceUnproven = !!acceptance && statusOf(acceptance) !== FACT_STATUS.PRESENT;
  return {
    ...decision,
    verdict: adjudicatedVerdict,
    state: adjudicatedVerdict === 'shipped' ? DECISION_STATES.SHIPPED : decision.state,
    headline: adjudicatedVerdict === 'shipped'
      ? (commit ? `Operator-adjudicated shipped · ${shortHash(commit)}` : 'Operator-adjudicated shipped')
      : decision.headline,
    adjudicated: true,
    adjudication: {
      actor: text(adjudication.actor) || null,
      note: text(adjudication.note) || null,
      provenance: adjudication.provenance ?? null,
      derivedState: decision.state,
      derivedVerdict,
      // Loud, durable, and impossible to mistake for a verified acceptance.
      acceptanceEvidenceRetained: acceptanceUnproven ? (statusOf(acceptance) || 'missing') : 'present',
      overridesUnprovenAcceptance: adjudicatedVerdict === 'shipped' && acceptanceUnproven,
    },
    retryable: false,
    retryEvidenceKey: null,
  };
}

function terminalReasonFor(decision, { source, extraEvidence = {} }) {
  return {
    state: decision.state,
    headline: decision.headline,
    evidence: {
      source: source || 'completion-decision',
      decisionVersion: 1,
      implementationCompleteness: decision.implementationCompleteness,
      missingScope: decision.missingScope,
      verificationStatus: decision.verificationStatus,
      deliveryStatus: decision.deliveryStatus,
      commit: decision.commit,
      observations: decision.observations,
      publicationDestination: decision.destination,
      factVersions: decision.factVersions,
      ...(decision.adjudicated ? { adjudication: decision.adjudication } : {}),
      ...extraEvidence,
    },
  };
}

/**
 * The authoritative coordinator. Accepts submitted facts, persists the accepted
 * ones, derives the verdict from the CURRENT facts, and issues exactly one
 * verdict request through `applyVerdict` (queue.setVerdict / applyCanonicalVerdict).
 *
 * `applyVerdict` is injected so this module stays free of queue.js's transitive
 * server dependencies and remains testable against a bare temporary database.
 */
export function settleCompletionDecision({
  db,
  row,
  projectConfig = {},
  facts = [],
  adjudication = null,
  collector = 'completion-decision',
  source = 'git_commit',
  correctionReason = null,
  applyVerdict = null,
  scheduleRetries = true,
  retryBudget = 6,
  retryToken = null,
  now = null,
} = {}) {
  if (!db) throw new Error('settleCompletionDecision requires a database handle');
  if (!row?.id) return { ok: false, reason: 'queue-row-required' };
  ensureCompletionFactSchema(db);
  const rowId = Number(row.id);
  projectConfig = projectConfigForPublicationContract(projectConfig, resolvePublicationContract({ row, projectConfig }));
  const destination = resolvePublicationDestination(projectConfig);
  const nowIso = now ? new Date(now).toISOString() : new Date().toISOString();

  const submissions = [];
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (!fact?.evidenceKey || !fact?.status) continue;
    submissions.push(submitCompletionFact(db, {
      queueRowId: rowId,
      evidenceKey: fact.evidenceKey,
      status: fact.status,
      collector: text(fact.collector) || collector,
      observationVersion: fact.observationVersion ?? null,
      launchAttemptId: fact.launchAttemptId ?? row.launch_attempt_id ?? null,
      sourceCommit: fact.sourceCommit ?? null,
      destinationRef: fact.destinationRef ?? destination.remoteRef,
      destinationLabel: destination.label,
      observedAt: fact.observedAt ?? nowIso,
      payload: fact.payload ?? {},
      now: nowIso,
    }));
  }

  const current = readCurrentFacts(db, rowId);
  const decision = deriveCompletionDecision({ facts: current, destination, row, adjudication });
  const acceptedSubmissions = submissions.filter(entry => entry.accepted && !entry.duplicate);
  const factsChanged = acceptedSubmissions.length > 0;

  // Bounded retry for unavailable evidence, and release for everything else.
  let retry = null;
  if (decision.retryable && decision.retryEvidenceKey && scheduleRetries) {
    const scheduled = scheduleEvidenceRetry(db, {
      queueRowId: rowId,
      evidenceKey: decision.retryEvidenceKey,
      reason: decision.state,
      budget: retryBudget,
      claimToken: retryToken,
      now: nowIso,
    });
    retry = scheduled.retry;
    if (!scheduled.scheduled && scheduled.reason === 'retry-budget-exhausted') {
      // Budget exhaustion keeps the explicit unavailable state and the supported
      // recheck path. It never fabricates a conflict or a success.
      decision.retryExhausted = true;
    }
  } else if (decision.retryEvidenceKey == null) {
    for (const key of Object.values(EVIDENCE_KEYS)) {
      const existing = readEvidenceRetry(db, rowId, key);
      if (existing && ['scheduled', 'in_flight'].includes(existing.state)) {
        resolveEvidenceRetry(db, {
          queueRowId: rowId,
          evidenceKey: key,
          outcome: decision.state === DECISION_STATES.PUBLICATION_CONFLICT ? 'conflict' : 'resolved',
          reason: decision.state,
          now: nowIso,
        });
      }
    }
  }

  const terminalReason = terminalReasonFor(decision, {
    source: decision.adjudicated ? 'manual' : source,
    extraEvidence: { factsChanged, evaluatedAt: nowIso },
  });

  // The canonical verdict object the authoritative writer's shipped gate reads.
  // It is derived from the SAME facts as the decision, so the two can never
  // disagree; without it applyCanonicalVerdict would rewrite this pass's
  // terminal reason back to REMOTE_STATUS_UNKNOWN.
  const publicationProven = decision.observations.publication === FACT_STATUS.PRESENT;
  const integrationProven = decision.observations.integration === FACT_STATUS.PRESENT;
  const canonicalVerdict = decision.commit && integrationProven
    ? {
      terminalState: decision.state,
      publishState: publicationProven
        ? 'PUSHED'
        : destination.pushRequired ? 'COMMITTED_NOT_PUSHED' : 'POLICY_NOT_REQUIRED',
      commitEvidence: {
        hash: decision.commit,
        attributed: true,
        reachable: true,
        authoritativeRef: publicationProven ? destination.remoteRef : destination.localRef,
      },
    }
    : null;

  // Unavailable evidence is not a negative answer. A row that already settled
  // as delivered must never be demoted because a fetch failed: the facts and the
  // bounded retry are recorded, and the verdict is left alone until the
  // destination actually answers.
  const existingVerdict = String(row?.verdict || '').trim().toLowerCase();
  const unavailableWouldDemote = decision.retryable
    && !decision.adjudicated
    && ['shipped', 'integrated_not_published'].includes(existingVerdict);

  let verdictResult = null;
  if (unavailableWouldDemote) {
    verdictResult = { changed: false, suppressed: 'unavailable-evidence-cannot-demote', row };
  } else if (typeof applyVerdict === 'function') {
    verdictResult = applyVerdict(rowId, decision.verdict, {
      source: decision.adjudicated ? 'manual' : source,
      verdictSource: decision.adjudicated ? 'manual' : undefined,
      correctionReason: correctionReason
        || (decision.adjudicated ? 'manual_override' : undefined),
      terminalReason,
      evidence: {
        writer: 'completion-decision-authority',
        decision: {
          state: decision.state,
          verdict: decision.verdict,
          observations: decision.observations,
          factVersions: decision.factVersions,
        },
        commit: decision.commit,
        publicationDestination: decision.destination,
        ...(canonicalVerdict ? { canonicalVerdict } : {}),
        ...(publicationProven && !decision.adjudicated ? { remoteReverification: true, publicationConfirmed: true } : {}),
        ...(decision.adjudicated
          ? {
            manualOverride: true,
            actor: decision.adjudication.actor,
            operatorNote: decision.adjudication.note,
            commitVerified: Boolean(decision.commit),
          }
          : {}),
      },
    });
  }

  return {
    ok: true,
    decision,
    destination,
    submissions,
    factsChanged,
    facts: current,
    retry,
    terminalReason,
    verdictResult,
  };
}

// Prepare the exact request emitted by the decision before entering the
// synchronous verdict writer. Git assertions are delivery observations, never
// acceptance evidence. An unavailable worker schedules the existing retry.
export async function settleCompletionDecisionWithGitEvidence({
  prepareGitEvidence, collectGitEvidence, applyVerdict, ...options
} = {}) {
  let write = null;
  const result = settleCompletionDecision({
    ...options,
    applyVerdict: (id, verdict, request) => { write = { id, verdict, request }; return { deferred: true }; },
  });
  if (!write) return result;
  const request = prepareGitEvidence(write.id, { evidence: write.request.evidence });
  let prepared = null;
  if (request) {
    try {
      const collected = await collectGitEvidence(request);
      if (collected?.ok === true) prepared = { ...collected, key: request.key };
    } catch { /* worker absence is retryable, never an assertion failure */ }
  }
  const factsAdvanced = () => {
    const currentVersions = Object.fromEntries(Object.entries(readCurrentFacts(options.db, write.id))
      .map(([key, fact]) => [key, fact?.observationVersion ?? null]));
    if (JSON.stringify(currentVersions) === JSON.stringify(result.decision.factVersions)) return false;
    result.verdictResult = { changed: false, suppressed: 'completion-facts-advanced-during-git-observation' };
    result.retry = scheduleEvidenceRetry(options.db, {
      queueRowId: write.id, evidenceKey: EVIDENCE_KEYS.INTEGRATION,
      reason: 'COMPLETION_FACTS_ADVANCED', now: options.now, claimToken: options.retryToken,
    }).retry;
    return true;
  };
  if (factsAdvanced()) return result;
  const apply = () => applyVerdict(write.id, write.verdict, {
    ...write.request,
    ...(prepared ? { precomputedGitEvidence: prepared } : {}),
  });
  result.verdictResult = apply();
  // #7577 shape, applied to the settlement writer: a DEFERRED publication
  // writer-gate refusal means "identity not resolved yet", not "refused". Wait
  // for the hydration the gate itself started and ask the SAME gate once more;
  // every lane guard still decides the second answer. Without this, one
  // transient identity timeout silently dropped the shipped write (#7961 HX).
  const gate = result.verdictResult?.writerGate;
  if (result.verdictResult?.rejected === true && gate?.enforced === true && gate?.deferred === true) {
    const awaited = await awaitDeferredPublicationWriterIdentity({ repositoryPath: gate.repositoryPath });
    if (awaited?.ok === true) {
      if (factsAdvanced()) return result;
      result.verdictResult = apply();
    }
  }
  if (result.verdictResult?.reason === 'stale-precomputed-git-evidence'
      || (request?.payload?.assertionInput
        && typeof prepared?.postPublishAssertions?.passed !== 'boolean')) {
    result.retry = scheduleEvidenceRetry(options.db, {
      queueRowId: write.id, evidenceKey: EVIDENCE_KEYS.INTEGRATION,
      reason: 'ASYNC_GIT_EVIDENCE_UNAVAILABLE', now: options.now,
      claimToken: options.retryToken,
    }).retry;
  }
  return result;
}

// Consume persisted retries on the existing lifecycle tick, without a new timer.
export async function runCompletionEvidenceRetries({ db, readRow, recheck, now = null, limit = 25 } = {}) {
  const { claimed, token } = claimDueEvidenceRetries(db, { now, limit });
  const outcomes = [];
  for (const retry of claimed) {
    const row = readRow(retry.queueRowId);
    if (!row || !['partial', 'evidence_incomplete', 'finalizing', 'finalizing_blocked', 'completed', 'integrated_not_published'].includes(row.status)) {
      resolveEvidenceRetry(db, { queueRowId: retry.queueRowId, evidenceKey: retry.evidenceKey, reason: 'current-row-not-recoverable', now });
      continue;
    }
    try {
      outcomes.push(await recheck(row, { retryToken: token }));
    } catch (error) {
      scheduleEvidenceRetry(db, { queueRowId: retry.queueRowId, evidenceKey: retry.evidenceKey,
        reason: String(error?.message || error), claimToken: token, now });
    }
  }
  return outcomes;
}

/**
 * Read-only projection of the current decision. The API, the completion
 * history and the sidebar all read this, so no surface can disagree with the
 * settlement that produced it.
 */
export function completionDecisionProjection(db, row, projectConfig = {}) {
  if (!db || !row?.id) return null;
  ensureCompletionFactSchema(db);
  projectConfig = projectConfigForPublicationContract(projectConfig, resolvePublicationContract({ row, projectConfig }));
  const destination = resolvePublicationDestination(projectConfig);
  const facts = readCurrentFacts(db, Number(row.id));
  if (!Object.keys(facts).length) return null;
  return {
    ...deriveCompletionDecision({ facts, destination, row }),
    facts,
  };
}
