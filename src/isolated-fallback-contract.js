/**
 * Convert a pool claim context into a private, fully hydrated run worktree.
 * Returning null is intentional: without a typed provision command Orbit must
 * keep retrying pool repair instead of pretending an empty worktree is usable.
 */
export function plainWorktreeFallbackContext(claimContext, reason, stage) {
  if (!claimContext?.enabled || !claimContext?.canonicalRef || !claimContext?.baselineCommit) return null;
  if (!claimContext?.worktreeConfig?.provision?.command) return null;
  return {
    ...claimContext,
    worktreeConfig: {
      ...(claimContext.worktreeConfig || {}),
      dependencyMode: 'install',
      fallbackFromDependencyMode: 'pool',
      fallbackMode: 'isolated-install',
    },
    fallbackReason: String(reason || 'dependency-pool claim preparation failed'),
    fallbackStage: String(stage || 'pool-claim-preparation'),
  };
}
