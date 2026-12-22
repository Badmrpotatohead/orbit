import { parseGitStatusPorcelainZ } from './runner-commit.js';
import { STATUS_INLINE_PATH_LIMIT } from './bounded-status-path-list.js';

export const DEFAULT_DIRTY_WORKTREE_WARNING_THRESHOLD = 10;
export const DIRTY_WORKTREE_WARNING_PATH_LIMIT = STATUS_INLINE_PATH_LIMIT;

export function resolveDirtyWorktreeWarningThreshold(value, fallback = DEFAULT_DIRTY_WORKTREE_WARNING_THRESHOLD) {
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  return fallback;
}

// NUL-delimited, and the caller must hand the stdout over untrimmed: trimming
// strips the leading space of a first ` M path` record (its X column), and the
// fixed `XY ` prefix then eats the first character of that path.
export function dirtyWorktreeStatusArgs({ untrackedFiles = 'all' } = {}) {
  return ['status', '--porcelain=v1', '-z', `--untracked-files=${untrackedFiles}`];
}

/**
 * `statusZ` is untrimmed `git status --porcelain=v1 -z` stdout (see
 * dirtyWorktreeStatusArgs). Altered input throws rather than yielding a
 * shortened path. A rename is reported by its destination path.
 */
export function buildDirtyWorktreeWarning({
  statusZ = '',
  excludePath = () => false,
  threshold = DEFAULT_DIRTY_WORKTREE_WARNING_THRESHOLD,
  pathLimit = DIRTY_WORKTREE_WARNING_PATH_LIMIT,
} = {}) {
  const entries = parseGitStatusPorcelainZ(String(statusZ || ''))
    .filter(entry => !excludePath(entry.path));
  const dirtyPaths = [...new Set(entries.map(entry => entry.path))];
  const stagedPaths = entries
    .filter(entry => /^[AMDRC]$/.test(entry.x))
    .map(entry => entry.path);
  const resolvedThreshold = resolveDirtyWorktreeWarningThreshold(threshold);
  if (dirtyPaths.length <= resolvedThreshold) return null;

  const resolvedLimit = Math.max(1, Math.floor(Number(pathLimit) || DIRTY_WORKTREE_WARNING_PATH_LIMIT));
  return {
    dirty: true,
    warning: true,
    fileCount: dirtyPaths.length,
    threshold: resolvedThreshold,
    paths: dirtyPaths.slice(0, resolvedLimit),
    allPaths: dirtyPaths,
    stagedPaths: stagedPaths.slice(0, resolvedLimit),
    stagedFileCount: stagedPaths.length,
    truncated: dirtyPaths.length > resolvedLimit,
    risk: 'stale-baseline attribution failure and blocked isolated-run integration',
  };
}

export function dirtyWorktreeWarningSignature(warning) {
  if (!warning?.dirty) return '';
  return [
    Number(warning.fileCount) || 0,
    Number(warning.threshold) || 0,
    ...(Array.isArray(warning.paths) ? warning.paths : []),
  ].join('|');
}
