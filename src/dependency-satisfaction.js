import { getDependencyOutcomeRows, resolvePromptOutcomeRow } from './prompt-outcome-row.js';
import { completionVerdictForRow } from './completion-verdict-authority.js';

const SATISFIED_TERMINAL_STATES = new Set([
  'SHIPPED',
  'COMPLETED',
  'INTEGRATED_NOT_PUBLISHED',
  'SUPERSEDED_BY_OPERATOR',
]);

const BLOCKING_TERMINAL_STATES = new Set([
  'PARTIAL',
  'NEEDS_RECOVERY',
  'FAILED',
  'CANCELLED',
  'EVIDENCE_INCOMPLETE',
  'STUCK',
  'TIMEOUT',
  'NEEDS_INPUT',
  'VERIFICATION_FAILED',
  'VERIFICATION_UNREPORTED',
]);

// Keep dependency placement independent from the reconciliation module: these
// terminal states name delivery doubt, not a terminal task or verification
// failure. Their remote proof is persisted by the publication authority.
const DERIVED_PUBLICATION_DOUBT_STATES = new Set([
  'COMMITTED_LOCAL_UNPUSHED',
  'REMOTE_STATUS_UNKNOWN',
  'INTEGRATED_NOT_PUSHED',
  'INTEGRATED_NOT_PUBLISHED',
  'COMMITTED_NOT_PUSHED',
  'COMMITTED_NO_UPSTREAM',
  'WORK_NOT_INTEGRATED',
]);

function normalizedState(value) {
  return String(value || '').trim().toUpperCase();
}

