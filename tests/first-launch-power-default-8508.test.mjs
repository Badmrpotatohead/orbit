// #8508 — a fresh install's "First time here" sign-in takes the existing skip
// path by default: sign-in and terms still run, then Orbit lands on the normal
// dashboard with no guided Apollo onboarding and no Qubic demo project.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const main = await readFile(new URL('../electron/main.js', import.meta.url), 'utf8');
const preload = await readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8');

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} is present`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `${endMarker} end marker is present`);
  return source.slice(start, end);
}

function mainCompletionHelpers() {
  const completed = block(main, 'function _isCompletedOnboarding', '/**');
  const inProgress = block(main, 'function _isOnboardingInProgress', '/**');
  const fresh = block(main, 'function _isFreshInstall', 'function _shouldStartProviderSignInAsFirstTime');
  const markComplete = block(main, 'async function _markReturningFirstLaunchComplete', 'async function _installReturningQubic');
  const firstTime = block(main, 'async function _completeFirstTimeFirstLaunchWithoutGuide', "ipcMain.handle('first-launch:returning-complete'");
  const factory = new Function('_mutateFirstLaunchConfig', `
    ${completed}
    ${inProgress}
    ${fresh}
    ${markComplete}
    ${firstTime}
    return { _isCompletedOnboarding, _isOnboardingInProgress, _isFreshInstall, _completeFirstTimeFirstLaunchWithoutGuide };
  `);
  return factory;
}

test('guided first-launch onboarding is off by default and exposed to the overlay', () => {
  assert.match(main, /const FIRST_LAUNCH_GUIDED_ONBOARDING = false;/);
  const state = block(main, 'function _getFirstLaunchState', 'function _sendFirstLaunchReady');
  assert.match(state, /guidedOnboarding: FIRST_LAUNCH_GUIDED_ONBOARDING/);
});

test('fresh install first-time sign-in completes through the skip path without Qubic', async () => {
  let cfg = {}; // fresh install: nothing recorded yet
  const helpers = mainCompletionHelpers()(async (mutator) => { mutator(cfg); return cfg; });
  assert.equal(helpers._isFreshInstall(cfg, true), true);

  const result = await helpers._completeFirstTimeFirstLaunchWithoutGuide();
  assert.equal(result.firstLaunchAttempted, true);
  assert.equal(result.firstLaunchCompleted, true);
  assert.equal(result.firstLaunchPath, 'first_time');
  assert.equal(result.firstLaunchHandoffPending, false, 'no Apollo focus handoff is armed');
  assert.equal(result.settings.onboardingComplete, true);
  assert.equal(result.settings.onboardingPath, 'skipped', 'not "power", which still runs Apollo foundation steps');
  assert.equal(result.settings.onboardingMilestones.completedOnboarding, true);
  assert.equal(result.projects, undefined, 'no Qubic project is registered');
  assert.equal(helpers._isCompletedOnboarding(result), true);
  assert.equal(helpers._isOnboardingInProgress(result), false);
  assert.equal(helpers._isFreshInstall(result, true), false, 'next launch shows no first-launch overlay');

  const firstTime = block(main, 'async function _completeFirstTimeFirstLaunchWithoutGuide', "ipcMain.handle('first-launch:returning-complete'");
  assert.doesNotMatch(firstTime, /_installReturningQubic|install-qubic/);
});

test('choose-path derives the account path after OAuth and before skip completion', () => {
  const handler = block(main, "ipcMain.handle('first-launch:choose-path'", "ipcMain.handle('onboarding:detect-coding-agents'");
  const oauth = handler.indexOf('startOAuth({ firstLaunch: true, provider, termsVersion })');
  const accountPath = handler.indexOf("oauthResult?.path === 'first_time'");
  const detection = handler.indexOf('_detectAndPersistCodingAgents');
  const guided = handler.indexOf('const guidedOnboarding = !localSetup && isFirstTime && FIRST_LAUNCH_GUIDED_ONBOARDING;');
  const completion = handler.indexOf('await _completeFirstTimeFirstLaunchWithoutGuide()');
  assert.ok(oauth > -1 && accountPath > -1 && detection > -1 && guided > -1 && completion > -1);
  assert.ok(oauth < accountPath && accountPath < guided && guided < completion, 'the account-derived path is known before completion');
  assert.ok(detection < completion, 'coding-agent detection still runs for first-time users');
  assert.match(handler, /if \(!oauthResult\?\.ok\) \{\s*return oauthResult/);
  assert.match(handler, /guidedOnboarding,\s*state:/);
  // The returning-complete fallback (already signed-in server session) honours the same default.
  const returning = block(main, "ipcMain.handle('first-launch:returning-complete'", "ipcMain.handle('first-launch:choose-path'");
  assert.match(returning, /options\?\.firstTime === true && !FIRST_LAUNCH_GUIDED_ONBOARDING/);
  assert.match(preload, /markReturningComplete: \(options\) => ipcRenderer\.invoke\('first-launch:returning-complete', options\)/);
});

test('sign-in overlay keeps the terms gate on its account-neutral button', () => {
  const signIn = block(dashboard, 'window.firstLaunchSignIn = async function firstLaunchSignIn', "document.getElementById('flo-panel-back')");
  assert.match(signIn, /if \(_tosBox && !_tosBox\.checked\)/);
  assert.ok(signIn.indexOf('_tosBox.checked') < signIn.indexOf('await _floPersistOnboardingConsent()'));
  assert.ok(signIn.indexOf('await _floPersistOnboardingConsent()') < signIn.indexOf('window.firstLaunchChoose(path, { provider, termsVersion: globalThis.ORBIT_TOS_VERSION })'));
  assert.ok(dashboard.includes("firstLaunchSignIn('local')"));
});

test('first-time sign-in never shows the guided reveal unless main opts in', async () => {
  const helper = block(dashboard, 'function _firstLaunchGuidedOnboarding', 'async function _firstLaunchContinueAfterSignedIn');
  const cont = block(dashboard, 'async function _firstLaunchContinueAfterSignedIn', 'window.firstLaunchChoose');
  const run = async (firstLaunchState) => {
    const calls = [];
    const window = {
      orbit: { firstLaunch: { markReturningComplete: async (opts) => { calls.push(['complete', opts]); } } },
      dismissFirstLaunchOverlay: () => calls.push(['dismiss']),
    };
    const fn = new Function('window', 'firstLaunchState', 'showFirstLaunchReveal', '_apolloRefreshOnboardingState', 'showOrbitGuideFromMain', 'openOnboardingQuickStartGuide', `
      let firstLaunchBusy = true;
      ${helper}
      ${cont}
      return _firstLaunchContinueAfterSignedIn;
    `)(
      window,
      firstLaunchState,
      () => calls.push(['reveal']),
      async () => { calls.push(['refresh']); },
      () => calls.push(['guide']),
      () => calls.push(['quickstart']),
    );
    await fn(true);
    return calls;
  };

  const powerDefault = await run({ firstLaunchPath: 'first_time' });
  assert.deepEqual(powerDefault.map(c => c[0]), ['complete', 'refresh', 'dismiss', 'guide']);
  assert.deepEqual(powerDefault[0][1], { firstTime: true });
  assert.ok(!powerDefault.some(c => c[0] === 'reveal'), 'no scripted Apollo reveal');

  const guidedOptIn = await run({ firstLaunchPath: 'first_time', guidedOnboarding: true });
  assert.deepEqual(guidedOptIn.map(c => c[0]), ['reveal']);

  const choose = block(dashboard, 'window.firstLaunchChoose = async function firstLaunchChoose', 'function _floUpdateConsentGate');
  assert.match(choose, /if \(isFirstTime && result\?\.guidedOnboarding === true\) showFirstLaunchReveal\(\);/);
  assert.doesNotMatch(choose, /if \(isFirstTime\) showFirstLaunchReveal\(\);/);

  const authComplete = block(dashboard, 'window.orbit?.sivants?.onAuthComplete?.(', 'window.orbit?.sivants?.onAuthFailed?.(');
  assert.match(authComplete, /firstLaunchPath: data\.path/);
  assert.doesNotMatch(authComplete, /dismissFirstLaunchOverlay|showFirstLaunchReveal/, 'choosePath owns final routing after durable completion');
});
