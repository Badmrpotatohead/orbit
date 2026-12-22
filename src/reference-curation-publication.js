import { publishCanonicalTrackedChange, DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS } from './canonical-tracked-publication.js';

/**
 * Decide whether the registry a curation review resolved against is safe to
 * publish against.
 *
 * `highestVersion` is discovered independently of `registryVersion` by
 * scanning the project's registry directory for any file matching
 * `<slug>-reference-vN.md`. Two genuinely different situations produce the
 * same-looking "null" on the surface, and conflating them blocked every
 * project that has never adopted versioned registries (only Orbit has):
 *
 *   - `no_versioned_registry`: the scan found no versioned file at all
 *     (`highestVersion == null`). There is nothing to be unverified about —
 *     the project curates straight against the plain delta file, which is a
 *     legitimate, unversioned state, not a mismatch.
 *   - `unverified`: versioned files exist, but the one the resolver picked
 *     is not the highest version on disk. This is the real guard: publishing
 *     against a stale registry would review candidates against capabilities
 *     that may already be superseded.
 *   - `verified`: versioned files exist and the resolver picked the highest.
 *
 * Only `unverified` blocks publication.
 */
export function evaluateReferenceRegistrySelection({ registryVersion, highestVersion } = {}) {
  if (highestVersion == null) {
    return { selectionValid: true, state: 'no_versioned_registry' };
  }
  if (registryVersion === highestVersion) {
    return { selectionValid: true, state: 'verified' };
  }
  return { selectionValid: false, state: 'unverified' };
}

function gitSucceeded(result) {
  return result?.ok === true || result?.status === 0;
}

/**
 * True only when a fresh fetch of the publication branch shows it contains
 * `commitHash`. Any git failure answers false, so an unreachable remote never
 * turns into a false "published".
 */
export async function commitReachedRemote({
  projectRoot, remote = 'origin', branch = 'master', commitHash, runGit: runGitImpl,
} = {}) {
  const hash = String(commitHash || '').trim();
  if (!projectRoot || !hash || typeof runGitImpl !== 'function') return false;
  const normalizedRemote = String(remote || 'origin').trim() || 'origin';
  const normalizedBranch = String(branch || '').trim().replace(/^refs\/heads\//, '');
  if (!normalizedBranch) return false;
  const remoteRef = `refs/remotes/${normalizedRemote}/${normalizedBranch}`;
  const fetchResult = await runGitImpl(projectRoot, [
    'fetch', '--quiet', '--no-tags', normalizedRemote,
    `refs/heads/${normalizedBranch}:${remoteRef}`,
  ], { timeout: 30_000, operation: 'reference-curation:confirm-remote-publication' });
  if (!gitSucceeded(fetchResult)) return false;
  const contained = await runGitImpl(projectRoot, ['merge-base', '--is-ancestor', hash, remoteRef], {
    timeout: 15_000, operation: 'reference-curation:confirm-remote-ancestry',
  });
  return gitSucceeded(contained);
}

/**
 * Publish the curated reference delta.
 *
 * Before #7589 this function fast-forwarded the operator's registered checkout
 * and then committed ON it (`git add` + `git commit` in `project.path`), so a
 * curation pass left the canonical checkout carrying unpushed commits
 * (reflog: 449e8149f, 2026-09-16) and the next launch could not fast-forward it.
 *
 * The delta is now written and committed in a short-lived detached worktree at
 * the publication base, published there, and the registered checkout is left to
 * the existing fast-forward-only sync. `mutate(worktreePath)` owns the write:
 * it re-reads the delta at that base, plans, and writes, so a late append by an
 * agent is still preserved and the revision check still guards the write.
 *
 * Failure changes nothing on disk anywhere: the canonical checkout is untouched
 * and the accepted entries stay unpublished for the next sweep, exactly as they
 * did when only the push could fail.
 */
export async function publishReferenceCurationCommit({
  projectSlug, project, projectRoot, remote, branch, runGit: runGitImpl,
  paths, mutate, message, log = () => {}, pushTimeoutMs = DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS,
  maxAttempts, syncCanonicalCheckout,
} = {}) {
  if (typeof mutate !== 'function') throw new TypeError('mutate is required');
  const normalizedRemote = String(remote || 'origin').trim() || 'origin';
  const normalizedBranch = String(branch || '').trim().replace(/^refs\/heads\//, '');
  if (!normalizedBranch) return { ok: false, reason: 'publication_ref_unresolved', retryable: false };

  const result = await publishCanonicalTrackedChange({
    projectSlug,
    project: {
      ...(project || {}),
      gitPublish: { ...((project || {}).gitPublish || {}), remote: normalizedRemote, branch: normalizedBranch },
    },
    projectRoot,
    canonicalRef: `refs/heads/${normalizedBranch}`,
    paths,
    message,
    mutate,
    runGit: runGitImpl,
    log,
    ...(maxAttempts ? { maxAttempts } : {}),
    ...(syncCanonicalCheckout ? { syncCanonicalCheckout } : {}),
    pushTimeoutMs,
  });
  if (result.ok) return result;

  // #7511 — review e9b34620 (2026-09-14): a push that loses a race can still
  // leave the curation commit on the remote, carried by the winning push. The
  // store then recorded push_failed and the forward-only window stranded 19
  // accepted entries. Git is the arbiter: if the remote branch now contains the
  // commit, it is published.
  if (result.commit && await commitReachedRemote({
    projectRoot,
    remote: normalizedRemote,
    branch: normalizedBranch,
    commitHash: result.commit,
    runGit: runGitImpl,
  })) {
    log(`[reference-curation] ${projectSlug || 'project'}: push reported failure but ${String(result.commit).slice(0, 12)} is on the remote; treating as published`);
    return { ok: true, reason: 'published_by_remote', changed: true, commit: result.commit };
  }
  return result;
}
