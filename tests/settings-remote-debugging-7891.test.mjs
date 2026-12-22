import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-settings-remote-debugging-7891-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const { resetConfigCacheForTests } = await import('../src/config.js');
const {
  getRemoteDebuggingReadModel,
  normalizeRemoteDebuggingConfig,
  recordRemoteDebuggingPortAfterBind,
  readBootCdpState,
  remoteDebuggingPreferredPort,
} = await import('../src/remote-debugging.js');
const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');

function baseConfig(overrides = {}) {
  return {
    port: 4853,
    global_context_dir: join(tempOrbitDir, 'global'),
    projectsRoot: join(tempOrbitDir, 'projects'),
    projects: {},
    settings: {},
    ...overrides,
  };
}

function writeConfig(config) {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(join(tempOrbitDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  resetConfigCacheForTests();
}

function readConfig() {
  return JSON.parse(readFileSync(join(tempOrbitDir, 'config.json'), 'utf8'));
}

function makeApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
    app[method] = (path, ...handlers) => routes.push({ method: method.toUpperCase(), path, handlers });
  }
  app.findRoute = (method, path) => routes.find(route => route.method === method && route.path === path);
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
  const res = makeResponse();
  const req = { body, params: {}, query: {}, headers: {} };
  for (const handler of route.handlers) {
    if (handler.length >= 3) await new Promise(resolve => handler(req, res, resolve));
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
    normalizePromptReviewModel: model => model,
    PROMPT_REVIEW_KEY_SERVICE: 'prompt-review',
    __dirname: join(process.cwd(), 'src'),
  });
  return app;
}

