import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hostedFeatureAccess } from '../src/hosted-feature-access.js';
import { createInstallCounter } from '../src/install-count.js';
import { firstRunSetupDecision } from '../src/first-run-setup.js';

const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

test('local welcome completes setup with OAuth unreachable', async () => {
  const start = main.indexOf("ipcMain.handle('first-launch:choose-path'");
  const end = main.indexOf("ipcMain.handle('onboarding:detect-coding-agents'", start);
  const config = {};
  const helpers = main.slice(main.indexOf('async function _markReturningFirstLaunchComplete'), main.indexOf("ipcMain.handle('first-launch:returning-complete'"));
  let choose;
  new Function('ipcMain', '_mutateFirstLaunchConfig', 'setTimeout', `
    const ORBIT_TOS_VERSION='current', _savedJwtPresentForOnboarding=false, FIRST_LAUNCH_GUIDED_ONBOARDING=false;
    let _signInComplete = false;
    const _isFreshInstall = () => false, _isOnboardingInProgress = () => false;
    const _isCompletedOnboarding = cfg => cfg.firstLaunchCompleted;
    const startOAuth = () => { throw Error('OAuth is offline'); };
    ${helpers}
    ${main.slice(start, end)}
  `)({ handle: (_, handler) => { choose = handler; } }, async mutate => { mutate(config); return config; }, () => {});
  assert.equal((await choose(null, 'local', {})).ok, false);
  const result = await choose(null, 'local', { termsVersion: 'current' });
  assert.equal(result.ok, true);
  assert.equal(result.guidedOnboarding, false);
  assert.equal(config.firstLaunchCompleted, true);
  assert.equal(firstRunSetupDecision(config).show, true);
});

for (const feature of ['apollo', 'checks', 'remote', 'memtrace', 'pro']) {
  test(feature + ' prompts for an account and resumes with access', () => {
    assert.equal(hostedFeatureAccess(feature, false, {}).signIn, true);
    assert.equal(hostedFeatureAccess(feature, true, {}).allowed, true);
    assert.equal(hostedFeatureAccess(feature, true, { alphaAccessRequired: true }).allowed, feature === 'remote' ? true : undefined);
    assert.equal(hostedFeatureAccess(feature, false, undefined).signIn, undefined);
  });
}

test('paused purchases and missing licences are explained before sign-in', () => {
  assert.match(hostedFeatureAccess('pro', false, { purchasesPaused: true }).message, /paused/);
  assert.match(hostedFeatureAccess('memtrace', false, { memtraceAvailable: false }).message, /unavailable/);
});

test('startup count sends only the random install ID, version and OS, once per start', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-count-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let enabled = true;
  const requests = [];
  const options = {
    idPath: join(dir, 'id'), enabled: () => enabled, api: 'http://localhost', os: 'win32', version: '1.2.3',
    send: async (url, init) => { requests.push({ url, ...init }); return { ok: true }; },
  };
  const first = createInstallCounter(options);
  await Promise.all([first.start(), first.start()]);
  const id = readFileSync(options.idPath, 'utf8');
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(JSON.parse(requests[0].body), { installId: id, version: '1.2.3', os: 'win32' });
  assert.deepEqual(requests[0].headers, { 'Content-Type': 'application/json' });
  assert.equal(requests.length, 1);
  await first.link('test-account-token');
  assert.match(requests[1].url, /installs\/link$/);
  assert.deepEqual(JSON.parse(requests[1].body), { installId: id });
  await createInstallCounter(options).start();
  assert.equal(requests[2].body, requests[0].body);
  enabled = false;
  await first.link('disabled');
  await createInstallCounter(options).start();
  assert.equal(requests.length, 3);
});

test('a hosted AI request signs in once, checks account access again and resumes the caller', async () => {
  const source = main.slice(main.indexOf('async function checkHostedFeature('), main.indexOf("ipcMain.handle('sivants:checkHostedFeature'"));
  const actions = [];
  let token;
  const resolveFeature = new Function('hostedFeatureAccess', '_getSivantsVaultKey', 'fetch', 'dialog', 'startOAuth', `
    const SIVANTS_API = 'http://localhost', win = {}, ORBIT_TOS_VERSION = 'test';
    ${source.replace("const { hostedFeatureAccess } = await import('../src/hosted-feature-access.js');", '')}
    return resolveHostedFeature;
  `)(hostedFeatureAccess, async () => token,
    async (_, init) => {
      actions.push(init.headers.Authorization ? 'check signed in' : 'check anonymous');
      return { ok: true, json: async () => ({}) };
    },
    { showMessageBox: async (_, options) => { actions.push(options.message); return { response: 0 }; } },
    async () => { actions.push('sign in'); token = 'test-token'; return { ok: true }; });
  assert.equal(await resolveFeature('apollo'), true);
  assert.deepEqual(actions, ['check anonymous', 'Sign in to use this', 'sign in', 'check signed in']);
  actions.length = 0;
  assert.equal(await resolveFeature('apollo'), true);
  assert.deepEqual(actions, ['check signed in']);
});
