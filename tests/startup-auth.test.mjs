import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateStartupAuthState } from '../src/startup-auth.js';

function makeJwt(exp) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function validJwt() {
  return makeJwt(Math.floor(Date.now() / 1000) + 3600);
}

test('evaluateStartupAuthState retries transient auth/me failures and verifies token', async () => {
  let calls = 0;
  const logs = [];
  const result = await evaluateStartupAuthState({
    isVaultInitialized: () => true,
    getSecret: () => validJwt(),
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200 };
    },
    cachePrimed: true,
    log: (line) => logs.push(line),
  });

  assert.equal(calls, 3);
  assert.equal(result.showLoginScreen, false);
  assert.equal(result.reason, 'verified');
  assert.match(logs.join('\n'), /"cachePrimed":true/);
  assert.match(logs.join('\n'), /"authMeStatus":200/);
  assert.match(logs.join('\n'), /"authReason":"verified"/);
});

test('evaluateStartupAuthState does not retry 401/403 auth failures', async () => {
  let calls = 0;
  let deleted = false;
  const result = await evaluateStartupAuthState({
    isVaultInitialized: () => true,
    getSecret: () => validJwt(),
    deleteSecret: async () => { deleted = true; },
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 401 };
    },
    cachePrimed: true,
  });

  assert.equal(calls, 1);
  assert.equal(deleted, true);
  assert.equal(result.showLoginScreen, true);
  assert.equal(result.reason, 'status-401');
});

test('evaluateStartupAuthState keeps a returning user signed in when /auth/me is unreachable (transient network error)', async () => {
  let deleted = false;
  const token = validJwt();
  const result = await evaluateStartupAuthState({
    isVaultInitialized: () => true,
    getSecret: () => token,
    deleteSecret: async () => { deleted = true; },
    fetchImpl: async () => { throw new Error('This operation was aborted'); },
    cachePrimed: true,
  });

  // #auth-persist: a network error reaching /auth/me must NOT log out a user whose
  // stored JWT is locally valid — trust it and re-verify later, rather than forcing
  // sign-in on a flaky boot. Only a definitive 401/403 deletes the token.
  assert.equal(result.showLoginScreen, false);
  assert.equal(result.jwtValid, true);
  assert.equal(result.token, token);
  assert.equal(deleted, false);
  assert.equal(result.reason, 'verification-deferred-network-error');
});

for (const status of [500, 502, 503, 408, 429]) {
  test(`evaluateStartupAuthState keeps a returning user signed in on a transient ${status} from /auth/me`, async () => {
    let deleted = false;
    const token = validJwt();
    const result = await evaluateStartupAuthState({
      isVaultInitialized: () => true,
      getSecret: () => token,
      deleteSecret: async () => { deleted = true; },
      fetchImpl: async () => ({ ok: false, status }),
      cachePrimed: true,
    });

    // #auth-persist: a 5xx server error or 408/429 backpressure is NOT an auth failure.
    // The locally-valid token must be trusted and preserved, never deleted.
    assert.equal(result.showLoginScreen, false, `status ${status} should not show login`);
    assert.equal(result.jwtValid, true);
    assert.equal(result.token, token);
    assert.equal(deleted, false, `status ${status} must not delete the token`);
    assert.equal(result.reason, 'verification-deferred-transient-error');
  });
}

test('evaluateStartupAuthState still signs out on a definitive 403', async () => {
  let deleted = false;
  const result = await evaluateStartupAuthState({
    isVaultInitialized: () => true,
    getSecret: () => validJwt(),
    deleteSecret: async () => { deleted = true; },
    fetchImpl: async () => ({ ok: false, status: 403 }),
    cachePrimed: true,
  });

  assert.equal(deleted, true);
  assert.equal(result.showLoginScreen, true);
  assert.equal(result.token, null);
  assert.equal(result.reason, 'status-403');
});

test('evaluateStartupAuthState does not trust a locally expired token even on a 500', async () => {
  let fetched = false;
  let deleted = false;
  const expiredToken = makeJwt(Math.floor(Date.now() / 1000) - 3600);
  const result = await evaluateStartupAuthState({
    isVaultInitialized: () => true,
    getSecret: () => expiredToken,
    deleteSecret: async () => { deleted = true; },
    fetchImpl: async () => { fetched = true; return { ok: false, status: 500 }; },
    cachePrimed: true,
  });

  // A locally expired token is rejected on local validation, before any server call —
  // a transient 500 can never resurrect it.
  assert.equal(fetched, false);
  assert.equal(deleted, true);
  assert.equal(result.showLoginScreen, true);
  assert.equal(result.token, null);
  assert.equal(result.reason, 'expired-session');
});
