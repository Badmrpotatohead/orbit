// ── Request pipeline middleware (Phase 1b modular split) ───────────────────
// Extracted from src/server.js — see context/server-split-phase1-plan.md §7.
//
// Mounts the full app.use(...) chain onto a passed Express app instance:
//   1. Browser Origin/Host policy (also mounted before routes by createApp)
//   2. JSON body parsing (50 MB limit)
//   3. General request logger (errors only, redacts ?token=)
//   4. Defense-in-depth X-Orbit-Tunneled header strip (CRIT-002 backstop)
//   5. Multi-token auth (or legacy single-token fallback)
//   6. Global scope enforcement (readonly, project-scoped tokens)
//
// Also returns `requireLocalhostOrSivantsJwt`, which guards `/api/debug/oauth-test`.
// Co-located here because it depends on `resolveSivantsJwt` and matches the
// "auth pipeline" theme; its only call site stays in server.js.
//
// What this file does NOT extract (deliberately):
//   • The earliest MCP v2 trace middleware (before token auth; stays in server.js).
//   • requireDevToolsMode (still co-located with DevTools routes — Phase 2/3).
//   • runOauthDebugTest + the `/api/debug/oauth-test` route handler (route
//     handlers are out of scope; only the middleware extracts).
//
// Factory invocation requirements:
//   • Must be called inside createApp(config) AFTER createAuthMiddleware so
//     the destructured `isLocalhost` is in scope to pass in.
//   • Must be called BEFORE any route handler that uses requireLocalhostOrSivantsJwt
//     (the destructured const must exist when the `app.METHOD(...)` line runs).

import express from 'express';
import { isMobileAccountProtocolPath } from '../mobile-account-access.js';
import { log } from '../logger.js';
import { isSocketLoopback } from '../utils/network.js';
import { validateHashedToken } from '../auth-token-store.js';
import { parseOrbitCookieToken } from '../utils/orbit-cookie-token.js';
import { isWslNodeMode } from '../runtime-mode.js';
import { mountPluginWebhookIngress } from '../plugins/plugin-webhooks.js';
import { mountBrowserRequestPolicy } from './browser-request-policy.js';

