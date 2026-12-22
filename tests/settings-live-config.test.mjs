import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-settings-live-config-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { applyDiskConfigToLive, mountSettingsRoutes } = await import('../src/routes/settings.js');
const { resetConfigCacheForTests } = await import('../src/config.js');
const {
  beginMemtraceActivity,
  initializeMemtraceActivityInstrumentation,
  resetMemtraceActivityStateForTests,
} = await import('../src/memtrace-activity.js');

function makeDiskConfig(overrides = {}) {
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
      existingFlag: true,
      nested: { old: true },
    },
    claudeAuthMode: 'subscription',
    ...overrides,
  };
}

function writeDiskConfig(config) {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(join(tempOrbitDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  resetConfigCacheForTests();
}

function makeApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
    app[method] = (path, ...handlers) => {
      routes.push({ method: method.toUpperCase(), path, handlers });
    };
  }
  app.findRoute = (method, path) => routes.find((route) => (
    route.method === method && (route.path === path || (Array.isArray(route.path) && route.path.includes(path)))
  ));
  return app;
}

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

async function invokeRoute(route, body, { params = {}, query = {} } = {}) {
  const req = { body, params, query };
  const res = makeRes();
  for (const handler of route.handlers) {
    if (handler.length >= 3) {
      await new Promise((resolve) => handler(req, res, resolve));
    } else {
      await handler(req, res);
    }
  }
  return res;
}

