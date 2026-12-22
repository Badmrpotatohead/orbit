import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { getGitHubSignInCapability } from '../src/auth/github-signin-surface.js';
import { requireGitHubCredentials } from '../src/auth/github-credentials.js';
import { evaluateStartupAuthState, isJwtUsableForStartup, updateVaultSessionReason, normalizeSessionReason, getSessionSignInMessage } from '../src/startup-auth.js';

const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const jwt = seconds => `fixture.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')}.signature`;
const credentials = { orbit_github_client_id: 'fixture-id', orbit_github_client_secret: 'fixture-secret' };

for (const [name, env, vault, expected] of [
  ['env only', { ORBIT_GITHUB_CLIENT_ID: 'env-id', ORBIT_GITHUB_CLIENT_SECRET: 'env-secret' }, {}, ['env-id', 'env-secret']],
  ['vault only', {}, credentials, ['fixture-id', 'fixture-secret']],
  ['mixed', { ORBIT_GITHUB_CLIENT_ID: ' env-id ' }, credentials, ['env-id', 'fixture-secret']],
  ['precedence', { ORBIT_GITHUB_CLIENT_ID: 'env-id', ORBIT_GITHUB_CLIENT_SECRET: 'env-secret' }, credentials, ['env-id', 'env-secret']],
  ['whitespace fallback', { ORBIT_GITHUB_CLIENT_ID: '  ', ORBIT_GITHUB_CLIENT_SECRET: '\t' }, credentials, ['fixture-id', 'fixture-secret']],
  ['missing', {}, {}, null],
  ['blank vault', {}, { orbit_github_client_id: ' ', orbit_github_client_secret: '\n' }, null],
  ['partial', {}, { orbit_github_client_id: 'fixture-id' }, null],
]) {
  test(`local Settings GitHub OAuth resolves ${name} credentials without disclosing them`, async () => {
    let reads = 0;
    const reader = async key => { reads++; return vault[key]; };
    if (expected) {
      assert.deepEqual(await requireGitHubCredentials(env, reader), { clientId: expected[0], clientSecret: expected[1] });
      if (name === 'env only' || name === 'precedence') assert.equal(reads, 0);
    } else {
      await assert.rejects(requireGitHubCredentials(env, reader), /vault or use Google/);
    }
  });
}

test('returning GitHub sign-in capability is available with an empty vault and does not inspect credentials', async () => {
  let reads = 0;
  const capability = await getGitHubSignInCapability({}, async () => { reads++; return null; });
  assert.deepEqual(capability, { available: true, missingKeys: [], reason: null });
  assert.equal(reads, 0);
});

test('locked vault remains actionable for the separate local Settings GitHub OAuth flow', async () => {
  const reader = async () => { throw new Error('private fixture-secret keychain diagnostic'); };
  await assert.rejects(requireGitHubCredentials({}, reader), error => /unlock/.test(error.message) && !/private|fixture-secret/.test(error.message));
});

// Execute the real vault mutators with in-memory persistence. No vault/keychain
// module is imported and no user credentials or filesystem vaults are touched.
function vaultFixture(token) {
  let disk = { secrets: token ? { 'sivants-jwt': { key: token } } : {} };
  const code = source('src/vault.js');
  const context = vm.createContext({
    loadVaultAsync: async () => structuredClone(disk),
    acquireVaultSecretCreateLock: async () => ({ release() {} }),
    saveVault: value => { disk = structuredClone(value); },
    normalizeProjectId: value => value || null,
    scopedSecretKey: (service, project) => project ? `${service}:${project}` : service,
    normalizeVaultLabel: value => value,
    updateVaultSessionReason,
  });
  for (const name of ['setSecret', 'deleteSecret']) {
    const start = code.indexOf(`export async function ${name}(`);
    const end = code.indexOf('\n}\n', start) + 2;
    vm.runInContext(code.slice(start, end).replace('export ', ''), context);
  }
  return {
    disk: () => structuredClone(disk),
    set: async (...args) => (await context.setSecret(...args)),
    remove: async (...args) => (await context.deleteSecret(...args)),
    startup: (fetchImpl = async () => ({ ok: true, status: 200 })) => evaluateStartupAuthState({
      isVaultInitialized: () => true,
      getSecret: name => disk.secrets[name]?.key,
      getSessionReason: () => disk.sessionSignInReason,
      deleteSecret: async (name, reason) => (await context.deleteSecret(name, null, reason)),
      fetchImpl,
    }),
  };
}

