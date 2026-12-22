#!/usr/bin/env node
// scripts/precommit-canonical-branch-guard.mjs
//
// Refuses commits directly on the canonical branch in the project's canonical checkout.
// The canonical checkout is integration-owned; interactive sessions and coding agents
// must use orbit_start_worktree_session (or a dedicated worktree) instead.
//
// Usage:
//   node scripts/precommit-canonical-branch-guard.mjs
//
// Exit codes:
//   0  commit allowed (in a worktree, or on a non-canonical branch, or canonical branch not checked out)
//   1  commit refused (working tree is the project's canonical checkout AND branch is its canonical branch)

import { spawnSync } from '../src/managed-child-process.js';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function runGit(args, cwd) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
  });
  if (res.status !== 0) {
    return { ok: false, status: res.status, stdout: '', stderr: (res.stderr || '').trim() };
  }
  return { ok: true, status: 0, stdout: (res.stdout || '').trim(), stderr: '' };
}

export function isCanonicalCheckout(cwd = process.cwd()) {
  const gitDirRes = runGit(['rev-parse', '--git-dir'], cwd);
  const gitCommonDirRes = runGit(['rev-parse', '--git-common-dir'], cwd);

  if (!gitDirRes.ok || !gitCommonDirRes.ok) {
    return false;
  }

  const gitDir = path.resolve(cwd, gitDirRes.stdout);
  const gitCommonDir = path.resolve(cwd, gitCommonDirRes.stdout);

  // In linked worktrees, .git is a file pointing to .git/worktrees/<name>,
  // and git rev-parse --git-dir != --git-common-dir.
  // In the canonical checkout (main worktree), gitDir and gitCommonDir resolve to the same directory.
  const normGitDir = gitDir.replace(/\\/g, '/').toLowerCase();
  const normGitCommonDir = gitCommonDir.replace(/\\/g, '/').toLowerCase();

  return normGitDir === normGitCommonDir;
}

export function getCurrentBranch(cwd = process.cwd()) {
  const res = runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd);
  if (res.ok && res.stdout) {
    return res.stdout.trim();
  }
  return null;
}

export function getCanonicalBranch(cwd = process.cwd()) {
  // Check orbit.canonicalBranch in git config
  const configRes = runGit(['config', '--get', 'orbit.canonicalBranch'], cwd);
  if (configRes.ok && configRes.stdout) {
    return configRes.stdout.trim().replace(/^refs\/heads\//, '');
  }

  // Check package.json for project-level config or default to master/main
  try {
    const pkgPath = path.join(cwd, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg?.orbit?.canonicalBranch) {
        return String(pkg.orbit.canonicalBranch).trim().replace(/^refs\/heads\//, '');
      }
    }
  } catch {
    /* ignore parsing errors */
  }

  // Check remote origin HEAD
  const remoteHeadRes = runGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], cwd);
  if (remoteHeadRes.ok && remoteHeadRes.stdout) {
    const remoteRef = remoteHeadRes.stdout.trim();
    return remoteRef.replace(/^origin\//, '');
  }

  // Default canonical branch
  return 'master';
}

export function checkCanonicalBranchCommit({ cwd = process.cwd() } = {}) {
  const isCanonical = isCanonicalCheckout(cwd);
  if (!isCanonical) {
    return { allowed: true, reason: 'not-canonical-checkout' };
  }

  const currentBranch = getCurrentBranch(cwd);
  if (!currentBranch) {
    // Detached HEAD or unreadable branch
    return { allowed: true, reason: 'detached-head-or-unnamed' };
  }

  const canonicalBranch = getCanonicalBranch(cwd);
  if (currentBranch === canonicalBranch) {
    return {
      allowed: false,
      reason: 'canonical-checkout-canonical-branch',
      currentBranch,
      canonicalBranch,
      message:
        `[canonical-branch-guard] COMMIT BLOCKED:\n` +
        `Direct commits on '${currentBranch}' in the canonical checkout are refused.\n` +
        `The canonical checkout is integration-owned. Committing here leaves the checkout ahead of or diverged from origin, which blocks automated integration and launch fast-forward.\n\n` +
        `To make changes:\n` +
        `  1. Use orbit_start_worktree_session (for external/MCP agents), OR\n` +
        `  2. Create/use a dedicated session worktree (e.g. git worktree add .worktrees/sessions/<name> -b <branch>),\n` +
        `  3. A plain 'git worktree add' worktree can commit and push directly; do not switch branches in this checkout.\n`,
    };
  }

  return { allowed: true, reason: 'non-canonical-branch', currentBranch, canonicalBranch };
}

function main() {
  const result = checkCanonicalBranchCommit();
  if (!result.allowed) {
    console.error(result.message);
    process.exit(1);
  }
  process.exit(0);
}

const invokedDirectly =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (invokedDirectly) {
  main();
}
