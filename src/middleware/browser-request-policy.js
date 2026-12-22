// Browser authority is separate from socket/token authentication. A browser on
// the same machine has a loopback socket even when a foreign page initiated it.
import { isSocketLoopback, isLocalhost } from '../utils/network.js';
import { readMcpSchemaVersion } from '../mcp-schema.js';

const mountedApps = new WeakSet();
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseAuthority(value) {
  if (typeof value !== 'string' || !/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[0-9]+)?$/i.test(value)) return null;
  try {
    const url = new URL(`http://${value}`);
    return { host: url.host, hostname: url.hostname };
  } catch { return null; }
}

function parseOrigin(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin === value ? url : null;
  } catch { return null; }
}

function configuredBrowserAccess(config) {
  // Mobile uses window.location.origin and is deployed under /mobile on this
  // node's tunnel. Trust only this node's configured origins, never *.sivants.com.
  const tunnelOrigins = new Set();
  for (const value of [config?.tunnel?.url, config?.publicUrl,
    config?.tunnel?.subdomain ? `https://${config.tunnel.subdomain}.orbit.sivants.com` : null]) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) tunnelOrigins.add(url.origin);
    } catch { /* Invalid configuration must not widen browser access. */ }
  }
  const origins = new Set(tunnelOrigins);
  // Explicit opt-in for an independently hosted browser caller. This does not
  // make its host a valid server Host or exempt it from existing route auth.
  for (const value of Array.isArray(config?.browserAccess?.allowedOrigins) ? config.browserAccess.allowedOrigins : []) {
    if (parseOrigin(value)) origins.add(value);
  }
  return { origins, tunnelHosts: new Set([...tunnelOrigins].map(value => new URL(value).host)) };
}

export function checkBrowserRequest(req, { config, loadConfig } = {}) {
  const deniedHost = { ok: false, status: 403, error: 'Unapproved request host.', code: 'HOST_NOT_ALLOWED' };
  const deniedOrigin = { ok: false, status: 403, error: 'Unapproved browser origin.', code: 'ORIGIN_NOT_ALLOWED' };
  const authority = parseAuthority(req.headers.host);
  if (!authority) return deniedHost;
  const localHost = loopbackHosts.has(authority.hostname);
  const hasOrigin = req.headers.origin !== undefined;
  const origin = hasOrigin ? parseOrigin(req.headers.origin) : null;
  const protocol = req.socket?.encrypted ? 'https:' : 'http:';
  const sameOrigin = origin && localHost && origin.origin === `${protocol}//${authority.host}`;
  if (hasOrigin && !origin) return deniedOrigin;
  // Local CLI and same-origin renderer traffic needs no config read/clone.
  // Cross-origin and public-Host traffic must use current tunnel settings.
  if (!localHost || (origin && !sameOrigin)) {
    let currentConfig;
    try { currentConfig = loadConfig ? loadConfig() : config; }
    catch { return { ok: false, status: 503, error: 'Browser access configuration unavailable.' }; }
    const { origins, tunnelHosts } = configuredBrowserAccess(currentConfig);
    if (!localHost && !tunnelHosts.has(authority.host)) return deniedHost;
    if (origin && !sameOrigin && !origins.has(origin.origin)) return deniedOrigin;
  }
  // HTTP upgrades skip the Express pipeline. Preserve remote classification
  // for both the relay and hosted proxies before the socket handler runs.
  if (req.headers.upgrade?.toLowerCase() === 'websocket' && isSocketLoopback(req) && !isLocalhost(req)) {
    req.headers['x-orbit-tunneled'] = '1';
  }
  return { ok: true, origin: origin?.origin || null, sameOrigin: Boolean(sameOrigin) };
}

export function mountBrowserRequestPolicy({ app, config, loadConfig }) {
  // createApp mounts this before any route; createRequestPipeline also calls it
  // for standalone consumers. Mount once, so OPTIONS has one authority.
  if (mountedApps.has(app)) return;
  mountedApps.add(app);
  const { schemaVersion } = readMcpSchemaVersion();
  app.use((req, res, next) => {
    res.vary('Origin');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    const decision = checkBrowserRequest(req, { config, loadConfig });
    if (!decision.ok) return res.status(decision.status).json({ error: decision.error, ...(decision.code ? { code: decision.code } : {}) });
    const { origin, sameOrigin } = decision;
    if (origin && !sameOrigin) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id, X-MCP-Schema-Version, X-Orbit-Board-Acceptance');
      res.set('Access-Control-Expose-Headers', 'X-MCP-Schema-Version');
    }
    if (req.path === '/mcp-v2' || req.path.startsWith('/mcp-v2/')) {
      res.set('X-MCP-Schema-Version', String(schemaVersion));
      res.vary('X-MCP-Schema-Version');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}
