// routes/guide-reference.js (#4694) — serves the parsed v4 registry for the
// in-app Guide → Reference browser. The parse is cached in guide-reference.js
// (keyed by file mtime); this route is a thin, safe wrapper.
import { getReferenceRegistry } from '../guide-reference.js';
import { log } from '../logger.js';

export function mountGuideReferenceRoutes({ app }) {
  app.get('/api/guide/reference', async (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const data = await getReferenceRegistry({ refresh });
      res.json(data);
    } catch (err) {
      log(`[guide-reference] parse failed: ${err.message}`);
      res.status(500).json({ error: 'reference_parse_failed', message: err.message });
    }
  });
}
