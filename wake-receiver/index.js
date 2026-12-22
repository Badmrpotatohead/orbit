#!/usr/bin/env node
// ============================================================
// Orbit — Wake Receiver (Standalone HTTP Service)
// ============================================================
// Listens on localhost:4854. Receives POST /wake and /wake/restart from mobile.
// Validates shared secret from vault, signals Electron or writes flag.
//
// Zero external dependencies — Node.js stdlib only.
// Compilable by pkg to a standalone .exe.

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.ORBIT_WAKE_RECEIVER_PORT || 4854);
const MAIN_SERVER_ORIGIN = process.env.ORBIT_MAIN_SERVER_ORIGIN || 'http://localhost:4853';
const ELECTRON_CONTROL_ORIGIN = process.env.ORBIT_ELECTRON_CONTROL_ORIGIN || 'http://localhost:4855';
const ORBIT_DIR = path.join(os.homedir(), '.orbit');
const VAULT_KEY_PATH = path.join(ORBIT_DIR, 'vault-key');
const VAULT_PATH = path.join(ORBIT_DIR, 'vault.json');
const WAKE_LOG = path.join(ORBIT_DIR, 'wake.log');
const WAKE_FLAG = path.join(ORBIT_DIR, 'wake-requested.flag');
const REQUEST_TIMEOUT_MS = 10_000;

// ── Logging ──────────────────────────────────────────────────
function log(entry) {
  entry.timestamp = new Date().toISOString();
  try {
    fs.appendFileSync(WAKE_LOG, JSON.stringify(entry) + '\n');
  } catch { /* ignore */ }
}

// ── Rate Limiter (token bucket, in-memory) ───────────────────
const buckets = {};  // { [ip]: { tokens, lastRefill } }
const MAX_TOKENS = 5;
const REFILL_INTERVAL = 60000; // 60 seconds

function checkRateLimit(ip) {
  const now = Date.now();
  if (!buckets[ip]) {
    buckets[ip] = { tokens: MAX_TOKENS, lastRefill: now };
  }
  const b = buckets[ip];
  // Refill tokens based on elapsed time
  const elapsed = now - b.lastRefill;
  if (elapsed >= REFILL_INTERVAL) {
    b.tokens = MAX_TOKENS;
    b.lastRefill = now;
  }
  if (b.tokens <= 0) return false;
  b.tokens--;
  return true;
}

