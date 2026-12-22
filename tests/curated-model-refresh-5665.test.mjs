import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-curated-model-refresh-5665-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const { STABLE_ANTIGRAVITY_MODELS } = await import('../src/shared/gemini-models.js');

function makeConfig() {
  return {
    port: 4853,
    global_context_dir: join(tempOrbitDir, 'global'),
    projects: {},
    settings: {},
    claudeAuthMode: 'subscription',
  };
}

function makeApp() {
  const routes = [];
  return {
    get(path, ...handlers) { routes.push({ method: 'GET', path, handlers }); },
    post() {}, patch() {}, put() {}, delete() {},
    findRoute(method, path) { return routes.find((route) => route.method === method && route.path === path); },
  };
}

function mountWithConfig(config) {
  const app = makeApp();
  mountSettingsRoutes({
    app, config, requireLocalhost: (_req, _res, next) => next(), conflictState: new Map(),
    broadcastDeployEvent: () => {}, syncProjectsFromDisk: () => {},
    getRemoteMcpDevBypassStatus: () => false, resolveSivantsJwt: () => null,
    resolveCodexBinary: () => null, antigravityHealthCheck: async () => true,
    getClaudePath: () => null, getClaudeCliFound: () => false,
    normalizePromptReviewSettings: () => ({}), normalizePromptReviewModel: (model) => model,
    PROMPT_REVIEW_KEY_SERVICE: 'prompt-review', __dirname: join(process.cwd(), 'src'),
  });
  return app;
}

async function invokeRefresh(app) {
  const route = app.findRoute('GET', '/api/settings/models/refresh');
  const res = { statusCode: 200, payload: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.payload = payload; } };
  for (const handler of route.handlers) {
    if (handler.length >= 3) await new Promise((resolve) => handler({}, res, resolve));
    else await handler({}, res);
  }
  return res;
}

test.after(() => rmSync(tempOrbitDir, { recursive: true, force: true }));

test('refresh makes remote curated AGY and catalog-only provider models selectable while preserving the AGY stable floor', async () => {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(join(tempOrbitDir, 'config.json'), JSON.stringify(makeConfig()), 'utf8');
  const app = mountWithConfig(makeConfig());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({
    antigravity: ['gemini-remote-5665'],
    minimax: ['minimax-remote-5665'],
    xai: ['grok-remote-5665'],
    zhipu: ['glm-remote-5665'],
  }) });

  try {
    const res = await invokeRefresh(app);
    assert.equal(res.statusCode, 200);
    for (const [provider, id] of Object.entries({
      antigravity: 'gemini-remote-5665', minimax: 'minimax-remote-5665', xai: 'grok-remote-5665', zhipu: 'glm-remote-5665',
    })) {
      assert.ok(res.payload.modelLists[provider].includes(id), `${provider} response list`);
      assert.equal(res.payload.modelState[provider].some((model) => model.id === id && model.curated && model.enabled), true, `${provider} selectable state`);
    }
    for (const id of STABLE_ANTIGRAVITY_MODELS) {
      assert.ok(res.payload.modelLists.antigravity.includes(id), `stable AGY floor includes ${id}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
