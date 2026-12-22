import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  getGitHubSignInCapability,
  getGitHubSignInFailure,
} from '../src/auth/github-signin-surface.js';

test('GitHub sign-in is available through the hosted API without local OAuth credentials', async () => {
  const capability = await getGitHubSignInCapability({}, async () => {
    throw new Error('the hosted sign-in surface must not read the vault');
  });
  assert.deepEqual(capability, { available: true, missingKeys: [], reason: null });
});

test('GitHub sign-in failures expose a safe cause and incident reference only', () => {
  const secret = 'client-secret-value';
  const stack = 'at requireOauthEnv (/private/project/src/auth/github-oauth.js:52:3)';
  const result = getGitHubSignInFailure({
    stage: 'startup',
    incidentId: 'github-signin-incident-123',
    error: new Error(`${secret}\n${stack}`),
  });

  assert.match(result.error, /^GitHub sign-in could not start its local authorization listener/);
  assert.match(result.error, /use Google/);
  assert.match(result.error, /Reference ID: github-signin-incident-123/);
  assert.doesNotMatch(result.error, /client-secret-value|requireOauthEnv|private\/project|\bat\s/);
  assert.equal(result.referenceId, 'github-signin-incident-123');
});

test('mid-flow failures name the failed stage without returning raw details', () => {
  for (const [stage, expected] of [
    ['startup', 'start its local authorization listener'],
    ['github-authorization', 'complete GitHub authorization'],
    ['orbit-account', 'activate your Orbit account'],
    ['provisioning', 'finish setting up this machine'],
  ]) {
    const result = getGitHubSignInFailure({
      stage,
      incidentId: `github-signin-${stage}`,
    });
    assert.match(result.error, new RegExp(expected));
    assert.match(result.error, /use Google/);
    assert.doesNotMatch(result.error, /Something went wrong|electron-ipc|stack/i);
  }
});

test('setup renders GitHub only after capability detection and preserves Google flow', () => {
  const root = process.cwd();
  const setup = readFileSync(join(root, 'electron', 'setup.html'), 'utf8');
  const main = readFileSync(join(root, 'electron', 'main.js'), 'utf8');
  const preload = readFileSync(join(root, 'electron', 'preload.cjs'), 'utf8');

  assert.match(setup, /class="hidden" id="github-signin-option"/);
  assert.match(setup, /capabilities\?\.github\?\.available === true/);
  assert.match(setup, /button\.disabled = !_githubSignInAvailable/);
  assert.match(setup, /option\.classList\.remove\('hidden'\)/);
  assert.match(setup, /_githubSignInAvailable[\s\S]*Recommended — connects your repos automatically/);
  assert.doesNotMatch(setup, /not configured on this machine|reconnect or unlock your vault/);
  assert.doesNotMatch(setup, /Something went wrong starting this prompt/);

  assert.match(preload, /getSignInCapabilities:[^\n]+sivants:getSignInCapabilities/);
  assert.match(main, /ipcMain\.handle\('sivants:getSignInCapabilities'/);
  assert.match(main, /ipcMain\.handle\('sivants:startGoogleSignIn',[\s\S]*?_startReturningProviderSignIn\('google', options\)/);
  const githubHandler = main.slice(
    main.indexOf("ipcMain.handle('sivants:startGithubSignIn'"),
    main.indexOf("ipcMain.handle('sivants:getSignInCapabilities'"),
  );
  assert.match(githubHandler, /_startReturningProviderSignIn\('github', options\)/);
  assert.match(main, /async function _startReturningProviderSignIn[\s\S]*?provider,\n    githubFailureSurface: provider === 'github',\n  \}\);\n\}/);
  assert.doesNotMatch(githubHandler, /startGitHubOAuth|github-credentials|ORBIT_GITHUB_CLIENT_ID|auth\/github\/token/);
  assert.match(setup, /window\.orbit\.sivants\.startGoogleSignIn/);
  assert.match(setup, /window\.orbit\.sivants\.startGithubSignIn/);
});