function mountWithConfig(config) {
  const app = makeApp();
  const conflictState = new Map();
  mountSettingsRoutes({
    app,
    config,
    requireLocalhost: (_req, _res, next) => next(),
    conflictState,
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
  app.conflictState = conflictState;
  return app;
}

test.beforeEach(() => {
  resetConfigCacheForTests();
  resetMemtraceActivityStateForTests();
});

test.after(() => {
  resetConfigCacheForTests();
  rmSync(tempOrbitDir, { recursive: true, force: true });
});

test('both settings write routes preserve the custom review prompt and independent automatic tiers', async () => {
  writeDiskConfig(makeDiskConfig());
  const liveConfig = makeDiskConfig();
  const app = mountWithConfig(liveConfig);
  const initial = await invokeRoute(app.findRoute('POST', '/config/settings'), {
    deepReview: { promptOverride: 'My preferred rubric', runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription', auto: { high: true } },
  });
  assert.equal(initial.statusCode, 200);
  const updated = await invokeRoute(app.findRoute('PATCH', '/api/settings'), { deepReview: { auto: { ludicrous: true } } });
  assert.equal(updated.statusCode, 200);
  const loaded = await invokeRoute(app.findRoute('GET', '/config/settings'), {});
  assert.equal(loaded.payload.deepReview.promptOverride, 'My preferred rubric');
  assert.deepEqual(loaded.payload.deepReview.auto, { high: true, ludicrous: true });
  assert.equal(liveConfig.settings.deepReview.model, 'claude-test');
  const restored = await invokeRoute(app.findRoute('POST', '/config/settings'), { deepReview: { promptOverride: null } });
  assert.equal(restored.statusCode, 200);
  assert.equal(liveConfig.settings.deepReview.promptOverride, null);
  const defaults = await invokeRoute(app.findRoute('GET', '/api/reviews/defaults'), {});
  assert.ok(defaults.payload.prompt.length > 0);
  assert.notEqual(defaults.payload.prompt, 'My preferred rubric');
});

test('both settings write routes reject a model outside the selected Deep Review reviewer family', async () => {
  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    const diskConfig = makeDiskConfig();
    writeDiskConfig(diskConfig);
    const liveConfig = makeDiskConfig();
    const app = mountWithConfig(liveConfig);
    const response = await invokeRoute(app.findRoute(method, path), {
      deepReview: { runnerId: 'claude-code', model: 'gpt-invalid', authSource: 'subscription' },
    });
    assert.equal(response.statusCode, 400, `${method} ${path}`);
    assert.equal(response.payload.error, 'Select a Claude model.', `${method} ${path}`);
    assert.equal(liveConfig.settings.deepReview, undefined, `${method} ${path}`);
  }
});

test('POST /config/settings mirrors claudeAuthMode and settings to live config', async () => {
  writeDiskConfig(makeDiskConfig());
  const liveConfig = makeDiskConfig();
  const app = mountWithConfig(liveConfig);

  const res = await invokeRoute(app.findRoute('POST', '/config/settings'), {
    claudeAuthMode: 'api_key',
    existingFlag: false,
    postOnly: true,
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, { ok: true });
  assert.equal(liveConfig.claudeAuthMode, 'api_key');
  assert.equal(liveConfig.settings.existingFlag, false);
  assert.equal(liveConfig.settings.postOnly, true);
});

test('PATCH /api/settings mirrors claudeAuthMode and settings to live config', async () => {
  writeDiskConfig(makeDiskConfig());
  const liveConfig = makeDiskConfig();
  const app = mountWithConfig(liveConfig);

  const res = await invokeRoute(app.findRoute('PATCH', '/api/settings'), {
    claudeAuthMode: 'api_key',
    patchOnly: true,
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, { ok: true });
  assert.equal(liveConfig.claudeAuthMode, 'api_key');
  assert.equal(liveConfig.settings.existingFlag, true);
  assert.equal(liveConfig.settings.patchOnly, true);
});

test('optimization proxy settings persist explicit loopback-only protocol endpoints', async () => {
  writeDiskConfig(makeDiskConfig());
  const liveConfig = makeDiskConfig();
  const app = mountWithConfig(liveConfig);
  const optimizationProxy = {
    enabled: true,
    anthropicBaseUrl: 'http://127.0.0.1:4100/',
    openaiBaseUrl: 'http://localhost:4200/v1/',
  };

  const saved = await invokeRoute(app.findRoute('PATCH', '/api/settings'), { optimizationProxy });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(liveConfig.settings.optimizationProxy, {
    enabled: true,
    anthropicBaseUrl: 'http://127.0.0.1:4100',
    openaiBaseUrl: 'http://localhost:4200/v1',
  });

  const loaded = await invokeRoute(app.findRoute('GET', '/config/settings'), {});
  assert.equal(loaded.statusCode, 200);
  assert.deepEqual(loaded.payload.optimizationProxy, liveConfig.settings.optimizationProxy);
});

test('settings read exposes an explicit disabled optimization proxy shape when unset', async () => {
  writeDiskConfig(makeDiskConfig());
  const app = mountWithConfig(makeDiskConfig());
  const loaded = await invokeRoute(app.findRoute('GET', '/config/settings'), {});
  assert.equal(loaded.statusCode, 200);
  assert.deepEqual(loaded.payload.optimizationProxy, {
    enabled: false,
    anthropicBaseUrl: null,
    openaiBaseUrl: null,
  });
});

test('both settings write routes reject non-loopback optimization proxy hosts', async () => {
  for (const [method, path] of [['POST', '/config/settings'], ['PATCH', '/api/settings']]) {
    const diskConfig = makeDiskConfig();
    writeDiskConfig(diskConfig);
    const liveConfig = makeDiskConfig();
    const app = mountWithConfig(liveConfig);
    const response = await invokeRoute(app.findRoute(method, path), {
      optimizationProxy: {
        enabled: true,
        anthropicBaseUrl: 'https://proxy.example.com',
        openaiBaseUrl: null,
      },
    });
    assert.equal(response.statusCode, 400, `${method} ${path}`);
    assert.match(response.payload.error, /127\.0\.0\.1|localhost|\[::1\]/);
    assert.equal(liveConfig.settings.optimizationProxy, undefined);
  }
});

test('PATCH /api/settings normalizes autoUpdateMemtrace as a global setting', async () => {
  resetMemtraceActivityStateForTests();
  initializeMemtraceActivityInstrumentation({ searches: true, impactChecks: true });
  writeDiskConfig(makeDiskConfig());
  const liveConfig = makeDiskConfig();
  const app = mountWithConfig(liveConfig);

  let res = await invokeRoute(app.findRoute('PATCH', '/api/settings'), {
    autoUpdateMemtrace: 'true',
  });

  assert.equal(res.statusCode, 200);
  assert.equal(liveConfig.settings.autoUpdateMemtrace, false);
  assert.equal(liveConfig.projects?.orbit?.settings?.autoUpdateMemtrace, undefined);

  res = await invokeRoute(app.findRoute('PATCH', '/api/settings'), {
    autoUpdateMemtrace: true,
  });

  assert.equal(res.statusCode, 200);
  assert.equal(liveConfig.settings.autoUpdateMemtrace, true);
  assert.equal(liveConfig.projects?.orbit?.settings?.autoUpdateMemtrace, undefined);
});

test('PATCH /api/settings revalidates enable while always allowing disable', async () => {
  resetMemtraceActivityStateForTests();
  initializeMemtraceActivityInstrumentation({ searches: true, impactChecks: true });
  const finishSearch = beginMemtraceActivity('search');
  const liveConfig = makeDiskConfig({ settings: { existingFlag: true, autoUpdateMemtrace: false } });
  writeDiskConfig(liveConfig);
  const app = mountWithConfig(liveConfig);

  let res = await invokeRoute(app.findRoute('PATCH', '/api/settings'), { autoUpdateMemtrace: true });
  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.activeSearches, 1);
  assert.equal(liveConfig.settings.autoUpdateMemtrace, false);

  liveConfig.settings.autoUpdateMemtrace = true;
  writeDiskConfig(liveConfig);
  res = await invokeRoute(app.findRoute('PATCH', '/api/settings'), { autoUpdateMemtrace: false });
  assert.equal(res.statusCode, 200);
  assert.equal(liveConfig.settings.autoUpdateMemtrace, false);
  finishSearch();
});

test('GET /api/settings/models/refresh completes for subscription Anthropic floor', async () => {
  writeDiskConfig(makeDiskConfig({ claudeAuthMode: 'subscription' }));
  const liveConfig = makeDiskConfig({ claudeAuthMode: 'subscription' });
  const app = mountWithConfig(liveConfig);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      anthropic: ['claude-opus-4-8'],
      openai: ['gpt-5.6-sol'],
      google: ['gemini-3.1-flash-lite'],
    }),
  });

  try {
    const res = await invokeRoute(app.findRoute('GET', '/api/settings/models/refresh'), {});

    assert.equal(res.statusCode, 200);
    assert.ok(res.payload.modelLists.anthropic.includes('claude-opus-4-8'));
    assert.equal(res.payload.modelState.anthropic.some((m) => m.id === 'claude-opus-4-8' && m.curated), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('system flags expose authoritative Memtrace auto-update activity state', () => {
  const source = readFileSync('src/server.js', 'utf8');

  assert.match(source, /autoUpdateMemtrace:\s*liveSystemConfig\.settings\?\.autoUpdateMemtrace === true/);
  assert.match(source, /autoUpdateMemtraceAvailable:\s*memtraceActivity\.idleDetectionReliable\s*&&\s*memtraceActivity\.idle/);
  assert.match(source, /\.\.\.getMemtraceActivityState\(\)/);
});

test('applyDiskConfigToLive preserves live claudeAuthMode when disk field is absent', () => {
  const liveConfig = makeDiskConfig({ claudeAuthMode: 'subscription' });
  const diskConfig = makeDiskConfig({ settings: { fromDisk: true } });
  delete diskConfig.claudeAuthMode;

  applyDiskConfigToLive(diskConfig, liveConfig);

  assert.equal(liveConfig.claudeAuthMode, 'subscription');
  assert.deepEqual(liveConfig.settings, { fromDisk: true });
});

test('DELETE /config/project/:project removes live and disk config without ReferenceError', async () => {
  writeDiskConfig(makeDiskConfig({
    projects: {
      orbit: { path: 'C:\\Sivants Projects\\Orbit', display_name: 'Orbit' },
      qubic: { path: 'C:\\Sivants Projects\\Qubic', display_name: 'Qubic' },
    },
    projectOrder: ['orbit', 'qubic'],
    windowLayout: {
      activeWindowId: 'main',
      windows: [
        { id: 'main', tabs: [{ type: 'project-detail', project: 'qubic' }] },
        { id: 'next', tabs: [{ type: 'project-detail', project: 'orbit' }] },
      ],
    },
    pdTabConfigs: {
      qubic: { active: 'settings' },
      orbit: { active: 'settings' },
    },
  }));
  const liveConfig = makeDiskConfig({
    projects: {
      orbit: { path: 'C:\\Sivants Projects\\Orbit', display_name: 'Orbit' },
      qubic: { path: 'C:\\Sivants Projects\\Qubic', display_name: 'Qubic' },
    },
    projectOrder: ['orbit', 'qubic'],
  });
  const app = mountWithConfig(liveConfig);
  app.conflictState.set('qubic', { status: 'dirty', files: ['file.txt'], checkedAt: '2026-07-08T00:00:00.000Z' });

  const res = await invokeRoute(
    app.findRoute('DELETE', '/config/project/:project'),
    {},
    { params: { project: 'qubic' } },
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, { ok: true });
  assert.equal(liveConfig.projects.qubic, undefined);
  assert.deepEqual(liveConfig.projectOrder, ['orbit']);
  assert.equal(app.conflictState.has('qubic'), false);

  const diskConfig = JSON.parse(readFileSync(join(tempOrbitDir, 'config.json'), 'utf8'));
  assert.equal(diskConfig.projects.qubic, undefined);
  assert.deepEqual(diskConfig.projectOrder, ['orbit']);
  assert.equal(diskConfig.pdTabConfigs.qubic, undefined);
  assert.equal(
    diskConfig.windowLayout.windows.some((win) => win.tabs?.some((tab) => tab.project === 'qubic')),
    false,
  );
});
