// Bounded admission and compact projection for the dashboard's cross-project
// Git badges. This path must never turn one dashboard poll into one live Git
// observation per project; live work is admitted separately and the response
// always comes from cache.

export const SIDEBAR_GIT_STATUS_MAX_NEW_OBSERVATIONS = 2;

function compactStatus(cached, pending) {
  if (!cached) {
    return {
      isRepo: null,
      branch: null,
      dirty: false,
      sidebarDirty: false,
      ahead: null,
      behind: null,
      pending,
    };
  }

  return {
    isRepo: cached.isRepo === false ? false : true,
    branch: typeof cached.branch === 'string' ? cached.branch : null,
    dirty: cached.dirty === true,
    sidebarDirty: cached.sidebarDirty === true,
    ahead: Number.isFinite(cached.ahead) ? cached.ahead : null,
    behind: Number.isFinite(cached.behind) ? cached.behind : null,
    pending,
  };
}

export function createGitSidebarStatusBatchController({
  ttlMs,
  maxNewObservations = SIDEBAR_GIT_STATUS_MAX_NEW_OBSERVATIONS,
  now = () => Date.now(),
} = {}) {
  const effectiveTtlMs = Math.max(0, Number(ttlMs) || 0);
  const admissionLimit = Math.max(
    0,
    Math.min(SIDEBAR_GIT_STATUS_MAX_NEW_OBSERVATIONS, Number(maxNewObservations) || 0),
  );
  let cursor = 0;

  return {
    read({
      projects = [],
      getCached = () => null,
      getUpdatedAt = () => 0,
      isObservationPending = () => false,
      scheduleObservation = () => false,
    } = {}) {
      const normalizedProjects = projects
        .filter(project => project && typeof project.slug === 'string' && project.slug);
      const statuses = {};

      for (const project of normalizedProjects) {
        statuses[project.slug] = compactStatus(
          getCached(project.slug),
          isObservationPending(project.slug),
        );
      }

      if (normalizedProjects.length === 0 || admissionLimit === 0) {
        return { statuses, refresh: { scheduled: [], maxNewObservations: admissionLimit } };
      }

      const startedAt = now();
      const scheduled = [];
      let inspected = 0;
      while (inspected < normalizedProjects.length && scheduled.length < admissionLimit) {
        const index = (cursor + inspected) % normalizedProjects.length;
        const project = normalizedProjects[index];
        inspected += 1;

        if (!project.cwd || isObservationPending(project.slug)) continue;
        const cached = getCached(project.slug);
        const updatedAt = Number(getUpdatedAt(project.slug)) || 0;
        if (cached && startedAt - updatedAt <= effectiveTtlMs) continue;
        if (scheduleObservation(project) === true) scheduled.push(project.slug);
      }

      // Move past every inspected entry, not merely accepted entries. A full
      // queue therefore cannot pin later projects at the back of the list.
      cursor = (cursor + Math.max(1, inspected)) % normalizedProjects.length;
      for (const slug of scheduled) {
        statuses[slug] = compactStatus(getCached(slug), true);
      }

      return {
        statuses,
        refresh: {
          scheduled,
          maxNewObservations: admissionLimit,
        },
      };
    },
  };
}
