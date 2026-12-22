#!/usr/bin/env node
// qa-login-skip.mjs — recurring-bug regression test for Orbit startup auth
// Verifies a valid JWT bypasses the login screen and an expired/missing JWT
// still sends the app back to sign-in.

import { evaluateStartupAuthState } from '../../src/startup-auth.js';

const checks = [];
const failed = [];
const start = Date.now();

function addCheck(name, pass, message) {
  checks.push({ name, pass: !!pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

function base64Url(input) {
  return Buffer.from(JSON.stringify(input)).toString('base64url');
}

function makeJwt(expSecondsFromNow) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    sub: 'qa-login-skip',
    iss: 'https://api.sivants.com',
    exp: Math.floor(Date.now() / 1000) + expSecondsFromNow,
  };
  return `${base64Url(header)}.${base64Url(payload)}.signature`;
}

function createFakeVault() {
  const secrets = new Map();
  return {
    isVaultInitialized: () => true,
    getSecret: (name) => secrets.get(name) ?? null,
    setSecret: async (name, value) => { secrets.set(name, value); },
    deleteSecret: async (name) => { secrets.delete(name); },
    hasSecret: (name) => secrets.has(name),
  };
}

async function main() {
  const vault = createFakeVault();
  const validJwt = makeJwt(3600);
  const expiredJwt = makeJwt(-3600);
  const now = Date.now();

  let fetchCalls = 0;
  const fetchImpl = async (url, options = {}) => {
    fetchCalls++;
    addCheck(
      'valid JWT calls /auth/me',
      url === 'https://api.sivants.com/auth/me',
      `Expected /auth/me, got ${url}`,
    );
    addCheck(
      'valid JWT sends Bearer token',
      options?.headers?.Authorization === `Bearer ${validJwt}`,
      'Authorization header did not include the stored JWT',
    );
    return { ok: true, status: 200 };
  };

  await vault.setSecret('sivants-jwt', validJwt);
  const validResult = await evaluateStartupAuthState({
    apiBaseUrl: 'https://api.sivants.com',
    tokenName: 'sivants-jwt',
    isVaultInitialized: vault.isVaultInitialized,
    getSecret: vault.getSecret,
    deleteSecret: vault.deleteSecret,
    fetchImpl,
    now: () => now,
    log: () => {},
  });

  addCheck(
    'valid JWT skips login screen',
    validResult.showLoginScreen === false,
    `Expected login screen to be skipped, got showLoginScreen=${validResult.showLoginScreen}`,
  );
  addCheck(
    'valid JWT is accepted as valid',
    validResult.jwtValid === true,
    'Valid JWT should be reported as jwtValid=true',
  );
  addCheck(
    'valid JWT stays in vault',
    vault.getSecret('sivants-jwt') === validJwt,
    'Valid JWT should remain in vault after successful verification',
  );
  addCheck(
    'valid JWT hits auth/me exactly once',
    fetchCalls === 1,
    `Expected one auth/me request, got ${fetchCalls}`,
  );

  await vault.setSecret('sivants-jwt', expiredJwt);
  fetchCalls = 0;
  const expiredResult = await evaluateStartupAuthState({
    apiBaseUrl: 'https://api.sivants.com',
    tokenName: 'sivants-jwt',
    isVaultInitialized: vault.isVaultInitialized,
    getSecret: vault.getSecret,
    deleteSecret: vault.deleteSecret,
    fetchImpl: async () => {
      fetchCalls++;
      return { ok: true, status: 200 };
    },
    now: () => now,
    log: () => {},
  });

  addCheck(
    'expired JWT shows login screen',
    expiredResult.showLoginScreen === true,
    `Expected login screen for expired token, got showLoginScreen=${expiredResult.showLoginScreen}`,
  );
  addCheck(
    'expired JWT is rejected',
    expiredResult.jwtValid === false,
    'Expired JWT should be reported as jwtValid=false',
  );
  addCheck(
    'expired JWT is cleared from vault',
    !vault.hasSecret('sivants-jwt'),
    'Expired JWT should be removed from vault',
  );
  addCheck(
    'expired JWT does not call auth/me',
    fetchCalls === 0,
    `Expired JWT should not reach /auth/me, but fetch was called ${fetchCalls} time(s)`,
  );

  await vault.deleteSecret('sivants-jwt');
  const missingResult = await evaluateStartupAuthState({
    apiBaseUrl: 'https://api.sivants.com',
    tokenName: 'sivants-jwt',
    isVaultInitialized: vault.isVaultInitialized,
    getSecret: vault.getSecret,
    deleteSecret: vault.deleteSecret,
    fetchImpl: async () => {
      throw new Error('auth/me should not be called when the token is missing');
    },
    now: () => now,
    log: () => {},
  });

  addCheck(
    'missing JWT shows login screen',
    missingResult.showLoginScreen === true,
    `Expected login screen for missing token, got showLoginScreen=${missingResult.showLoginScreen}`,
  );
  addCheck(
    'missing JWT is rejected',
    missingResult.jwtValid === false,
    'Missing JWT should be reported as jwtValid=false',
  );

  const pass = failed.length === 0;
  console.log(JSON.stringify({
    script: 'qa-login-skip',
    pass,
    checks,
    failed,
    skipped: false,
    environment_error: null,
    duration_ms: Date.now() - start,
  }));
  process.exit(pass ? 0 : 1);
}

main().catch((err) => {
  console.log(JSON.stringify({
    script: 'qa-login-skip',
    pass: false,
    checks,
    failed: [...failed, { name: 'script execution', message: err.message }],
    skipped: false,
    environment_error: err.message,
    duration_ms: Date.now() - start,
  }));
  process.exit(1);
});
