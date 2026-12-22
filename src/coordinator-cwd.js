import { isManagedProjectWorktreeCwd } from './managed-worktree-locations.js';
// Orbit — coordinator/agent cwd guard (#3853)
// ============================================================
// Dependency-light helpers that decide the spawn cwd for an agent. Extracted
// from server.js so the SAME guard logic that runs in production can be exercised by
// the coordinator worktree QA harness (scripts/qa/qa-coordinator-worktree-isolation.mjs)
// — including the GUARDED (Codex) path, whose silent override was the exact failure
// this fix kills. No Electron / DB imports: importable from a standalone test.

import { resolve } from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';

/**
 * Canonicalize existing paths, then normalize for comparison (trailing-slash stripped,
 * lower-cased on Windows). Empty/falsey → ''.
 * @param {string} value
 * @returns {string}
 */
export function normalizeCwdForCompare(value) {
  if (!value) return '';
  let canonical = resolve(value);
  try { canonical = realpathSync.native(canonical); } catch { /* compare unresolved paths lexically */ }
  let normalized = canonical.replace(/[\\/]+$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized;
}

/**
 * A coordinator-subtask worktree cwd is a *sanctioned* divergence from the registered
 * project root — it lives at `<registeredRoot>/.worktrees/<...>`. This allowlist is
 * intentionally tight: it permits ONLY that location (it cannot escape the project
 * directory) so worktree isolation survives every per-agent cwd guard while a genuinely
 * stray cwd is still overridden. Returns true when `candidate` is the registered root
 * itself OR a path under its `.worktrees/` directory.
 * @param {string} registeredRoot
 * @param {string} candidate
 * @returns {boolean}
 */
export function isSanctionedProjectCwd(registeredRoot, candidate) {
  const root = normalizeCwdForCompare(registeredRoot);
  const cand = normalizeCwdForCompare(candidate);
  if (!root || !cand) return false;
  if (cand === root || isManagedProjectWorktreeCwd(registeredRoot, candidate)) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return cand.startsWith(`${root}${sep}.worktrees${sep}`);
}

/**
 * Pre-execution cwd guard for Codex (the GUARDED agent path). The registered project
 * path is authoritative for genuinely divergent cwds, but a sanctioned worktree
 * (`<registeredRoot>/.worktrees/...`) is NOT overridden — that is what lets a guarded
 * agent actually run inside its isolated worktree. Never aborts; registered path wins on
 * a true mismatch, and the divergence is logged for diagnosis.
 *
 * @param {{ rowId: number|string, slug: string, registeredProjectRoot: string, intendedCwd: string, log?: (msg: string) => void }} args
 * @returns {string} the cwd to actually use for spawn
 */
export function applyCodexCwdGuard({ rowId, slug, registeredProjectRoot, intendedCwd, log }) {
  const emit = typeof log === 'function' ? log : () => {};
  const registered = registeredProjectRoot || '';
  const intended = intendedCwd || '';
  if (!registered) {
    emit(`[codex-cwd-guard] queue_id=${rowId} slug=${slug || '(missing)'}: registered project root is empty — cannot enforce cwd. intendedCwd=${intended || '(empty)'}`);
    return intended;
  }
  // Sanctioned worktree (or the registered root itself) → keep it.
  if (isSanctionedProjectCwd(registered, intended)) {
    if (normalizeCwdForCompare(intended) !== normalizeCwdForCompare(registered)) {
      emit(`[codex-cwd-guard] queue_id=${rowId} slug=${slug || '(missing)'}: honoring sanctioned worktree cwd "${intended}" (registered managed location)`);
    }
    return intended;
  }
  emit(`[codex-cwd-guard] MISMATCH — overriding cwd to registered project path. queue_id=${rowId} slug=${slug || '(missing)'} intendedCwd="${intended || '(empty)'}" registeredProjectRoot="${registered}"`);
  return registered;
}

export function resolveCodexExecutionCwd({ rowId, slug, projectConfig, cwdOverride = null }) {
  if (!slug || typeof slug !== 'string' || !slug.trim()) {
    return { ok: false, error: `Codex execution requires a project slug (queue row ${rowId}).` };
  }
  const configuredPath = projectConfig?.path;
  if (!configuredPath || typeof configuredPath !== 'string' || !configuredPath.trim()) {
    return { ok: false, error: `Codex execution requires a registered project path for '${slug}' (queue row ${rowId}).` };
  }
  const resolvedPath = resolve(configuredPath);
  if (!existsSync(resolvedPath)) {
    return { ok: false, error: `Codex project path does not exist for '${slug}' (queue row ${rowId}): ${resolvedPath}` };
  }
  let st;
  try {
    st = statSync(resolvedPath);
  } catch (err) {
    return { ok: false, error: `Codex project path is not accessible for '${slug}' (queue row ${rowId}): ${resolvedPath} (${err.message})` };
  }
  if (!st.isDirectory()) {
    return { ok: false, error: `Codex project path is not a directory for '${slug}' (queue row ${rowId}): ${resolvedPath}` };
  }
  // #3853: a coordinator subtask carries a cwd_override pointing at its sanctioned
  // worktree. Honor it as the spawn cwd (resolvedPath stays the registered root so the
  // guard's allowlist still measures divergence against the real project root). Any
  // non-sanctioned override is ignored here and would be overridden by the guard anyway.
  let spawnCwd = resolvedPath;
  if (cwdOverride && typeof cwdOverride === 'string' && cwdOverride.trim()
      && existsSync(cwdOverride) && isSanctionedProjectCwd(resolvedPath, cwdOverride)) {
    spawnCwd = realpathSync.native(cwdOverride);
  }
  return { ok: true, configuredPath, resolvedPath, spawnCwd };
}
