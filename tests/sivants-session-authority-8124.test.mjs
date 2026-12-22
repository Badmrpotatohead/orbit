import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const relay = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing ${endMarker}`);
  return source.slice(start, end);
}

function getAccountHandler() {
  const registration = between(
    main,
    "ipcMain.handle('sivants:getAccount'",
    "ipcMain.handle('sivants:acceptTerms'",
  );
  const functionStart = registration.indexOf('async () => {');
  const registrationEnd = registration.lastIndexOf('\n});');
  assert.ok(functionStart >= 0 && registrationEnd > functionStart, 'getAccount handler must be extractable');
  return registration.slice(functionStart, registrationEnd + 2);
}

async function invokeGetAccount({ jwt, config = {}, account = {} } = {}) {
  const context = {
    Date,
    SIVANTS_API: 'https://api.example.test',
    _loadSivantsConfig: async () => config,
    _getSivantsVaultKey: async () => jwt,
    _normalizeSivantsAccount: (data, fallback = {}) => ({ ...fallback, ...data }),
    isTermsVersionOutdated: () => false,
    fetch: async () => ({ ok: true, json: async () => account }),
  };
  vm.runInNewContext(`let _getAccountCache = null; let _getAccountCacheAt = 0; handler = ${getAccountHandler()};`, context);
  return context.handler();
}

test('fresh config plus a vault JWT renders the account as signed in', async () => {
  const account = await invokeGetAccount({
    jwt: 'vault-jwt',
    config: { loggedIn: false },
    account: { email: 'fresh@example.test', name: 'Fresh User' },
  });

  assert.equal(account.loggedIn, true);
  assert.equal(account.account.loggedIn, true);
  assert.equal(account.email, 'fresh@example.test');
});

test('guided Qubic creation never saves its stale turn config after sign-in', async () => {
  const createStep = between(
    server,
    'let pendingGuidedQubicCreation = null;',
    'async function _explainVibeCodingStep',
  );
  assert.doesNotMatch(createStep, /saveConfig\(diskConfig\)/);
  let disk = { projects: { qubic: { path: '/qubic' } },
    settings: { onboardingPath: 'guided', apolloGuidedOnboarding: { sessionId: 'session', currentStep: 'qubic_create' } } };
  const staleTurn = structuredClone(disk);
  disk.sivants = { loggedIn: true, email: 'fresh@example.test' };
  const context = {
    normalizeApolloGuidedOnboardingState() {},
    persistGuidedOnboardingState(mutator) {
      const fresh = structuredClone(disk);
      const result = mutator(fresh); disk = fresh;
      return { ...result, diskConfig: fresh };
    },
    getGitCapability: async () => ({ ready: true }),
    retryProjectGitSetup: async () => ({ setupReady: true }),
    getProjectGitSetupStatus: async () => ({ setupReady: true }),
    transitionGuidedOnboardingState(cfg, step) { cfg.settings.apolloGuidedOnboarding.currentStep = step; },
    driveApolloOnboardingEvent() {}, _broadcastApolloGuidedState() {},
  };
  vm.runInNewContext(createStep, context);
  const result = await context._createGuidedQubicProjectStep(staleTurn);
  assert.equal(result.ok, true);
  assert.equal(disk.sivants.loggedIn, true);
  assert.equal(disk.sivants.email, 'fresh@example.test');
  assert.equal(disk.settings.apolloGuidedOnboarding.currentStep, 'qubic_play_vanilla');
});

test('onboarding auth completion refreshes Account and every session reader uses the vault authority', () => {
  const firstLaunchAuth = between(
    dashboard,
    'window.orbit?.sivants?.onAuthComplete?.((data) => {',
    'window.orbit?.sivants?.onAuthFailed?.((data) => {',
  );
  assert.match(firstLaunchAuth, /sivantsPanelInit\?\.\(\)\.catch\(\(\) => \{\}\)/);

  const accountHandler = getAccountHandler();
  assert.match(accountHandler, /const jwt = await _getSivantsVaultKey\('sivants-jwt'\)/);
  // A missing vault token is signed out before any cached profile is consulted.
  assert.match(accountHandler, /if \(!jwt\) \{[\s\S]*?_getAccountCache = null;[\s\S]*?return \{ loggedIn: false,/);
  assert.ok(accountHandler.indexOf("_getSivantsVaultKey('sivants-jwt')") < accountHandler.indexOf('return _getAccountCache;'));
  assert.doesNotMatch(accountHandler, /if \(!sivants\.loggedIn\)/);

  const tokenRoute = between(server, "app.get('/api/sivants/token'", "app.post('/api/sivants/manual-token'");
  assert.match(tokenRoute, /loggedIn: hasJwt/);

  const relayStart = between(relay, 'async function startRelay()', 'function stopRelay()');
  assert.match(relayStart, /getSecret\('sivants-jwt'\)/);
  assert.doesNotMatch(relayStart, /if \(!sivants\.loggedIn\)/);
});
