import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  collectSetupStatus,
  formatSetupStatusReport,
  mcpUrlPointsAtServer,
  runDoctorCli,
  SETUP_STATUS_VALUES,
} from '../src/setup-status.js';
import { createSetupStatusToolCategory, SETUP_STATUS_TOOL_NAMES } from '../src/mcp-tools/setup-status.js';
import { LOCAL_MCP_TOKEN_SCOPE, resolveLocalMcpConfigPaths } from '../src/local-mcp-auto-config.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';

const root = process.cwd();
// A fake home path: nothing is ever read from it, every file read goes through `files`.
const HOME = join(root, '.orbit', 'tmp', 'fake-home-8509');
const PATHS = resolveLocalMcpConfigPaths(HOME);
const TOKEN = `tok_${'a'.repeat(32)}`;

function activeToken() {
  return { id: 't1', prefix: 'tok_aaaaaaaa', hash: 'h', scope: LOCAL_MCP_TOKEN_SCOPE, createdAt: '2026-01-01T00:00:00Z' };
}

function claudeSettings(url = 'http://127.0.0.1:4853/mcp-v2') {
  return JSON.stringify({ mcpServers: { claude_ai_orbit: { type: 'http', url, headers: { Authorization: `Bearer ${TOKEN}` } } } });
}

function codexToml(url = 'http://127.0.0.1:4853/mcp-v2') {
  return `[mcp_servers.orbit]\nurl = "${url}"\n\n[mcp_servers.orbit.http_headers]\nAuthorization = "Bearer ${TOKEN}"\n`;
}

function response(status, body = {}) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function fakeEnv({
  config = { port: 4853, tokens: [activeToken()], projects: { alpha: { path: '/repos/alpha' } } },
  files = {},
  existing = ['/cfg/config.json', '/repos/alpha', '/repos/alpha/.git'],
  serverUp = true,
  mcpStatus = 200,
  memtrace = [{ name: 'alpha' }],
  clis = { claude: '/bin/claude', codex: '/bin/codex', gemini: null },
  signedIn = 'local-only',
} = {}) {
  const requests = [];
  const exists = new Set(existing.map((p) => p.replace(/\\/g, '/')));
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || 'GET', auth: Boolean(init.headers?.Authorization) });
    if (String(url).startsWith('http://127.0.0.1:3030/')) {
      if (memtrace === null) throw new Error('ECONNREFUSED');
      return response(200, memtrace);
    }
    if (!serverUp) throw new Error('ECONNREFUSED');
    if (String(url).endsWith('/version')) return response(200, { running: '2.8509' });
    if (String(url).endsWith('/mcp-v2')) return response(init.headers?.Authorization ? mcpStatus : 401);
    return response(404);
  };
  const readFile = async (path) => {
    if (Object.hasOwn(files, path)) return files[path];
    const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error;
  };
  return {
    requests,
    options: {
      loadConfig: () => config,
      configPath: '/cfg/config.json',
      port: 4853,
      fetchImpl,
      homedir: HOME,
      readFile,
      pathExists: (p) => exists.has(String(p).replace(/\\/g, '/')),
      resolveClis: { claude: async () => clis.claude, codex: async () => clis.codex, gemini: async () => clis.gemini },
      readSignedIn: async () => ({ state: signedIn }),
      now: () => new Date('2026-11-14T00:00:00Z'),
    },
  };
}

const byId = (result) => Object.fromEntries(result.checks.map((item) => [item.id, item]));

