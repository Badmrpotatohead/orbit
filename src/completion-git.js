import { relative, resolve, isAbsolute } from 'node:path';

import { updateCompletionLogEntry, deleteCompletionLogEntry, getCompletionArchivePath } from './completion-log.js';
import { runGitInWorker } from './git-executor.js';
import { publishCanonicalTrackedChange } from './canonical-tracked-publication.js';

/**
 * Apply an operator's completion-log edit (or delete) to the project's
 * canonical branch.
 *
 * Before #7589 this wrote the entry into the registered checkout and committed
 * there (`git add` + `git commit` on `project.path`). That is how
 * COMPLETION_LOG.archive.md showed up modified-but-uncommitted in the Orbit
 * canonical checkout (git status, 2026-09-17), and how a confirmed edit left
 * the checkout ahead of origin — each of which stops the next launch from
 * fast-forwarding it.
 *
 * The edit now runs through the shared canonical-tracked-change funnel: it is
 * applied and committed in a short-lived worktree at the publication base,
 * published there, and the registered checkout is fast-forwarded by the
 * existing clean-checkout-only sync. Nothing writes the checkout's working
 * tree, and nothing commits on its branch.
 *
 * `project` is the project's config object; it carries the gitPublish policy
 * that decides whether this publication goes upstream or only advances the
 * canonical ref. Without it the funnel resolves the canonical branch from the
 * checkout itself and publishes locally, which is the commit-only default.
 *
 * @returns {Promise<{ ok: boolean, changed: boolean, notFound?: boolean, commit?: string, reason?: string, retryable?: boolean }>}
 */
export async function commitCompletionLogEdit(projectPath, logPath, promptNum, updates, {
  project = null, runGit = null, log = () => {},
} = {}) {
  const root = resolve(projectPath);
  const relativePath = (absolute) => {
    const value = relative(root, resolve(absolute)).replace(/\\/g, '/');
    return value && !value.startsWith('..') && !isAbsolute(value) ? value : null;
  };
  const mainRelative = relativePath(logPath);
  const archiveRelative = relativePath(getCompletionArchivePath(logPath));
  const paths = [mainRelative, archiveRelative].filter(Boolean);
  const git = runGit || ((cwd, args, options) => runGitInWorker(cwd, args, options));

  let notFound = false;
  const result = await publishCanonicalTrackedChange({
    projectSlug: project?.slug || null,
    project: project || {},
    projectRoot: root,
    paths,
    message: `[orbit skip] completion log ${updates === null ? 'delete' : 'edit'} #${promptNum}`,
    runGit: git,
    log,
    mutate: (worktreePath) => {
      const targetMain = resolve(worktreePath, mainRelative);
      const mutation = updates === null
        ? deleteCompletionLogEntry(targetMain, promptNum)
        : updateCompletionLogEntry(targetMain, promptNum, updates);
      if (!mutation.changed && !mutation.foundInMain && !mutation.foundInArchive) {
        notFound = true;
        return { changed: false };
      }
      return { changed: mutation.changed };
    },
  });

  if (notFound && !result.changed) return { ok: false, changed: false, notFound: true };
  if (!result.ok) {
    return {
      ok: false,
      changed: false,
      reason: result.reason,
      retryable: result.retryable === true,
    };
  }
  return { ok: true, changed: result.changed, commit: result.commit || null };
}
