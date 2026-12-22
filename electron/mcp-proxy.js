// ============================================================
// Orbit — MCP Reverse Proxy
// ============================================================
// Runs on port 4856 in the Electron main process.
// Forwards MCP requests to the main Orbit server's recorded bound port.
//
// Purpose: survive server restarts without dropping the MCP
// connection. When the main server is down, returns a clean
// JSON-RPC error instead of ECONNREFUSED.
//
// Pure Node.js http — no Express, no heavy deps.

import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { orbitLog, ensureOrbitDirs } from '../src/paths.js';
import { canonicalLocalOrigin } from '../src/local-origin.js';
import { DEFAULT_ORBIT_PORT, resolveOrbitPort } from '../src/orbit-port.js';

const MCP_PROXY_PORT = 4856;

let _server = null;
let _mainServerPort = resolveOrbitPort();

function proxyLog(msg) {
  try {
    ensureOrbitDirs();
    appendFileSync(orbitLog, `[${new Date().toISOString()}] [mcp-proxy] ${msg}\n`);
  } catch { /* ignore */ }
}

/**
 * Forward an HTTP request to the main Orbit server.
 * Returns { status, headers, body } or throws on connection failure.
 */
async function forwardRequest(method, path, headers, body) {
  const url = `${canonicalLocalOrigin(_mainServerPort)}${path}`;
  const fetchHeaders = {};

  // Copy relevant headers
  if (headers['content-type'])     fetchHeaders['Content-Type']    = headers['content-type'];
  if (headers['mcp-session-id'])   fetchHeaders['Mcp-Session-Id']  = headers['mcp-session-id'];
  fetchHeaders['Accept'] = 'application/json, text/event-stream';

  const opts = { method, headers: fetchHeaders };
  if (body && method !== 'GET' && method !== 'HEAD') {
    opts.body = body;
  }

  const res = await fetch(url, opts);
  const resBody = await res.text();

  // Collect response headers
  const resHeaders = {};
  res.headers.forEach((value, key) => { resHeaders[key] = value; });

  return { status: res.status, headers: resHeaders, body: resBody };
}

/**
 * Handle an incoming MCP proxy request.
 */
async function handleRequest(req, res) {
  // Collect request body
  let body = '';
  for await (const chunk of req) body += chunk;

  const sessionId = req.headers['mcp-session-id'] || null;
  const method = req.method;

  // Parse JSON-RPC id for error responses
  let rpcId = null;
  let rpcMethod = '—';
  if (body) {
    try {
      const parsed = JSON.parse(body);
      rpcId = parsed.id ?? null;
      rpcMethod = parsed.method || '—';
    } catch { /* not JSON — forward anyway */ }
  }

  proxyLog(`${method} method=${rpcMethod} session=${sessionId?.slice(0, 8) || 'none'}`);

  try {
    const upstream = await forwardRequest(method, '/mcp', req.headers, body);

    // Copy upstream response to client
    // Filter out transfer-encoding to avoid chunked encoding conflicts
    const skipHeaders = new Set(['transfer-encoding', 'connection', 'keep-alive']);
    res.writeHead(upstream.status, Object.fromEntries(
      Object.entries(upstream.headers).filter(([k]) => !skipHeaders.has(k.toLowerCase()))
    ));
    res.end(upstream.body);

    proxyLog(`→ ${upstream.status} session=${sessionId?.slice(0, 8) || 'none'}`);
  } catch (err) {
    // Main server unreachable — return clean JSON-RPC error
    proxyLog(`UPSTREAM DOWN: ${err.message} (method=${rpcMethod})`);

    const errorResponse = JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code: -32603,
        message: 'Orbit server is restarting. Tools will be available again in a few seconds.',
      },
      id: rpcId,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(errorResponse);
  }
}

/**
 * Start the MCP proxy server.
 * Call once from the Electron main process.
 * @returns {import('http').Server}
 */
export function startMcpProxy(serverPort = resolveOrbitPort()) {
  _mainServerPort = Number(serverPort) || DEFAULT_ORBIT_PORT;
  if (_server) return _server;

  _server = createServer((req, res) => {
    // CORS preflight
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id, Accept');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, canonicalLocalOrigin(MCP_PROXY_PORT));

    // Health endpoint — no upstream dependency
    if (url.pathname === '/mcp-health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proxy: true, port: MCP_PROXY_PORT }));
      return;
    }

    // MCP proxy routes
    if (url.pathname === '/mcp' || url.pathname === '/mcp-v2') {
      handleRequest(req, res).catch(err => {
        proxyLog(`Unhandled error: ${err.message}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Proxy error' }, id: null }));
        }
      });
      return;
    }

    // Anything else → 404
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. MCP proxy only handles /mcp and /mcp-health.' }));
  });

  _server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      proxyLog(`Port ${MCP_PROXY_PORT} in use — MCP proxy not started`);
      console.warn(`[Orbit] MCP proxy port ${MCP_PROXY_PORT} in use — not started`);
    } else {
      proxyLog(`Server error: ${err.message}`);
      console.error(`[Orbit] MCP proxy error: ${err.message}`);
    }
  });

  _server.listen(MCP_PROXY_PORT, '127.0.0.1', () => {
    proxyLog(`Listening on 127.0.0.1:${MCP_PROXY_PORT}`);
    console.log(`[Orbit] MCP proxy on 127.0.0.1:${MCP_PROXY_PORT}`);
  });

  return _server;
}

/**
 * Stop the MCP proxy server.
 */
export function stopMcpProxy() {
  if (!_server) return;
  try {
    if (typeof _server.closeAllConnections === 'function') _server.closeAllConnections();
    _server.close();
  } catch { /* ignore */ }
  _server = null;
  proxyLog('Stopped');
}