// ── Vault Decryption (inline — no external deps) ─────────────
function decryptVault() {
  const password = fs.readFileSync(VAULT_KEY_PATH, 'utf8').trim();
  const stored = JSON.parse(fs.readFileSync(VAULT_PATH, 'utf8'));

  const salt = Buffer.from(stored.salt, 'hex');
  const iv = Buffer.from(stored.iv, 'hex');
  const tag = Buffer.from(stored.tag, 'hex');
  const encrypted = Buffer.from(stored.data, 'hex');

  const key = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

function getMobileSecret() {
  try {
    const vault = decryptVault();
    const entry = vault.mobileSecret;
    if (!entry) return null;
    // vault entries can be { key: '...' } or raw string
    return typeof entry === 'object' ? entry.key : entry;
  } catch {
    return null;
  }
}

// ── HTTP helpers (stdlib only, with timeout) ─────────────────
function httpGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function httpPost(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const parsed = new URL(url);
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}

// ── Request Handler ──────────────────────────────────────────
async function handleRequest(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  const urlPath = req.url?.split('?')[0] || '/';

  // Only POST /wake or /wake/restart. The query form keeps restart compatible
  // with already-installed tunnel configs that only route the /wake path.
  const isRestart = urlPath === '/wake/restart'
    || (urlPath === '/wake' && new URL(req.url, 'http://localhost').searchParams.get('action') === 'restart');
  if (urlPath !== '/wake' && urlPath !== '/wake/restart') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    log({ ip, path: urlPath, success: false, status_code: 404, reason: 'not_found' });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    log({ ip, path: urlPath, success: false, status_code: 405, reason: 'method_not_allowed' });
    return;
  }

  // Wake actions have no request body. Reject one before vault work or health
  // probes so a tunnel client cannot stream an unbounded payload into this
  // long-lived service.
  const contentLength = req.headers['content-length'];
  if (req.headers['transfer-encoding'] || (contentLength !== undefined && (!/^\d+$/.test(contentLength) || Number(contentLength) > 0))) {
    res.shouldKeepAlive = false;
    res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ error: 'Request body is not allowed' }), () => req.destroy());
    log({ ip, path: urlPath, success: false, status_code: 413, reason: 'request_body_not_allowed' });
    return;
  }

  // Step 1 — Rate limit
  if (!checkRateLimit(ip)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
    log({ ip, path: urlPath, success: false, status_code: 429, reason: 'rate_limited' });
    return;
  }

  // Step 2 — Validate shared secret (read from vault on EVERY request)
  const secret = getMobileSecret();
  if (!secret) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Server configuration error' }));
    log({ ip, path: urlPath, success: false, status_code: 500, reason: 'no_mobile_secret' });
    return;
  }

  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || token !== secret) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    // NEVER log the secret or authorization header value
    log({ ip, path: urlPath, success: false, status_code: 401, reason: 'invalid_token' });
    return;
  }

  if (isRestart) {
    let force = true;
    try {
      const health = await httpGet(`${MAIN_SERVER_ORIGIN}/health`, 3000);
      force = health.status !== 200;
    } catch { /* health probe timed out or the server is unreachable — force recovery */ }

    try {
      const restart = await httpPost(`${ELECTRON_CONTROL_ORIGIN}/restart?mode=${force ? 'force' : 'graceful'}`, 20_000);
      const body = JSON.parse(restart.body || '{}');
      if (restart.status >= 200 && restart.status < 300 && body.status === 'restarted') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'restarted', path: body.path || (force ? 'forceful' : 'graceful') }));
        log({ ip, path: urlPath, success: true, status_code: 200, reason: body.path || (force ? 'forceful_restart' : 'graceful_restart') });
        return;
      }
      throw new Error(body.error || `Electron restart listener returned ${restart.status}`);
    } catch (err) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Orbit desktop control process is unavailable', detail: err.message }));
      log({ ip, path: urlPath, success: false, status_code: 503, reason: 'restart_control_unavailable' });
      return;
    }
  }

  // Step 3 — Check server health
  try {
    const health = await httpGet(`${MAIN_SERVER_ORIGIN}/health`, 3000);
    if (health.status === 200) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'online' }));
      log({ ip, path: urlPath, success: true, status_code: 200, reason: 'server_already_online' });
      return;
    }
  } catch { /* server not reachable — continue */ }

  // Step 4 — Signal Electron (port 4855) or write flag
  try {
    const signal = await httpPost(ELECTRON_CONTROL_ORIGIN, 3000);
    if (signal.status >= 200 && signal.status < 300) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'starting' }));
      log({ ip, path: urlPath, success: true, status_code: 202, reason: 'electron_signaled' });
      return;
    }
  } catch { /* Electron not running */ }

  // Electron not running — write flag file
  try {
    fs.writeFileSync(WAKE_FLAG, '', 'utf8');
  } catch { /* ignore */ }
  res.writeHead(202, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'wake_requested',
    note: 'Open Orbit on your desktop to start the server.',
  }));
  log({ ip, path: urlPath, success: true, status_code: 202, reason: 'flag_written' });
}

// ── Server ───────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[Wake Receiver] Unhandled error:', err.message);
    try {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal error' }));
    } catch { /* response already sent */ }
  });
});
server.headersTimeout = REQUEST_TIMEOUT_MS;
server.requestTimeout = REQUEST_TIMEOUT_MS;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Wake Receiver] Listening on 127.0.0.1:${PORT}`);
});
