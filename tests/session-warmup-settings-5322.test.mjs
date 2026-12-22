import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-warmup-settings-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { mountSettingsRoutes, patchSessionWarmupAlarm } = await import('../src/routes/settings.js');

function baseConfig() {
  return {
    port: 4853,
    global_context_dir: join(tempOrbitDir, 'global'),
    projects: {},
    settings: { existingFlag: true, sessionWarmupAlarms: [] },
    claudeAuthMode: 'subscription',
  };
}

function writeConfig(config) {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(join(tempOrbitDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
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
  app.findRoute = (method, path) => routes.find((route) => route.method === method && route.path === path);
  return app;
}

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

async function invoke(route, body = {}, params = {}) {
  const req = { body, params, query: {}, headers: {} };
  const res = makeRes();
  for (const handler of route.handlers) {
    if (handler.length >= 3) await new Promise((resolve) => handler(req, res, resolve));
    else await handler(req, res);
  }
  return res;
}

function mount(config) {
  const app = makeApp();
  const events = [];
  mountSettingsRoutes({
    app,
    config,
    requireLocalhost: (_req, _res, next) => next(),
    conflictState: new Map(),
    broadcastDeployEvent: (event) => events.push(event),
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
  return { app, events };
}

const alarmInput = {
  label: 'Morning',
  enabled: true,
  providers: ['claude', 'codex'],
  days: ['mon', 'wed'],
  time: '07:00',
  recurring: true,
};

test.beforeEach(() => writeConfig(baseConfig()));
test.after(() => rmSync(tempOrbitDir, { recursive: true, force: true }));

test('targeted alarm CRUD validates, revisions material edits, persists, and broadcasts', async () => {
  const liveConfig = baseConfig();
  const { app, events } = mount(liveConfig);

  const created = await invoke(app.findRoute('POST', '/api/settings/session-warmup-alarms'), alarmInput);
  assert.equal(created.statusCode, 201);
  assert.equal(created.payload.alarm.revision, 1);
  assert.ok(created.payload.alarm.id);
  assert.ok(created.payload.alarm.nextRunAt);
  const id = created.payload.alarm.id;

  let patched = await invoke(
    app.findRoute('PATCH', '/api/settings/session-warmup-alarms/:id'),
    { label: 'Renamed' },
    { id },
  );
  assert.equal(patched.statusCode, 200);
  assert.equal(patched.payload.alarm.revision, 1, 'label-only edit is non-material');

  patched = await invoke(
    app.findRoute('PATCH', '/api/settings/session-warmup-alarms/:id'),
    { time: '08:30' },
    { id },
  );
  assert.equal(patched.payload.alarm.revision, 2);
  assert.equal(patched.payload.alarm.time, '08:30');

  const listed = await invoke(app.findRoute('GET', '/api/settings/session-warmup-alarms'));
  assert.equal(listed.payload.alarms.length, 1);
  assert.equal(listed.payload.alarms[0].revision, 2);
  assert.equal(liveConfig.settings.sessionWarmupAlarms[0].time, '08:30');
  assert.ok(events.every((event) => event.type === 'session-warmup-alarms:updated'));

  const removed = await invoke(app.findRoute('DELETE', '/api/settings/session-warmup-alarms/:id'), {}, { id });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(removed.payload.alarms, []);
  assert.deepEqual(readConfig().settings.sessionWarmupAlarms, []);
});

test('targeted POST rejects an invalid alarm without persisting it', async () => {
  const { app } = mount(baseConfig());
  const response = await invoke(app.findRoute('POST', '/api/settings/session-warmup-alarms'), {
    ...alarmInput,
    providers: [],
  });
  assert.equal(response.statusCode, 400);
  assert.deepEqual(readConfig().settings.sessionWarmupAlarms, []);
});

test('generic whole-settings saves cannot wipe or resurrect targeted alarm state', async () => {
  const liveConfig = baseConfig();
  const { app } = mount(liveConfig);
  const created = await invoke(app.findRoute('POST', '/api/settings/session-warmup-alarms'), alarmInput);
  const id = created.payload.alarm.id;

  await patchSessionWarmupAlarm(id, { enabled: false }, { expectedRevision: 1, liveConfig });
  assert.equal(readConfig().settings.sessionWarmupAlarms[0].enabled, false);

  const staleRendererCopy = [{ ...created.payload.alarm, enabled: true }];
  let saved = await invoke(app.findRoute('POST', '/config/settings'), {
    existingFlag: false,
    sessionWarmupAlarms: staleRendererCopy,
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(readConfig().settings.sessionWarmupAlarms[0].enabled, false);
  assert.equal(readConfig().settings.existingFlag, false);

  saved = await invoke(app.findRoute('PATCH', '/api/settings'), {
    anotherFlag: true,
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(readConfig().settings.sessionWarmupAlarms.length, 1, 'missing renderer key cannot wipe alarms');
  assert.equal(readConfig().settings.sessionWarmupAlarms[0].enabled, false);
});

test('internal completion mutation rejects a stale expected revision', async () => {
  const { app } = mount(baseConfig());
  const created = await invoke(app.findRoute('POST', '/api/settings/session-warmup-alarms'), alarmInput);
  const id = created.payload.alarm.id;
  await invoke(app.findRoute('PATCH', '/api/settings/session-warmup-alarms/:id'), { time: '09:00' }, { id });

  await assert.rejects(
    patchSessionWarmupAlarm(id, { enabled: false }, { expectedRevision: 1 }),
    (error) => error.statusCode === 409,
  );
  assert.equal(readConfig().settings.sessionWarmupAlarms[0].enabled, true);
  assert.equal(readConfig().settings.sessionWarmupAlarms[0].revision, 2);
});
