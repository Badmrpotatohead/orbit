import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-qubic-install-guard-'));
const tempProjectsRoot = mkdtempSync(join(tmpdir(), 'orbit-qubic-projects-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;
process.env.GIT_CONFIG_GLOBAL = join(tempOrbitDir, 'fixture-gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_COUNT = '0';
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Fixture User\n email = fixture@example.invalid\n[core]\n hooksPath = /dev/null\n');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(tempOrbitDir, 'config.json');

function seedConfig(overrides = {}) {
  const cfg = {
    projects: {},
    projectsRoot: tempProjectsRoot,
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
    },
    ...overrides,
  };
  cfg.settings = {
    onboardingPath: 'guided',
    onboardingMilestones: {},
    ...(overrides.settings || {}),
  };
  cfg.projects = overrides.projects || {};
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  // loadConfig() caches on a time window and returns before its signature check,
  // so a direct write is invisible to the next test without an explicit reset.
  resetConfigCacheForTests();
  return cfg;
}

function readConfig() {
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers); },
  };
}

function makeJsonRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function invokeRoute(app, method, path, body = {}, headers = {}) {
  const handlers = app.routes.get(`${method} ${path}`);
  assert.ok(handlers, `missing route ${method} ${path}`);
  const handler = handlers[handlers.length - 1];
  const req = { body, headers };
  const res = makeJsonRes();
  await handler(req, res);
  return res;
}

const { mountOnboardingRoutes } = await import('../src/routes/onboarding.js');
const { loadConfig, saveConfig, resetConfigCacheForTests } = await import('../src/config.js');
const { mintOnboardingPathChoiceNonce } = await import('../src/apollo/bindings/operate.js');
const {
  deriveGuidedOnboardingReality,
  transitionGuidedOnboardingState,
} = await import('../src/apollo/onboarding-state.js');

function mount() {
  const app = makeApp();
  const config = loadConfig();
  const mounted = mountOnboardingRoutes({
    app,
    config,
    pkg: {},
    requireLocalhost: (_req, _res, next) => next?.(),
    requireLocalhostOrToken: (_req, _res, next) => next?.(),
    broadcastDeployEvent: () => {},
    _resolveOnboardingTemplatePath: () => join(root, 'context', 'orbit-reference.md'),
    _VALID_ONBOARDING_PROVIDERS: new Set(),
    _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853', mcpUrl: 'http://localhost:4853/mcp-v2' }),
    getStartupVersion: () => 'test',
    __dirname: dirname(fileURLToPath(new URL('../src/server.js', import.meta.url))),
  });
  return { app, mounted };
}

test.after(() => {
  rmSync(tempOrbitDir, { recursive: true, force: true });
  rmSync(tempProjectsRoot, { recursive: true, force: true });
});

test('_installQubicProject refuses guided pre-affirmative unless explicitly allowed', async () => {
  seedConfig({
    settings: {
      onboardingPath: 'guided',
      apolloGuidedOnboarding: { version: 2, currentStep: 'qubic_create' },
      onboardingMilestones: {},
    },
  });
  const { mounted } = mount();

  const refused = await mounted.installQubicProject();
  assert.equal(refused.success, false);
  assert.equal(refused.reason, 'gated-until-qubic-create-affirmative');
  assert.equal(readConfig().projects.qubic, undefined);

  const allowed = await mounted.installQubicProject({ hiddenUntilBuilt: false, allowDuringGuidedCreate: true });
  assert.equal(allowed.success, true, JSON.stringify(allowed));
  assert.ok(readConfig().projects.qubic?.path);
  assert.ok(existsSync(readConfig().projects.qubic.path));
});

test('_installQubicProject still succeeds for power path', async () => {
  seedConfig({
    settings: {
      onboardingPath: 'power',
      onboardingMilestones: {},
    },
  });
  const { mounted } = mount();

  const result = await mounted.installQubicProject({ hiddenUntilBuilt: false });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(readConfig().projects.qubic.hiddenUntilBuilt, false);
});

test('_installQubicProject succeeds after guided qubic_create has passed', async () => {
  seedConfig({
    settings: {
      onboardingPath: 'guided',
      apolloGuidedOnboarding: { version: 2, currentStep: 'build_prompt_prepare' },
      onboardingMilestones: {},
    },
  });
  const { mounted } = mount();

  const result = await mounted.installQubicProject({ hiddenUntilBuilt: true });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(readConfig().projects.qubic.hiddenUntilBuilt, true);
});

test('HTTP guided path route records guided choice without registering Qubic', async () => {
  seedConfig({
    settings: {
      onboardingPath: null,
      onboardingMilestones: {},
    },
  });
  const { app, mounted } = mount();
  const sessionId = 'install-guard-guided';
  const nonce = mintOnboardingPathChoiceNonce(sessionId);

  const pathResult = await invokeRoute(
    app,
    'POST',
    '/api/onboarding/path',
    { path: 'guided', nonce },
    { cookie: `orbit_path_choice_session=${sessionId}` },
  );
  assert.equal(pathResult.statusCode, 200);
  assert.equal(pathResult.body.ok, true);

  let cfg = readConfig();
  assert.equal(cfg.projects.qubic, undefined);
  assert.equal(cfg.settings.onboardingPath, 'guided');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'opening');

  const installResult = await invokeRoute(app, 'POST', '/api/onboarding/install-qubic', {});
  assert.equal(installResult.statusCode, 200);
  assert.equal(installResult.body.success, false);
  assert.equal(installResult.body.reason, 'gated-until-qubic-create-affirmative');
  assert.equal(readConfig().projects.qubic, undefined);

  const created = await mounted.installQubicProject({ hiddenUntilBuilt: false, allowDuringGuidedCreate: true });
  assert.equal(created.success, true, JSON.stringify(created));
  cfg = readConfig();
  assert.ok(cfg.projects.qubic?.path);
  assert.equal(cfg.projects.qubic.hiddenUntilBuilt, false);
});

