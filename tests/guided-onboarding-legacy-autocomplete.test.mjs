// The legacy progressive-unlock checklist (#876) must not complete a guided onboarding.
//
// Live failure (~/.orbit-sandbox/orbit.log, 2026-10-07): the guided rail opened Image
// Studio for the app-icon step, enterImageStudioMode ticked generatedFirstIcon, that was
// the last unticked box, and obUnlockMilestone fired
//   [onboarding] complete: reason=foundation_setup_complete
// mid-step. That opened "How Orbit works" over Image Mode and closed the
// /api/onboarding/app-icon/receive gate (_isApolloPlannerOnboardingActive), so the
// heart that should have handed the icon to Apollo was silently refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

mkdirSync('.orbit/tmp', { recursive: true });
const fixture = mkdtempSync(resolve('.orbit/tmp/onboarding-legacy-'));
process.env.ORBIT_CONFIG_DIR = fixture;
const configPath = join(fixture, 'config.json');
const { loadConfig, saveConfig, resetConfigCacheForTests } = await import('../src/config.js');
const { mountOnboardingRoutes } = await import('../src/routes/onboarding.js');
const { transitionGuidedOnboardingState } = await import('../src/apollo/onboarding-state.js');
test.after(() => {
  resetConfigCacheForTests();
  rmSync(fixture, { recursive: true, force: true });
});

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const fnStart = dashboard.indexOf('async function obUnlockMilestone(');
const fnBody = dashboard.slice(fnStart, dashboard.indexOf('\n}\n', fnStart));
const code = fnBody.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

test('obUnlockMilestone leaves completion to the guided rail', () => {
  assert.notEqual(fnStart, -1);
  const gate = code.indexOf('if (_obIsGuidedUser()) return;');
  const fire = code.indexOf("_obFireComplete('foundation_setup_complete')");
  assert.notEqual(gate, -1, 'a guided user must never reach the legacy auto-complete');
  assert.notEqual(fire, -1);
  assert.ok(gate < fire, 'the guided gate must come before the completion call');
});

test('the milestone itself is still recorded for guided users', () => {
  const save = code.indexOf("fetch('/config/settings'");
  const gate = code.indexOf('if (_obIsGuidedUser()) return;');
  assert.ok(save !== -1 && save < gate, 'only the auto-complete is skipped, not the save');
});

function seed(step = 'app_icon_intro', path = 'guided') {
  writeFileSync(configPath, JSON.stringify({ projectsRoot: join(fixture, 'projects'), projects: { qubic: { hiddenUntilBuilt: true } },
    firstLaunchCompleted: false, settings: { onboardingPath: path, onboardingMilestones: {},
      apolloGuidedOnboarding: { version: 2, currentStep: step } } }));
  resetConfigCacheForTests();
}

