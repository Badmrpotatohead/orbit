import { parseOrbitCookieToken } from '../utils/orbit-cookie-token.js';

export function createMobileAgentSessionAuth({ validateIncomingToken }) {
  if (typeof validateIncomingToken !== 'function') {
    throw new Error('createMobileAgentSessionAuth requires validateIncomingToken');
  }

  return async function requireMobileToken(req, res, next) {
    const auth = String(req.headers?.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const incomingToken = bearer || req.query?.token || parseOrbitCookieToken(req);
    if (!incomingToken) return res.status(401).json({ error: 'Mobile token is required.' });
    const result = await validateIncomingToken(incomingToken, { req });
    if (!result.ok || result.entry?.label !== 'Mobile' || (result.entry?.scope || 'full') !== 'full') {
      return res.status(401).json({ error: 'Invalid mobile token.' });
    }
    req.tokenEntry = result.entry;
    return next();
  };
}
