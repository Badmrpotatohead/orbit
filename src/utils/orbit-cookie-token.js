export function accountCookie(req) {
  const match = /(?:^|;\s*)__Host-orbit-account=([\w-]{43})\.([\w-]{43})(?:;|$)/.exec(req?.headers?.cookie || '');
  return match && { key: match[1], proof: match[2] };
}

/**
 * Read the dashboard authentication token from the orbit-token cookie.
 *
 * Kept in one module so dashboard route auth and API middleware apply the
 * same cookie parsing behavior.
 */
export function parseOrbitCookieToken(req) {
  // A same-origin diary frame cannot supply a bearer header on navigation.
  const path = (req.originalUrl || req.url || '').split('?')[0];
  if (req.method === 'GET' && req.headers?.['sec-fetch-site'] === 'same-origin'
      && /^\/projects\/[^/]+\/(diary|diary-files)(?:\/|$)/.test(path)) {
    const session = accountCookie(req);
    if (session) return 'mob_' + session.key;
  }
  const raw = req.headers?.cookie || '';
  const match = raw.match(/(?:^|;\s*)orbit-token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}
