/**
 * Close the worktree lifecycle for in-process API runners (Grok/DeepSeek).
 * These runners return before the CLI exit finalizer, so they must explicitly
 * release the server-PID ownership record and either integrate or clean up.
 */
export async function finalizeApiExecutorIsolation({
  isolatedWorktree = null,
  status,
  attributedCommit = null,
  releaseOwner = () => {},
  integrate,
  cleanup,
} = {}) {
  const terminalStatus = String(status || 'failed').toLowerCase();
  if (!isolatedWorktree) {
    return { status: terminalStatus, commit: attributedCommit || null, integrationOutcome: null };
  }
  releaseOwner();
  if (!['completed', 'partial'].includes(terminalStatus)) {
    let cleanupOutcome = null;
    try { cleanupOutcome = await cleanup(); } catch (error) {
      cleanupOutcome = { ok: false, error: error?.message || String(error) };
    }
    return {
      status: terminalStatus,
      commit: null,
      integrationOutcome: null,
      cleanupOutcome,
    };
  }
  if (typeof integrate !== 'function') throw new TypeError('integrate callback is required');
  const integrationOutcome = await integrate(attributedCommit);
  if (integrationOutcome?.state === 'integrated') {
    return {
      status: terminalStatus,
      commit: integrationOutcome.result?.integrationCommit || null,
      integrationOutcome,
    };
  }
  if (integrationOutcome?.state === 'already-done') {
    return {
      status: terminalStatus,
      commit: integrationOutcome.citedCommit || attributedCommit || null,
      integrationOutcome,
    };
  }
  if (['conflict', 'dependency-manifest-incompatible'].includes(integrationOutcome?.state)) {
    return {
      status: 'partial',
      commit: attributedCommit || null,
      integrationOutcome,
      preserveRunBranch: true,
    };
  }
  let cleanupOutcome = null;
  try { cleanupOutcome = await cleanup(); } catch (error) {
    cleanupOutcome = { ok: false, error: error?.message || String(error) };
  }
  return {
    status: 'failed',
    commit: null,
    integrationOutcome,
    cleanupOutcome,
    error: integrationOutcome?.error
      || (integrationOutcome?.verification?.problems || []).join('; ')
      || `isolated API integration ended in ${integrationOutcome?.state || 'unknown'}`,
  };
}