for (const [seconds, reason] of [[-60, 'expired-session'], [60, 'near-expiry-session']]) {
  test(`${reason} survives deletion and restart using production vault mutators`, async () => {
    const fixture = vaultFixture(jwt(seconds));
    assert.equal((await fixture.startup()).reason, reason);
    assert.deepEqual(fixture.disk(), { secrets: {}, sessionSignInReason: reason });
    assert.equal((await fixture.startup()).reason, reason);
    assert.match(getSessionSignInMessage(reason), /Sign in again/);
    await fixture.set('sivants-jwt', jwt(3600));
    assert.equal(fixture.disk().sessionSignInReason, undefined);
    assert.equal((await fixture.startup()).reason, 'verified');
  });
}

test('explicit logout overrides an old expiry reason even when token is already absent', async () => {
  const fixture = vaultFixture(jwt(-60));
  await fixture.startup();
  await fixture.remove('sivants-jwt', null, 'explicit-logout');
  assert.equal((await fixture.startup()).reason, 'explicit-logout');
  assert.equal(getSessionSignInMessage('explicit-logout'), 'You signed out. Sign in to continue.');
  assert.equal((await vaultFixture().startup()).reason, 'missing-token');
});

for (const status of [401, 403, 500, 408, 429]) {
  test(`status ${status} preserves correct restart state`, async () => {
    const token = jwt(3600);
    const fixture = vaultFixture(token);
    await fixture.startup(async () => ({ ok: false, status }));
    if (status === 401 || status === 403) {
      assert.deepEqual(fixture.disk(), { secrets: {}, sessionSignInReason: 'rejected-token' });
      assert.equal((await fixture.startup()).reason, 'rejected-token');
    } else {
      assert.equal(fixture.disk().secrets['sivants-jwt'].key, token);
      assert.equal(fixture.disk().sessionSignInReason, undefined);
    }
  });
}

test('network failure preserves the saved session and metadata', async () => {
  const fixture = vaultFixture(jwt(3600));
  const before = fixture.disk();
  assert.equal((await fixture.startup(async () => { throw new Error('offline'); })).showLoginScreen, false);
  assert.deepEqual(fixture.disk(), before);
});

test('reason metadata is allowlisted and unrelated/scoped secrets do not change it', async () => {
  const fixture = vaultFixture();
  await fixture.remove('sivants-jwt', null, 'fixture-secret');
  assert.equal(fixture.disk().sessionSignInReason, 'missing-token');
  await fixture.set('github_token', 'fixture-secret');
  await fixture.set('sivants-jwt', 'fixture-secret', '', 'project');
  assert.equal(fixture.disk().sessionSignInReason, 'missing-token');
  assert.equal(normalizeSessionReason({ secret: 'fixture-secret' }), 'missing-token');
});

