/**
 * Persist a retryable dispatch precondition on the queue row. The row stays
 * pending so the runner can retry after an operator repairs provisioning.
 */
export function markRetryablePoolDispatchBlock({ row, detail, consecutiveFailures, updateStatus, mergeMetadata } = {}) {
  if (!row?.id) return false;
  const visibleDetail = `Blocked: dependency-pool provisioning prerequisite cannot be satisfied. ${detail}`;
  updateStatus(row.id, 'pending', visibleDetail, visibleDetail);
  mergeMetadata(row.id, {
    isolationDispatchBlock: {
      state: 'blocked', reason: detail, consecutiveFailures: Number(consecutiveFailures || 0), retrying: true,
      telemetryPath: '/api/worktree-isolation/telemetry',
    },
  });
  return true;
}
