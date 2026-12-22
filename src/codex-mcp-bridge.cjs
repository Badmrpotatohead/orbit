#!/usr/bin/env node
// codex-mcp-bridge.cjs — stdio-to-HTTP MCP bridge for Codex CLI
// Spawned by Codex CLI as an MCP server. Proxies JSON-RPC requests
// to the running Orbit HTTP server's local JSON-RPC MCP endpoint.

const http = require('http');
const { createInterface } = require('readline');
const { appendFileSync, mkdirSync, readFileSync } = require('fs');
const { join } = require('path');
const { homedir } = require('os');

const DEFAULT_ORBIT_PORT = 4853;
function resolveOrbitPort() {
  const explicit = Number.parseInt(String(process.env.ORBIT_PORT || ''), 10);
  if (explicit > 0 && explicit <= 65535) return explicit;
  const configDir = process.env.ORBIT_CONFIG_DIR || join(process.env.USERPROFILE || homedir(), '.orbit');
  try {
    const state = JSON.parse(readFileSync(join(configDir, 'orbit.pid'), 'utf8'));
    const port = Number.parseInt(String(state?.port || ''), 10);
    if (port > 0 && port <= 65535) return port;
  } catch { /* use the inherited port or default */ }
  const inherited = Number.parseInt(String(process.env.ORBIT_PORT || ''), 10);
  return inherited > 0 && inherited <= 65535 ? inherited : DEFAULT_ORBIT_PORT;
}
const ORBIT_PORT = resolveOrbitPort();
const ORBIT_PROJECT = process.env.ORBIT_PROJECT || '';
const MCP_PATH = process.env.ORBIT_MCP_PATH || '/mcp-local';
let mcpSessionId = null;

// Diagnostic log — ~/.orbit/codex-mcp-bridge.log
const LOG_PATH = join(homedir(), '.orbit', 'codex-mcp-bridge.log');
function bridgeLog(msg) {
  try {
    mkdirSync(join(homedir(), '.orbit'), { recursive: true });
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`);
  } catch { /* ignore log failures */ }
}

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port: parseInt(ORBIT_PORT, 10),
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Accept: 'application/json, text/event-stream',
        ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}),
        ...(process.env.ORBIT_MCP_BEARER_TOKEN ? { Authorization: `Bearer ${process.env.ORBIT_MCP_BEARER_TOKEN}` } : {}),
        ...(ORBIT_PROJECT ? { 'X-Orbit-Project': ORBIT_PROJECT } : {}),
        ...(String(process.env.ORBIT_QUEUE_ROW_ID || '').trim() ? { 'X-Orbit-Queue-Row-Id': String(process.env.ORBIT_QUEUE_ROW_ID).trim() } : {}),
        ...(process.env.ORBIT_MCP_READ_ONLY === '1' ? { 'X-Orbit-Agent-MCP-Scope': 'read-only', 'X-Orbit-Agent-Project': 'orbit' } : {}),
      },
    }, (res) => {
      mcpSessionId = res.headers['mcp-session-id'] || mcpSessionId;
      let buf = '';
      res.on('data', (chunk) => { buf += chunk; });
      res.on('end', () => {
        // 204 No Content or empty body — no JSON-RPC response to forward
        if (!buf.trim()) { resolve(null); return; }
        const event = buf.split('\n').find(line => line.startsWith('data:'));
        try { resolve(JSON.parse(event ? event.slice(5) : buf)); } catch { resolve({ error: buf }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  if (!line.trim()) return;

  let rpc;
  try {
    rpc = JSON.parse(line);
  } catch (err) {
    // Malformed JSON — write a parse error (no valid id available)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
    return;
  }

  // JSON-RPC notifications have no 'id' field — the server must not send a response
  const isNotification = !('id' in rpc);

  try {
    const resp = await post(MCP_PATH, rpc);

    // Diagnostic: capture raw initialize handshake buffers
    if (rpc.method === 'initialize') {
      bridgeLog(`INIT REQUEST  port=${ORBIT_PORT}: ${JSON.stringify(rpc)}`);
      bridgeLog(`INIT RESPONSE port=${ORBIT_PORT}: ${JSON.stringify(resp)}`);
    }

    // Never write a response for notifications, and skip null (204) responses
    if (isNotification || resp === null) return;
    process.stdout.write(JSON.stringify(resp) + '\n');
  } catch (err) {
    bridgeLog(`ERROR method=${rpc.method || '?'}: ${err.message}`);
    // Never write error responses for notifications
    if (isNotification) return;
    const errResp = { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32603, message: err.message } };
    process.stdout.write(JSON.stringify(errResp) + '\n');
  }
});

rl.on('close', () => process.exit(0));
