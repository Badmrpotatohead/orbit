// Installs (or updates) the pre-commit "did you `git add -A` by mistake"
// guard hook into a worktree's common Git directory before an agent PTY
// spawns. This was inlined as sync fs calls (mkdirSync/existsSync/
// readFileSync/writeFileSync/appendFileSync) inside server.js's
// `_ensurePtyGitAddGuard`, executing directly inside the `process_spawn`
// launch stage and contributing to its measured event-loop hold (#7297).
//
// Extracted so the actual file I/O can run through the existing scan-executor
// worker seam (launch-worker-operations.js) instead of blocking the server
// main thread. `_resolvePtyGitCommonDir` and the per-worktree installation
// cache stay in server.js — this module only does the write.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureExecutable } from './file-permissions.js';

const MARKER = 'CHANGED=$(git diff --cached --name-only | wc -l)';
// A repository with no commits yet has nothing to protect: its first commit
// legitimately stages the whole project. Gating on HEAD keeps the limit for
// every later commit without refusing a freshly initialised repository.
const ROOT_COMMIT_MARKER = 'git rev-parse --verify -q HEAD';

function legacyPreCommitScriptContent() {
  return `#!/bin/sh
${MARKER}
if [ "$CHANGED" -gt 50 ]; then
  echo "ERROR: Commit blocked — $CHANGED files staged. Did you run git add -A by mistake?"
  exit 1
fi
`;
}

function preCommitScriptContent() {
  return `#!/bin/sh
if ${ROOT_COMMIT_MARKER} >/dev/null 2>&1; then
${MARKER}
if [ "$CHANGED" -gt 50 ]; then
  echo "ERROR: Commit blocked — $CHANGED files staged. Did you run git add -A by mistake?"
  exit 1
fi
fi
`;
}

/** Retire only Orbit's exact legacy heuristic, preserving every user hook.
 * Isolated-run attribution and selective integration own staging scope now.
 * File count cannot distinguish a complete feature from accidental staging.
 */
export async function installPtyGitAddGuard({ commonGitDir } = {}) {
  if (!commonGitDir) return { installed: false, action: 'noop', error: 'commonGitDir is required' };
  const preCommitPath = join(commonGitDir, 'hooks', 'pre-commit');
  try {
    if (!existsSync(preCommitPath)) return { installed: true, action: 'noop', error: null };
    const current = readFileSync(preCommitPath, 'utf8');
    const retired = current.replace(preCommitScriptContent(), '').replace(legacyPreCommitScriptContent(), '');
    if (retired === current) return { installed: true, action: 'noop', error: null };
    writeFileSync(preCommitPath, retired || '#!/bin/sh\n', 'utf8');
    await ensureExecutable(preCommitPath);
    return { installed: true, action: 'retired', error: null };
  } catch (error) {
    return { installed: false, action: 'noop', error: error?.message || String(error) };
  }
}

export const __test__ = { preCommitScriptContent, legacyPreCommitScriptContent, MARKER, ROOT_COMMIT_MARKER };
