import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { partitionProjectsForInspection } from './project-inspection-authority.js';

export const NEEDS_YOU_REMOTE_CACHE_TTL_MS = 10 * 60 * 1000;
// Salvage inspection has its own single lane; one lane here keeps the combined
// cold-start fleet at two workers instead of four.
export const NEEDS_YOU_REMOTE_MAX_CONCURRENCY = 1;
const projectRootKey = value => { const root = resolve(String(value || '')); return process.platform === 'win32' ? root.toLowerCase() : root; };
function statSignature(path) { try { const stat = statSync(path); return `${stat.mtimeMs}:${stat.size}`; } catch { return 'missing'; } }

// git remote add/remove writes .git/config. Statting it is cheap; Git itself is
// only spawned by the asynchronous worker below.
function remoteConfigSignature(projectRoot) {
  const dotGit = join(projectRoot, '.git');
  if (!existsSync(dotGit)) return `missing:${statSignature(dotGit)}`;
  try {
    if (statSync(dotGit).isDirectory()) return `dir:${statSignature(join(dotGit, 'config'))}`;
    const pointer = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/mi)?.[1]?.trim();
    if (!pointer) return `file:${statSignature(dotGit)}:unknown`;
    const gitDir = resolve(projectRoot, pointer);
    const commonDir = join(gitDir, 'commondir');
    const commonPointer = existsSync(commonDir) ? readFileSync(commonDir, 'utf8').trim() : '';
    return `file:${statSignature(dotGit)}:${statSignature(join(commonPointer ? resolve(gitDir, commonPointer) : gitDir, 'config'))}`;
  } catch { return `unreadable:${statSignature(dotGit)}`; }
}
const isExplicitlyLocalOnly = project => project?.gitPublish?.mode === 'disabled';
function inspectProjectInWorker(projectSlug, project) {
  return new Promise((resolveInspection, rejectInspection) => {
    const worker = new Worker(new URL('./needs-you-remote-inspection-worker.js', import.meta.url), { workerData: { projectSlug, project: { path: project.path } } });
    worker.unref(); let settled = false;
    worker.once('message', message => { settled = true; message?.ok ? resolveInspection(message.value || {}) : rejectInspection(new Error(message?.error || 'Remote inspection failed.')); });
    worker.once('error', error => { settled = true; rejectInspection(error); });
    worker.once('exit', code => { if (!settled && code !== 0) rejectInspection(new Error(`Remote inspection worker exited with code ${code}.`)); else if (!settled) rejectInspection(new Error('Remote inspection worker exited without a result.')); });
  });
}

