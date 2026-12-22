// A tracked file whose only difference from HEAD is CR at end of line is not
// agent work. 2026-09-12: pool slot 3 stayed BLOCKED after #7420 shipped because
// 38 of its 41 "uncommitted agent paths" differed only by line endings (the other
// three were Orbit's own scaffold files). Both slot-reuse dirty checks — the
// ownership reconciler and the process-exit return path — pass their porcelain
// entries through here.
//
// Fail closed: only worktree/index modifications are candidates (never untracked,
// added, deleted, renamed or conflicted entries), and a path is dropped only on
// positive evidence from both sides: both diffs succeed, and the CR-insensitive
// diff does not name it. That covers both a plain diff that names the path and a
// status-only/no-diff path. A failed diff drops nothing.

// Windows caps a command line near 32k characters; above this many candidates
// the diffs run over the whole tree instead of naming each path.
const MAX_PATHSPEC_CANDIDATES = 200;

export function isLineEndingOnlyCandidate(code) {
  return typeof code === 'string' && code.includes('M') && !/[?!ADRCU]/.test(code);
}

function diffPaths(result) {
  return new Set(String(result?.stdout || '').split('\0')
    .map(path => path.trim().replace(/\\/g, '/'))
    .filter(Boolean));
}

/**
 * The synchronous twin of withoutLineEndingOnlyChanges, for the callers that
 * cannot await: the dependency-pool worker's synchronous Git path and the
 * synchronous slot reset that parks before it. Same policy, same fail-closed
 * rule — a failed diff drops nothing.
 */
export function withoutLineEndingOnlyChangesSync({ worktreePath, entries = [], runGit }) {
  const paths = [...new Set(entries.map(entry => entry?.path).filter(Boolean))].sort();
  const candidates = [...new Set(entries.filter(entry => entry?.path && isLineEndingOnlyCandidate(entry.code)).map(entry => entry.path))];
  if (!candidates.length || typeof runGit !== 'function') return paths;
  const pathspec = candidates.length <= MAX_PATHSPEC_CANDIDATES ? candidates : [];
  const options = { timeout: 30_000, trimOutput: false, retainFullOutput: true };
  const plain = runGit(worktreePath, ['diff', '--name-only', '-z', 'HEAD', '--', ...pathspec], options);
  const crInsensitive = runGit(worktreePath, ['diff', '--ignore-cr-at-eol', '--name-only', '-z', 'HEAD', '--', ...pathspec], options);
  if (!plain?.ok || !crInsensitive?.ok) return paths;
  const contentChanged = diffPaths(crInsensitive);
  const lineEndingOnly = new Set(candidates.filter(path => !contentChanged.has(path)));
  return paths.filter(path => !lineEndingOnly.has(path));
}

export async function withoutLineEndingOnlyChanges({ worktreePath, entries = [], runGit }) {
  const paths = [...new Set(entries.map(entry => entry?.path).filter(Boolean))].sort();
  const candidates = [...new Set(entries.filter(entry => entry?.path && isLineEndingOnlyCandidate(entry.code)).map(entry => entry.path))];
  if (!candidates.length || typeof runGit !== 'function') return paths;
  const pathspec = candidates.length <= MAX_PATHSPEC_CANDIDATES ? candidates : [];
  const options = { timeout: 30_000, trimOutput: false, retainFullOutput: true };
  const [plain, crInsensitive] = await Promise.all([
    runGit(worktreePath, ['diff', '--name-only', '-z', 'HEAD', '--', ...pathspec], options),
    runGit(worktreePath, ['diff', '--ignore-cr-at-eol', '--name-only', '-z', 'HEAD', '--', ...pathspec], options),
  ]);
  if (!plain?.ok || !crInsensitive?.ok) return paths;
  const contentChanged = diffPaths(crInsensitive);
  // The empty pathspec means these are whole-tree diffs. Judge each candidate by
  // membership so an omitted path is still treated as non-material individually.
  const lineEndingOnly = new Set(candidates.filter(path => !contentChanged.has(path)));
  return paths.filter(path => !lineEndingOnly.has(path));
}
