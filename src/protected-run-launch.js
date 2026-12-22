import { repositorySnapshotsDir } from './paths.js';
import { canonicalRepositoryRoot } from './protected-run.js';
import { createRepositorySnapshot, ensureInitialSnapshot } from './repository-snapshot.js';

function isFallbackAttempt(row) {
  return Number(row?.fallback_attempt ?? row?.fallbackAttempt ?? 0) > 0
    || (row?.parent_queue_row_id ?? row?.parentQueueRowId) != null
    || !!(row?.is_fallback ?? row?.isFallback);
}

/**
 * Launch-time repository snapshot provisioning. The commit guard is retired —
 * no hooks, token, or lineage ledger are ever created; worktree isolation owns
 * collision prevention. What remains is the repository-ownership snapshot that
 * finalization uses to attribute commits.
 */
export async function provisionProtectedRunLaunch({
  row,
  repositoryRoot,
  snapshotsDir = repositorySnapshotsDir,
  ensureSnapshot = ensureInitialSnapshot,
  createSnapshot = createRepositorySnapshot,
} = {}) {
  if (!row?.id) throw new Error('Queue row is required to provision a protected run');
  if (!repositoryRoot) throw new Error('Repository root is required to provision a protected run');

  const root = canonicalRepositoryRoot(repositoryRoot);
  const { snapshot } = await ensureSnapshot({ row, repositoryRoot: root, snapshotsDir });
  const attemptSnapshot = isFallbackAttempt(row)
    ? await createSnapshot({
      repositoryRoot: root,
      snapshotsDir,
      rootQueueRowId: snapshot.rootQueueRowId,
      authoritativePromptNumber: snapshot.authoritativePromptNumber,
    })
    : snapshot;

  return {
    protectedRun: null,
    env: {},
    rootSnapshot: snapshot,
    attemptSnapshot,
    freshAttemptBoundary: attemptSnapshot.snapshotId !== snapshot.snapshotId,
    guardRetired: true,
  };
}