test('a fully set up machine with no Sivants account is ok, account is info only', async () => {
  const env = fakeEnv({ files: { [PATHS.claudeConfigPath]: claudeSettings(), [PATHS.codexConfigPath]: codexToml() } });
  const result = await collectSetupStatus(env.options);
  const checks = byId(result);

  assert.equal(result.ok, true, JSON.stringify(result.requiredMissing));
  for (const item of result.checks) {
    assert.ok(SETUP_STATUS_VALUES.includes(item.status), item.id);
    assert.equal(typeof item.label, 'string');
    assert.equal(typeof item.detail, 'string');
    assert.ok('fix' in item);
  }
  assert.equal(checks.server.status, 'ok');
  assert.match(checks.server.detail, /2\.8509/);
  assert.equal(checks['mcp-token'].status, 'ok');
  assert.equal(checks['mcp-endpoint'].status, 'ok');
  assert.equal(checks['harness-claude'].status, 'ok');
  assert.equal(checks['harness-codex'].status, 'ok');
  assert.equal(checks['harness-gemini'].status, 'info', 'an absent optional harness is not a failure');
  assert.equal(checks['agent-connected'].status, 'ok');
  assert.equal(checks.projects.status, 'ok');
  assert.equal(checks['project-paths'].status, 'ok');
  assert.equal(checks['sivants-account'].status, 'info');
  assert.match(checks['sivants-account'].detail, /local only/);
  assert.equal(checks.memtrace.status, 'ok');
  assert.ok(env.requests.some((r) => r.url === 'http://127.0.0.1:3030/api/repos'));
  assert.ok(!env.requests.some((r) => /api\/health/.test(r.url)), 'never probes /api/health');
  assert.ok(env.requests.every((r) => r.method === 'GET' || r.url.endsWith('/mcp-v2')), 'only reads and MCP probes');

  const printed = formatSetupStatusReport(result).join('\n');
  assert.equal(printed.includes(TOKEN), false, 'the token is never printed');
  assert.equal(JSON.stringify(result).includes(TOKEN), false, 'the token is never returned');
  assert.match(printed, /Agents can reach Orbit/);
});

test('nothing running and nothing connected fails with one-line fixes', async () => {
  const env = fakeEnv({ serverUp: false, config: { port: 4853, tokens: [], projects: {} }, memtrace: null, signedIn: 'unknown' });
  const result = await collectSetupStatus(env.options);
  const checks = byId(result);

  assert.equal(result.ok, false);
  assert.deepEqual(result.requiredMissing.sort(), ['mcp-endpoint', 'mcp-token', 'server'].sort());
  assert.equal(checks.server.status, 'missing');
  assert.match(checks.server.fix, /Open the Orbit app/);
  assert.match(checks['mcp-token'].fix, /orbit connect/);
  assert.equal(checks['harness-claude'].status, 'missing', 'installed CLI with no entry');
  assert.match(checks['harness-claude'].fix, /orbit connect/);
  assert.equal(checks['agent-connected'].status, 'unknown', 'cannot verify tokens while the server is down');
  assert.equal(checks.projects.status, 'missing');
  assert.equal(checks.projects.required, false, 'no projects never fails doctor');
  assert.equal(checks['sivants-account'].status, 'unknown');
  assert.equal(checks.memtrace.status, 'info');
  for (const item of result.checks.filter((c) => c.status === 'missing')) assert.ok(item.fix, `${item.id} has a fix`);
  assert.match(formatSetupStatusReport(result).join('\n'), /Missing: .*server/);
});

test('entry pointing elsewhere, rejected token and broken project folders are reported, not guessed', async () => {
  const env = fakeEnv({
    files: {
      [PATHS.claudeConfigPath]: claudeSettings('http://127.0.0.1:9999/mcp-v2'),
      [PATHS.codexConfigPath]: codexToml(),
      [PATHS.geminiConfigPath]: '{ not json',
    },
    mcpStatus: 401,
    config: { port: 4853, tokens: [activeToken()], projects: { alpha: { path: '/repos/alpha' }, beta: { path: '/repos/beta' }, gamma: { path: '/repos/gamma' } } },
    existing: ['/cfg/config.json', '/repos/alpha', '/repos/alpha/.git', '/repos/gamma'],
  });
  const result = await collectSetupStatus(env.options);
  const checks = byId(result);

  assert.equal(checks['harness-claude'].status, 'warn');
  assert.match(checks['harness-claude'].detail, /9999/);
  assert.equal(checks['harness-codex'].status, 'missing');
  assert.match(checks['harness-codex'].detail, /HTTP 401/);
  assert.equal(checks['harness-gemini'].status, 'warn');
  assert.equal(checks['agent-connected'].status, 'missing');
  assert.equal(result.ok, false);
  assert.deepEqual(result.requiredMissing, ['agent-connected']);
  assert.equal(checks['project-paths'].status, 'warn');
  assert.match(checks['project-paths'].detail, /beta: folder not found/);
  assert.match(checks['project-paths'].detail, /gamma: not a git repository/);
});

