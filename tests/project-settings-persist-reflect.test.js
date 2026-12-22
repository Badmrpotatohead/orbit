import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { mountSettingsRoutes } from '../src/routes/settings.js';

function makeHarness({ diskProjects = {}, saveShouldThrow = false } = {}) {
  const liveConfig = { projects: {} };
  let diskConfig = { projects: JSON.parse(JSON.stringify(diskProjects)) };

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
    config: liveConfig,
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
    _loadConfigOverride: () => JSON.parse(JSON.stringify(diskConfig)),
    _saveConfigOverride: saveShouldThrow
      ? async () => { throw new Error('disk write failed'); }
      : async (nextConfig) => { diskConfig = JSON.parse(JSON.stringify(nextConfig)); },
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
      Promise.resolve(handler({ body, params }, res)).catch((err) => {
        res.statusCode = 500;
        res.payload = { error: err.message };
        resolve(res);
      });
    });
  };

  return { liveConfig, invoke, getDiskConfig: () => JSON.parse(JSON.stringify(diskConfig)) };
}

function makeProjectRoot() {
  const base = join(process.cwd(), '.tmp-tests');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'orbit-settings-handoff-'));
}

function cleanupProjectRoot(root) {
  rmSync(root, { recursive: true, force: true });
}

test('missing project in diskConfig → 404, live config not mutated', async () => {
  const { liveConfig, invoke } = makeHarness({ diskProjects: {} });
  liveConfig.projects['ghost'] = { autoExecute: false };

  const res = await invoke('POST', '/projects/:slug/settings', {
    params: { slug: 'ghost' },
    body: { autoExecute: true },
  });

  assert.equal(res.statusCode, 404);
  assert.equal(res.payload.ok, false);
  assert.match(res.payload.error, /not found in persisted config/);
  // live config must not have been mutated
  assert.equal(liveConfig.projects['ghost'].autoExecute, false);
});

test('present project, disk write succeeds → 200, live config updated', async () => {
  const { liveConfig, invoke } = makeHarness({
    diskProjects: { myapp: { autoExecute: false } },
  });

  const res = await invoke('POST', '/projects/:slug/settings', {
    params: { slug: 'myapp' },
    body: { autoExecute: true, settings: { defaultTier: 'medium' } },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ok, true);
  // live config must now reflect the change
  assert.equal(liveConfig.projects['myapp'].autoExecute, true);
  assert.equal(liveConfig.projects['myapp'].settings?.defaultTier, 'medium');
});

test('project maxParallelSessions accepts only integer overrides from 1 through 5', async () => {
  const { liveConfig, invoke, getDiskConfig } = makeHarness({
    diskProjects: { myapp: {} },
  });

  const accepted = await invoke('POST', '/projects/:slug/settings', {
    params: { slug: 'myapp' },
    body: { settings: { maxParallelSessions: 5 } },
  });
  assert.equal(accepted.statusCode, 200);
  assert.equal(getDiskConfig().projects.myapp.settings.maxParallelSessions, 5);
  assert.equal(liveConfig.projects.myapp.settings.maxParallelSessions, 5);

  for (const value of [0, 6, 2.5, '3']) {
    const rejected = await invoke('POST', '/projects/:slug/settings', {
      params: { slug: 'myapp' },
      body: { settings: { maxParallelSessions: value } },
    });
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.payload.error, /integer from 1 to 5/i);
    assert.equal(getDiskConfig().projects.myapp.settings.maxParallelSessions, 5);
  }
});

test('findings briefing pilot accepts on/off/alternate and rejects unknown modes', async () => {
  const { liveConfig, invoke, getDiskConfig } = makeHarness({
    diskProjects: { myapp: {} },
  });

  for (const mode of ['on', 'off', 'alternate']) {
    const response = await invoke('POST', '/projects/:slug/settings', {
      params: { slug: 'myapp' },
      body: { settings: { 'findings.briefing': mode } },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(getDiskConfig().projects.myapp.settings['findings.briefing'], mode);
    assert.equal(liveConfig.projects.myapp.settings['findings.briefing'], mode);
  }

  const rejected = await invoke('POST', '/projects/:slug/settings', {
    params: { slug: 'myapp' },
    body: { settings: { 'findings.briefing': 'sometimes' } },
  });
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.payload.error, /on.*off.*alternate/i);
  assert.equal(getDiskConfig().projects.myapp.settings['findings.briefing'], 'alternate');
});

test('present project, disk write throws → 500, live config NOT mutated', async () => {
  const { liveConfig, invoke } = makeHarness({
    diskProjects: { myapp: { autoExecute: false } },
    saveShouldThrow: true,
  });

  const res = await invoke('POST', '/projects/:slug/settings', {
    params: { slug: 'myapp' },
    body: { autoExecute: true, settings: { defaultTier: 'high' } },
  });

  assert.equal(res.statusCode, 500);
  assert.match(res.payload.error, /config_error/);
  // live config must NOT have been touched
  assert.equal(liveConfig.projects['myapp'], undefined);
});

test('switching to override creates the project handoff default before persisting the mode', async () => {
  const root = makeProjectRoot();
  try {
    const { liveConfig, invoke, getDiskConfig } = makeHarness({
      diskProjects: {
        myapp: {
          path: root,
          display_name: 'My App',
          context_dir: 'context',
          handoffDefaultMode: 'inherit',
        },
      },
    });

    const res = await invoke('POST', '/projects/:slug/settings', {
      params: { slug: 'myapp' },
      body: { handoffDefaultMode: 'override' },
    });
    const handoffPath = join(root, 'context', 'handoff-default.md');

    assert.equal(res.statusCode, 200);
    assert.equal(existsSync(handoffPath), true);
    assert.match(readFileSync(handoffPath, 'utf8'), /^# My App — Handoff Default/m);
    assert.equal(getDiskConfig().projects.myapp.handoffDefaultMode, 'override');
    assert.equal(liveConfig.projects.myapp.handoffDefaultMode, 'override');
  } finally {
    cleanupProjectRoot(root);
  }
});

test('switching back to inherit preserves the existing project handoff file', async () => {
  const root = makeProjectRoot();
  try {
    const contextDir = join(root, 'context');
    mkdirSync(contextDir, { recursive: true });
    const handoffPath = join(contextDir, 'handoff-default.md');
    const custom = '# Custom project override\n\nNever delete this file on a mode toggle.\n';
    writeFileSync(handoffPath, custom, 'utf8');
    const { invoke, getDiskConfig } = makeHarness({
      diskProjects: {
        myapp: {
          path: root,
          display_name: 'My App',
          context_dir: 'context',
          handoffDefaultMode: 'override',
        },
      },
    });

    const res = await invoke('POST', '/projects/:slug/settings', {
      params: { slug: 'myapp' },
      body: { handoffDefaultMode: 'inherit' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(getDiskConfig().projects.myapp.handoffDefaultMode, 'inherit');
    assert.equal(readFileSync(handoffPath, 'utf8'), custom);
  } finally {
    cleanupProjectRoot(root);
  }
});
