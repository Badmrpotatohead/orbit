import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = join(projectRoot, '.orbit-tmp');
mkdirSync(tempRoot, { recursive: true });
const tempOrbitDir = mkdtempSync(join(tempRoot, 'warmup-5342-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { mountSettingsRoutes, patchSessionWarmupAlarm } = await import('../src/routes/settings.js');
const { createSessionWarmupScheduler } = await import('../src/session-warmup-scheduler.js');

function baseConfig() {
  return {
    port: 4853,
    global_context_dir: join(tempOrbitDir, 'global'),
    projects: {},
    settings: { unrelatedSetting: 'before', sessionWarmupAlarms: [] },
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
  app.findRoute = (method, path) => routes.find(route => route.method === method && route.path === path);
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
    if (handler.length >= 3) await new Promise(resolve => handler(req, res, resolve));
    else await handler(req, res);
  }
  return res;
}

function mount(config, onEvent) {
  const app = makeApp();
  mountSettingsRoutes({
    app,
    config,
    requireLocalhost: (_req, _res, next) => next(),
    conflictState: new Map(),
    broadcastDeployEvent: onEvent,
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
    __dirname: join(projectRoot, 'src'),
  });
  return app;
}

function uiAlarmInput({ label = '', providers = ['claude'], days, time, recurring = true }) {
  // Mirrors sessionWarmupModalSubmit's client payload. Summary is deliberately absent.
  return { label, enabled: true, providers, days, time, recurring };
}

function localTime(year, month, day, hours, minutes) {
  return new Date(year, month - 1, day, hours, minutes, 0, 0);
}

function childProcess() {
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
}

test.beforeEach(() => writeConfig(baseConfig()));
test.after(() => rmSync(tempOrbitDir, { recursive: true, force: true }));

test('static alarm UI satisfies validation, escaping, targeted mutation, confirmation, and SSE contracts', () => {
  const source = readFileSync(join(projectRoot, 'src', 'dashboard.html'), 'utf8');
  const css = readFileSync(join(projectRoot, 'src', 'dashboard.css'), 'utf8');
  const exactCopy = 'Schedule a tiny ping before you usually start work so Claude, Codex, or Gemini is already active when you need it. Warmups run in a private scratch folder, never touch your projects, and never enter your work queue.';

  assert.ok(source.includes(exactCopy));
  assert.doesNotMatch(source, /Weekday subscription warmup/);
  assert.match(source, /_sessionWarmupRequest\('\/api\/settings\/session-warmup-alarms'\)/);
  assert.match(source, /method: editing \? 'PATCH' : 'POST'/);
  assert.match(source, /method: 'DELETE'/);
  assert.match(source, /body: JSON\.stringify\(\{ id: alarm\.id, revision: alarm\.revision, enabled:/);
  assert.match(source, /values\.providers\.length > 0 && values\.days\.length > 0/);
  assert.match(source, /id="session-warmup-modal-save"[^>]*disabled/);
  assert.match(source, /id="session-warmup-modal-error"[^>]*role="alert"/);
  assert.match(source, /catch \(error\) \{[\s\S]{0,260}errorEl\.textContent[\s\S]{0,220}sessionWarmupModalValidate\(\)/);
  assert.match(source, /event\.key !== 'Escape'[\s\S]{0,120}_sessionWarmupCloseModal\(\)/);
  assert.match(source, /window\.confirm\(`Delete/);
  assert.match(source, /aria-pressed=/);
  assert.match(source, /Uses this computer's local time/);
  assert.match(source, /_sessionWarmupAlarmSummary\(alarm\)/);
  assert.match(source, /<div class="sr-field-title">\$\{esc\(summary\)\}<\/div>/);
  assert.doesNotMatch(source, /summary:\s*_sessionWarmupAlarmSummary/);
  assert.match(source, /_sseRouter\.on\('session-warmup-alarms:updated'/);
  assert.match(source, /_sessionWarmupApplyAlarms\(evt\?\.alarms \|\| \[\]\)/);
  assert.match(css, /\.session-warmup-modal-overlay/);
  assert.match(css, /\.session-warmup-day\.is-selected/);
});

test('fully wired sandbox acceptance covers alarm API, scheduler, broadcast UI state, afternoon catch-up, model safety, and whole-settings isolation', async () => {
  const liveConfig = baseConfig();
  const events = [];
  let uiAlarms = [];
  const broadcast = event => {
    events.push(event);
    // Same live-update contract consumed by the dashboard SSE handler.
    if (event.type === 'session-warmup-alarms:updated') uiAlarms = structuredClone(event.alarms);
  };
  const app = mount(liveConfig, broadcast);
  const post = app.findRoute('POST', '/api/settings/session-warmup-alarms');

  const first = await invoke(post, uiAlarmInput({ label: '', days: ['mon'], time: '07:00' }));
  const second = await invoke(post, uiAlarmInput({ label: 'Tuesday start', days: ['tue'], time: '08:00' }));
  const oneTime = await invoke(post, uiAlarmInput({ providers: ['claude', 'codex'], days: ['wed'], time: '09:00', recurring: false }));
  const afternoon = await invoke(post, uiAlarmInput({ providers: ['gemini'], days: ['thu'], time: '15:00' }));
  assert.equal(first.statusCode, 201);
  assert.equal(second.statusCode, 201);
  assert.equal(oneTime.statusCode, 201);
  assert.equal(afternoon.statusCode, 201);
  assert.ok([first, second, oneTime, afternoon].every(response => !Object.hasOwn(response.payload.alarm, 'summary')));

  let date = localTime(2026, 7, 13, 7, 5); // Monday
  let status = { alarms: {} };
  const attempts = [];
  const modelState = {
    antigravity: [
      { id: 'claude-haiku-4-5', provider: 'antigravity', category: 'chat', curated: true, enabled: true, deprecated: false },
      { id: 'gemini-3.1-pro', provider: 'antigravity', category: 'chat', curated: true, enabled: true, deprecated: false },
    ],
  };
  const scheduler = createSessionWarmupScheduler({
    getSettings: () => ({ ...readConfig().settings, modelState }),
    readStatus: () => status,
    writeStatus: async next => { status = next; },
    patchAlarm: (id, patch, options) => patchSessionWarmupAlarm(id, patch, {
      ...options,
      liveConfig,
      broadcastDeployEvent: broadcast,
    }),
    spawnProvider: (provider, scratchDir, alarm, options) => {
      const child = childProcess();
      attempts.push({ provider, scratchDir, alarm, options, child });
      return child;
    },
    appendLog: () => {},
    logger: () => {},
    ensureScratchDir: () => {},
    scratchDir: join(tempOrbitDir, 'scratch'),
    now: () => date,
  });

  // 1. Two UI-created alarms sharing Claude retain independent occurrence keys.
  assert.equal(await scheduler.tick(), true);
  assert.equal(status.alarms[first.payload.alarm.id].providers.claude.state, 'in_flight');
  attempts.at(-1).child.emit('exit', 0, null);
  await Promise.resolve();
  await scheduler.whenIdle();
  date = localTime(2026, 7, 14, 8, 5); // Tuesday
  assert.equal(await scheduler.tick(), true);
  assert.equal(status.alarms[second.payload.alarm.id].providers.claude.state, 'in_flight');
  assert.notEqual(
    status.alarms[first.payload.alarm.id].providers.claude.occurrenceKey,
    status.alarms[second.payload.alarm.id].providers.claude.occurrenceKey,
  );
  attempts.at(-1).child.emit('exit', 0, null);
  await Promise.resolve();
  await scheduler.whenIdle();
  console.log('[acceptance-5342] 1 independent per-alarm occurrence state observed for shared Claude provider');

  // 2. Simulated near-future one-time firing auto-disables after both providers
  // succeed, and the broadcast-updated UI state changes without issuing a GET.
  date = localTime(2026, 7, 15, 9, 1); // Wednesday, one minute after scheduled time
  const beforeOneTimeAttempts = attempts.length;
  assert.equal(await scheduler.tick(), true);
  const oneTimeAttempts = attempts.slice(beforeOneTimeAttempts);
  assert.deepEqual(oneTimeAttempts.map(item => item.provider), ['claude', 'codex']);
  for (const attempt of oneTimeAttempts) attempt.child.emit('exit', 0, null);
  await Promise.resolve();
  await scheduler.whenIdle();
  assert.equal(readConfig().settings.sessionWarmupAlarms.find(alarm => alarm.id === oneTime.payload.alarm.id).enabled, false);
  assert.equal(uiAlarms.find(alarm => alarm.id === oneTime.payload.alarm.id).enabled, false);
  assert.ok(events.some(event => event.type === 'session-warmup-alarms:updated' && event.alarms.some(alarm => alarm.id === oneTime.payload.alarm.id && alarm.enabled === false)));
  console.log('[acceptance-5342] 2 one-time alarm disabled in broadcast-fed UI state after all providers succeeded');

  // 3 + 5. A 15:00 alarm is eligible in its catch-up window, and the actual
  // scheduler resolver never passes the cheaper non-Gemini id to Antigravity.
  date = localTime(2026, 7, 16, 15, 30); // Thursday afternoon
  const beforeAfternoonAttempts = attempts.length;
  assert.equal(await scheduler.tick(), true);
  const afternoonAttempts = attempts.slice(beforeAfternoonAttempts);
  assert.equal(afternoonAttempts.length, 1);
  assert.equal(afternoonAttempts[0].alarm.id, afternoon.payload.alarm.id);
  assert.equal(afternoonAttempts[0].options.model, 'gemini-3.1-pro');
  assert.notEqual(afternoonAttempts[0].options.model, 'claude-haiku-4-5');
  afternoonAttempts[0].child.emit('exit', 0, null);
  await Promise.resolve();
  await scheduler.whenIdle();
  console.log('[acceptance-5342] 3 afternoon 15:00 alarm fired inside catch-up window');
  console.log('[acceptance-5342] 5 Antigravity received Gemini-only model gemini-3.1-pro');

  // 4. Source-level verification of the production wiring: warmups go straight
  // to the provider CLI spawn layer and contain no queue, completion-log, or
  // Apollo-review call sites.
  const serverSource = readFileSync(join(projectRoot, 'src', 'server.js'), 'utf8');
  const wiringStart = serverSource.indexOf("const { startSessionWarmupScheduler }");
  const wiringEnd = serverSource.indexOf("log(`[session-warmup] scheduler failed to start", wiringStart);
  assert.ok(wiringStart > 0 && wiringEnd > wiringStart);
  const wiring = serverSource.slice(wiringStart, wiringEnd);
  assert.match(wiring, /spawnAgentCli\(prepareAgentCliSpawn/);
  assert.doesNotMatch(wiring, /queuePrompt|insertQueue|queue\.db|COMPLETION_LOG|apolloReview|runApollo|orbit_chat_send/);
  console.log('[acceptance-5342] 4 production warmup wiring bypasses queue rows, completion logs, and Apollo review calls');

  // 6. A stale renderer copy in an unrelated whole-settings save cannot wipe or
  // resurrect the targeted alarm state.
  const staleAlarms = structuredClone(oneTime.payload.alarms);
  const wholeSave = await invoke(app.findRoute('POST', '/config/settings'), {
    unrelatedSetting: 'after',
    sessionWarmupAlarms: staleAlarms,
  });
  assert.equal(wholeSave.statusCode, 200);
  const afterWholeSave = readConfig().settings;
  assert.equal(afterWholeSave.unrelatedSetting, 'after');
  assert.equal(afterWholeSave.sessionWarmupAlarms.length, 4);
  assert.equal(afterWholeSave.sessionWarmupAlarms.find(alarm => alarm.id === oneTime.payload.alarm.id).enabled, false);
  console.log('[acceptance-5342] 6 unrelated whole-settings save preserved all alarms and did not resurrect the one-time alarm');

  // PATCH concurrency contract used by edit/toggle: body id + current revision.
  const patchRoute = app.findRoute('PATCH', '/api/settings/session-warmup-alarms/:id');
  const stalePatch = await invoke(patchRoute, {
    id: first.payload.alarm.id,
    revision: 0,
    label: 'stale edit',
  }, { id: first.payload.alarm.id });
  assert.equal(stalePatch.statusCode, 409);
});