function rendererHost(settings, activePort) {
  const dom = new JSDOM('<body></body>');
  const context = vm.createContext({
    console,
    document: dom.window.document,
    navigator: dom.window.navigator,
    state: { settings, _devtoolsActivePort: activePort },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: callback => { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    URL,
    history: { state: null, replaceState() {} },
    showToast() {},
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(SETTINGS_SOURCE, context, { filename: 'settings.js' });
  return { context, dom };
}

test.after(() => {
  resetConfigCacheForTests();
  rmSync(tempOrbitDir, { recursive: true, force: true });
});

test('runtime seam records only a port actually bound by this process and clears stale state', () => {
  const config = baseConfig({ devtools: { remoteDebugging: true, remoteDebuggingPortActive: 9222 } });
  assert.equal(recordRemoteDebuggingPortAfterBind(config, 9333, { bound: false }), false);
  assert.equal(config.devtools.remoteDebuggingPortActive, undefined);
  assert.equal(recordRemoteDebuggingPortAfterBind(config, 9333, { bound: true }), true);
  assert.equal(config.devtools.remoteDebuggingPortActive, 9333);

  const disabled = baseConfig({ devtools: { remoteDebugging: false, remoteDebuggingPortActive: 9333 } });
  assert.equal(recordRemoteDebuggingPortAfterBind(disabled, 9333, { bound: true }), false);
  assert.equal(disabled.devtools.remoteDebuggingPortActive, undefined);
});

test('legacy preference normalizes into config.devtools without a competing persisted field', () => {
  const config = baseConfig({ settings: { devtoolsRemoteDebugging: true } });
  assert.equal(normalizeRemoteDebuggingConfig(config), true);
  assert.equal(config.devtools.remoteDebugging, true);
  assert.equal(Object.hasOwn(config.settings, 'devtoolsRemoteDebugging'), false);
});

test('Settings route exposes canonical preference and bound port, then writes only canonical preference', async () => {
  writeConfig(baseConfig({
    settings: { devtoolsRemoteDebugging: true },
    devtools: { remoteDebugging: true, remoteDebuggingPortActive: 9333 },
  }));
  const liveConfig = baseConfig();
  const app = mount(liveConfig);
  const read = await invoke(app.findRoute('GET', '/config/settings'));
  assert.equal(read.statusCode, 200, JSON.stringify(read.payload));
  assert.equal(read.payload.devtoolsRemoteDebugging, true);
  assert.equal(read.payload._devtoolsActivePort, 9333);
  const persistedAfterRead = readConfig();
  assert.equal(persistedAfterRead.devtools.remoteDebugging, true);
  assert.equal(Object.hasOwn(persistedAfterRead.settings, 'devtoolsRemoteDebugging'), false);

  const write = await invoke(app.findRoute('POST', '/config/settings'), { devtoolsRemoteDebugging: false });
  assert.equal(write.statusCode, 200);
  const persistedAfterWrite = readConfig();
  assert.equal(persistedAfterWrite.devtools.remoteDebugging, false);
  assert.equal(persistedAfterWrite.devtools.remoteDebuggingPortActive, undefined);
  assert.equal(Object.hasOwn(persistedAfterWrite.settings, 'devtoolsRemoteDebugging'), false);

  const disabledRead = await invoke(app.findRoute('GET', '/config/settings'));
  assert.equal(disabledRead.payload.devtoolsRemoteDebugging, false);
  assert.equal(disabledRead.payload._devtoolsActivePort, null);
});

test('renderer status distinguishes bound, failed-bind, and disabled states', () => {
  const bound = rendererHost({ devtoolsRemoteDebugging: true }, 9333);
  assert.deepEqual(JSON.parse(JSON.stringify(bound.context._settingsRemoteDebuggingView())), {
    enabled: true,
    activePort: 9333,
    label: 'enabled · 9333',
    status: 'Enabled on port 9333.',
  });
  bound.dom.window.close();

  const failed = rendererHost({ devtoolsRemoteDebugging: true }, null);
  assert.equal(failed.context._settingsRemoteDebuggingView().label, 'not bound');
  assert.match(failed.context._settingsRemoteDebuggingView().status, /not bound/);
  failed.dom.window.close();

  const disabled = rendererHost({ devtoolsRemoteDebugging: false }, 9333);
  assert.deepEqual(JSON.parse(JSON.stringify(disabled.context._settingsRemoteDebuggingView())), {
    enabled: false,
    activePort: null,
    label: 'disabled',
    status: 'Not bound.',
  });
  disabled.dom.window.close();
});

test('read model never exposes a stale active port when remote debugging is disabled', () => {
  assert.deepEqual(getRemoteDebuggingReadModel({ devtools: { remoteDebugging: false, remoteDebuggingPortActive: 9333 } }), {
    devtoolsRemoteDebugging: false,
    _devtoolsActivePort: null,
  });
});

test('changing Settings preference cannot clear current-boot CDP authority', async () => {
  const boot = readBootCdpState({ ORBIT_BOOT_CDP_ACTIVE: '1', ORBIT_BOOT_CDP_PORT: '9333' });
  writeConfig(baseConfig({ devtools: { remoteDebugging: true, remoteDebuggingPortActive: 9333 } }));
  const app = mount(baseConfig());
  await invoke(app.findRoute('POST', '/config/settings'), { devtoolsRemoteDebugging: false });
  assert.equal(readConfig().devtools.remoteDebugging, false);
  assert.deepEqual(boot, { active: true, port: 9333 });
  assert.equal(Object.isFrozen(boot), true);
});

test('both Settings write routes persist the canonical Remote Debugging preference in both directions', async () => {
  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    for (const enabled of [true, false, true]) {
      writeConfig(baseConfig({ devtools: { remoteDebugging: !enabled, remoteDebuggingPortActive: 9333 } }));
      const app = mount(baseConfig());
      const saved = await invoke(app.findRoute(method, path), { devtoolsRemoteDebugging: enabled, _devtoolsActivePort: 9444 });
      assert.equal(saved.statusCode, 200);
      const disk = readConfig();
      assert.equal(disk.devtools.remoteDebugging, enabled);
      assert.equal(Object.hasOwn(disk.settings, 'devtoolsRemoteDebugging'), false);
      assert.equal(Object.hasOwn(disk.settings, '_devtoolsActivePort'), false);
      const read = await invoke(app.findRoute('GET', '/config/settings'));
      assert.equal(read.payload.devtoolsRemoteDebugging, enabled);
      assert.notEqual(read.payload._devtoolsActivePort, 9444, 'caller cannot forge a bound port');
    }
  }
});

test('malformed Remote Debugging values are refused without changing disk on either Settings route', async () => {
  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    for (const value of [null, 'true', 'false', 1, 0, {}, []]) {
      writeConfig(baseConfig({ devtools: { remoteDebugging: true, remoteDebuggingPortActive: 9333 } }));
      const before = readFileSync(join(tempOrbitDir, 'config.json'), 'utf8');
      const result = await invoke(mount(baseConfig()).findRoute(method, path), { devtoolsRemoteDebugging: value });
      assert.equal(result.statusCode, 400);
      assert.equal(readFileSync(join(tempOrbitDir, 'config.json'), 'utf8'), before);
    }
  }
});

test('startup port validation accepts protocol bounds and uses the existing default for invalid input', () => {
  for (const value of [1, 9222, 65535]) assert.equal(remoteDebuggingPreferredPort(value), value);
  for (const value of [undefined, null, 0, -1, 65536, 9222.5, NaN, Infinity, '9222']) assert.equal(remoteDebuggingPreferredPort(value), 9222);
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(main, /_preferredPort = remoteDebuggingPreferredPort\(cfg\.devtools\?\.remoteDebuggingPort\)/);
  assert.match(main, /_preferredPort \+ i <= 65535/);
  assert.match(main, /settings:remoteDebugging'[\s\S]*?typeof val !== 'boolean'/);
});
