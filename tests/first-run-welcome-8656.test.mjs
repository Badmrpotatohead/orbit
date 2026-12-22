import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { resolveFirstLaunchAccountPath } from '../src/first-launch-account-path.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

test('welcome has one account-neutral action, required terms, and no alpha or crash-report choices', () => {
  const firstRun = dashboard.slice(dashboard.indexOf('FIRST-LAUNCH ONBOARDING OVERLAY'), dashboard.indexOf('</div>\n<script type="module">'));
  assert.match(firstRun, /Orbit is the project record your agents share\./);
  assert.match(firstRun, /Let's connect your agent — about 2 minutes\./);
  assert.match(firstRun, /id="first-launch-first-time"[\s\S]*?firstLaunchSignIn\('local'\)/);
  assert.doesNotMatch(firstRun, /First time here|I've used Orbit before|Alpha 0\.4|Alpha Tester Guide|Facebook|flo-consent-crash/);
  assert.match(firstRun, /id="flo-consent-tos"/);
  assert.match(firstRun, /data-community-link="discord"/);
  assert.match(dashboard, /_st2ToggleRow\('crashReportingConsent', 'Send crash reports'[\s\S]*?Off by default; takes effect on the next launch\.[\s\S]*?checked: s\.crashReportingConsent === true/);
  const persistConsent = dashboard.slice(dashboard.indexOf('async function _floPersistOnboardingConsent'), dashboard.indexOf('var _termsReacceptanceOpen'));
  assert.doesNotMatch(persistConsent, /crashReportingConsent/, 'welcome acceptance must not change the Settings default');
});

test('browser sign-in exposes an explanatory waiting state and cancel action', () => {
  assert.match(dashboard, /id="flo-signin-waiting"[\s\S]*?Finish signing in in your browser…[\s\S]*?id="flo-signin-cancel"/);
  assert.match(dashboard, /_setFirstLaunchSigninWaiting\(true\)[\s\S]*?firstLaunchChoose/);
  assert.match(dashboard, /flo-signin-cancel'[\s\S]*?abortOAuth/);
});

test('account age or explicit account status decides new versus returning', () => {
  const now = Date.parse('2026-12-02T12:05:00.000Z');
  assert.equal(resolveFirstLaunchAccountPath({ is_new_account: true, created_at: '2020-01-01T00:00:00Z' }, { now }), 'first_time');
  assert.equal(resolveFirstLaunchAccountPath({ is_new_account: false, created_at: '2026-12-02T12:04:59Z' }, { now }), 'returning');
  assert.equal(resolveFirstLaunchAccountPath({ created_at: '2026-12-02T12:01:00Z' }, { now }), 'first_time');
  assert.equal(resolveFirstLaunchAccountPath({ created_at: '2025-12-02T12:01:00Z' }, { now }), 'returning');
  assert.match(main, /startOAuth\(\{ firstLaunch: true, provider, termsVersion \}\)/);
  assert.match(main, /oauthResult\?\.path === 'first_time'/);
});

test('first-run coding-agent detection uses the worker-backed detector', () => {
  const start = main.indexOf('async function _detectAndPersistCodingAgents');
  const end = main.indexOf("ipcMain.handle('first-launch:get-state'", start);
  const block = main.slice(start, end);
  assert.match(block, /await _detectCodingAgentsOffThread\(\)/);
  assert.doesNotMatch(block, /:\s*detectInstalledCodingAgents\(\)/);
});
