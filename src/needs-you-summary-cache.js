// The dashboard polls every 30 seconds. A 25-second TTL guaranteed that every
// poll missed and restarted project-wide Git inspection. Cache for the same
// ten-minute window as the underlying project inspection authorities; explicit
// queue mutations can still force a refresh.
export const NEEDS_YOU_SUMMARY_CACHE_MS = 10 * 60 * 1000;

function asList(value) {
  return Array.isArray(value) ? value : [];
}

export function buildNeedsYouSummary(body = {}) {
  const inspectionErrors = asList(body.inspectionErrors);
  const inspectionPendingProjects = asList(body.inspectionPendingProjects);
  const skippedProjects = asList(body.skippedProjects);
  return {
    ok: body.ok !== false,
    count: body.count == null ? null : Math.max(0, Number(body.count) || 0),
    countIsComplete: body.countIsComplete === true,
    coverageIssueCount: inspectionErrors.length + inspectionPendingProjects.length,
    skippedProjectCount: skippedProjects.length,
    generatedAt: body.generatedAt || new Date().toISOString(),
  };
}

export function createNeedsYouSummaryCache({
  ttlMs = NEEDS_YOU_SUMMARY_CACHE_MS,
  now = () => Date.now(),
} = {}) {
  let entry = null;

  return {
    read({ force = false } = {}) {
      if (force || !entry || now() - entry.cachedAt >= ttlMs) return null;
      return { ...entry.summary, cached: true };
    },
    write(body) {
      const summary = buildNeedsYouSummary(body);
      entry = { summary, cachedAt: now() };
      return { ...summary, cached: false };
    },
    invalidate() {
      entry = null;
    },
  };
}