function mount() {
  const routes = new Map();
  const events = [];
  const config = loadConfig();
  mountOnboardingRoutes({ app: {
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  }, config, pkg: {}, requireLocalhost() {}, requireLocalhostOrToken() {},
  broadcastDeployEvent(event) { events.push(event); }, getStartupVersion: () => 'test', __dirname: resolve('src') });
  return { config, events, invoke(path, reason) {
    const res = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(body) { this.body = body; } };
    routes.get(path)({ body: { reason } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body;
  } };
}

function dashboardFunction(name) {
  const start = dashboard.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return dashboard.slice(start, dashboard.indexOf('\n}\n', start) + 2);
}

function renderer(server) {
  const handlers = new Map();
  const requests = [];
  let howOrbitWorksOpened = 0;
  // Mission Control booted BEFORE Apollo chose a path in its separate window.
  const state = { settings: { onboardingMilestones: {
    queuedFirstPrompt: true, firstPromptShipped: true, firstApolloAction: true, builderStepCompleted: true,
  } }, onboarding: { pathChosen: null, milestones: {} } };
  const context = vm.createContext({ state, console,
    document: { body: { classList: { remove() {} } }, querySelectorAll: () => [] },
    _sseRouter: { on(name, handler) { handlers.set(name, handler); } },
    maybeOpenHowOrbitWorksAfterOnboardingComplete() { howOrbitWorksOpened++; },
    async fetch(url, options) {
      requests.push(url);
      const body = JSON.parse(options.body);
      if (url === '/config/settings') {
        const cfg = loadConfig();
        cfg.settings.onboardingMilestones = body.onboardingMilestones;
        saveConfig(cfg);
      } else if (url === '/api/onboarding/complete') {
        server.invoke(url, body.reason);
        for (const event of server.events.splice(0)) handlers.get(event.type)?.(event);
      }
      return { ok: true };
    },
  });
  const checklistStart = dashboard.indexOf('var OB_MILESTONES =');
  vm.runInContext(dashboard.slice(checklistStart, dashboard.indexOf('// ─── Onboarding Icon Generation', checklistStart)), context);
  for (const event of ['onboarding-path', 'onboarding-complete']) {
    const start = dashboard.indexOf(`_sseRouter.on('${event}',`);
    vm.runInContext(dashboard.slice(start, dashboard.indexOf('\n});', start) + 4), context);
  }
  return { state, requests, handlers, context, get howOrbitWorksOpened() { return howOrbitWorksOpened; } };
}

test('two windows: Apollo chooses guided after Mission Control loads, then app-icon milestone stays in the tour', async () => {
  seed('path_choice', null);
  const server = mount();
  const mc = renderer(server);
  assert.equal(mc.state.settings.onboardingPath, undefined);
  // Persist Apollo's choice and deliver its SSE event to the already-loaded window.
  seed();
  mc.handlers.get('onboarding-path')({ path: 'guided' });
  assert.equal(mc.state.settings.onboardingPath, 'guided');
  await vm.runInContext("obUnlockMilestone('generatedFirstIcon')", mc.context);
  assert.equal(mc.state.settings.onboardingMilestones.generatedFirstIcon, true);
  assert.equal(mc.requests.includes('/api/onboarding/complete'), false);
  assert.equal(loadConfig().settings.apolloGuidedOnboarding.currentStep, 'app_icon_intro');
  assert.equal(loadConfig().settings.onboardingMilestones.completedOnboarding, undefined);
  assert.equal(loadConfig().firstLaunchCompleted, false);
  assert.equal(mc.howOrbitWorksOpened, 0);
});

test('server protects an older Mission Control client that missed the path event entirely', async () => {
  seed('path_choice', null);
  const server = mount();
  const mc = renderer(server);
  seed();
  await vm.runInContext("obUnlockMilestone('generatedFirstIcon')", mc.context);
  // Unlike the synchronized case, this client really attempts legacy completion.
  assert.equal(mc.requests.includes('/api/onboarding/complete'), true);
  assert.equal(loadConfig().settings.onboardingMilestones.completedOnboarding, undefined);
  assert.equal(loadConfig().settings.apolloGuidedOnboarding.currentStep, 'app_icon_intro');
  assert.equal(server.config.firstLaunchCompleted, false);
  assert.equal(mc.howOrbitWorksOpened, 0);
});

test('legacy/unknown reasons are no-ops with a missing pointer or unfinished back-half step, without changing disk or runtime', () => {
  for (const step of [null, 'app_icon_intro', 'icons_embed', 'foundation_agent', 'foundation_mcp', 'foundation_import', 'foundation_orbit_doc']) {
    for (const reason of ['foundation_setup_complete', 'legacy_checklist_complete', undefined]) {
      seed(step);
      const server = mount();
      const beforeDisk = readFileSync(configPath, 'utf8');
      const beforeRuntime = JSON.stringify(server.config);
      assert.equal(server.invoke('/api/onboarding/complete', reason).noop, true);
      assert.equal(readFileSync(configPath, 'utf8'), beforeDisk);
      assert.equal(JSON.stringify(server.config), beforeRuntime);
      assert.equal(server.events.length, 0);
    }
  }
});

test('client recognizes both a path snapshot and an active guided state, and ignores completed states', () => {
  const isGuided = new Function('state', `${dashboardFunction('_obIsGuidedUser')}; return _obIsGuidedUser();`);
  assert.equal(isGuided({ onboarding: { pathChosen: 'guided' } }), true);
  assert.equal(isGuided({ settings: { apolloGuidedOnboarding: { currentStep: 'app_icon_intro' } } }), true);
  assert.equal(isGuided({ onboarding: { guidedState: { currentStep: 'app_icon_intro' } } }), true);
  assert.equal(isGuided({ settings: { apolloGuidedOnboarding: { currentStep: 'complete', completedOnboarding: true } } }), false);
  assert.equal(isGuided({ settings: { onboardingPath: 'guided', onboardingMilestones: { completedOnboarding: true } } }), false);
});

test('power path and explicit confirmed exits can still complete, idempotently', () => {
  for (const [path, reason] of [['power', 'foundation_setup_complete'], ['guided', 'exit_pill'], ['guided', 'user-dismissed'], ['guided', 'apollo_im_done_cta']]) {
    seed('app_icon_intro', path);
    const server = mount();
    assert.equal(server.invoke('/api/onboarding/complete', reason).noop, undefined);
    assert.equal(loadConfig().settings.onboardingMilestones.completedOnboarding, true);
    assert.equal(loadConfig().firstLaunchCompleted, true);
    assert.equal(server.events.filter(e => e.type === 'onboarding-complete').length, 1);
    assert.equal(server.invoke('/api/onboarding/complete', reason).noop, true);
    assert.equal(server.events.filter(e => e.type === 'onboarding-complete').length, 1);
  }
});

test('Stop the tour still completes through its own dismiss route', () => {
  seed();
  const server = mount();
  assert.equal(server.invoke('/api/onboarding/guided/dismiss').ok, true);
  const cfg = loadConfig();
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'complete');
  assert.equal(cfg.settings.apolloGuidedOnboarding.guidedTourDeclined, true);
  assert.equal(cfg.settings.onboardingMilestones.completedOnboarding, true);
  assert.equal(cfg.firstLaunchCompleted, true);
});

test('the real foundation finale completes through its own path, then the legacy route remains idempotent', () => {
  seed('foundation_orbit_doc');
  const server = mount();
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function _emitFoundationFinaleAndComplete(');
  const end = source.indexOf('\n  }', start) + 4;
  const context = vm.createContext({ saveConfig, transitionGuidedOnboardingState,
    broadcastDeployEvent(event) { server.events.push(event); }, _foundationCompletionText: () => 'Done' });
  vm.runInContext(source.slice(start, end), context);
  context._emitFoundationFinaleAndComplete(loadConfig());
  assert.equal(loadConfig().settings.apolloGuidedOnboarding.currentStep, 'complete');
  assert.equal(loadConfig().settings.onboardingMilestones.completedOnboarding, true);
  server.invoke('/api/onboarding/complete', 'foundation_setup_complete');
  assert.equal(loadConfig().firstLaunchCompleted, true);
  assert.equal(server.invoke('/api/onboarding/complete', 'foundation_setup_complete').noop, true);
});
