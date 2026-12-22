/**
 * #7187 — one publication destination per completion evaluation.
 *
 * Reachability used to be judged against whatever ref each caller happened to
 * pick. `local-commit-verdict.js` looked only at
 * `settings.worktree.canonicalBranch`, so a project that configures nothing but
 * `gitPublish.branch` (cadenze-api, branch `main`) fell back to
 * `registered-primary-checkout:HEAD` — the LOCAL checkout, 63 commits behind
 * `origin/main` on 2026-09-05 — and read published work as WORK_NOT_COMMITTED.
 * `resolve-shipped` independently resolved `projectConfig.branch ||
 * default_branch || 'master'`, so the same row disagreed with itself.
 *
 * This module resolves the destination ONCE. Every ancestry and publication
 * check in a decision pass takes its remote/ref from the same object, and the
 * remote tracking ref is preferred over the local branch which is preferred
 * over checkout HEAD. `branchSource` records which configuration key answered,
 * so an unconfigured project is visibly a fallback rather than silently 'master'.
 */

const BRANCH_SOURCES = Object.freeze([
  ['gitPublish.branch', project => project?.gitPublish?.branch],
  ['settings.worktree.canonicalBranch', project => project?.settings?.worktree?.canonicalBranch],
  ['worktree.canonicalBranch', project => project?.worktree?.canonicalBranch],
  ['canonicalBranch', project => project?.canonicalBranch ?? project?.canonical_branch],
  ['branch', project => project?.branch],
  ['default_branch', project => project?.default_branch ?? project?.defaultBranch],
]);

export const PUBLICATION_DESTINATION_FALLBACK_BRANCH = 'master';

export function normalizePublicationBranch(value) {
  return String(value ?? '').trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .trim();
}

/**
 * Resolve the configured publication destination for one project.
 *
 * The result is immutable and safe to thread through a whole decision pass;
 * callers must not re-derive a branch of their own.
 */
export function resolvePublicationDestination(projectConfig = {}, { fallbackBranch = PUBLICATION_DESTINATION_FALLBACK_BRANCH } = {}) {
  const project = projectConfig && typeof projectConfig === 'object' ? projectConfig : {};
  const remote = String(project?.gitPublish?.remote ?? '').trim() || 'origin';
  let branch = null;
  let branchSource = null;
  for (const [source, read] of BRANCH_SOURCES) {
    const candidate = normalizePublicationBranch(read(project));
    if (candidate) {
      branch = candidate;
      branchSource = source;
      break;
    }
  }
  const configured = Boolean(branch);
  if (!configured) {
    branch = normalizePublicationBranch(fallbackBranch) || PUBLICATION_DESTINATION_FALLBACK_BRANCH;
    branchSource = 'fallback';
  }
  const mode = String(project?.gitPublish?.mode ?? '').trim() || 'commit-only';
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  const localRef = `refs/heads/${branch}`;
  return Object.freeze({
    projectRoot: String(project?.path ?? '').trim() || null,
    remote,
    branch,
    branchSource,
    configured,
    mode,
    pushRequired: mode === 'push-upstream',
    localRef,
    remoteRef,
    // Two orderings, one destination. Publication questions are answered by the
    // FETCHED remote ref first; integration questions by the local canonical
    // branch first. Checkout HEAD answers neither and is deliberately absent
    // from both.
    publicationRefs: Object.freeze([remoteRef, localRef]),
    integrationRefs: Object.freeze([localRef, remoteRef]),
    ancestryRefs: Object.freeze([remoteRef, localRef]),
    label: `${remote}/${branch}`,
  });
}

/**
 * Pick the first destination ref that actually exists in the repository.
 * `refExists` is injected so the caller keeps ownership of the Git seam
 * (worker-backed in the server, direct in tests).
 */
export async function selectExistingDestinationRef(destination, refExists) {
  for (const ref of destination.ancestryRefs) {
    // eslint-disable-next-line no-await-in-loop -- ordered by authority; the first hit wins
    if (await refExists(ref)) {
      return { ref, remote: ref === destination.remoteRef, exists: true };
    }
  }
  return { ref: null, remote: false, exists: false };
}

export function describePublicationDestination(destination) {
  if (!destination) return 'unresolved';
  return `${destination.label} (${destination.branchSource})`;
}
