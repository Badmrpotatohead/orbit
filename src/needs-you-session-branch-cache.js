import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

import { partitionProjectsForInspection } from './project-inspection-authority.js';

// This is strictly demand-driven. Dashboard summary polls may ask for the
// current value, but no timer refreshes branch state in the background.
export const NEEDS_YOU_SESSION_BRANCH_CACHE_TTL_MS = 60 * 60 * 1000;

function projectRootKey(value) {
  const root = resolve(String(value || ''));
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

function descriptor(project = {}) {
  return {
    path: project.path,
    canonicalBranch: project.canonicalBranch,
    canonical_branch: project.canonical_branch,
    defaultBranch: project.defaultBranch,
    default_branch: project.default_branch,
    settings: project.settings?.worktree ? { worktree: { canonicalBranch: project.settings.worktree.canonicalBranch } } : undefined,
    worktree: project.worktree ? { canonicalBranch: project.worktree.canonicalBranch } : undefined,
  };
}

function inspectProjectInWorker(projectSlug, project) {
  return new Promise((resolveInspection, rejectInspection) => {
    const worker = new Worker(new URL('./needs-you-session-branch-inspection-worker.js', import.meta.url), {
      workerData: { projectSlug, project: descriptor(project) },
    });
    worker.unref();
    let settled = false;
    worker.once('message', message => {
      settled = true;
      if (message?.ok) resolveInspection(message.value || { branches: [] });
      else rejectInspection(new Error(message?.error || 'Session branch inspection failed.'));
    });
    worker.once('error', error => { settled = true; rejectInspection(error); });
    worker.once('exit', code => {
      if (!settled && code !== 0) rejectInspection(new Error(`Session branch inspection worker exited with code ${code}.`));
      else if (!settled) rejectInspection(new Error('Session branch inspection worker exited without a result.'));
    });
  });
}

export function createNeedsYouSessionBranchCache({
  inspectProject = inspectProjectInWorker,
  ttlMs = NEEDS_YOU_SESSION_BRANCH_CACHE_TTL_MS,
  now = () => Date.now(),
  schedule = callback => setImmediate(callback),
} = {}) {
  const entries = new Map();

  function queueRefresh(entry) {
    if (entry.scheduled || entry.inFlight) return;
    entry.scheduled = true;
    schedule(() => {
      entry.scheduled = false;
      if (entries.get(entry.slug) !== entry || entry.inFlight) return;
      entry.inFlight = Promise.resolve()
        .then(() => inspectProject(entry.slug, entry.project))
        .then(value => { entry.value = value || { branches: [] }; entry.error = null; entry.inspected = true; entry.refreshedAt = now(); })
        .catch(error => { entry.error = error?.message || String(error); entry.inspected = true; entry.refreshedAt = now(); })
        .finally(() => { if (entries.get(entry.slug) === entry) entry.inFlight = null; });
    });
  }

  return {
    inspectProjects(projects = {}, { nodeId } = {}) {
      const { ownedProjects, skippedProjects } = partitionProjectsForInspection(projects, { nodeId });
      const configured = new Set(Object.keys(ownedProjects));
      for (const slug of entries.keys()) if (!configured.has(slug)) entries.delete(slug);
      const sessionBranchesByProject = {};
      const inspectionErrors = [];
      const inspectionPendingProjects = [];
      for (const [slug, project] of Object.entries(ownedProjects)) {
        if (!project?.path) continue;
        const projectRoot = projectRootKey(project.path);
        let entry = entries.get(slug);
        if (!entry || entry.projectRoot !== projectRoot) {
          entry = { slug, project, projectRoot, value: { branches: [] }, error: null, inspected: false, refreshedAt: 0, scheduled: false, inFlight: null };
          entries.set(slug, entry);
        }
        entry.project = project;
        if (!entry.inspected || now() - entry.refreshedAt >= ttlMs) queueRefresh(entry);
        sessionBranchesByProject[slug] = entry.value;
        if (entry.error) inspectionErrors.push({ project: slug, error: entry.error });
        if (!entry.inspected) inspectionPendingProjects.push({ project: slug, reason: 'not_yet_inspected' });
      }
      return { ownedProjects, skippedProjects, sessionBranchesByProject, inspectionErrors, inspectionPendingProjects };
    },
    async waitForIdle() {
      while ([...entries.values()].some(entry => entry.scheduled || entry.inFlight)) await new Promise(resolveWait => setImmediate(resolveWait));
    },
    dispose() { entries.clear(); },
  };
}

const cache = createNeedsYouSessionBranchCache();
export const inspectCachedNeedsYouSessionBranches = (...args) => cache.inspectProjects(...args);
