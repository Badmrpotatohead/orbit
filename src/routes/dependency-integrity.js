import {
  getCanonicalDependencyIntegrityStatus,
  resetCanonicalDependencyIntegrityMonitor,
} from '../canonical-dependency-integrity.js';
import { existsSync } from 'node:fs';
import {
  buildCanonicalCheckoutHealth,
  buildCanonicalCheckoutHealthAggregate,
} from '../canonical-checkout-health.js';
import { resolveGitIndexLockPath } from '../git-index-lock-health.js';
import { runGitTaskInWorker } from '../git-executor.js';

function dirtyPathsFromPorcelain(value) {
  const dirtyPaths = [];
  const trackedDirtyPaths = [];
  const untrackedPaths = [];
  const fields = String(value || '').split('\0');
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field || field.length < 4) continue;
    const xy = field.slice(0, 2);
    const path = field.slice(3).replace(/\\/g, '/');
    dirtyPaths.push(path);
    if (xy === '??') untrackedPaths.push(path); else trackedDirtyPaths.push(path);
    if (xy[0] === 'R' || xy[0] === 'C') index += 1;
  }
  return { dirtyPaths, trackedDirtyPaths, untrackedPaths };
}

export function mountCanonicalDependencyIntegrityRoutes({
  app,
  requireLocalhost,
  getProjects,
  resetMonitor = resetCanonicalDependencyIntegrityMonitor,
  getDependencyStatus = getCanonicalDependencyIntegrityStatus,
  getUnpushedRows = () => [],
  getDriftIncidents = () => [],
  runGit = null,
  inspectIndexLock = (projectRoot, lockPath) => runGitTaskInWorker(
    projectRoot,
    'inspect-git-index-lock',
    { lockPath },
    { label: 'checkout-health:inspect-index-lock', timeout: 15_000 },
  ),
} = {}) {
  if (!app || typeof app.post !== 'function') throw new Error('app is required');
  if (typeof requireLocalhost !== 'function') throw new Error('requireLocalhost is required');
  if (typeof getProjects !== 'function') throw new Error('getProjects is required');

  app.get?.('/api/projects/checkout-health', requireLocalhost, (_req, res) => {
    res.set?.('Cache-Control', 'no-store');
    return res.json(buildCanonicalCheckoutHealthAggregate({
      projects: getProjects(),
      incidents: getDriftIncidents(),
    }));
  });

  app.get?.('/api/projects/:slug/checkout-health', requireLocalhost, async (req, res) => {
    const slug = String(req.params?.slug || '').trim();
    const project = getProjects()?.[slug];
    if (!project?.path) {
      return res.status(404).json({ error: `Project '${slug}' not found.` });
    }
    if (typeof runGit !== 'function') {
      return res.status(503).json({ error: 'checkout_health_unavailable' });
    }
    try {
      const canonicalBranch = String(
        project?.gitPublish?.branch
        || project?.canonicalBranch
        || project?.canonical_branch
        || project?.defaultBranch
        || project?.default_branch
        || 'master',
      ).replace(/^refs\/heads\//, '');
      const remote = String(project?.gitPublish?.remote || 'origin').trim() || 'origin';
      const [branchResult, countsResult, statusResult, lockPathResult] = await Promise.all([
        runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], project.path, { timeoutMs: 5_000 }),
        runGit(['rev-list', '--left-right', '--count', `${canonicalBranch}...${remote}/${canonicalBranch}`], project.path, { timeoutMs: 5_000 }),
        runGit(['status', '--porcelain=v1', '-z', '--ignore-submodules=all'], project.path, { timeoutMs: 10_000 }),
        runGit(['rev-parse', '--git-path', 'index.lock'], project.path, { timeoutMs: 5_000 }),
      ]);
      const actualBranch = branchResult?.code === 0
        ? String(branchResult.stdout || '').trim()
        : 'detached HEAD';
      const [aheadCount = 0, behindCount = 0] = countsResult?.code === 0
        ? String(countsResult.stdout || '').trim().split(/\s+/).map(value => Number.parseInt(value, 10) || 0)
        : [0, 0];
      const dirt = statusResult?.code === 0 ? dirtyPathsFromPorcelain(statusResult.stdout) : {};
      const lockPath = lockPathResult?.code === 0 ? resolveGitIndexLockPath(project.path, lockPathResult.stdout) : null;
      const indexLock = lockPath && existsSync(lockPath) ? await inspectIndexLock(project.path, lockPath) : null;
      res.set?.('Cache-Control', 'no-store');
      return res.json(buildCanonicalCheckoutHealth({
        slug,
        projectRoot: project.path,
        canonicalBranch,
        actualBranch,
        aheadCount,
        behindCount,
        ...dirt,
        indexLock,
        unpushedRows: getUnpushedRows(slug),
        dependencyStatus: getDependencyStatus(project.path),
      }));
    } catch (error) {
      return res.status(503).json({
        error: 'checkout_health_failed',
        message: String(error?.message || error),
      });
    }
  });

  app.post('/api/projects/:slug/dependency-canary/reset', requireLocalhost, (req, res) => {
    const slug = String(req.params?.slug || '').trim();
    const project = getProjects()?.[slug];
    if (!project?.path) {
      return res.status(404).json({ error: `Project '${slug}' not found.` });
    }

    try {
      const result = resetMonitor({ projectRoot: project.path });
      return res.status(result.rearmed ? 200 : 409).json({
        ok: result.rearmed === true,
        project: slug,
        ...result,
      });
    } catch (error) {
      return res.status(500).json({
        error: 'dependency_canary_reset_failed',
        message: String(error?.message || error),
      });
    }
  });
}