test('production login DOM functions enable hosted GitHub and show expiry guidance', async () => {
  const html = source('electron/setup.html');
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { disabled: false, textContent: '', innerHTML: '', classList: { add() {}, remove() {} } });
    return elements.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: element },
    window: { orbit: { sivants: { getSignInCapabilities: async () => ({ github: await getGitHubSignInCapability() }) } } },
  });
  vm.runInContext('let _githubSignInAvailable = false;', context);
  const start = html.indexOf('(async function initSignInCapabilities()');
  await vm.runInContext(html.slice(start, html.indexOf('})();', start) + 5), context);
  assert.equal(element('github-btn').disabled, false);
  assert.equal(element('google-btn').disabled, false);
  assert.match(element('github-subtext').textContent, /Recommended/);
  const render = html.indexOf('function renderSignInState(');
  vm.runInContext(html.slice(render, html.indexOf('function setSignInButtonsDisabled', render)), context);
  context.renderSignInState({ hasPriorAuth: true, sessionMessage: getSessionSignInMessage('expired-session') });
  assert.equal(element('signin-title').innerHTML, 'Welcome back');
  assert.match(element('signin-subtitle').textContent, /session expired/);
  assert.doesNotMatch(JSON.stringify([...elements.values()]), /fixture-secret|fixture-id/);
});

test('Electron uses hosted capability while Settings retains the local credential resolver', () => {
  const main = source('electron/main.js');
  assert.match(main, /github: await getGitHubSignInCapability\(\)/);
  assert.doesNotMatch(main, /getGitHubSignInCapability\(process\.env|getSecretAsync\)/);
  assert.doesNotMatch(source('src/auth/github-signin-surface.js'), /github-credentials/);
  assert.match(source('src/auth/github-oauth.js'), /await requireGitHubCredentials\(process.env, getSecretAsync\)/);
  assert.match(main, /deleteSecret: \(name, reason\) => _vaultServerDeleteSecret\(name, reason\)/);
  assert.match(main, /sessionMessage: getSessionSignInMessage\(reason\)/);
  assert.match(source('src/vault-worker.js'), /deleteSecret\(args.service, args.projectId \?\? null, args.sessionReason\)/);
  assert.match(source('src/vault-worker-client.js'), /sessionReason: options\?\.sessionReason/);
  assert.match(source('src/server.js'), /sessionReason: req.query.session_reason/);
});

test('returning GitHub sign-in uses the shared hosted OAuth flow and writes the same GitHub vault identity as first launch', async () => {
  const main = source('electron/main.js');
  const start = main.indexOf('async function _persistGitHubCallbackIdentity(');
  const end = main.indexOf("\nipcMain.handle('sivants:startGoogleSignIn'", start);
  assert.ok(start >= 0 && end > start, 'expected shared GitHub callback persistence and OAuth starter');
  const sharedStarter = main.slice(start, end)
    .replace("await import('../src/auth/oauth-listener.js')", 'await Promise.resolve({ startOAuthListener: listenerFactory })');
  const openedUrls = [];
  const writes = [];
  const callbackParams = {
    github_token: 'repo-token',
    github_username: 'octocat',
    github_avatar_url: 'https://avatars.example/octocat.png',
  };
  const context = vm.createContext({
    URLSearchParams,
    Promise,
    String,
    ORBIT_TOS_VERSION: 'terms-fixture',
    randomUUID: () => 'fixture-uuid',
    SIVANTS_API: 'https://api.sivants.com',
    shell: { openExternal: url => openedUrls.push(url) },
    listenerFactory: async () => ({
      port: 42817,
      state: 'fixture-state',
      cancel() {},
      tokenPromise: Promise.resolve({ token: 'sivants-session', params: callbackParams }),
    }),
    setSecret: (...args) => writes.push(args),
    _handleOAuthToken: async () => {},
    _handleFirstLaunchOAuthToken: async () => ({ ok: true }),
    _focusOrbitWindow() {},
    win: { webContents: { send() {} } },
  });
  vm.runInContext('let _pendingOAuthCancel = null;\n' + sharedStarter, context);

  const returning = await context.startOAuth({ isFirstTime: false, provider: 'github', githubFailureSurface: true });
  const returningWrites = structuredClone(writes);
  writes.length = 0;
  const firstLaunch = await context.startOAuth({ isFirstTime: true, provider: 'github' });

  assert.equal(returning.ok, true);
  assert.equal(firstLaunch.ok, true);
  assert.deepEqual(writes, returningWrites);
  assert.deepEqual(returningWrites.map(([service]) => service), [
    'github_token', 'github_username', 'github_avatar_url',
  ]);
  for (const openedUrl of openedUrls) {
    const url = new URL(openedUrl);
    assert.equal(url.origin + url.pathname, 'https://api.sivants.com/auth/github');
    assert.equal(url.searchParams.get('scope'), 'repo');
    assert.equal(url.searchParams.get('callback_port'), '42817');
  }
});