export function createNeedsYouRemoteCache({ inspectProject = inspectProjectInWorker, ttlMs = NEEDS_YOU_REMOTE_CACHE_TTL_MS, maxConcurrency = NEEDS_YOU_REMOTE_MAX_CONCURRENCY, now = () => Date.now(), signatureForProject = remoteConfigSignature, schedule = callback => setImmediate(callback) } = {}) {
  const entries = new Map(); const idleWaiters = new Set(); const readyEntries = [];
  const concurrency = Math.max(1, Math.floor(Number(maxConcurrency) || NEEDS_YOU_REMOTE_MAX_CONCURRENCY));
  let activeRefreshes = 0;
  const isIdle = () => activeRefreshes === 0 && readyEntries.length === 0 && [...entries.values()].every(entry => !entry.scheduled && !entry.queued && !entry.inFlight);
  const settleIdleWaiters = () => { if (!isIdle()) return; for (const resolveIdle of idleWaiters) resolveIdle(); idleWaiters.clear(); };
  const drainRefreshQueue = () => {
    while (activeRefreshes < concurrency && readyEntries.length) {
      const entry = readyEntries.shift();
      entry.queued = false;
      if (entries.get(entry.slug) !== entry || entry.inFlight || !entry.dirty) continue;
      entry.dirty = false;
      const version = entry.version;
      activeRefreshes += 1;
      entry.inFlight = Promise.resolve().then(() => inspectProject(entry.slug, entry.project)).then(value => {
        if (entries.get(entry.slug) !== entry || entry.version !== version) return;
        entry.value = value || {}; entry.error = null; entry.inspected = true; entry.refreshedAt = now();
      }).catch(error => {
        if (entries.get(entry.slug) !== entry || entry.version !== version) return;
        entry.error = error?.message || String(error); entry.inspected = true; entry.refreshedAt = now();
      }).finally(() => {
        activeRefreshes = Math.max(0, activeRefreshes - 1);
        if (entries.get(entry.slug) === entry) { entry.inFlight = null; if (entry.dirty) queueRefresh(entry); }
        drainRefreshQueue();
      });
    }
    settleIdleWaiters();
  };
  function queueRefresh(entry) {
    entry.dirty = true; if (entry.scheduled || entry.queued || entry.inFlight) return; entry.scheduled = true;
    schedule(() => { entry.scheduled = false;
      if (entries.get(entry.slug) !== entry || entry.queued || entry.inFlight || !entry.dirty) return settleIdleWaiters();
      entry.queued = true; readyEntries.push(entry); drainRefreshQueue();
    });
  }
  const inspectProjects = (projects = {}, { nodeId } = {}) => {
    const { ownedProjects, skippedProjects } = partitionProjectsForInspection(projects, { nodeId });
    const remoteStatusByProject = {}; const inspectionErrors = []; const inspectionPendingProjects = [];
    const configured = new Set(Object.keys(ownedProjects)); for (const slug of entries.keys()) if (!configured.has(slug)) entries.delete(slug);
    for (const [slug, project] of Object.entries(ownedProjects)) {
      if (!project?.path) continue;
      const projectRoot = projectRootKey(project.path); const signature = `${signatureForProject(projectRoot)}:${isExplicitlyLocalOnly(project) ? 'local-only' : 'tracked'}`;
      let entry = entries.get(slug);
      if (!entry || entry.projectRoot !== projectRoot) { entry = { slug, project, projectRoot, signature, value: {}, error: null, inspected: false, refreshedAt: 0, version: 0, dirty: false, scheduled: false, queued: false, inFlight: null }; entries.set(slug, entry); }
      entry.project = project;
      if (entry.signature !== signature) { entry.signature = signature; entry.version += 1; entry.refreshedAt = 0; }
      if (isExplicitlyLocalOnly(project)) { remoteStatusByProject[slug] = { state: 'local-only', hasCommit: false, reachable: false }; continue; }
      if (!entry.inspected || now() - entry.refreshedAt >= ttlMs) queueRefresh(entry);
      remoteStatusByProject[slug] = entry.value;
      if (entry.error) inspectionErrors.push({ project: slug, error: entry.error });
      if (!entry.inspected) inspectionPendingProjects.push({ project: slug, reason: 'not_yet_inspected' });
    }
    return { ownedProjects, skippedProjects, remoteStatusByProject, inspectionErrors, inspectionPendingProjects };
  };
  return { inspectProjects, invalidate(projectRoot) { const target = projectRootKey(projectRoot); for (const entry of entries.values()) if (entry.projectRoot === target) { entry.version += 1; entry.refreshedAt = 0; queueRefresh(entry); } }, waitForIdle() { return isIdle() ? Promise.resolve() : new Promise(resolveIdle => idleWaiters.add(resolveIdle)); }, dispose() { entries.clear(); readyEntries.length = 0; settleIdleWaiters(); } };
}

const needsYouRemoteCache = createNeedsYouRemoteCache();
export const inspectCachedNeedsYouRemoteStatus = (...args) => needsYouRemoteCache.inspectProjects(...args);
export const invalidateNeedsYouRemoteInspection = projectRoot => needsYouRemoteCache.invalidate(projectRoot);
