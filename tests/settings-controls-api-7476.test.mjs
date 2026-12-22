import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-settings-controls-api-7476-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const { resetConfigCacheForTests, getCoordinatorAdvisorSettingsMetadata } = await import('../src/config.js');

function sourceBetween(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(from, -1, `missing ${start}`);
  assert.notEqual(to, -1, `missing ${end}`);
  return source.slice(from, to);
}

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
    settings: {
      queuePollInterval: 30,
      queueWithProvisionalNumbersWhenPrimaryOffline: false,
    },
    claudeAuthMode: 'subscription',
  };
}

function writeConfig(config) {
  writeFileSync(join(tempOrbitDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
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
  const req = { body, params: {}, query: {} };
  const res = makeResponse();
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

function readPersistedConfig() {
  return JSON.parse(readFileSync(join(tempOrbitDir, 'config.json'), 'utf8'));
}

test('advisor Settings GET exposes runtime catalog/default and both save routes discard read-only catalog metadata', async () => {
  const config = makeConfig();
  config._coordinatorAdvisorGpt6RepairCompleted = true;
  writeConfig(config);
  resetConfigCacheForTests();
  const app = mount(config);
  const response = await invoke(app.findRoute('GET', '/config/settings'));
  assert.equal(response.statusCode, 200);
  assert.equal(response.payload.coordinatorAdvisorModel, 'gpt-6-luna');
  assert.deepEqual(response.payload._coordinatorAdvisor, getCoordinatorAdvisorSettingsMetadata());
  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    const saved = await invoke(app.findRoute(method, path), { coordinatorAdvisorModel: 'gemini-3.1-flash-lite', _coordinatorAdvisor: { defaultModel: 'invalid' } });
    assert.equal(saved.statusCode, 200);
    const persisted = readPersistedConfig();
    assert.equal(persisted.settings.coordinatorAdvisorModel, 'gemini-3.1-flash-lite');
    assert.equal(persisted.settings._coordinatorAdvisor, undefined);
    assert.equal(persisted._coordinatorAdvisorGpt6RepairCompleted, true);
  }
});

function settingsHost(initialSettings, fetchImpl = async () => ({
  ok: true,
  status: 200,
  json: async () => ({ ok: true }),
})) {
  const dom = new JSDOM('<body></body>', { url: 'http://localhost/' });
  const timers = new Map();
  let nextTimerId = 1;
  const context = vm.createContext({
    console,
    document: dom.window.document,
    navigator: dom.window.navigator,
    state: { settings: structuredClone(initialSettings) },
    fetch: fetchImpl,
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    URL,
    history: { state: null, replaceState() {} },
    showToast() {},
    _accountSettingsSubTab: 'network',
    _devModeEnabled: false,
    _localNodeName: 'TestNode',
    _mcpAccountState: { status: {} },
    renderMcpConnectionsSection: () => '',
    _nodeSyncSettingsDetailHtml: () => '',
    sessionWarmupAlarmsEnsureLoaded: () => {},
    _sessionWarmupAlarmsListHtml: () => '',
    renderProjectTimeoutOverridesSettings: () => '',
    renderSandboxOrphansSettings: () => '',
    esc: value => String(value ?? ''),
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(SETTINGS_SOURCE, context, { filename: 'settings.js' });
  return { context, dom, timers, state: context.state };
}

function loadDashboardRenderers(context) {
  const queueRenderer = sourceBetween(
    DASHBOARD_SOURCE,
    'function renderQueueSessionsSettings()',
    '\n// ── Intelligence',
  );
  const accountRenderer = sourceBetween(
    DASHBOARD_SOURCE,
    'function renderAccountSettings()',
    '\nasync function settingsGenerateCliToken',
  );
  vm.runInContext(`${queueRenderer}\n${accountRenderer}\nglobalThis.renderQueueSessionsSettings = renderQueueSessionsSettings; globalThis.renderAccountSettings = renderAccountSettings;`, context, {
    filename: 'dashboard-settings-renderers.js',
  });
}

function fireNextTimer(host) {
  const next = host.timers.entries().next();
  assert.equal(next.done, false, 'expected a queued save timer');
  const [id, timer] = next.value;
  host.timers.delete(id);
  return timer.callback();
}

function fireSaveTimer(host) {
  const next = Array.from(host.timers.entries()).find(([, timer]) => timer.delay === 500);
  assert.ok(next, 'expected a queued settings save timer');
  const [id, timer] = next;
  host.timers.delete(id);
  return timer.callback();
}

test.after(() => {
  resetConfigCacheForTests();
  rmSync(tempOrbitDir, { recursive: true, force: true });
});

test('Queue & Sessions slider updates state, display, and one save per direction', () => {
  const host = settingsHost({ queuePollInterval: 30 });
  const saves = [];
  host.context.saveSettingsDebounced = () => saves.push(host.state.settings.queuePollInterval);
  loadDashboardRenderers(host.context);
  host.dom.window.document.body.innerHTML = host.context.renderQueueSessionsSettings();

  const input = host.dom.window.document.querySelector('input[type="range"][aria-label="Queue poll interval"]');
  assert.ok(input);
  const handler = input.getAttribute('oninput');
  assert.doesNotThrow(() => new host.dom.window.Function(handler));
  input.removeAttribute('oninput');
  const compiledHandler = new host.dom.window.Function('state', 'saveSettingsDebounced', handler);
  input.addEventListener('input', () => compiledHandler.call(input, host.state, host.context.saveSettingsDebounced));

  input.value = '60';
  input.dispatchEvent(new host.dom.window.Event('input', { bubbles: true }));
  assert.equal(host.state.settings.queuePollInterval, 60);
  assert.equal(input.parentElement.querySelector('[data-st2-slider-value="st2-slider-value-queuePollInterval"]').textContent, '60s');
  assert.deepEqual(saves, [60]);

  input.value = '30';
  input.dispatchEvent(new host.dom.window.Event('input', { bubbles: true }));
  assert.equal(host.state.settings.queuePollInterval, 30);
  assert.equal(input.parentElement.querySelector('[data-st2-slider-value="st2-slider-value-queuePollInterval"]').textContent, '30s');
  assert.deepEqual(saves, [60, 30]);
  host.dom.window.close();
});

test('Account provisional-number toggle flips through the field-level coordinator and rolls back failures', async () => {
  const requests = [];
  let failNext = false;
  const host = settingsHost({ queueWithProvisionalNumbersWhenPrimaryOffline: false }, async (_url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    if (failNext) {
      failNext = false;
      return { ok: false, status: 503, json: async () => ({ error: 'settings store unavailable' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  host.context.rerenderSettingsContent = () => {
    host.dom.window.document.body.innerHTML = host.context.renderAccountSettings();
  };
  loadDashboardRenderers(host.context);
  host.dom.window.document.body.innerHTML = host.context.renderAccountSettings();

  const wireToggle = () => {
    const toggle = host.dom.window.document.querySelector('[role="switch"][aria-label="Queue with provisional numbers while primary is offline"]');
    assert.ok(toggle);
    const handler = toggle.getAttribute('onclick');
    assert.doesNotThrow(() => new host.dom.window.Function(handler));
    toggle.removeAttribute('onclick');
    const compiledHandler = new host.dom.window.Function('settingsSetGeneralPreference', handler);
    toggle.addEventListener('click', () => compiledHandler.call(toggle, host.context.settingsSetGeneralPreference));
    return toggle;
  };

  let toggle = wireToggle();
  toggle.click();
  const firstFlush = fireSaveTimer(host);
  const firstResult = await host.context.settingsSaveStatus();
  await firstFlush;
  assert.equal(host.state.settings.queueWithProvisionalNumbersWhenPrimaryOffline, true);
  assert.equal(host.dom.window.document.querySelector('[role="switch"][aria-label="Queue with provisional numbers while primary is offline"]').getAttribute('aria-checked'), 'true');
  assert.deepEqual(requests, [{ queueWithProvisionalNumbersWhenPrimaryOffline: true }]);
  assert.equal(firstResult.status, 'saving');

  toggle = wireToggle();
  toggle.click();
  const secondFlush = fireSaveTimer(host);
  await secondFlush;
  assert.equal(host.state.settings.queueWithProvisionalNumbersWhenPrimaryOffline, false);
  assert.equal(host.dom.window.document.querySelector('[role="switch"][aria-label="Queue with provisional numbers while primary is offline"]').getAttribute('aria-checked'), 'false');
  assert.deepEqual(requests, [
    { queueWithProvisionalNumbersWhenPrimaryOffline: true },
    { queueWithProvisionalNumbersWhenPrimaryOffline: false },
  ]);

  failNext = true;
  toggle = wireToggle();
  const failedSave = toggle.click();
  assert.equal(host.state.settings.queueWithProvisionalNumbersWhenPrimaryOffline, true);
  const failedFlush = fireSaveTimer(host);
  await failedFlush;
  assert.equal(host.state.settings.queueWithProvisionalNumbersWhenPrimaryOffline, false);
  assert.equal(host.dom.window.document.querySelector('[role="switch"][aria-label="Queue with provisional numbers while primary is offline"]').getAttribute('aria-checked'), 'false');
  assert.equal(host.context.settingsSaveStatus().status, 'failed');
  void failedSave;
  host.dom.window.close();
});

test('both settings endpoints validate queuePollInterval before persistence', async () => {
  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    const liveConfig = makeConfig();
    writeConfig(liveConfig);
    resetConfigCacheForTests();
    const app = mount(liveConfig);
    const route = app.findRoute(method, path);

    for (const value of [5, 120]) {
      const response = await invoke(route, { queuePollInterval: value });
      assert.equal(response.statusCode, 200, `${method} ${path} accepts ${value}`);
      assert.equal(liveConfig.settings.queuePollInterval, value);
      assert.equal(readPersistedConfig().settings.queuePollInterval, value);
    }

    for (const value of [4, 121, 7.5, '', 'not-a-number']) {
      const response = await invoke(route, { queuePollInterval: value });
      assert.equal(response.statusCode, 400, `${method} ${path} rejects ${String(value)}`);
      assert.equal(liveConfig.settings.queuePollInterval, 120);
      assert.equal(readPersistedConfig().settings.queuePollInterval, 120);
    }
  }
});

test('both settings endpoints normalize provisional-number writes fail-closed', async () => {
  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    const liveConfig = makeConfig();
    writeConfig(liveConfig);
    resetConfigCacheForTests();
    const app = mount(liveConfig);
    const route = app.findRoute(method, path);

    for (const value of [true, false]) {
      const response = await invoke(route, { queueWithProvisionalNumbersWhenPrimaryOffline: value });
      assert.equal(response.statusCode, 200, `${method} ${path} accepts native ${String(value)}`);
      assert.equal(liveConfig.settings.queueWithProvisionalNumbersWhenPrimaryOffline, value);
      assert.equal(readPersistedConfig().settings.queueWithProvisionalNumbersWhenPrimaryOffline, value);
    }

    for (const value of ['true', 1, {}, []]) {
      const response = await invoke(route, { queueWithProvisionalNumbersWhenPrimaryOffline: value });
      assert.equal(response.statusCode, 200, `${method} ${path} handles ${String(value)}`);
      assert.equal(liveConfig.settings.queueWithProvisionalNumbersWhenPrimaryOffline, false);
      assert.equal(readPersistedConfig().settings.queueWithProvisionalNumbersWhenPrimaryOffline, false);
    }
  }
});