export function createRequestPipeline({
  app,
  config,
  loadConfig,
  saveConfig,
  isLocalhost,
  resolveSivantsJwt,
}) {
  const trustedDesktopLoopback = req => isLocalhost(req) && !isWslNodeMode();

  // ── Public paths (no auth required) ──
  const _publicExact = ['/', '/health', '/deploy/health', '/api/auth/validate-token', '/manifest.json', '/sw.js', '/version', '/share-target/save', '/dashboard.css', '/dashboard.generated.css', '/glossary.css', '/favicon.ico'];
  const _publicPrefix = ['/icons/', '/vendor/', '/mobile', '/modules/'];
  function _hasRouteOwnedAuth(p) {
    return p.startsWith('/api/builds/') || isMobileAccountProtocolPath(p);
  }
  function _isPublicPath(p) {
    // The whole diary surface is "public" at the token-gate layer only so its own
    // cookie/share-session middleware (_requireDiaryReadAccess) can decide access.
    // Every diary route still enforces auth (full login) or a valid share session;
    // the sole no-auth route is /diary/s/:tokenId, which validates its own token.
    if (/^\/projects\/[^/]+\/(?:diary(?:\/.*)?|diary-files\/.*)$/.test(p)) return true;
    if (_publicExact.includes(p) || _publicPrefix.some(pp => p.startsWith(pp))) return true;
    if (p.startsWith('/mcp')) {
      // Desktop retains its existing local Individual-MCP behavior. A WSL
      // node is network reachable, so only MCP v2 may bypass this outer gate;
      // mcpV2Auth performs the route-owned authentication there.
      return !isWslNodeMode() || p === '/mcp-v2' || p.startsWith('/mcp-v2/');
    }
    if (p.startsWith('/deploy/health/')) {
      const segments = p.split('/').filter(Boolean);
      return segments.length === 3;
    }
    return false;
  }

  // Route-owned auth paths are not public. They skip only this outer gate and
  // its scope pass so their route middleware can make one authoritative auth
  // decision after reloading current config.
  const _skipsOuterAuth = p => _isPublicPath(p) || _hasRouteOwnedAuth(p);

  // ── Multi-token auth state ──
  // lastUsedAt debounce: track last update per token id (max once per minute)
  const _lastUsedDebounce = new Map();

  async function validateIncomingToken(tokenStr, { recordUsage = true, req = null, configSnapshot = null } = {}) {
    if (typeof tokenStr === 'string' && tokenStr.startsWith('mob_') && app.locals.mobileAccountAccess) {
      return app.locals.mobileAccountAccess.validate(tokenStr, req);
    }
    const authConfig = configSnapshot && typeof configSnapshot === 'object' ? configSnapshot : config;
    const tokens = authConfig.tokens || [];

    // No token list configured means only genuine localhost is intentionally open.
    if (tokens.length === 0) {
      if (authConfig.token) {
        if (!tokenStr) return { ok: false, reason: 'missing', message: 'Token is required' };
        return { ok: false, reason: 'invalid', message: 'Invalid token' };
      }
      if (req && !isLocalhost(req)) {
        log('MCP endpoint has no tokens configured; remote request denied');
        return { ok: false, reason: 'missing', message: 'Token is required' };
      }
      return { ok: true, entry: null, mode: 'open' };
    }

    const result = await validateHashedToken(authConfig, tokenStr);
    if (!result.ok) return result;
    const { entry, prefix } = result;

    if (recordUsage) {
      // Update lastUsedAt (debounced, max once per minute)
      const now = Date.now();
      const lastUpdate = _lastUsedDebounce.get(entry.id) || 0;
      if (now - lastUpdate > 60_000) {
        _lastUsedDebounce.set(entry.id, now);
        entry.lastUsedAt = new Date().toISOString();
        // Persist to disk async (non-blocking)
        try {
          const diskConfig = loadConfig();
          const diskEntry = (diskConfig.tokens || []).find(t => t.id === entry.id);
          if (diskEntry) {
            diskEntry.lastUsedAt = entry.lastUsedAt;
            saveConfig(diskConfig);
          }
        } catch { /* non-fatal */ }
      }
    }

    return { ok: true, entry, prefix };
  }

  mountBrowserRequestPolicy({ app, config, loadConfig });

  // ── JSON body parsing ──
  // Signed provider callbacks own their authentication and must see original bytes.
  // Unknown routes/handlers fail closed; ordinary plugin controls still use token auth.
  mountPluginWebhookIngress(app);
  // 50 MB limit to accommodate base64-encoded image data in chat messages
  app.use(express.json({ limit: '50mb' }));

  // ── General request logging (all non-MCP routes, redact tokens) ──
  app.use((req, res, next) => {
    if (req.path.startsWith('/mcp')) return next();
    const start = Date.now();
    res.on('finish', () => {
      // Suppress all successful responses (2xx/3xx) — only log errors and explicit calls
      if (res.statusCode < 400) return;
      // Redact ?token= from logged paths
      let logPath = req.originalUrl || req.path;
      logPath = logPath.replace(/([?&])token=[^&]*/g, '$1token=[REDACTED]');
      log(`${req.method} ${logPath} → ${res.statusCode} (${Date.now() - start}ms)`);
    });
    next();
  });

  // ── Defense-in-depth: strip spoofed X-Orbit-Tunneled from non-loopback ──
  // The header is only legitimate when added by our own relay-client (which
  // hits 127.0.0.1 from the same Node process). Sprint 1.2 (CRIT-002) keeps
  // the bind on 127.0.0.1, so non-loopback requests should never reach
  // here, but if that bind is ever expanded, this strip becomes the primary
  // defense against an attacker spoofing the header from the LAN.
  app.use((req, _res, next) => {
    if (!req.headers || req.headers['x-orbit-tunneled'] === undefined) return next();
    if (!isSocketLoopback(req)) {
      delete req.headers['x-orbit-tunneled'];
    }
    next();
  });

  // ── Multi-token auth middleware ──
  if (config.tokens && config.tokens.length > 0) {
    app.use(async (req, res, next) => {
      if (_skipsOuterAuth(req.path) || trustedDesktopLoopback(req)) return next();

      // Extract token from Authorization header, ?token= query param (SSE), or
      // the SameSite=Strict dashboard session cookie.
      let incomingToken = null;
      const auth = req.headers.authorization;
      if (auth && auth.startsWith('Bearer ')) {
        incomingToken = auth.slice(7);
      } else if (req.query.token) {
        incomingToken = req.query.token;
      } else {
        incomingToken = parseOrbitCookieToken(req);
      }

      if (!incomingToken) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const result = await validateIncomingToken(incomingToken, { req });
      if (!result.ok) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      // Attach token info to request for scope checking
      req.tokenEntry = result.entry;

      next();
    });
  } else if (config.token) {
    app.use((req, res, next) => {
      if (_skipsOuterAuth(req.path) || trustedDesktopLoopback(req)) return next();
      return res.status(401).json({ error: 'Unauthorized' });
    });
  } else {
    app.use((req, res, next) => {
      if (_skipsOuterAuth(req.path) || trustedDesktopLoopback(req)) return next();
      log('MCP endpoint has no tokens configured; remote request denied');
      return res.status(401).json({ error: 'Unauthorized' });
    });
  }

  // ── Global scope enforcement (applied to all routes) ──
  app.use((req, res, next) => {
    if (_skipsOuterAuth(req.path)) return next();
    const entry = req.tokenEntry;
    if (!entry) return next(); // no multi-token auth active (legacy or no auth)
    const scope = entry.scope || 'full';

    // readonly: block all non-GET requests (except webhooks)
    if (scope === 'readonly' && req.method !== 'GET' && !req.path.startsWith('/webhooks')) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    // project-scoped: extract project slug from URL and restrict
    if (scope.startsWith('project:')) {
      const allowedSlug = scope.split(':')[1];
      // Extract slug from common URL patterns
      const slugFromUrl = req.params.project || req.params.slug;
      if (slugFromUrl && slugFromUrl !== allowedSlug) {
        return res.status(403).json({ error: 'Unauthorized' });
      }
      // For /status, /queue, /context, etc. that use :project param
      // The param isn't available here (before route match), so we check the URL path
      const pathParts = req.path.split('/').filter(Boolean);
      // Routes like /status/:project, /queue/:project, /context/:project, /agent/logs/:slug etc.
      const projectRoutes = ['status', 'queue', 'context', 'prompt', 'completions', 'handoff', 'servers', 'worktrees', 'set', 'files', 'stage'];
      if (pathParts.length >= 2 && projectRoutes.includes(pathParts[0])) {
        const urlSlug = decodeURIComponent(pathParts[1]);
        if (urlSlug !== allowedSlug) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
      }
      // Dashboard/project APIs: /api/projects/:slug/...
      if (pathParts[0] === 'api' && pathParts[1] === 'projects' && pathParts.length >= 3) {
        const urlSlug = decodeURIComponent(pathParts[2]);
        if (urlSlug !== allowedSlug) {
          return res.status(403).json({ error: 'Unauthorized' });
        }
      }
      // Agent routes: /agent/logs/:slug, /agent/sessions/:slug, /agent/config/:project
      if (pathParts[0] === 'agent' && pathParts.length >= 3) {
        const agentProjectRoutes = ['logs', 'sessions', 'config'];
        if (agentProjectRoutes.includes(pathParts[1])) {
          const urlSlug = decodeURIComponent(pathParts[2]);
          if (urlSlug !== allowedSlug) {
            return res.status(403).json({ error: 'Unauthorized' });
          }
        }
      }
    }

    next();
  });

  // ── Localhost OR valid Sivants JWT ──
  // Used to gate `/api/debug/oauth-test` so the OAuth debug surface is
  // reachable from a tunnel only when the configured JWT is presented.
  function requireLocalhostOrSivantsJwt(req, res, next) {
    if (req.headers?.['x-orbit-tunneled'] === '1') {
      return res.status(403).json({ error: 'LOCALHOST_ONLY' });
    }
    if (isLocalhost(req)) return next();
    const configuredJwt = resolveSivantsJwt();
    const auth = req.headers.authorization || '';
    const incomingJwt = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (configuredJwt && incomingJwt && incomingJwt === configuredJwt) {
      req.sivantsJwt = { token: incomingJwt };
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized' });
  }

  return { requireLocalhostOrSivantsJwt, validateIncomingToken };
}
