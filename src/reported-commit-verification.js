// Shared evidence gate for both ordinary finalization and saved-result recovery.
// File discovery must be live: recovery commonly runs after a server restart, when
// the normal finalizer's in-memory commit-file cache is necessarily empty.
export function isCompletionLogOnlyFilePath(file) {
  return /^COMPLETION_LOG(?:\.[^.]+)?(?:\.archive)?\.md$/i.test(String(file || '').replace(/\\/g, '/'));
}

/** A failed recorder can be recovered from the same scoped Git scan used by re-verification. */
export function integrationOwnershipRecoveryCandidate(row, scan) {
  if (!scan?.ok || !['failed', 'partial'].includes(row?.status)) return null;
  const commit = String(row.run_commit_hash || '').toLowerCase();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
      || commit !== String(row.commit_verified_hash || '').toLowerCase()) return null;
  let metadata;
  try { metadata = typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata || '{}'); }
  catch { return null; }
  const ownership = metadata?.worktreeRunOwnership;
  const branch = `run/q${Number(row.id)}`;
  if (ownership?.runBranch !== branch || Number(ownership.queueRowId) !== Number(row.id)
      || !ownership.baselineCommit || scan.baseline !== ownership.baselineCommit
      || commit === scan.baseline || !Number.isFinite(Date.parse(row.started_at))) return null;
  return scan.candidates?.find(candidate => candidate.hash === commit
    && candidate.preservedRunBranch === branch && candidate.createdAfterLaunch === true
    && candidate.provenance?.differsFromBaseline === true
    && candidate.changedFiles?.some(file => !isCompletionLogOnlyFilePath(file))) || null;
}

export async function verifyResolvedCommitReachability({
  projectRoot,
  candidateHash,
  canonicalTip,
  isReachable,
} = {}) {
  const hash = String(candidateHash || '').trim().toLowerCase();
  const tip = String(canonicalTip || '').trim().toLowerCase();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(hash)) return { ok: false, reason: 'invalid-full-hash' };
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(tip)) return { ok: false, reason: 'invalid-canonical-tip', hash };
  if (!(await isReachable?.(projectRoot, hash, tip))) return { ok: false, reason: 'unreachable', hash, canonicalTip: tip };
  return { ok: true, hash, canonicalTip: tip };
}

export async function verifyReportedCommitDirectly({
  projectRoot,
  promptNumber,
  reportedCommit,
  normalizeReportedCommit,
  fetchCommit,
  sameCommitHash,
  isReachableFromHead,
  promptCommitMessageRegex,
  filesForCommit,
  isCompletionLogOnlyFilePath,
} = {}) {
  const normalized = normalizeReportedCommit?.(reportedCommit);
  if (normalized?.kind !== 'hash') return { ok: false, reason: normalized?.kind || 'missing' };

  const reportedHash = String(normalized.value || '').toLowerCase();
  const commit = typeof fetchCommit === 'function'
    ? await fetchCommit(projectRoot, reportedHash)
    : null;
  if (!commit || !sameCommitHash?.(commit.hash, reportedHash)) {
    return { ok: false, reason: 'commit-not-found', hash: normalized.value };
  }
  if (!(await isReachableFromHead?.(projectRoot, commit.hash))) {
    return { ok: false, reason: 'unreachable', hash: commit.hash };
  }
  const promptMatcher = promptCommitMessageRegex?.(promptNumber);
  if (!promptMatcher || !promptMatcher.test(String(commit.message || ''))) {
    return { ok: false, reason: 'prompt-tag-missing', hash: commit.hash };
  }
  const files = Array.isArray(commit.files) && commit.files.length > 0
    ? commit.files
    : await filesForCommit?.(projectRoot, commit.hash) || [];
  if (files.length === 0) return { ok: false, reason: 'no-task-files', hash: commit.hash };
  if (files.every(isCompletionLogOnlyFilePath)) {
    return { ok: false, reason: 'completion-log-only', hash: commit.hash };
  }
  return { ok: true, hash: commit.hash, commit: { ...commit, files } };
}
