import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-settings-port-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { mountSettingsRoutes, normalizeSettingsPort } = await import('../src/routes/settings.js');
const { resetConfigCacheForTests } = await import('../src/config.js');

function makeConfig() {
  return {
    port: 4853,
    global_context_dir: join(tempOrbitDir, 'global'),
    projects: {
      orbit: {
        path: 'C:\\Sivants Projects\\Orbit',
        display_name: 'Orbit',
        context_dir: 'context',
        completion_log: 'COMPLETION_LOG.md',
      },
    },
    settings: {},
    claudeAuthMode: 'subscription',
  };
}

function writeConfig(config) {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(join(tempOrbitDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
}

function makeApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
    app[method] = (path, ...handlers) => routes.push({ method: method.toUpperCase(), path, handlers });
  }
  app.findRoute = (method, path) => routes.find((route) => route.method === method && route.path === path);
  return app;
}

function makeResponse() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

async function invoke(route, body = {}) {
  const req = { body, params: {}, query: {} };
  const res = makeResponse();
  for (const handler of route.handlers) {
    if (handler.length >= 3) await new Promise((resolve) => handler(req, res, resolve));
    else await handler(req, res);
  }
  return res;
}

function mount(config) {
  const app = makeApp();
  mountSettingsRoutes({
    app,
    config,
    requireLocalhost: (_req, _res, next) => next(),
    conflictState: new Map(),
    broadcastDeployEvent: () => {},
    syncProjectsFromDisk: () => {},
    getRemoteMcpDevBypassStatus: () => false,
    resolveSivantsJwt: () => null,
    resolveCodexBinary: () => null,
    antigravityHealthCheck: async () => true,
    getClaudePath: () => null,
    getClaudeCliFound: () => false,
    normalizePromptReviewSettings: () => ({}),
    normalizePromptReviewModel: (model) => model,
    PROMPT_REVIEW_KEY_SERVICE: 'prompt-review',
    __dirname: join(process.cwd(), 'src'),
  });
  return app;
}

test.after(() => rmSync(tempOrbitDir, { recursive: true, force: true }));

test('port validator covers boundaries and rejects empty, non-number, and out-of-range values', () => {
  assert.equal(normalizeSettingsPort(' 1024 '), 1024);
  assert.equal(normalizeSettingsPort(65535), 65535);
  for (const value of [42, 65536, '', 'not-a-number', null, true, [1024]]) {
    assert.throws(() => normalizeSettingsPort(value), /1024 to 65535/);
  }
});

test('settings HTTP endpoints validate port at the boundary and persist only valid values', async () => {
  const values = [
    { value: 42, status: 400 },
    { value: 65536, status: 400 },
    { value: '', status: 400 },
    { value: 'not-a-number', status: 400 },
    { value: null, status: 400 },
    { value: true, status: 400 },
    { value: [1024], status: 400 },
    { value: 1024, status: 200 },
    { value: 65535, status: 200 },
  ];

  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    for (const { value, status } of values) {
      const liveConfig = makeConfig();
      writeConfig(liveConfig);
      resetConfigCacheForTests();
      const app = mount(liveConfig);
      const response = await invoke(app.findRoute(method, path), { _setPort: value });

      assert.equal(response.statusCode, status, `${method} ${path} port ${String(value)}`);
      const persisted = JSON.parse(readFileSync(join(tempOrbitDir, 'config.json'), 'utf8'));
      if (status === 200) {
        assert.equal(liveConfig.port, value);
        assert.equal(persisted.port, value);
      } else {
        assert.equal(liveConfig.port, 4853);
        assert.equal(persisted.port, 4853);
        assert.match(response.payload.error, /1024 to 65535/);
      }
      const reloaded = await invoke(app.findRoute('GET', '/config/settings'));
      assert.equal(reloaded.payload._configuredPort, status === 200 ? value : 4853);
    }
  }
});
