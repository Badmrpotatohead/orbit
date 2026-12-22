// Serves the real Vercel API handlers (api/*.js) over local HTTP, routed with
// the same rewrite table as vercel.json, so tests call the API exactly the way
// the app does.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function compileRewrites(root) {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  return (config.rewrites || [])
    .filter(rule => rule.destination.startsWith('/api/') && !rule.has && !rule.missing)
    .map(({ source, destination }) => {
      const names = [];
      const parts = source.split(/(:\w+\*?|\(\.\*\))/g);
      const pattern = parts.map((part, i) => {
        if (i % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        names.push(part.startsWith(':') ? part.slice(1).replace(/\*$/, '') : null);
        return part.endsWith('*') || part === '(.*)' ? '(.*)' : '([^/]+)';
      }).join('');
      return { re: new RegExp('^' + pattern + '$'), names, destination };
    });
}

function resolveHandlerFile(root, pathname, rewrites, query) {
  let target = pathname;
  for (const { re, names, destination } of rewrites) {
    const match = pathname.match(re);
    if (!match) continue;
    const result = destination.replace(/:(\w+)\*?|\$(\d+)/g, (_, name, index) =>
      (index || names.includes(name)) ? (match[index || names.indexOf(name) + 1] ?? '') : '');
    const url = new URL(result, 'http://127.0.0.1');
    Object.assign(query, Object.fromEntries(url.searchParams));
    target = url.pathname;
    break;
  }
  if (!target.startsWith('/api/') || target.includes('..') || target.includes('\\')) return null;
  const rel = target.replace(/^\/api\//, '').split('/')[0];
  const file = path.join(root, 'api', rel + '.js');
  if (fs.existsSync(file)) return file;
  const nested = path.join(root, 'api', target.replace(/^\/api\//, '') + '.js');
  return fs.existsSync(nested) ? nested : null;
}

export async function startApiServer({ root = process.cwd() } = {}) {
  const rewrites = compileRewrites(root);
  const errors = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://127.0.0.1');
      const type = req.headers['content-type'] || '';
      if (type.includes('application/json')) {
        try { req.body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { req.body = raw.toString('utf8'); }
      } else {
        req.body = raw.length ? raw.toString('utf8') : undefined;
      }
      req.rawBody = raw;
      req.query = Object.fromEntries(u.searchParams.entries());
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = (data) => {
        if (!res.headersSent) res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(data));
        return res;
      };
      res.send = (data) => { res.end(typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)); return res; };
      res.redirect = (a, b) => { const [code, loc] = typeof a === 'number' ? [a, b] : [302, a]; res.writeHead(code, { Location: loc }); res.end(); return res; };
      const file = resolveHandlerFile(root, u.pathname, rewrites, req.query);
      if (!file) { res.status(404).json({ error: 'e2e api server: no handler for ' + u.pathname }); return; }
      try {
        const mod = await import(pathToFileURL(file).href);
        await mod.default(req, res);
      } catch (err) {
        errors.push({ path: u.pathname, message: err && err.message });
        if (!res.headersSent) res.status(500).json({ error: 'handler threw: ' + err.message });
        else res.end();
      }
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    errors,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}
