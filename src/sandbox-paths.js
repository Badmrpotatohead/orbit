// ============================================================
// Orbit — Canonical Sandbox Session Worktree Paths
// ============================================================
// Single source of truth for the session-worktree filesystem layout used by
// the sandbox server (server.js session-create/sidecar), the per-prompt
// runner (sandbox-runner.js), and the lifecycle ops (sandbox-lifecycle.js).
//
// History / why this exists (audit #3459 items 1–4):
//   Session-create registered worktrees under ~/.orbit-sandbox/worktrees/,
//   while prep + discard resolved ~/.orbit-sandbox/sessions/ — so the reuse
//   guard never matched, `git worktree add` ran for an already-checked-out
//   branch, and git refused (the worktree collision). Routing every caller
//   through these pure functions removes the split.
//
// Rules (mirror src/paths.js):
//   - No Electron imports (pure Node.js)
//   - No default export
//   - No side effects / no directory creation in module body
//
// IMPORTANT: This module owns ONLY the canonical homedir worktrees root.
// The project-relative join(projectRoot, '.orbit-sandbox') paths
// (promote-staging, manifest excludes, defensive sweeps) are a DIFFERENT base
// path and must NOT be routed through here.

import { join } from 'node:path';
import { homedir } from 'node:os';

// ── Canonical session worktree root ──────────────────────────
// Mirrors SANDBOX_SERVER_WORKTREE_ROOT in server.js (the path the sandbox
// server registers session worktrees under).
export const SANDBOX_WORKTREE_ROOT = join(homedir(), '.orbit-sandbox', 'worktrees');

/**
 * Sanitize a branch name for use as a single directory segment.
 * Mirrors _sandboxServerSafeBranchPath in server.js verbatim. Branches like
 * `sandbox/foo` would otherwise create nested dirs that confuse cleanup, so
 * every disallowed character collapses to `_`.
 * @param {string} name
 * @returns {string}
 */
export function sandboxSafeBranchName(name) {
  return String(name || '').replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Full path to the worktree directory for a given branch under the canonical
 * root. join(SANDBOX_WORKTREE_ROOT, sandboxSafeBranchName(branch)).
 * @param {string} branchName
 * @returns {string}
 */
export function sandboxWorktreePath(branchName) {
  return join(SANDBOX_WORKTREE_ROOT, sandboxSafeBranchName(branchName));
}
