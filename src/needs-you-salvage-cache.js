import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

import { partitionProjectsForInspection } from './project-inspection-authority.js';
import { onSalvageRefChanged } from './salvage-ref-events.js';

export const NEEDS_YOU_SALVAGE_CACHE_TTL_MS = 10 * 60 * 1000;
// Remote inspection has its own single lane; one lane here keeps the combined
// cold-start fleet at two workers instead of four.
export const NEEDS_YOU_SALVAGE_MAX_CONCURRENCY = 1;

function projectRootKey(value) {
  const root = resolve(String(value || ''));
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

function projectInspectionDescriptor(project = {}) {
  return {
    path: project.path,
    canonicalBranch: project.canonicalBranch,
    canonical_branch: project.canonical_branch,
    defaultBranch: project.defaultBranch,
    default_branch: project.default_branch,
    settings: project.settings?.worktree
      ? { worktree: { canonicalBranch: project.settings.worktree.canonicalBranch } }
      : undefined,
    worktree: project.worktree
      ? { canonicalBranch: project.worktree.canonicalBranch }
      : undefined,
  };
}

function inspectProjectInWorker(projectSlug, project) {
  return new Promise((resolveInspection, rejectInspection) => {
    const worker = new Worker(new URL('./needs-you-salvage-inspection-worker.js', import.meta.url), {
      workerData: { projectSlug, project: projectInspectionDescriptor(project) },
    });
    worker.unref();
    let settled = false;
    worker.once('message', message => {
      settled = true;
      if (message?.ok) resolveInspection(Array.isArray(message.value) ? message.value : []);
      else rejectInspection(new Error(message?.error || 'Salvage inspection failed.'));
    });
    worker.once('error', error => {
      settled = true;
      rejectInspection(error);
    });
    worker.once('exit', code => {
      if (!settled && code !== 0) rejectInspection(new Error(`Salvage inspection worker exited with code ${code}.`));
      else if (!settled) rejectInspection(new Error('Salvage inspection worker exited without a result.'));
    });
  });
}

export function createNeedsYouSalvageCache({
  inspectProject = inspectProjectInWorker,
  ttlMs = NEEDS_YOU_SALVAGE_CACHE_TTL_MS,
  maxConcurrency = NEEDS_YOU_SALVAGE_MAX_CONCURRENCY,
  now = () => Date.now(),
  schedule = callback => setImmediate(callback),
} = {}) {
  const entries = new Map();
  const idleWaiters = new Set();
  const readyEntries = [];
  const concurrency = Math.max(1, Math.floor(Number(maxConcurrency) || NEEDS_YOU_SALVAGE_MAX_CONCURRENCY));
  let activeRefreshes = 0;

  const isIdle = () => activeRefreshes === 0
    && readyEntries.length === 0
    && [...entries.values()].every(entry => !entry.scheduled && !entry.queued && !entry.inFlight);
  const settleIdleWaiters = () => {
    if (!isIdle()) return;
    for (const resolveIdle of idleWaiters) resolveIdle();
    idleWaiters.clear();
  };

  function drainRefreshQueue() {
    while (activeRefreshes < concurrency && readyEntries.length) {
      const entry = readyEntries.shift();
      entry.queued = false;
      if (entries.get(entry.slug) !== entry || entry.inFlight || !entry.dirty) continue;
      activeRefreshes += 1;
      startRefresh(entry);
    }
    settleIdleWaiters();
  }

  function startRefresh(entry) {
    if (entries.get(entry.slug) !== entry || entry.inFlight || !entry.dirty) return;
    entry.dirty = false;
    const version = entry.version;
    entry.inFlight = Promise.resolve()
      .then(() => inspectProject(entry.slug, entry.project))
      .then(value => {
        if (entries.get(entry.slug) !== entry || entry.version !== version) return;
        entry.value = Array.isArray(value) ? value : [];
        entry.error = null;
        entry.inspected = true;
        entry.refreshedAt = now();
      })
      .catch(error => {
        if (entries.get(entry.slug) !== entry || entry.version !== version) return;
        entry.error = error?.message || String(error);
        entry.inspected = true;
        entry.refreshedAt = now();
      })
      .finally(() => {
        activeRefreshes = Math.max(0, activeRefreshes - 1);
        if (entries.get(entry.slug) === entry) {
          entry.inFlight = null;
          if (entry.dirty) queueRefresh(entry);
        }
        drainRefreshQueue();
      });
  }

  function queueRefresh(entry) {
    entry.dirty = true;
    if (entry.scheduled || entry.queued || entry.inFlight) return;
    entry.scheduled = true;
    schedule(() => {
      entry.scheduled = false;
      if (entries.get(entry.slug) !== entry || entry.queued || entry.inFlight || !entry.dirty) {
        settleIdleWaiters();
        return;
      }
      entry.queued = true;
      readyEntries.push(entry);
      drainRefreshQueue();
    });
  }

  const syncConfiguredProjects = projects => {
    const configured = new Set(Object.keys(projects || {}));
    for (const slug of entries.keys()) {
      if (!configured.has(slug)) entries.delete(slug);
    }
    for (const [slug, project] of Object.entries(projects || {})) {
      if (!project?.path) continue;
      const projectRoot = projectRootKey(project.path);
      const current = entries.get(slug);
      if (current?.projectRoot === projectRoot) {
        current.project = project;
        continue;
      }
      entries.set(slug, {
        slug,
        project,
        projectRoot,
        value: [],
        error: null,
        inspected: false,
        refreshedAt: 0,
        version: 0,
        dirty: false,
        scheduled: false,
        queued: false,
        inFlight: null,
      });
    }
  };

  const inspectProjects = (projects = {}, { nodeId } = {}) => {
    syncConfiguredProjects(projects);
    const { ownedProjects, skippedProjects } = partitionProjectsForInspection(projects, { nodeId });
    const salvageRefsByProject = {};
    const inspectionErrors = [];
    const inspectionPendingProjects = [];
    for (const [slug, project] of Object.entries(ownedProjects)) {
      if (!project?.path) continue;
      const entry = entries.get(slug);
      if (!entry) continue;
      if (!entry.inspected || now() - entry.refreshedAt >= ttlMs) queueRefresh(entry);
      salvageRefsByProject[slug] = entry.value;
      if (entry.error) inspectionErrors.push({ project: slug, error: entry.error });
      if (!entry.inspected) inspectionPendingProjects.push({ project: slug, reason: 'not_yet_inspected' });
    }
    return {
      ownedProjects,
      skippedProjects,
      salvageRefsByProject,
      inspectionErrors,
      inspectionPendingProjects,
    };
  };

  const invalidate = projectRoot => {
    if (!projectRoot) return;
    const target = projectRootKey(projectRoot);
    for (const entry of entries.values()) {
      if (entry.projectRoot !== target) continue;
      entry.version += 1;
      entry.refreshedAt = 0;
      queueRefresh(entry);
    }
  };

  function waitForIdle() {
    if (isIdle()) return Promise.resolve();
    return new Promise(resolveIdle => idleWaiters.add(resolveIdle));
  }

  const refreshProjects = async (projects = {}, { nodeId } = {}) => {
    const snapshot = inspectProjects(projects, { nodeId });
    for (const slug of Object.keys(snapshot.ownedProjects)) {
      const entry = entries.get(slug);
      if (entry) {
        entry.version += 1;
        queueRefresh(entry);
      }
    }
    await waitForIdle();
    return inspectProjects(projects, { nodeId });
  };

  const unsubscribe = onSalvageRefChanged(invalidate);
  return {
    inspectProjects,
    invalidate,
    refreshProjects,
    waitForIdle,
    size: () => entries.size,
    dispose: () => {
      unsubscribe();
      entries.clear();
      readyEntries.length = 0;
      settleIdleWaiters();
    },
  };
}

const needsYouSalvageCache = createNeedsYouSalvageCache();

export const inspectCachedNeedsYouSalvageRefs = (...args) => needsYouSalvageCache.inspectProjects(...args);
export const invalidateNeedsYouSalvageInspection = projectRoot => needsYouSalvageCache.invalidate(projectRoot);
export const refreshNeedsYouSalvageInspections = (...args) => needsYouSalvageCache.refreshProjects(...args);
