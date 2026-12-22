import { resolve } from 'node:path';
import { inspectWorkingCopies, reclaimWorkingCopies } from '../working-copy-space.js';
import { configuredCanonicalBranchForProject } from '../worktree-run-isolation.js';

export function mountWorkingCopySpaceRoutes({ app, express, requireLocalhost, config, getDb,
  inspect = inspectWorkingCopies, reclaim = reclaimWorkingCopies }) {
  const options = slug => config.projects?.[slug]?.path
    ? { slug, projectRoot: resolve(config.projects[slug].path), db: getDb(),
      configuredBranch: configuredCanonicalBranchForProject(config.projects[slug]) } : null;
  app.get('/api/working-copies/:slug', requireLocalhost, async (req, res) => {
    try {
      const context = options(String(req.params.slug || ''));
      if (!context) return res.status(404).json({ error: 'Project not found.' });
      return res.json(await inspect(context));
    } catch (error) { return res.status(500).json({ error: error.message }); }
  });
  app.post('/api/working-copies/:slug/remove', requireLocalhost, express.json(), async (req, res) => {
    try {
      const context = options(String(req.params.slug || ''));
      if (!context) return res.status(404).json({ error: 'Project not found.' });
      if (req.body?.confirm !== true || !Array.isArray(req.body.paths) || !req.body.paths.length
          || req.body.paths.some(path => typeof path !== 'string' || !path.trim())) {
        return res.status(400).json({ error: 'Review and confirm the working copies to remove first.' });
      }
      return res.json(await reclaim({ ...context, paths: req.body.paths }));
    } catch (error) { return res.status(500).json({ error: error.message }); }
  });
}
