const COMMIT_HASH = /^[a-f0-9]{7,64}$/i;

function commitHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  return COMMIT_HASH.test(hash) ? hash : null;
}

function sameCommit(left, right) {
  return Boolean(left && right && (
    left === right || left.startsWith(right) || right.startsWith(left)
  ));
}

/**
 * Single source of truth for every prompt commit shown in Orbit's UI.
 * The integrated, verified hash is the only headline/link target; the agent's
 * run-branch hash is retained solely as pre-integration provenance.
 */
export function resolvePromptCommitDisplay(row = {}) {
  const persistedVerifiedHash = commitHash(
    row.commit_verified_hash ?? row.commitVerifiedHash ?? row.verifiedCommitHash,
  );
  // Git-native/manual completion entries have no prompt row to verify. Their
  // canonical projection commit is already the default-branch object. Once a
  // prompt row exists, only its persisted verification identity is allowed.
  const verifiedHash = persistedVerifiedHash || (
    row.promptRowPresent === false ? commitHash(row.canonicalGitHash) : null
  );
  const reportedHash = commitHash(
    row.reported_commit_hash ?? row.reportedCommitHash ?? row.reportedCommit,
  );
  const reportedCommitResolves = row.reported_commit_resolves
    ?? row.reportedCommitResolves
    ?? null;
  const status = String(row.status || row.displayStatus || '').trim().toLowerCase();
  const visible = Boolean(verifiedHash || reportedHash
    || ['completed', 'shipped', 'partial', 'failed', 'verification_failed', 'finalizing_blocked'].includes(status));
  return {
    visible,
    state: verifiedHash ? 'verified' : 'unverified',
    hash: verifiedHash,
    linkHash: verifiedHash,
    label: verifiedHash || 'Commit not yet verified',
    provenance: reportedHash ? {
      label: 'Pre-integration commit',
      hash: reportedHash,
      differsFromVerified: Boolean(verifiedHash && !sameCommit(reportedHash, verifiedHash)),
      // Object existence is established by the backend's git verification,
      // never inferred from a difference between run and integration hashes.
      resolution: reportedCommitResolves === false
        ? 'missing'
        : (reportedCommitResolves === true || sameCommit(reportedHash, verifiedHash))
          ? 'resolved'
          : 'unknown',
    } : null,
  };
}

export function applyPromptCommitDisplay(target, row = target) {
  if (!target || typeof target !== 'object') return target;
  const commitDisplay = resolvePromptCommitDisplay(row || {});
  target.commitDisplay = commitDisplay;
  // Legacy consumers may still read `commit`; keep it authoritative and never
  // populate it with an unverified run-branch object.
  if (Object.hasOwn(target, 'commit') || commitDisplay.hash) target.commit = commitDisplay.hash;
  return target;
}
