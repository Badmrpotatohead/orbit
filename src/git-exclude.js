// Shared helper for registering Orbit-owned scratch paths in a repo's
// .git/info/exclude — a per-clone ignore that never touches the user's
// tracked .gitignore and needs no commit.
import { existsSync, mkdirSync, readFileSync, appendFileSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

// Single source of truth for paths written and owned by Orbit. Drift and dirty
// checkout inspection must only exclude paths matched by this inventory.
export const CODEX_MCP_MANAGED_PATH = '.codex/orbit-mcp-managed.json';

export const ORBIT_MANAGED_PATHS = Object.freeze([
  Object.freeze({ path: '.orbit/', recursive: true, gitignore: true }),
  // Written by Orbit's Codex MCP config sync (src/codex-config-sync.js). Left out
  // of this inventory it read as real drift and raised a permanent dirty-checkout
  // alarm in every project Orbit had synced. Only the managed file is claimed —
  // the rest of .codex/ is the user's.
  Object.freeze({ path: CODEX_MCP_MANAGED_PATH }),
  Object.freeze({ path: 'COMPLETION_LOG.archive.md' }),
  Object.freeze({ path: '.gitignore' }),
  Object.freeze({ path: '.DS_Store', gitignore: true }),
  Object.freeze({ path: 'scripts/qa/.gitkeep' }),
  Object.freeze({ path: 'scripts/qa/qa-broken-refs.mjs' }),
  Object.freeze({ path: 'scripts/qa/qa-completion-log.mjs' }),
  Object.freeze({ path: 'scripts/qa/qa-git-clean.mjs' }),
  Object.freeze({ path: 'scripts/qa/qa-login-skip.mjs' }),
  Object.freeze({ path: 'scripts/qa/qa-module-integrity.mjs' }),
  Object.freeze({ path: 'scripts/qa/qa-syntax-check.mjs' }),
]);

function normalizeRepoPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

// Completion projection is a tracked, operator-visible write rather than a
// generally managed artifact: it must therefore remain out of
// ORBIT_MANAGED_PATHS. Dispatch and checkout-health callers still need one
// shared answer for the narrowly-scoped question of whether a pending
// completion projection may coexist with their operation.
export function isCompletionLogPath(value) {
  return /^COMPLETION_LOG(?:\.[^/]+)?\.md$/i.test(normalizeRepoPath(value));
}

/**
 * Session handoffs under context/handoffs/ are notes agents and operators leave
 * for each other. They are never packaged and cannot change a build artifact,
 * but an in-progress one in the canonical checkout used to refuse the release
 * version commit outright: 2026-09-23, "The master checkout has uncommitted
 * changes in context/handoffs/memtrace.md; release attachment was not
 * performed" blocked a Windows build while two sessions were mid-write.
 */
export function isSessionHandoffPath(value) {
  return /^context\/handoffs\/[^/]+\.md$/i.test(normalizeRepoPath(value));
}

export function isOrbitManagedPath(value) {
  const candidate = normalizeRepoPath(value);
  if (!candidate) return false;
  return ORBIT_MANAGED_PATHS.some((entry) => {
    const managed = normalizeRepoPath(entry.path);
    return entry.recursive
      ? candidate === managed.replace(/\/$/, '') || candidate.startsWith(managed)
      : candidate === managed;
  });
}

export function filterOrbitManagedPaths(paths) {
  return (Array.isArray(paths) ? paths : []).filter((path) => !isOrbitManagedPath(path));
}

export function orbitManagedGitignoreRules() {
  return ORBIT_MANAGED_PATHS.filter((entry) => entry.gitignore).map((entry) => entry.path);
}

/**
 * Resolve the info/exclude file for baseDir, honoring worktree gitdir
 * redirection (a `.git` FILE pointing at `<common>/worktrees/<name>`) so the
 * entry lands in the shared exclude file, not a per-worktree private one.
 */
export function resolveGitExcludePath(baseDir) {
  const dotGitPath = join(baseDir, '.git');
  if (!existsSync(dotGitPath)) {
    const parent = dirname(resolve(baseDir));
    return parent === resolve(baseDir) ? null : resolveGitExcludePath(parent);
  }
  try {
    if (statSync(dotGitPath).isDirectory()) return join(dotGitPath, 'info', 'exclude');
    const gitDirMatch = readFileSync(dotGitPath, 'utf8').match(/^\s*gitdir:\s*(.+?)\s*$/im);
    if (!gitDirMatch) return null;
    const worktreeGitDir = resolve(baseDir, gitDirMatch[1]);
    const commonDirPath = join(worktreeGitDir, 'commondir');
    const commonGitDir = existsSync(commonDirPath)
      ? resolve(worktreeGitDir, readFileSync(commonDirPath, 'utf8').trim())
      : worktreeGitDir;
    return join(commonGitDir, 'info', 'exclude');
  } catch {
    return null;
  }
}

/**
 * Ensure `entry` is present in baseDir's info/exclude, appending it if
 * missing. Idempotent and safe to call on every provisioning pass. Returns
 * true if the entry is present (already there or just added), false if the
 * exclude file could not be resolved or written.
 */
export function ensureGitExcludeEntry(baseDir, entry) {
  const excludePath = resolveGitExcludePath(baseDir);
  if (!excludePath) return false;
  try {
    mkdirSync(dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    if (existing.split(/\r?\n/).includes(entry)) return true;
    appendFileSync(excludePath, `${existing.endsWith('\n') || existing === '' ? '' : '\n'}${entry}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Launch-safe counterpart to ensureGitExcludeEntry. Worktree provisioning calls
 * this from the server path, where an antivirus-delayed .git/info read must not
 * occupy the event loop between the claim and process registration.
 */
export async function ensureGitExcludeEntryAsync(baseDir, entry) {
  const dotGitPath = join(baseDir, '.git');
  let dotGit;
  try { dotGit = await stat(dotGitPath); } catch (error) {
    if (error?.code === 'ENOENT') {
      const parent = dirname(resolve(baseDir));
      if (parent !== resolve(baseDir)) return ensureGitExcludeEntryAsync(parent, entry);
    }
    return false;
  }
  let excludePath;
  try {
    if (dotGit.isDirectory()) {
      excludePath = join(dotGitPath, 'info', 'exclude');
    } else {
      const gitDirMatch = (await readFile(dotGitPath, 'utf8')).match(/^\s*gitdir:\s*(.+?)\s*$/im);
      if (!gitDirMatch) return false;
      const worktreeGitDir = resolve(baseDir, gitDirMatch[1]);
      const commonDirPath = join(worktreeGitDir, 'commondir');
      let commonGitDir = worktreeGitDir;
      try {
        commonGitDir = resolve(worktreeGitDir, (await readFile(commonDirPath, 'utf8')).trim());
      } catch { /* a normal repository has no commondir file */ }
      excludePath = join(commonGitDir, 'info', 'exclude');
    }
    await mkdir(dirname(excludePath), { recursive: true });
    let existing = '';
    try { existing = await readFile(excludePath, 'utf8'); } catch (error) {
      if (error?.code !== 'ENOENT') return false;
    }
    if (existing.split(/\r?\n/).includes(entry)) return true;
    await appendFile(excludePath, `${existing.endsWith('\n') || existing === '' ? '' : '\n'}${entry}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
