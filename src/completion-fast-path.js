// Bounded cold-start helpers for the desktop Completions tab.
// The fast snapshot is intentionally descriptive only: git/verdict evidence is
// supplied later by the authoritative projection rebuild.

export const COMPLETION_FAST_FIRST_PAINT_LIMIT = 25;

export function buildProvisionalCompletionEntries(entries, limit = COMPLETION_FAST_FIRST_PAINT_LIMIT) {
  const boundedLimit = Math.max(0, Math.min(
    COMPLETION_FAST_FIRST_PAINT_LIMIT,
    Number(limit) || COMPLETION_FAST_FIRST_PAINT_LIMIT,
  ));
  return (Array.isArray(entries) ? entries : []).slice(0, boundedLimit).map((entry) => ({
    ...entry,
    status: 'Resolving…',
    commit: null,
    shortCommit: null,
    finalState: null,
    terminalReason: {
      state: 'RESOLVING',
      headline: 'Resolving verdict…',
      evidence: {},
      provisional: true,
    },
    resolvedVerdict: null,
    resolutionPending: true,
    notes: '',
    displaySummary: '',
    changedFiles: undefined,
    secondary: [],
    checks: null,
    qa_result: null,
  }));
}

function metric(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

export function formatCompletionRebuildSummary({
  project,
  rebuildReason = 'unknown',
  totalMs,
  entryCount,
  gitVerdictMs,
  path = 'unknown',
  workerBuildMs = 0,
  workerMarkdownMs = 0,
  mainThreadHandoffMs = 0,
  rowsRestamped = 0,
} = {}) {
  const safeProject = String(project || 'unknown').replace(/\s+/g, '_');
  const safeReason = String(rebuildReason || 'unknown').replace(/\s+/g, '_');
  const safePath = String(path || 'unknown').replace(/\s+/g, '_');
  return [
    '[completion-projection] rebuild_summary',
    `project=${safeProject}`,
    `total_ms=${metric(totalMs)}`,
    `entries_processed=${metric(entryCount)}`,
    `git_verdict_ms=${metric(gitVerdictMs)}`,
    `rebuild_reason=${safeReason}`,
    `worker_build_ms=${metric(workerBuildMs)}`,
    `worker_markdown_ms=${metric(workerMarkdownMs)}`,
    `main_thread_handoff_ms=${metric(mainThreadHandoffMs)}`,
    `rows_restamped=${metric(rowsRestamped)}`,
    `path=${safePath}`,
  ].join(' ');
}
