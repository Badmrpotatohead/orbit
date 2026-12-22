// ── Auth middleware (Phase 1 modular split) ──────────────────────────────
// Extracted from src/server.js — see context/server-split-phase1-plan.md.
//
// Factory pattern: returns isLocalhost, getLocalNodeName, requireLocalhost,
// requireLocalhostStrict, requireLocalhostOrToken, plus the per-app
// _sandboxSessions403Cache Map.
// The factory closes over the per-app config so multiple createApp(config)
// instances can coexist (the existing createApp pattern presumes per-instance
// state).
//
// What stays in server.js (deliberately out of Phase 1 scope):
//   • The app.use(...) chain — CORS, JSON body parser, request logger, the
//     defense-in-depth X-Orbit-Tunneled header strip, multi-token auth,
//     legacy single-token fallback, and global scope enforcement. Those use
//     the `isLocalhost` returned from this factory, so the factory must be
//     wired in BEFORE those middlewares are installed on the app.
//   • requireLocalhostOrSivantsJwt — lives near the OAuth routes and depends
//     on resolveSivantsJwt / loadCachedOauthSecretOnce. Defer to Phase 1b.
//   • requireDevToolsMode — five-liner sitting next to the DevTools routes.
//     Co-extract with that route group in Phase 2/3.

import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { isLocalhost } from '../utils/network.js';
import { isWslNodeMode } from '../runtime-mode.js';

const CLI_TOKEN_ALLOWED_ROUTES = [
  { method: 'GET', path: /^\/queue\/all\/?$/ },
  { method: 'GET', path: /^\/queue\/[^/]+\/?$/ },
  { method: 'POST', path: /^\/prompt\/[^/]+\/?$/ },
  { method: 'POST', path: /^\/queue\/[^/]+\/[^/]+\/approve\/?$/ },
  { method: 'GET', path: /^\/status\/?$/ },
  { method: 'GET', path: /^\/status\/[^/]+\/?$/ },
  { method: 'GET', path: /^\/completions\/[^/]+\/?$/ },
  { method: 'GET', path: /^\/timeline\/summary\/?$/ },
  { method: 'GET', path: /^\/api\/cli\/whoami\/?$/ },
  { method: 'POST', path: /^\/vault\/[^/]+\/?$/ },
];

function hashCliToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

function isCliTokenRoute(req) {
  const method = String(req.method || 'GET').toUpperCase();
  const path = String(req.path || '').split('?')[0];
  return CLI_TOKEN_ALLOWED_ROUTES.some(route => route.method === method && route.path.test(path));
}

export function createAuthMiddleware({ config, loadConfig, saveConfig, log }) {
  const _sandboxSessions403Cache = new Map();

  // ── Local node identity ──
  function getLocalNodeName() {
    return config.settings?.nodeName || hostname();
  }

  // ── Localhost-only restriction middleware ──
  function rejectNonLocalhost(req, res, next, { allowToken }) {
    const project = typeof req.query?.project === 'string' ? req.query.project : null;
    if (project) {
      const cachedUntil = _sandboxSessions403Cache.get(project) || 0;
      if (cachedUntil > Date.now()) {
        return res.status(403).json({ error: 'Unauthorized' });
      }
    }
    const trustedDesktopLoopback = isLocalhost(req) && !isWslNodeMode();
    if (trustedDesktopLoopback || (allowToken && req.tokenEntry)) return next();

    if (project) _sandboxSessions403Cache.set(project, Date.now() + 30_000);
    return res.status(403).json({ error: 'Unauthorized' });
  }

  // Localhost OR validated multi-token restriction middleware.
  // req.tokenEntry is populated by the request-pipeline multi-token auth
  // middleware, which is mounted before route handlers in createApp().
  function requireLocalhost(req, res, next) {
    return rejectNonLocalhost(req, res, next, { allowToken: true });
  }

  // Strict localhost-only restriction middleware. Use for local machine control
  // surfaces that should ignore bearer tokens.
  function requireLocalhostStrict(req, res, next) {
    return rejectNonLocalhost(req, res, next, { allowToken: false });
  }

  // ── Localhost OR valid bearer token ──
  // Allows mobile clients with a validated multi-token to access specific routes
  // that are otherwise localhost-only. req.tokenEntry is set by the upstream
  // multi-token auth middleware (still in server.js).
  function requireLocalhostOrToken(req, res, next) {
    if (isLocalhost(req) && !isWslNodeMode()) return next();
    const auth = req.headers?.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (req.tokenEntry) return next();
    if (!isCliTokenRoute(req)) {
      return res.status(403).json({ error: 'Remote token access is not allowed for this endpoint.' });
    }
    const cliHash = bearer ? hashCliToken(bearer) : null;
    const cliTokens = Array.isArray(config.cliTokens) ? config.cliTokens : [];
    const cliEntry = cliHash ? cliTokens.find(t => t && t.hash === cliHash) : null;
    if (cliEntry) {
      req.cliTokenEntry = cliEntry;
      const now = new Date().toISOString();
      cliEntry.lastUsedAt = now;
      cliEntry.lastUsedIp = req.headers?.['x-forwarded-for'] || req.ip || req.connection?.remoteAddress || null;
      try {
        const diskConfig = loadConfig?.();
        if (diskConfig) {
          const diskEntry = (diskConfig.cliTokens || []).find(t => t && t.hash === cliHash);
          if (diskEntry) {
            diskEntry.lastUsedAt = cliEntry.lastUsedAt;
            diskEntry.lastUsedIp = cliEntry.lastUsedIp;
            saveConfig?.(diskConfig);
          }
        }
      } catch (err) {
        log?.(`[cli-auth] failed to persist token usage: ${err.message}`);
      }
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized' });
  }

  return {
    isLocalhost,
    getLocalNodeName,
    requireLocalhost,
    requireLocalhostStrict,
    requireLocalhostOrToken,
    _sandboxSessions403Cache,
  };
}
