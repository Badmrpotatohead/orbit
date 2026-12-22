// ============================================================
// Orbit — Completion-log exempt merge resolution (#4367)
// ============================================================
// Shared helper for the git gates that run `git merge` (coordinator
// subtask → integration, integration → default branch, sandbox promote).
//
// When a merge conflicts and the ONLY conflicted files are the append-only
// completion-log files (COMPLETION_LOG.md / COMPLETION_LOG.archive.md), per the
// explicit #4367 user decision we must NOT block: 100% git accuracy on those
// two files is not required, and a log-only conflict losing a single entry is
// acceptable where pausing/failing the merge is not. This helper resolves such
// conflicts by accepting the destination ("ours") version — the same proven
// pattern used by safePrePullStashPop — stages them, and completes the merge
// commit so the caller can proceed.
//
// CRITICAL: this NEVER masks a genuine conflict. If any non-exempt file is also
// conflicted, it resolves nothing and returns { resolved: false } so the caller
// blocks/aborts exactly as before.

import { partitionCompletionLogExemptFiles } from './paths.js';

const WOULD_OVERWRITE_START_RE = /(?:local changes|untracked working tree files).*would be overwritten by merge/i;
const WOULD_OVERWRITE_END_RE = /^(?:please |aborting|error:|hint:)/i;

/**
 * Parse Git's "would be overwritten by merge" prose and return only the file
 * lines. Git mixes headings, advice, blank lines, and final error lines with
 * the file list, so callers must not classify the whole stderr line-by-line.
 *
 * @param {string} output
 * @returns {string[]}
 */
export function parseGitWouldOverwriteFiles(output) {
  const files = [];
  let inFileList = false;
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (WOULD_OVERWRITE_START_RE.test(line)) {
      inFileList = true;
      continue;
    }
    if (!inFileList) continue;
    if (WOULD_OVERWRITE_END_RE.test(line)) {
      inFileList = false;
      continue;
    }
    if (/^git stash pop/i.test(line)) continue;
    files.push(line);
  }
  return files;
}

/**
 * Inspect a failed merge's conflicted-file set and, if it is exempt-only,
 * auto-resolve and finish the merge.
 *
 * @param {(args: string[], timeoutMs?: number) => { status: number|null, stdout?: string, stderr?: string }} git
 *   Caller-supplied git runner already bound to the correct working tree (the
 *   worktree/repo where the conflicted merge is in progress).
 * @returns {{ resolved: boolean, conflicts: string[], exempt: string[], nonExempt: string[], reason?: string }}
 *   `resolved: true` → the merge conflict was confined to completion logs and is
 *   now fully resolved + committed; the caller should treat the merge as
 *   successful. `resolved: false` → caller must block/abort as normal; inspect
 *   `nonExempt` for the real conflict and `reason` for any resolution failure.
 */
export function tryResolveExemptMergeConflict(git) {
  const diff = git(['diff', '--name-only', '--diff-filter=U'], 10_000);
  if ((diff.status ?? 1) !== 0) {
    return { resolved: false, conflicts: [], exempt: [], nonExempt: [], reason: 'diff_failed' };
  }
  const conflicts = String(diff.stdout || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const { onlyExempt, exempt, nonExempt } = partitionCompletionLogExemptFiles(conflicts);
  if (!onlyExempt) {
    return { resolved: false, conflicts, exempt, nonExempt };
  }

  // Accept the destination ("ours") version of each exempt log file. For an
  // append-only log this loses at most the incoming side's unique entries,
  // which #4367 explicitly accepts over blocking the merge.
  const checkout = git(['checkout', '--ours', '--', ...exempt], 10_000);
  if ((checkout.status ?? 1) !== 0) {
    return { resolved: false, conflicts, exempt, nonExempt, reason: 'checkout_failed' };
  }
  const add = git(['add', '--', ...exempt], 10_000);
  if ((add.status ?? 1) !== 0) {
    return { resolved: false, conflicts, exempt, nonExempt, reason: 'add_failed' };
  }
  // Confirm nothing else is left unmerged before completing the commit.
  const recheck = git(['diff', '--name-only', '--diff-filter=U'], 10_000);
  if ((recheck.status ?? 1) === 0 && String(recheck.stdout || '').trim()) {
    return { resolved: false, conflicts, exempt, nonExempt, reason: 'unresolved_remain' };
  }
  const commit = git(['commit', '--no-edit'], 60_000);
  const commitOut = `${commit.stderr || ''}${commit.stdout || ''}`;
  if ((commit.status ?? 1) !== 0 && !/nothing to commit/i.test(commitOut)) {
    return { resolved: false, conflicts, exempt, nonExempt, reason: 'commit_failed' };
  }
  return { resolved: true, conflicts, exempt, nonExempt };
}

/** Async twin for request paths whose git runner executes in a worker. */
export async function tryResolveExemptMergeConflictAsync(git) {
  const diff = await git(['diff', '--name-only', '--diff-filter=U'], 10_000);
  if ((diff.status ?? 1) !== 0) return { resolved: false, conflicts: [], exempt: [], nonExempt: [], reason: 'diff_failed' };
  const conflicts = String(diff.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const { onlyExempt, exempt, nonExempt } = partitionCompletionLogExemptFiles(conflicts);
  if (!onlyExempt) return { resolved: false, conflicts, exempt, nonExempt };
  const checkout = await git(['checkout', '--ours', '--', ...exempt], 10_000);
  if ((checkout.status ?? 1) !== 0) return { resolved: false, conflicts, exempt, nonExempt, reason: 'checkout_failed' };
  const add = await git(['add', '--', ...exempt], 10_000);
  if ((add.status ?? 1) !== 0) return { resolved: false, conflicts, exempt, nonExempt, reason: 'add_failed' };
  const recheck = await git(['diff', '--name-only', '--diff-filter=U'], 10_000);
  if ((recheck.status ?? 1) === 0 && String(recheck.stdout || '').trim()) {
    return { resolved: false, conflicts, exempt, nonExempt, reason: 'unresolved_remain' };
  }
  const commit = await git(['commit', '--no-edit'], 60_000);
  const commitOut = `${commit.stderr || ''}${commit.stdout || ''}`;
  if ((commit.status ?? 1) !== 0 && !/nothing to commit/i.test(commitOut)) {
    return { resolved: false, conflicts, exempt, nonExempt, reason: 'commit_failed' };
  }
  return { resolved: true, conflicts, exempt, nonExempt };
}