function parsedTerminalReason(row, getTerminalReason) {
  if (!row) return null;
  if (typeof getTerminalReason === 'function' && row.id != null) {
    try {
      const resolved = getTerminalReason(row.id);
      if (resolved) return resolved;
    } catch { /* startup can race terminal-reason storage */ }
  }
  if (row.terminalReason && typeof row.terminalReason === 'object') return row.terminalReason;
  if (row.terminal_reason && typeof row.terminal_reason === 'object') return row.terminal_reason;
  const raw = row.terminal_reason || row.terminalReason;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function integratedCanonicalEvidence(value, terminalReason = null) {
  const reason = terminalReason || parsedTerminalReason(value, null);
  const evidence = reason?.evidence || {};
  const commit = value?.integratedCommitHash
    || value?.integrated_commit_hash
    || evidence.integrationCommit
    || null;
  return evidence.integratedCanonical === true && isRealDependencyCommit(commit)
    ? String(commit).trim()
    : null;
}

export function isRealDependencyCommit(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  return !/^(?:none|no commit detected|\(pending\)|pending|n\/a|null|undefined)$/i.test(text);
}

export function resolveProjectionDependencyEvidence(projectionEntry) {
  if (!projectionEntry) return { satisfied: false, resolvedState: 'MISSING', reason: 'projection-missing' };

  const status = normalizedState(projectionEntry.status);
  const finalState = normalizedState(projectionEntry.finalState);
  const terminalState = normalizedState(projectionEntry.terminalReason?.state);
  const flags = Array.isArray(projectionEntry.flags) ? projectionEntry.flags.map(String) : [];
  const hasImplementationCommit = projectionEntry.hasImplementationCommit === true
    || projectionEntry.finalizationRepair != null
    || flags.some(flag => /^db-[a-z_]+-git-shipped$/i.test(flag));
  const shippedState = SATISFIED_TERMINAL_STATES.has(status)
    || SATISFIED_TERMINAL_STATES.has(finalState)
    || SATISFIED_TERMINAL_STATES.has(terminalState);
  const legacyVerificationOnly = ['VERIFICATION_FAILED', 'VERIFICATION_UNREPORTED'].includes(terminalState);
  const integratedCommit = integratedCanonicalEvidence(projectionEntry, projectionEntry.terminalReason);

  // Verdict and dependency readiness answer different questions. A Partial
  // report remains Partial, but exact canonical integration evidence proves the
  // repository prerequisite landed and therefore must not hold a chain.
  if (integratedCommit) {
    return {
      satisfied: true,
      resolvedState: 'INTEGRATED',
      reason: 'canonical-integration-evidence',
      commit: integratedCommit,
    };
  }

  // Older rows encoded verification evidence as a terminal veto. Once a real
  // implementation commit exists, that legacy presentation state cannot hold
  // dependent work: verification is record-only under #6358.
  if (legacyVerificationOnly && isRealDependencyCommit(projectionEntry.commit) && hasImplementationCommit) {
    return {
      satisfied: true,
      resolvedState: 'SHIPPED',
      reason: 'legacy-verification-advisory-with-implementation-commit',
      commit: projectionEntry.commit,
    };
  }

  if (isRealDependencyCommit(projectionEntry.commit) && (hasImplementationCommit || shippedState)) {
    return {
      satisfied: true,
      resolvedState: SATISFIED_TERMINAL_STATES.has(finalState) ? finalState : 'SHIPPED',
      reason: hasImplementationCommit ? 'implementation-commit' : 'projection-shipped',
      commit: projectionEntry.commit,
    };
  }

  const explicitBlock = [terminalState, finalState, status].find(state => BLOCKING_TERMINAL_STATES.has(state));
  if (explicitBlock) {
    return {
      satisfied: false,
      resolvedState: explicitBlock,
      reason: `projection-${explicitBlock.toLowerCase()}`,
    };
  }

  return {
    satisfied: false,
    resolvedState: status || finalState || terminalState || 'UNKNOWN',
    reason: 'projection-has-no-implementation-commit',
  };
}

export function resolveDependencySatisfaction({
  dependency,
  projectionEntry = null,
  queueRows = [],
  logShipped = false,
  getTerminalReason = null,
  db = null,
  project = null,
} = {}) {
  const dep = String(dependency || '').replace(/^#/, '').trim();
  if (db && project) {
    try { queueRows = getDependencyOutcomeRows(db, project, dep); }
    catch (error) {
      return { dependency: dep, satisfied: false, resolvedState: 'LINEAGE_INVALID', reason: error.message,
        message: `Dependency #${dep} lineage is invalid: ${error.message}`, commit: null };
    }
  }
  const rows = Array.isArray(queueRows) ? queueRows.filter(Boolean) : [queueRows].filter(Boolean);
  const outcome = resolvePromptOutcomeRow({ rows });
  const outcomeRow = outcome.row;
  if (outcome.error || outcome.cycle) {
    return { dependency: dep, satisfied: false, resolvedState: 'LINEAGE_INVALID',
      reason: outcome.error || 'cyclic-lineage',
      message: `Dependency #${dep} lineage is invalid: ${outcome.error || 'cyclic-lineage'}`, commit: null };
  }
  if (outcome.successorQueueRowId != null) {
    return {
      dependency: dep,
      satisfied: false,
      resolvedState: 'SUCCESSOR_UNAVAILABLE',
      reason: 'queue-successor-unavailable',
      message: `Dependency #${dep} successor q${outcome.successorQueueRowId} is unavailable`,
      commit: null,
    };
  }

  const finalizingRow = normalizedState(outcomeRow?.status) === 'FINALIZING'
    ? outcomeRow
    : null;
  if (finalizingRow) {
    return {
      dependency: dep,
      satisfied: false,
      resolvedState: 'FINALIZING',
      reason: 'queue-finalizing',
      message: `Dependency #${dep} is finalizing`,
      commit: null,
    };
  }

  const terminalReason = parsedTerminalReason(outcomeRow, getTerminalReason);
  const derivedTerminalState = normalizedState(terminalReason?.state);
  const canonicalTerminalState = normalizedState(terminalReason?.evidence?.canonicalVerdict?.terminalState);
  const derivedPublicationDoubt = [derivedTerminalState, canonicalTerminalState]
    .some(state => DERIVED_PUBLICATION_DOUBT_STATES.has(state));
  const resolvedOutcome = completionVerdictForRow(outcomeRow);
  const integratedCommit = resolvedOutcome.evidence.integratedCommit;
  const remotelyPublished = resolvedOutcome.evidence.verifiedRemoteIntegration;

  // Publication doubt is a delivery question, not a retry/manual-review
  // verdict. While the remote fact is pending the dependent remains in the
  // ordinary recheckable wait; once that exact integration is confirmed, an
  // unrelated verification failure remains recorded but cannot hold the chain.
  if (remotelyPublished) {
    return {
      dependency: dep,
      satisfied: true,
      resolvedState: 'PUBLISHED',
      reason: 'remote-publication-confirmed',
      commit: String(integratedCommit),
      queueRowId: Number(outcomeRow?.id) || null,
    };
  }
  if (outcomeRow && outcome.lineage.length > 1) {
    const status = normalizedState(outcomeRow.status);
    const terminalState = normalizedState(parsedTerminalReason(outcomeRow, getTerminalReason)?.state);
    const verifiedCommit = outcomeRow.commit_verified_hash ?? outcomeRow.commitVerifiedHash;
    if (!BLOCKING_TERMINAL_STATES.has(terminalState)
        && !BLOCKING_TERMINAL_STATES.has(status)
        && !['PENDING', 'PENDING_APPROVAL', 'PENDING_REVIEW', 'WAITING', 'LAUNCHING', 'PROVISIONING', 'RUNNING', 'FINALIZING', 'CANCEL_REQUESTED'].includes(status)
        && (status === 'COMPLETED' || SATISFIED_TERMINAL_STATES.has(terminalState))) {
      return {
        dependency: dep,
        satisfied: true,
        resolvedState: terminalState || 'COMPLETED',
        reason: terminalState ? 'successor-terminal-state' : 'successor-completed',
        commit: verifiedCommit || null,
        queueRowId: Number(outcomeRow.id),
      };
    }
    const resolvedState = BLOCKING_TERMINAL_STATES.has(terminalState) ? terminalState : status || terminalState || 'PENDING';
    const displayState = resolvedState.toLowerCase().replace(/_/g, ' ');
    return {
      dependency: dep,
      satisfied: false,
      resolvedState,
      reason: `queue-successor-${displayState.replace(/\s+/g, '-')}`,
      message: `Dependency #${dep} successor is ${displayState}`,
      commit: null,
    };
  }

  if (derivedPublicationDoubt) {
    const displayState = (derivedTerminalState || canonicalTerminalState).toLowerCase().replace(/_/g, ' ');
    return {
      dependency: dep,
      satisfied: false,
      resolvedState: derivedTerminalState || canonicalTerminalState,
      reason: 'publication-doubt-awaiting-remote-confirmation',
      message: `Dependency #${dep} publication is awaiting remote confirmation (${displayState})`,
      commit: null,
    };
  }

  // This is intentionally the same accessor used by the dashboard row badge.
  // Lifecycle and report-display fields cannot release a row whose persisted
  // settlement verdict says the work did not ship.
  if (resolvedOutcome.verdict && resolvedOutcome.verdict !== 'shipped') {
    const resolvedState = normalizedState(resolvedOutcome.verdict);
    const displayState = resolvedState.toLowerCase().replace(/_/g, ' ');
    return {
      dependency: dep,
      satisfied: false,
      resolvedState,
      verdict: resolvedOutcome.verdict,
      reason: `completion-verdict-${resolvedOutcome.source || 'unknown'}`,
      message: `Dependency #${dep} outcome is ${displayState}`,
      commit: null,
    };
  }
  if (resolvedOutcome.verdict === 'shipped') {
    return {
      dependency: dep,
      satisfied: true,
      resolvedState: 'SHIPPED',
      reason: `completion-verdict-${resolvedOutcome.source || 'unknown'}`,
      commit: outcomeRow?.commit_verified_hash || outcomeRow?.commitVerifiedHash || null,
      queueRowId: Number(outcomeRow?.id) || null,
    };
  }

  const projection = resolveProjectionDependencyEvidence(projectionEntry);
  if (projection.satisfied) return { dependency: dep, ...projection };
  let blockingRowState = null;
  for (const row of outcomeRow ? [outcomeRow] : rows) {
    const status = normalizedState(row.status);
    const reason = parsedTerminalReason(row, getTerminalReason);
    const terminalState = normalizedState(reason?.state);
    const integratedCommit = integratedCanonicalEvidence(row, reason);
    if (integratedCommit) {
      return {
        dependency: dep,
        satisfied: true,
        resolvedState: 'INTEGRATED',
        reason: 'queue-canonical-integration-evidence',
        commit: integratedCommit,
      };
    }
    if (BLOCKING_TERMINAL_STATES.has(terminalState)) {
      blockingRowState = { resolvedState: terminalState, verdict: status || null };
      continue;
    }
    if (status === 'COMPLETED' || SATISFIED_TERMINAL_STATES.has(terminalState)) {
      return {
        dependency: dep,
        satisfied: true,
        resolvedState: terminalState || 'COMPLETED',
        reason: terminalState ? 'queue-terminal-state' : 'queue-completed',
        commit: row.commit_verified_hash || row.commitVerifiedHash || projection.commit || null,
        queueRowId: Number(row.id),
      };
    }
  }

  if (blockingRowState) {
    const displayState = blockingRowState.resolvedState.toLowerCase().replace(/_/g, ' ');
    return {
      dependency: dep,
      satisfied: false,
      resolvedState: blockingRowState.resolvedState,
      verdict: blockingRowState.verdict,
      reason: `queue-${displayState.replace(/\s+/g, '-')}`,
      message: `Dependency #${dep} is ${displayState}`,
      commit: null,
    };
  }

  if (logShipped) {
    return {
      dependency: dep,
      satisfied: true,
      resolvedState: 'SHIPPED',
      reason: 'completion-log-shipped',
      commit: null,
    };
  }

  const row = outcomeRow || rows[rows.length - 1] || null;
  const status = normalizedState(row?.status);
  const terminalState = normalizedState(parsedTerminalReason(row, getTerminalReason)?.state);
  const resolvedState = terminalState || status || (projectionEntry ? projection.resolvedState : 'MISSING');
  const displayState = resolvedState.toLowerCase().replace(/_/g, ' ');
  return {
    dependency: dep,
    satisfied: false,
    resolvedState,
    reason: row ? `queue-${displayState.replace(/\s+/g, '-')}` : projection.reason,
    message: resolvedState === 'MISSING'
      ? `Dependency #${dep} unconfirmable - manual review required`
      : `Dependency #${dep} is ${displayState}${resolvedState === 'PARTIAL' ? ' (no implementation commit found)' : ''}`,
    commit: null,
  };
}

function manualReviewMessage(result) {
  const message = result?.message
    || `Dependency #${result?.dependency || '?'} unconfirmable`;
  return /manual review required/i.test(message)
    ? message
    : `${message} - manual review required`;
}

export function decideDependencyLaunch(evaluations = [], {
  approved = true,
  approvalAuthority = approved ? 'legacy-approved' : 'missing',
  freeSlotAvailable = true,
} = {}) {
  const list = Array.isArray(evaluations) ? evaluations : [];
  const unmet = list.filter(result => !result?.satisfied);
  if (unmet.length) {
    return {
      ready: false,
      action: 'hold',
      nextStatus: 'waiting',
      reason: 'dependencies-unresolved',
      approvalAuthority,
      preserveApproval: approved === true,
      waitingFor: unmet.map(manualReviewMessage),
    };
  }
  if (!approved) {
    return {
      ready: false,
      action: 'hold',
      nextStatus: 'pending_approval',
      reason: 'approval-missing',
      approvalAuthority,
      preserveApproval: false,
      waitingFor: [],
    };
  }
  if (!freeSlotAvailable) {
    return {
      ready: false,
      action: 'hold',
      nextStatus: 'pending',
      reason: 'capacity-unavailable',
      approvalAuthority,
      preserveApproval: true,
      waitingFor: ['No execution slot available'],
    };
  }
  return {
    ready: true,
    action: 'launch',
    nextStatus: 'pending',
    reason: 'dependencies-satisfied-and-approved',
    approvalAuthority,
    preserveApproval: true,
    waitingFor: [],
  };
}

// Initial queue placement answers a narrower question than dispatch: should the
// row be visible in its intended Launchpad/Queue state at all? An unapproved row
// remains in its approval lane while its dependencies are informational; only an
// approved row is parked in Waiting. Keeping this decision beside
// resolveDependencySatisfaction prevents intake and release sweeps from
// inventing separate success rules.
export function decideInitialDependencyPlacement(evaluations = [], {
  intendedStatus = 'pending_approval',
  approved = false,
} = {}) {
  const list = Array.isArray(evaluations) ? evaluations : [];
  const unmet = list.filter(result => result?.satisfied !== true);
  const waitingFor = unmet.map(manualReviewMessage);
  if (!unmet.length) {
    return {
      status: intendedStatus,
      dependencyBlocked: false,
      waitingFor: [],
    };
  }
  if (!approved && ['pending_approval', 'pending_review'].includes(String(intendedStatus || '').trim())) {
    return {
      status: intendedStatus,
      dependencyBlocked: false,
      waitingFor,
    };
  }
  return {
    status: 'waiting',
    dependencyBlocked: true,
    waitingFor,
  };
}
