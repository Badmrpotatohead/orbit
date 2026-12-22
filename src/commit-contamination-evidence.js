import { isQueueChurnPath, normalizeRepoRelativePath } from './paths.js';

export const CONTAMINATION_EVIDENCE_STATES = Object.freeze({
  VALID: 'COMMIT_CONTAMINATION_EVIDENCE_VALID',
  MISSING: 'COMMIT_CONTAMINATION_EVIDENCE_MISSING',
  CHURN_ONLY: 'COMMIT_CONTAMINATION_CHURN_ONLY',
  COMMIT_MISMATCH: 'COMMIT_CONTAMINATION_COMMIT_MISMATCH',
});

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function normalizePath(value) {
  return normalizeRepoRelativePath(typeof value === 'string' ? value : value?.path);
}

function normalizeCommit(value) {
  const commit = String(value || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(commit) ? commit : null;
}

export function assessCommitContaminationEvidence(evidence = {}, { verifiedCommit = null, requireCommit = true } = {}) {
  const recordedCommit = normalizeCommit(evidence.commit ?? evidence.commitHash);
  const rowCommit = normalizeCommit(verifiedCommit);
  const sameCommit = recordedCommit && rowCommit
    && (recordedCommit === rowCommit || recordedCommit.startsWith(rowCommit) || rowCommit.startsWith(recordedCommit));
  if (recordedCommit && rowCommit && !sameCommit) {
    return {
      ok: false,
      state: CONTAMINATION_EVIDENCE_STATES.COMMIT_MISMATCH,
      commit: rowCommit,
      recordedCommit,
      rejectedPaths: [],
      classifications: [],
      detail: `Quarantine commit ${recordedCommit} does not match the row's verified commit ${rowCommit}.`,
    };
  }

  const commit = rowCommit || recordedCommit;
  const hasRejectedPathEvidence = Array.isArray(evidence.rejectedPaths);
  const rawRejectedPaths = hasRejectedPathEvidence
    ? unique(evidence.rejectedPaths.map(normalizePath))
    : [];
  const rawClassifications = Array.isArray(evidence.classifications)
    ? evidence.classifications.filter(item => item && typeof item === 'object')
    : [];
  const churnPaths = unique([
    ...rawRejectedPaths,
    ...rawClassifications.map(normalizePath),
  ].filter(isQueueChurnPath));
  const rejectedPaths = rawRejectedPaths.filter(path => !isQueueChurnPath(path));
  const classifications = rawClassifications.filter(item => {
    const path = normalizePath(item);
    return !path || !isQueueChurnPath(path);
  });

  if ((requireCommit && !commit) || !hasRejectedPathEvidence || rawRejectedPaths.length === 0) {
    return {
      ok: false,
      state: CONTAMINATION_EVIDENCE_STATES.MISSING,
      commit,
      rejectedPaths: [],
      classifications,
      churnPaths,
      detail: requireCommit && !commit
        ? 'The contamination report has no verified commit.'
        : 'The contamination report has no rejected paths.',
    };
  }
  if (rejectedPaths.length === 0) {
    return {
      ok: false,
      state: CONTAMINATION_EVIDENCE_STATES.CHURN_ONLY,
      commit,
      rejectedPaths: [],
      classifications,
      churnPaths,
      detail: 'Every rejected path is Orbit-authored queue churn.',
    };
  }
  return {
    ok: true,
    state: CONTAMINATION_EVIDENCE_STATES.VALID,
    commit,
    rejectedPaths,
    classifications,
    churnPaths,
  };
}

// A quarantine marker whose evidence cannot be substantiated still has to be
// SURFACED and CLEARABLE. Holding dispatch on it while setting no pause state
// produced a silent, permanent block: the queue runner re-attempted the same
// prompt every ~30s forever, the project reported itself unpaused, and the
// recovery endpoint refused to act because it requires an active
// `commit-quarantine` pause to exist. The only escape was deleting the marker
// file by hand. This reason keeps the safety posture (work stops) while giving
// the operator the same Review & recover affordance as a substantiated
// quarantine. rejectedPaths is empty by construction — the UI already renders
// that as "No rejected paths were recorded."
export function buildUnsubstantiatedQuarantinePauseReason(evidence = {}, assessed) {
  return {
    type: 'commit-quarantine',
    state: assessed.state,
    unsubstantiated: true,
    headline: 'Orbit is holding this queue on a quarantine marker it cannot substantiate. Review the commit and clear the marker to resume.',
    detail: assessed.detail,
    commit: assessed.commit || String(evidence.commit || '') || null,
    rejectedPaths: [],
    conflicts: Array.isArray(evidence.conflicts) ? evidence.conflicts : [],
    quarantineEvidence: evidence.quarantineEvidence,
    quarantineVerdict: evidence.quarantineVerdict,
    requiresExplicitRecovery: true,
  };
}

export function buildCommitQuarantinePauseReason(evidence = {}, { verifiedCommit = null } = {}) {
  const assessed = assessCommitContaminationEvidence(evidence, { verifiedCommit });
  if (!assessed.ok) {
    return {
      ok: false,
      diagnostic: assessed,
      unsubstantiatedReason: buildUnsubstantiatedQuarantinePauseReason(evidence, assessed),
    };
  }
  return {
    ok: true,
    reason: {
      type: 'commit-quarantine',
      state: 'COMMIT_PATCH_CONTAMINATED',
      headline: evidence.headline,
      commit: assessed.commit,
      rejectedPaths: assessed.rejectedPaths,
      conflicts: Array.isArray(evidence.conflicts) ? evidence.conflicts : [],
      quarantineEvidence: evidence.quarantineEvidence,
      quarantineVerdict: evidence.quarantineVerdict,
      requiresExplicitRecovery: true,
    },
  };
}
