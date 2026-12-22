import { withPrimaryBusyResponse } from './prompt-number-busy.js';
/** Uses the same live authority path as queue admission; never allocates locally. */
export function registerPromptNumberReservationRoute(app, { authorize, json, reserve, projectExists }) {
  app.post('/api/projects/:project/prompt-number/reserve', authorize, json, async (req, res) => {
    const project = String(req.params.project || '').trim().toLowerCase();
    if (!projectExists(project)) return res.status(404).json({ error: 'Project not found.' });
    const requestKey = typeof req.body?.requestKey === 'string' ? req.body.requestKey.trim() : '';
    if (!requestKey) {
      return res.status(400).json({ error: 'A stable requestKey is required.' });
    }
    try {
      const assignment = await withPrimaryBusyResponse(() => reserve(project, { requestKey }));
      return res.json({ assignment });
    } catch (error) {
      return res.status(503).json({ code: error.code || 'assignment_issue_failed', error: error.message });
    }
  });
}