test('HTTP ensure-qubic route is removed and cannot perform a guided fallback install', () => {
  seedConfig({
    settings: {
      onboardingPath: 'guided',
      apolloGuidedOnboarding: { version: 2, currentStep: 'q1_vibe' },
      onboardingMilestones: {},
    },
  });
  const { app } = mount();

  assert.equal(app.routes.has('POST /api/onboarding/ensure-qubic'), false);
  assert.equal(readConfig().projects.qubic, undefined);
});

test('HTTP skipped path is rejected without completion or reveal mutation', async () => {
  seedConfig({
    projects: {
      qubic: {
        path: join(tempProjectsRoot, 'Qubic'),
        hiddenUntilBuilt: true,
      },
    },
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: { version: 2, currentStep: 'q1_vibe' },
    },
  });
  const { app } = mount();

  const result = await invokeRoute(app, 'POST', '/api/onboarding/path', { path: 'skipped' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.path, 'skipped');

  const cfg = readConfig();
  assert.equal(cfg.settings.onboardingPath, 'skipped');
  assert.equal(cfg.settings.onboardingMilestones.completedOnboarding, true);
});

test('config load archives a live guided state on a skipped completed install', () => {
  const liveState = { version: 2, currentStep: 'path_choice', answers: { vibe: null } };
  seedConfig({
    settings: {
      onboardingPath: 'skipped',
      onboardingComplete: true,
      onboardingMilestones: {},
      apolloGuidedOnboarding: liveState,
    },
  });

  const loaded = loadConfig();
  assert.equal(loaded.settings.apolloGuidedOnboarding, undefined);
  assert.deepEqual(loaded.settings.apolloGuidedOnboardingArchived, liveState);
  assert.equal(readConfig().settings.apolloGuidedOnboarding, undefined);
});

test('config load leaves an active guided install untouched', () => {
  const liveState = { version: 2, currentStep: 'q1_vibe', answers: { vibe: null } };
  seedConfig({
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: liveState,
    },
  });

  const loaded = loadConfig();
  assert.equal(loaded.settings.apolloGuidedOnboarding.currentStep, 'q1_vibe');
  assert.equal(loaded.settings.apolloGuidedOnboardingArchived, undefined);
});

test('user decline transitions path_choice to complete with durable evidence', () => {
  const cfg = seedConfig({
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: { version: 2, currentStep: 'path_choice' },
    },
  });
  const transition = transitionGuidedOnboardingState(cfg, 'complete', { source: 'user-decline' });
  assert.equal(transition.ok, true);
  assert.equal(transition.state.currentStep, 'complete');
  assert.equal(transition.state.stepEvidence.guided_tour_declined.met, true);
  assert.equal(cfg.settings.onboardingMilestones.completedOnboarding, true);
  assert.equal(deriveGuidedOnboardingReality(cfg, transition.state).currentStep, 'complete');

  saveConfig(cfg);
  // The assertion below is about what a RESTARTED app sees, and the archive step
  // runs in loadConfig()'s migration pipeline — which a warm cache skips entirely.
  resetConfigCacheForTests();
  const restarted = loadConfig();
  assert.equal(restarted.settings.apolloGuidedOnboarding, undefined);
  assert.equal(restarted.settings.apolloGuidedOnboardingArchived.stepEvidence.guided_tour_declined.met, true);
});

test('guided dismiss route archives state without touching the Qubic project', async () => {
  const qubicPath = join(tempProjectsRoot, 'Qubic-kept');
  mkdirSync(qubicPath, { recursive: true });
  seedConfig({
    projects: { qubic: { path: qubicPath } },
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: { version: 2, currentStep: 'q1_vibe' },
    },
  });
  const { app } = mount();
  const result = await invokeRoute(app, 'POST', '/api/onboarding/guided/dismiss', {});
  const cfg = readConfig();
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.ok, true);
  // Dismiss is a two-phase contract: the route completes the state and PRESERVES it
  // for diagnostics (hence archived:false), and the next config load archives it.
  assert.equal(result.body.archived, false);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'complete');
  assert.equal(cfg.settings.apolloGuidedOnboarding.guidedTourDeclined, true);

  resetConfigCacheForTests();
  const restarted = loadConfig();
  assert.equal(restarted.settings.apolloGuidedOnboarding, undefined);
  assert.equal(restarted.settings.apolloGuidedOnboardingArchived.currentStep, 'complete');

  assert.ok(existsSync(qubicPath));
  assert.equal(restarted.projects.qubic.path, qubicPath);
});
