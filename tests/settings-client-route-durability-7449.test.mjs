import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-settings-client-route-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const { mountSettingsRoutes } = await import('../src/routes/settings.js');

function diskConfig() {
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
    settings: { existingFlag: true, osNotifyOnCompletion: false },
    claudeAuthMode: 'subscription',
  };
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

async function invokeRoute(route, body = {}) {
  const req = { body, params: {}, query: {} };
  const res = makeResponse();
  for (const handler of route.handlers) {
    if (handler.length >= 3) await new Promise((resolve) => handler(req, res, resolve));
    else await handler(req, res);
  }
  return res;
}

function mount(liveConfig) {
  const app = makeApp();
  mountSettingsRoutes({
    app,
    config: liveConfig,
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

test('ordinary Settings client write crosses the real route and survives a disposable-file reload', async () => {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(join(tempOrbitDir, 'config.json'), JSON.stringify(diskConfig(), null, 2), 'utf8');
  const liveConfig = diskConfig();
  const app = mount(liveConfig);
  const postSettings = app.findRoute('POST', '/config/settings');
  const getSettings = app.findRoute('GET', '/config/settings');
  const dom = new JSDOM('<body></body>');
  const timers = new Map();
  let nextTimerId = 1;
  const context = vm.createContext({
    console,
    document: dom.window.document,
    state: { settings: { existingFlag: true, osNotifyOnCompletion: false } },
    fetch: async (url, options) => {
      assert.equal(url, '/config/settings');
      const res = await invokeRoute(postSettings, JSON.parse(options.body));
      return {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        json: async () => res.payload,
      };
    },
    setTimeout(callback) {
      const id = nextTimerId++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    URL,
    history: { state: null, replaceState() {} },
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(SETTINGS_SOURCE, context, { filename: 'settings.js' });
  vm.runInContext('rerenderSettingsContent = function () {};', context);
  timers.clear();

  const save = context.settingsSetGeneralPreference('osNotifyOnCompletion', true);
  const timer = timers.values().next().value;
  assert.equal(typeof timer, 'function');
  timers.clear();
  timer();
  const result = await save;
  assert.equal(result.ok, true);

  const persisted = JSON.parse(readFileSync(join(tempOrbitDir, 'config.json'), 'utf8'));
  assert.equal(persisted.settings.osNotifyOnCompletion, true);
  assert.equal(liveConfig.settings.osNotifyOnCompletion, true);
  const reloaded = await invokeRoute(getSettings);
  assert.equal(reloaded.payload.osNotifyOnCompletion, true);
  dom.window.close();
});
