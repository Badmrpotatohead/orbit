// Prompt #7206 — built-in model tier profiles ('All Claude', 'Budget Mix') are
// no longer auto-seeded, all saved presets are freely editable/deletable, and a
// one-time migration cleans up any legacy read_only rows plus an activeProfile
// setting that pointed at one of them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testDir = join(tmpdir(), `orbit-model-tier-profiles-7206-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir, projects: {}, settings: {} }), 'utf8');
process.env.ORBIT_CONFIG_DIR = testDir;

// Plain (non-cache-busted) import so this is the SAME module instance that
// src/routes/settings.js's own `import { getDb } from '../queue.js'` resolves to.
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const { loadConfig, mutateConfig } = await import('../src/config.js');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function makeApp() {
  const routes = new Map();
  const app = {
    get(path, ...args) { routes.set(`GET ${path}`, args.at(-1)); },
    post(path, ...args) { routes.set(`POST ${path}`, args.at(-1)); },
    put(path, ...args) { routes.set(`PUT ${path}`, args.at(-1)); },
    patch(path, ...args) { routes.set(`PATCH ${path}`, args.at(-1)); },
    delete(path, ...args) { routes.set(`DELETE ${path}`, args.at(-1)); },
  };
  mountSettingsRoutes({
    app,
    config: {},
    requireLocalhost: (_req, _res, next) => next(),
    broadcastDeployEvent: () => {},
    syncProjectsFromDisk: () => {},
    getRemoteMcpDevBypassStatus: () => false,
    resolveSivantsJwt: () => null,
    resolveCodexBinary: () => null,
    resolveGeminiBinary: () => null,
    antigravityHealthCheck: async () => ({ ok: true }),
    getClaudePath: () => null,
    getClaudeCliFound: () => false,
    normalizePromptReviewSettings: (v) => v,
    normalizePromptReviewModel: (v) => v,
    PROMPT_REVIEW_KEY_SERVICE: 'gemini',
    __dirname: new URL('../src', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'),
  });

  const invoke = (method, path, { body = {}, params = {} } = {}) => {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `missing route ${method} ${path}`);
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        payload: undefined,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.payload = payload; resolve(this); return this; },
      };
      Promise.resolve(handler({ body, params, ip: '127.0.0.1', headers: {} }, res)).catch((err) => {
        res.statusCode = 500;
        res.payload = { error: err.message };
        resolve(res);
      });
    });
  };

  return { invoke };
}

test('database initialization does not seed built-in model tier profiles', () => {
  const rows = db.prepare(`SELECT name, read_only FROM model_profiles`).all();
  assert.equal(rows.some((r) => r.name === 'All Claude'), false, 'All Claude must not be seeded');
  assert.equal(rows.some((r) => r.name === 'Budget Mix'), false, 'Budget Mix must not be seeded');
  assert.equal(rows.some((r) => r.read_only === 1), false, 'no row should be marked read_only');
});

test('custom model tier profiles can be saved, applied, updated, and deleted', async () => {
  const { invoke } = makeApp();

  const saveRes = await invoke('POST', '/config/model-tier-profiles', {
    body: { name: 'My Custom Preset', config: { low: { provider: 'anthropic', model: 'claude-haiku-4-5' } } },
  });
  assert.equal(saveRes.statusCode, 200);
  assert.equal(saveRes.payload.ok, true);
  assert.equal(saveRes.payload.profile.read_only, false);
  const id = saveRes.payload.profile.id;

  const applyRes = await invoke('POST', '/config/model-tier-profiles/:id/apply', {
    params: { id: String(id) },
  });
  assert.equal(applyRes.statusCode, 200);
  assert.equal(applyRes.payload.ok, true);
  assert.equal(loadConfig().settings.activeProfile, 'My Custom Preset');

  const updateRes = await invoke('PUT', '/config/model-tier-profiles/:id', {
    params: { id: String(id) },
    body: { config: { low: { provider: 'anthropic', model: 'claude-sonnet-4-6' } } },
  });
  assert.equal(updateRes.statusCode, 200, 'saved (non-built-in) profiles must be updatable');
  assert.equal(updateRes.payload.profile.config.low.model, 'claude-sonnet-4-6');

  const deleteRes = await invoke('DELETE', '/config/model-tier-profiles/:id', {
    params: { id: String(id) },
  });
  assert.equal(deleteRes.statusCode, 200, 'saved (non-built-in) profiles must be deletable');
  assert.equal(deleteRes.payload.ok, true);
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM model_profiles WHERE id = ?`).get(id).c, 0);
});

test('legacy built-in profiles are removed on startup and a stale activeProfile setting is cleared', async () => {
  db.prepare(`INSERT INTO model_profiles (name, config, read_only) VALUES (?, ?, 1)`).run(
    'All Claude',
    JSON.stringify({ low: { provider: 'anthropic', model: 'claude-haiku-4-5' } }),
  );
  mutateConfig((config) => {
    config.settings = config.settings || {};
    config.settings.activeProfile = 'All Claude';
  });
  assert.equal(loadConfig().settings.activeProfile, 'All Claude');
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM model_profiles WHERE read_only = 1`).get().c, 1);

  // Fresh module instance re-runs the startup migration against the same
  // underlying queue.db file (paths.js is a singleton, so it points at the
  // same physical database as the plain `queue` import above).
  const reImportedQueue = await import(`../src/queue.js?model-tier-profiles-7206-cleanup=${randomUUID()}`);
  await reImportedQueue.initQueue();
  const freshDb = reImportedQueue.getDb();

  assert.equal(freshDb.prepare(`SELECT COUNT(*) AS c FROM model_profiles WHERE read_only = 1`).get().c, 0);
  assert.equal(freshDb.prepare(`SELECT COUNT(*) AS c FROM model_profiles WHERE name = 'All Claude'`).get().c, 0);
  assert.equal(loadConfig().settings.activeProfile, undefined, 'activeProfile referencing a removed built-in must be cleared');
});