for (const [seconds, status, reason] of [[-60, 200, 'expired-session'], [60, 200, 'near-expiry-session'], [3600, 401, 'rejected-token'], [3600, 403, 'rejected-token'], [3600, 503, undefined], [3600, 'offline', undefined]]) {
  test(`runtime server validation persists ${reason || status} accurately across restart`, async () => {
    const fixture = vaultFixture(jwt(seconds));
    const code = source('src/server.js');
    const start = code.indexOf('async function isSivantsSessionValid(');
    const context = vm.createContext({
      resolveSivantsJwt: () => fixture.disk().secrets['sivants-jwt']?.key,
      getRelayStatus: () => ({}), hasRecentRelayHeartbeat: () => false,
      clearApolloSivantsAuthRetry() {}, scheduleApolloSivantsAuthRetry() {},
      isJwtUsableForStartup, isVaultInitialized: () => true,
      deleteSecret: fixture.remove, AbortSignal,
      APOLLO_AUTH_STATUS_CACHE_MS: 1200000, APOLLO_AUTH_CHECK_TIMEOUT_MS: 2500,
      fetch: async () => { if (status === 'offline') throw new Error('offline'); return { status, ok: status === 200 }; },
    });
    vm.runInContext('let _apolloSivantsSessionCache = {};', context);
    vm.runInContext(code.slice(start, code.indexOf('\n}\n', start) + 2), context);
    await context.isSivantsSessionValid();
    assert.equal(fixture.disk().sessionSignInReason, reason);
    assert.equal((await fixture.startup()).reason, reason || 'verified');
  });
}

test('actual OAuth start accepts vault-only credentials and rejects missing credentials before listening', async () => {
  const code = source('src/auth/github-oauth.js').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  for (const available of [true, false]) {
    let listened = false;
    const context = vm.createContext({
      requireGitHubCredentials, process: { env: {} }, URLSearchParams,
      getSecretAsync: async key => available ? credentials[key] : null,
      startOAuthListener: async () => {
        listened = true;
        return { port: 12345, state: 'fixture-state', tokenPromise: new Promise(() => {}), cancel() {} };
      },
    });
    vm.runInContext(code, context);
    if (available) {
      const flow = await context.startGitHubOAuth('repo');
      assert.match(flow.authUrl, /^https:\/\/github.com\/login\/oauth\/authorize/);
    } else {
      await assert.rejects(context.startGitHubOAuth('repo'), /reconnect your vault/);
    }
    assert.equal(listened, available);
  }
});

test('OAuth failure diagnostics and completion errors suppress raw credential-bearing failures', async () => {
  const diagnostics = [];
  let rejectCallback;
  const context = vm.createContext({
    requireGitHubCredentials, process: { env: {} }, URLSearchParams,
    getSecretAsync: async key => credentials[key],
    log: message => diagnostics.push(message),
    startOAuthListener: async () => ({
      port: 12345, state: 'fixture-state', cancel() {},
      tokenPromise: new Promise((_resolve, reject) => { rejectCallback = reject; }),
    }),
  });
  vm.runInContext(source('src/auth/github-oauth.js').replace(/^import .*;\n/gm, '').replace(/^export /gm, ''), context);
  const flow = await context.startGitHubOAuth('repo', { broadcastDeployEvent: value => diagnostics.push(value) });
  rejectCallback(new Error('fixture-secret private-provider-response'));
  await assert.rejects(flow.completion, /GitHub authorization could not be completed/);
  assert.doesNotMatch(JSON.stringify(diagnostics), /fixture-secret|private-provider-response/);
});
