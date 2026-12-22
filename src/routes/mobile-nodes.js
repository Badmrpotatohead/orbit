import { loadConfig } from '../config.js';
import { createMobileAccountAccess } from '../mobile-account-access.js';
import { createMobileAgentSessionAuth } from '../middleware/mobile-agent-session-auth.js';
import { readMobileNodes } from '../mobile-node-list.js';

export function mountMobileNodeRoutes(app, { requireAuth, readState, readApiKey,
  readTokens = () => loadConfig().tokens || [], fetchImpl = fetch, now = Date.now }) {
  const account = createMobileAccountAccess({ readState, readApiKey, readTokens, fetchImpl, now });
  app.locals.mobileAccountAccess = account;
  const requireMobileToken = createMobileAgentSessionAuth({
    validateIncomingToken: (...args) => app._validateIncomingToken(...args),
  });
  function handle(action) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try { res.json(await action(req.body || {}, req, res)); }
      catch (err) { res.status(err.status || 503).json({ error: err.status ? err.message : 'Machine access unavailable.' }); }
    };
  }
  app.post('/api/mobile/account/version', handle(account.version));
  app.post('/api/mobile/account/switch', requireMobileToken, handle(account.switchMachine));
  app.post('/api/mobile/account/consume', handle(account.consume));
  app.post('/api/mobile/account/check', handle(account.check));
  app.post('/api/mobile/account/redeem', handle(account.redeem));
  app.get('/api/mobile/nodes', requireAuth, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await readMobileNodes(readState(), { apiKey: readApiKey(), fetchImpl }));
    } catch {
      res.status(503).json({ error: 'Machine list unavailable. Try again.' });
    }
  });
}
