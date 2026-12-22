// #8588 — the "Help improve Orbit: share anonymous tool usage" setting.
// Local only. The setup panel and Settings read and change the choice here;
// the sender itself is src/agent-scorecard/usage-sender.js.

export function mountUsageSharingRoutes({ app, requireLocalhost, sender, log = () => {} }) {
  if (typeof requireLocalhost !== 'function') throw new Error('Usage sharing routes require the localhost guard.');
  if (!sender) throw new Error('Usage sharing routes require the sender.');

  app.get('/api/usage-sharing', requireLocalhost, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ...sender.getStatus() });
  });

  app.post('/api/usage-sharing/prompt', requireLocalhost, (_req, res) => {
    res.json({ show: sender.claimSetupPrompt() });
  });

  app.post('/api/usage-sharing', requireLocalhost, (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'enabled must be true or false.' });
    }
    try {
      res.json({ ok: true, ...sender.setEnabled(req.body.enabled) });
    } catch (error) {
      log(`[usage-sharing] setting change failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The setting could not be saved.' });
    }
  });

  // Surfaces that run in the dashboard report shown / followed / dismissed here.
  app.post('/api/usage-sharing/surface-event', requireLocalhost, (req, res) => {
    const queued = sender.recordSurfaceEvent(req.body?.surface, req.body?.action);
    res.json({ ok: true, queued });
  });
}