test('mcpUrlPointsAtServer accepts loopback aliases on the same port and the configured endpoint', () => {
  assert.equal(mcpUrlPointsAtServer('http://localhost:4853/mcp-v2', { port: 4853 }), true);
  assert.equal(mcpUrlPointsAtServer('http://127.0.0.1:4853/mcp-v2/', { port: 4853 }), true);
  assert.equal(mcpUrlPointsAtServer('http://127.0.0.1:4854/mcp-v2', { port: 4853 }), false);
  assert.equal(mcpUrlPointsAtServer('https://tunnel.example/mcp-v2', { port: 4853, expectedEndpoint: 'https://tunnel.example/mcp-v2' }), true);
  assert.equal(mcpUrlPointsAtServer('', { port: 4853 }), false);
});

test('runDoctorCli uses the running server port and reads the config without loadConfig', async () => {
  const env = fakeEnv({ files: { [PATHS.claudeConfigPath]: claudeSettings('http://127.0.0.1:5000/mcp-v2') } });
  let seenPort = null;
  const outcome = await runDoctorCli({
    ...env.options,
    configPath: '/cfg/config.json',
    readConfig: () => ({ port: 4853, tokens: [activeToken()], projects: { alpha: { path: '/repos/alpha' } } }),
    pidInfo: { pid: 42, port: 5000 },
    isProcessAlive: (pid) => pid === 42,
    collect: async (options) => { seenPort = options.port; return collectSetupStatus({ ...env.options, ...options, port: options.port }); },
  });
  assert.equal(seenPort, 5000);
  assert.equal(outcome.ok, true);
  assert.ok(Array.isArray(outcome.lines) && outcome.lines.length > 5);
});

test('an unreadable config is reported with its reason and fails doctor', async () => {
  const env = fakeEnv({ serverUp: false });
  const outcome = await runDoctorCli({
    ...env.options,
    configPath: '/cfg/config.json',
    readConfig: () => { throw new SyntaxError('Unexpected token } in JSON'); },
  });
  const checks = byId(outcome.result);
  assert.equal(outcome.ok, false);
  assert.equal(checks.config.status, 'missing');
  assert.match(checks.config.detail, /could not be read \(Unexpected token/);
  assert.equal(checks['mcp-token'].status, 'unknown');
  assert.equal(checks.projects.status, 'unknown');
});

test('orbit_setup_status is registered as a read-only MCP tool through the same module', async () => {
  assert.ok(extractBuiltInMcpToolNames(root).includes('orbit_setup_status'));
  assert.ok(MCP_READ_TOOL_NAMES.has('orbit_setup_status'));
  assert.equal(MCP_WRITE_TOOL_NAMES.has('orbit_setup_status'), false);
  assert.deepEqual([...SETUP_STATUS_TOOL_NAMES], ['orbit_setup_status']);

  const server = readFileSync(join(root, 'src', 'mcp-server.js'), 'utf8');
  assert.match(server, /createSetupStatusToolCategory\(\{ config \}\)/);
  const cli = readFileSync(join(root, 'src', 'index.js'), 'utf8');
  assert.match(cli, /\.command\('doctor'\)[\s\S]*?runDoctorCli/);

  let received = null;
  const category = createSetupStatusToolCategory({
    config: { port: 4853 },
    configPath: '/cfg/config.json',
    port: 4853,
    collect: async (options) => { received = options; return { ok: true, requiredMissing: [], checks: [] }; },
  });
  assert.equal(await category.execute('orbit_other'), undefined);
  const out = await category.execute('orbit_setup_status', {});
  assert.equal(out.isError, undefined);
  assert.deepEqual(JSON.parse(out.content[0].text), { ok: true, requiredMissing: [], checks: [] });
  assert.equal(received.port, 4853);
  assert.equal(received.expectedEndpoint, 'http://127.0.0.1:4853/mcp-v2');
  assert.deepEqual(received.loadConfig(), { port: 4853 });
});
