// A thin proxy that serves the ON-DISK dashboard in front of a running Orbit.
//
// WHY IT EXISTS. Orbit caches `dashboard.html` at startup, so a renderer proof aimed
// straight at the running server tests the page as it was when Orbit launched — which
// is not the page you just changed. Restarting Orbit is not an option either: an agent
// session may not restart it (CLAUDE.md, ORBIT PROCESS SAFETY).
//
// So `/` is answered from disk, and so are the page's OWN stylesheet and modules —
// `dashboard.css` and `modules/*.js` — because Orbit serves those from the canonical
// checkout, not from this worktree. Until #7052 they were forwarded upstream, which
// meant a renderer proof silently measured yesterday's CSS against today's markup and
// reported widths that had nothing to do with the change under test. Everything else
// (the APIs, the vendored scripts) still goes upstream: a proof that mocked those
// would be proving its own mocks.
//
// WebSockets are NOT proxied. Every proof that uses this swaps `window.WebSocket` for
// one it can drive, which is the point: the frames under test are pushed deliberately.

import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const SRC_ROOT = join(repoRoot, 'src');

function servableLocalAsset(requestPath) {
  const clean = String(requestPath).split('?')[0].split('#')[0].replace(/^\/+/, '');
  if (!clean || clean.includes('..')) return null;
  if (!/\.(css|js)$/.test(clean)) return null;
  const resolved = join(SRC_ROOT, clean);
  if (!resolved.startsWith(SRC_ROOT)) return null;
  try {
    if (!existsSync(resolved) || !statSync(resolved).isFile()) return null;
  } catch { return null; }
  return resolved;
}

export function startFreshDashboardProxy({ upstream = 'http://127.0.0.1:4853' } = {}) {
  const target = new URL(upstream);
  const server = http.createServer((req, res) => {
    const path = req.url || '/';
    if (path === '/' || path.startsWith('/#')) {
      let html;
      try {
        html = readFileSync(join(repoRoot, 'src', 'dashboard.html'), 'utf8');
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(String(error?.message || error));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    // The page's own CSS and modules, from THIS tree. Bounded to `src/`, to files that
    // exist, and to the two extensions the page actually loads.
    const fromDisk = servableLocalAsset(path);
    if (fromDisk) {
      res.writeHead(200, {
        'Content-Type': fromDisk.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(readFileSync(fromDisk, 'utf8'));
      return;
    }
    const proxied = http.request({
      hostname: target.hostname,
      port: target.port,
      path,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    proxied.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('upstream unavailable');
    });
    req.pipe(proxied);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}
