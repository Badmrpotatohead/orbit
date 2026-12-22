import express from 'express';

import {
  getLatestConvergenceResult,
  listPendingHumanMergeAlerts,
  startSweepConvergence,
} from '../sweep-convergence.js';

function _projectFromBody(body = {}) {
  return typeof body.project === 'string' && body.project.trim() ? body.project.trim() : null;
}

function _targetFromValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function mountSweepConvergenceRoutes({
  app,
  requireLocalhost,
  config,
  broadcastDeployEvent,
  start = startSweepConvergence,
  getResult = getLatestConvergenceResult,
  getAlerts = listPendingHumanMergeAlerts,
} = {}) {
  if (!app) throw new Error('mountSweepConvergenceRoutes: app is required');
  const guard = typeof requireLocalhost === 'function' ? requireLocalhost : (_req, _res, next) => next();

  app.post('/api/sweep-convergence/run', guard, express.json(), (req, res) => {
    const project = _projectFromBody(req.body);
    const target = _targetFromValue(req.body?.target);
    if (!project) return res.status(400).json({ ok: false, error: 'project is required' });
    if (!config?.projects?.[project]) return res.status(404).json({ ok: false, error: `Project '${project}' not found.` });

    const flowId = `sweep-convergence:${project}:${target || 'default'}:${Date.now()}`;
    setImmediate(async () => {
      try {
        await start({ projectSlug: project, targetSlug: target, broadcastDeployEvent });
      } catch {
        // startSweepConvergence maps operational errors into persisted gate state.
      }
    });
    return res.status(202).json({ ok: true, flowId, project, target });
  });

  app.get('/api/sweep-convergence/result', guard, (req, res) => {
    const project = _targetFromValue(req.query.project);
    const target = _targetFromValue(req.query.target);
    if (!project) return res.status(400).json({ ok: false, error: 'project query parameter is required' });
    if (!target) return res.status(400).json({ ok: false, error: 'target query parameter is required' });
    if (!config?.projects?.[project]) return res.status(404).json({ ok: false, error: `Project '${project}' not found.` });
    const result = getResult(project, target);
    if (!result) return res.status(404).json({ ok: false, error: 'No convergence result found.' });
    return res.json({ ok: true, result });
  });

  app.get('/api/sweep-convergence/alerts', guard, (_req, res) => {
    return res.json({ ok: true, alerts: getAlerts() });
  });
}
