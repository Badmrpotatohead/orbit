#!/usr/bin/env node
// qa-auth-tunnel.mjs — regression test for tunnel auth + dashboard bootstrap
// Verifies token validation, tunnel-aware WS auth, and a failed-auth error.

import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import bcrypt from 'bcryptjs';
import WebSocket from 'ws';

const checks = [];
const failed = [];
const start = Date.now();

function addCheck(name, pass, message) {
  checks.push({ name, pass: !!pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

const tempRoot = mkdtempSync(join(tmpdir(), 'orbit-auth-tunnel-'));
const orbitConfigDir = join(tempRoot, '.orbit');
mkdirSync(orbitConfigDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;

const tempProjectDir = join(tempRoot, 'project');
mkdirSync(tempProjectDir, { recursive: true });

const [{ loadConfig, saveConfig }, { createAuthMiddleware }, { createRequestPipeline }, { attachTerminalWebSocketServer }] = await Promise.all([
  import('../../src/config.js'),
  import('../../src/middleware/auth.js'),
  import('../../src/middleware/request-pipeline.js'),
  import('../../src/server.js'),
]);

const token = `tok_${randomBytes(16).toString('hex')}`;
const tokenEntry = {
  id: 'tok_test_primary',
  prefix: token.slice(0, 12),
  hash: await bcrypt.hash(token, 10),
  label: 'Primary',
  scope: 'full',
  createdAt: new Date().toISOString(),
  lastUsedAt: null,
};
const readOnlyToken = `tok_${randomBytes(16).toString('hex')}`;
const readOnlyTokenEntry = {
  id: 'tok_test_readonly',
  prefix: readOnlyToken.slice(0, 12),
  hash: await bcrypt.hash(readOnlyToken, 10),
  label: 'Read only',
  scope: 'readonly',
  createdAt: new Date().toISOString(),
  lastUsedAt: null,
};
const projectToken = `tok_${randomBytes(16).toString('hex')}`;
const projectTokenEntry = {
  id: 'tok_test_project',
  prefix: projectToken.slice(0, 12),
  hash: await bcrypt.hash(projectToken, 10),
  label: 'Demo project',
  scope: 'project:demo',
  createdAt: new Date().toISOString(),
  lastUsedAt: null,
};

saveConfig({
  projects: {
    demo: { path: tempProjectDir },
  },
  tokens: [tokenEntry, readOnlyTokenEntry, projectTokenEntry],
  settings: {},
  modelTiers: {},
});

const config = loadConfig();
const app = express();
app.use(express.json());
const { isLocalhost, requireLocalhost, requireLocalhostStrict } = createAuthMiddleware({ config });
const { validateIncomingToken } = createRequestPipeline({
  app,
  config,
  loadConfig,
  saveConfig,
  isLocalhost,
  resolveSivantsJwt: () => null,
});
const dashboardHtmlPath = join('C:\\Sivants Projects\\Orbit', 'src', 'dashboard.html');

app.post('/api/auth/validate-token', async (req, res) => {
  const auth = req.headers.authorization || '';
  const bodyToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const queryToken = typeof req.query?.token === 'string' ? req.query.token.trim() : '';
  const headerToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const incomingToken = bodyToken || headerToken || queryToken;
  const tunneled = req.headers?.['x-orbit-tunneled'] === '1';

  const result = await validateIncomingToken(incomingToken, { recordUsage: true });

  if (!result.ok) {
    const status = result.reason === 'missing' ? 400 : 401;
    return res.status(status).json({
      ok: false,
      error: result.reason === 'missing' ? 'token_missing' : 'invalid_token',
      message: result.reason === 'missing' ? 'Please enter a token' : 'Invalid token',
    });
  }

  return res.json({ ok: true, isLocalhost: isLocalhost(req), tunneled });
});

app.get('/', (_req, res) => {
  res.type('html').send(readFileSync(dashboardHtmlPath, 'utf8'));
});

app.get('/status', (_req, res) => {
  res.json([{ slug: 'demo', path: tempProjectDir }]);
});

app.get('/api/projects/:slug/settings', requireLocalhost, (req, res) => {
  res.json({ ok: true, slug: req.params.slug });
});

app.post('/guard/write', requireLocalhost, (_req, res) => {
  res.json({ ok: true });
});

app.post('/guard/strict', requireLocalhostStrict, (_req, res) => {
  res.json({ ok: true });
});

const httpServer = await new Promise((resolve, reject) => {
  const server = app.listen(0, '127.0.0.1', () => resolve(server));
  server.on('error', reject);
});
const port = httpServer.address().port;

const logs = [];
const fakePty = {
  pid: 4242,
  onData() {},
  onExit() {},
  write() {},
  resize() {},
  kill() {},
};

attachTerminalWebSocketServer({
  httpServer,
  validateIncomingToken,
  logFn: (msg) => logs.push(msg),
  resolveShellFn: () => ({ command: 'fake-shell', args: [] }),
  claudePath: 'claude',
  nodePtyImpl: { spawn: () => fakePty },
  homedirFn: () => tempRoot,
});

const base = `http://127.0.0.1:${port}`;
const tunnelHeaders = {
  Authorization: `Bearer ${token}`,
  Origin: 'https://orbit.sivants.com',
  'x-orbit-tunneled': '1',
};
const readOnlyTunnelHeaders = {
  Authorization: `Bearer ${readOnlyToken}`,
  Origin: 'https://orbit.sivants.com',
  'x-orbit-tunneled': '1',
};
const projectTunnelHeaders = {
  Authorization: `Bearer ${projectToken}`,
  Origin: 'https://orbit.sivants.com',
  'x-orbit-tunneled': '1',
};
const wsHeaders = {
  Origin: 'https://orbit.sivants.com',
  'x-orbit-tunneled': '1',
};

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}

async function invokeGuard(guard, req) {
  let statusCode = null;
  let body = null;
  let allowed = false;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  await guard(req, res, () => { allowed = true; });
  return { allowed, statusCode, body };
}

try {
  const tokenGuard = await invokeGuard(requireLocalhost, {
    headers: { 'x-orbit-tunneled': '1' },
    ip: '127.0.0.1',
    query: {},
    tokenEntry,
  });
  addCheck('requireLocalhost passes with tokenEntry', tokenGuard.allowed === true, `Expected guard to allow tokenEntry, got ${JSON.stringify(tokenGuard)}`);

  const remoteGuard = await invokeGuard(requireLocalhost, {
    headers: {},
    ip: '203.0.113.10',
    query: {},
  });
  addCheck('requireLocalhost rejects remote without tokenEntry', remoteGuard.statusCode === 403, `Expected 403, got ${JSON.stringify(remoteGuard)}`);

  const tunneledGuard = await invokeGuard(requireLocalhost, {
    headers: { 'x-orbit-tunneled': '1' },
    ip: '127.0.0.1',
    query: {},
  });
  addCheck('requireLocalhost rejects tunneled without tokenEntry', tunneledGuard.statusCode === 403, `Expected 403, got ${JSON.stringify(tunneledGuard)}`);

  const strictGuard = await invokeGuard(requireLocalhostStrict, {
    headers: { 'x-orbit-tunneled': '1' },
    ip: '127.0.0.1',
    query: {},
    tokenEntry,
  });
  addCheck('requireLocalhostStrict rejects tunneled tokenEntry', strictGuard.statusCode === 403, `Expected 403, got ${JSON.stringify(strictGuard)}`);

  const validRes = await fetch(`${base}/api/auth/validate-token`, {
    method: 'POST',
    headers: tunnelHeaders,
  });
  const validBody = await readJson(validRes);
  addCheck('valid token returns 200', validRes.status === 200, `Expected 200, got ${validRes.status}`);
  addCheck('valid token returns ok', validBody?.ok === true, `Expected ok=true, got ${JSON.stringify(validBody)}`);
  addCheck('valid token marks tunnel remote', validBody?.isLocalhost === false, `Expected isLocalhost=false, got ${validBody?.isLocalhost}`);

  const dashboardRes = await fetch(`${base}/`, { headers: tunnelHeaders });
  addCheck('dashboard shell loads', dashboardRes.status === 200, `Expected 200 for dashboard shell, got ${dashboardRes.status}`);

  const statusRes = await fetch(`${base}/status`, { headers: tunnelHeaders });
  const statusBody = await readJson(statusRes);
  addCheck('authenticated status loads', statusRes.status === 200, `Expected 200 for /status, got ${statusRes.status}`);
  addCheck('status returns project data', Array.isArray(statusBody), `Expected array from /status, got ${JSON.stringify(statusBody)}`);

  const settingsRes = await fetch(`${base}/api/projects/demo/settings`, { headers: tunnelHeaders });
  const settingsBody = await readJson(settingsRes);
  addCheck('authenticated requireLocalhost data route loads', settingsRes.status === 200, `Expected 200 for project settings, got ${settingsRes.status}`);
  addCheck('authenticated data route returns payload', settingsBody?.slug === 'demo', `Expected demo settings payload, got ${JSON.stringify(settingsBody)}`);

  const projectScopedAllowedRes = await fetch(`${base}/api/projects/demo/settings`, { headers: projectTunnelHeaders });
  addCheck('project token can load its project route', projectScopedAllowedRes.status === 200, `Expected 200, got ${projectScopedAllowedRes.status}`);

  const projectScopedBlockedRes = await fetch(`${base}/api/projects/other/settings`, { headers: projectTunnelHeaders });
  addCheck('project token cannot load another project route', projectScopedBlockedRes.status === 403, `Expected 403, got ${projectScopedBlockedRes.status}`);

  const unauthSettingsRes = await fetch(`${base}/api/projects/demo/settings`, {
    headers: {
      Origin: 'https://orbit.sivants.com',
      'x-orbit-tunneled': '1',
    },
  });
  addCheck('unauthenticated tunneled requireLocalhost route rejects', [401, 403].includes(unauthSettingsRes.status), `Expected 401 or 403, got ${unauthSettingsRes.status}`);

  const readOnlyWriteRes = await fetch(`${base}/guard/write`, {
    method: 'POST',
    headers: readOnlyTunnelHeaders,
  });
  addCheck('readonly token cannot write through requireLocalhost route', readOnlyWriteRes.status === 403, `Expected 403, got ${readOnlyWriteRes.status}`);

  const strictRes = await fetch(`${base}/guard/strict`, {
    method: 'POST',
    headers: tunnelHeaders,
  });
  addCheck('strict route blocks full token over tunnel', strictRes.status === 403, `Expected 403, got ${strictRes.status}`);

  const wsToken = `${base.replace(/^http/, 'ws')}/terminal?token=${encodeURIComponent(token)}&cwd=${encodeURIComponent(tempProjectDir)}`;
  const ws = new WebSocket(wsToken, { headers: wsHeaders });

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('WebSocket handshake timed out')), 10000);
    ws.once('open', () => {
      clearTimeout(timeout);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });

  addCheck(
    'ws handshake logs token presence',
    logs.some((line) => line.includes('[ws-terminal] auth=allow') && line.includes('tunneled=yes') && line.includes('token=present')),
    `Expected WS auth log with tunneled=yes and token=present, got ${logs.join(' | ')}`,
  );

  ws.close();
  await new Promise((resolve) => ws.once('close', resolve));

  const badRes = await fetch(`${base}/api/auth/validate-token`, {
    method: 'POST',
    headers: {
      ...tunnelHeaders,
      Authorization: 'Bearer tok_invalid_bad_token',
    },
  });
  const badBody = await readJson(badRes);
  addCheck('invalid token returns 401', badRes.status === 401, `Expected 401, got ${badRes.status}`);
  addCheck('invalid token returns explicit error', badBody?.error === 'invalid_token', `Expected invalid_token, got ${JSON.stringify(badBody)}`);
  addCheck('invalid token returns message', typeof badBody?.message === 'string' && badBody.message.length > 0, 'Expected a human-readable error message');
} catch (err) {
  addCheck('script execution', false, err.message);
} finally {
  await new Promise((resolve) => httpServer.close(() => resolve()));
  rmSync(tempRoot, { recursive: true, force: true });
}

const pass = failed.length === 0;
console.log(JSON.stringify({
  script: 'qa-auth-tunnel',
  pass,
  checks,
  failed,
  skipped: false,
  environment_error: null,
  duration_ms: Date.now() - start,
}));
process.exit(pass ? 0 : 1);
