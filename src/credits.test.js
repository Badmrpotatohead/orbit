// Run via: node --test src/credits.test.js

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const scratchDir = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchDir, { recursive: true });
const testRoot = mkdtempSync(join(scratchDir, 'credits-test-'));
process.env.ORBIT_CONFIG_DIR = testRoot;

const vaultKey = await import('./vault-key.js');
vaultKey.__setKeytarForTests(null);
const vault = await import('./vault.js');
const credits = await import('./credits.js');
const { CREDITS_ROUTE_TIMEOUT_MS, mountStripeRoutes } = await import('./routes/stripe.js');

function makeResponse() {
  return {
    headersSent: false,
    statusCode: 200,
    payload: null,
    type() { return this; },
    send(body) { this.headersSent = true; this.payload = JSON.parse(body); return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.headersSent = true; this.payload = body; return this; },
  };
}

function mountCreditsRoute(options) {
  const routes = new Map();
  mountStripeRoutes({
    app: {
      get(path, handler) { routes.set(path, handler); },
      post() {},
    },
    broadcastDeployEvent() {},
    logFn() {},
    ...options,
  });
  return routes.get('/credits');
}

async function withMockedFetch(fetchFn, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchFn;
  try { return await run(); } finally { globalThis.fetch = originalFetch; }
}

test.after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

test('getBalance resolves a cold initialized vault before any chat request', async () => {
  await vault.initVault('credits-test-master-password');
  await vault.setSecret('sivants-jwt', 'cold-start-jwt');
  vault.clearVaultRuntimeCache();
  assert.equal(vault.peekSecret('sivants-jwt'), null);
  assert.equal(vault.isVaultInitialized(), true);

  const originalFetch = globalThis.fetch;
  let authorization = null;
  globalThis.fetch = async (_url, options) => {
    authorization = options.headers.Authorization;
    return new Response(JSON.stringify({ balance: 125, transactions: [] }), { status: 200 });
  };
  try {
    credits.invalidateBalanceCache();
    const result = await credits.getBalance();
    assert.equal(result.authenticated, true);
    assert.equal(result.balance, 125);
    assert.equal(authorization, 'Bearer cold-start-jwt');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getBalance keeps a typed outcome, scopes its cache to credentials, and refreshes the inner cache', async () => {
  let calls = 0;
  await withMockedFetch(async () => new Response(JSON.stringify({ balance: ++calls, transactions: [] }), { status: 200 }), async () => {
    credits.invalidateBalanceCache();
    const first = await credits.getBalance({ jwt: 'account-a' });
    const cached = await credits.getBalance({ jwt: 'account-a' });
    const refreshed = await credits.getBalance({ jwt: 'account-a', force: true });
    const switched = await credits.getBalance({ jwt: 'account-b' });
    assert.deepEqual([first.balance, cached.balance, refreshed.balance, switched.balance], [1, 1, 2, 3]);
    assert.equal(refreshed.status, 'ok');
    assert.notEqual(first.accountKey, switched.accountKey);
  });

  await withMockedFetch(async () => new Response('', { status: 401 }), async () => {
    credits.invalidateBalanceCache();
    const rejected = await credits.getBalance({ jwt: 'expired-account' });
    assert.equal(rejected.status, 'auth_rejected');
    assert.equal(rejected.authenticated, false);
    assert.equal(rejected.balance, null);
    assert.equal(rejected.error, 'HTTP 401');
  });

  await withMockedFetch(async () => new Response('', { status: 503 }), async () => {
    const upstream = await credits.getBalance({ jwt: 'server-error', force: true });
    assert.equal(upstream.status, 'unavailable');
    assert.equal(upstream.authenticated, null);
    assert.equal(upstream.retryable, true);
    assert.equal(upstream.error, 'HTTP 503');
  });

  await withMockedFetch(async () => { throw new Error('offline'); }, async () => {
    const unavailable = await credits.getBalance({ jwt: 'network-account', force: true });
    assert.equal(unavailable.status, 'unavailable');
    assert.equal(unavailable.retryable, true);
    assert.equal(unavailable.balance, null);
    assert.equal(unavailable.error, 'offline');
  });

  await withMockedFetch(async () => new Response(JSON.stringify({ balance: null, transactions: [] }), { status: 200 }), async () => {
    const malformed = await credits.getBalance({ jwt: 'invalid-payload', force: true });
    assert.equal(malformed.status, 'invalid_response');
    assert.equal(malformed.balance, null);
  });
});

test('the drawer route carries Pro allowance separately from purchased credits', async () => {
  const included = { granted: 100, remaining: 80, resets_at: '2027-01-01', source: 'pro' };
  await withMockedFetch(async url => {
    assert.equal(new URL(url).pathname, '/credits/balance');
    return Response.json({ balance: 0, included, transactions: [] });
  }, async () => {
    const handler = mountCreditsRoute({ getCreditsModule: async () => ({
      getBalance: () => credits.getBalance({ jwt: 'pro-account', force: true }),
      getUsageSummary: async () => ({}),
    }) });
    const res = makeResponse();
    await handler({ query: {} }, res);
    assert.equal(res.payload.balance, 0);
    assert.equal(res.payload.available, 80);
    assert.deepEqual(res.payload.included, included);
  });
});

test('GET /credits times out cleanly, clears failed inflight work, and honors refresh=true', async () => {
  assert.equal(CREDITS_ROUTE_TIMEOUT_MS, 12_000);

  const timeoutHandler = mountCreditsRoute({
    creditsTimeoutMs: 20,
    getCreditsModule: async () => ({
      getBalance: () => new Promise(() => {}),
      getUsageSummary: async () => ({}),
    }),
  });
  const timedOut = makeResponse();
  await timeoutHandler({ query: {} }, timedOut);
  assert.equal(timedOut.statusCode, 504);
  assert.deepEqual(timedOut.payload, {
    status: 'unavailable',
    authenticated: null,
    balance: null,
    error: 'Credits request timed out. Please try again.',
    code: 'credits_timeout',
    retryable: true,
  });

  let shouldFail = true;
  const recoverHandler = mountCreditsRoute({
    creditsTimeoutMs: 50,
    getCreditsModule: async () => ({
      getBalance: async () => {
        if (shouldFail) throw new Error('temporary upstream failure');
        return { authenticated: true, balance: 20, transactions: [] };
      },
      getUsageSummary: async () => ({}),
    }),
  });
  const failed = makeResponse();
  await recoverHandler({ query: {} }, failed);
  assert.equal(failed.statusCode, 502);
  shouldFail = false;
  const recovered = makeResponse();
  await recoverHandler({ query: {} }, recovered);
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.payload.balance, 20);

  let balanceCalls = 0;
  const forceCalls = [];
  const refreshHandler = mountCreditsRoute({
    peekSecretFn: () => 'route-test-account',
    getCreditsModule: async () => ({
      getBalance: async (options) => {
        forceCalls.push(options?.force === true);
        return { status: 'ok', authenticated: true, balance: ++balanceCalls, transactions: [], accountKey: 'same-account' };
      },
      getUsageSummary: async () => ({}),
    }),
  });
  const first = makeResponse();
  const cached = makeResponse();
  const refreshed = makeResponse();
  await refreshHandler({ query: {} }, first);
  await refreshHandler({ query: {} }, cached);
  await refreshHandler({ query: { refresh: 'true' } }, refreshed);
  assert.equal(first.payload.balance, 1);
  assert.equal(cached.payload.balance, 1);
  assert.equal(refreshed.payload.balance, 2);
  assert.deepEqual(forceCalls, [false, true]);
});

test('credit preflight keeps auth rejection and an outage distinct from insufficient credits', async () => {
  await withMockedFetch(async () => new Response('', { status: 401 }), async () => {
    credits.invalidateBalanceCache();
    const rejected = await credits.canSendMessage('google', 'gemini-3.1-flash-lite', () => null);
    assert.equal(rejected.allowed, false);
    assert.equal(rejected.balance, null);
    assert.equal(rejected.status, 'auth_rejected');
    assert.match(rejected.reason, /Sign in again/);
  });
  await withMockedFetch(async () => { throw new Error('network down'); }, async () => {
    const unavailable = await credits.canSendMessage('google', 'gemini-3.1-flash-lite', () => null);
    assert.equal(unavailable.allowed, false);
    assert.equal(unavailable.balance, null);
    assert.equal(unavailable.status, 'unavailable');
    assert.match(unavailable.reason, /Couldn't verify/);
  });
});

test('GET /credits retains upstream failure evidence instead of reporting a null balance as success', async () => {
  const handler = mountCreditsRoute({
    getCreditsModule: async () => ({
      getBalance: async () => ({
        status: 'auth_rejected', authenticated: false, balance: null, transactions: [],
        error: 'HTTP 403', code: 'credits_auth_rejected', retryable: false, accountKey: 'old-account',
      }),
      getUsageSummary: async () => ({}),
    }),
  });
  const response = makeResponse();
  await handler({ query: {} }, response);
  assert.equal(response.statusCode, 200, 'typed failures preserve the existing route success envelope');
  assert.deepEqual(response.payload, {
    status: 'auth_rejected', authenticated: false, balance: null, transactions: [], tier: null,
    is_alpha: false, error: 'HTTP 403', code: 'credits_auth_rejected', retryable: false,
    accountKey: 'old-account', summary: {},
  });
});

test('dashboard credit state never turns unknown balances into zero or low-credit warnings', async () => {
  const state = {
    balance: null, transactions: [], tier: null, is_alpha: false, lastFetchedAt: null,
    lastSuccessAccountKey: null, balanceStatus: 'loading', balanceStale: false,
    authenticated: null, fetchError: null,
  };
  // The helper uses the dashboard's global state by design; exercise the same
  // transition code with a small VM state object.
  const dashboard = await import('node:fs/promises').then(({ readFile }) => readFile(new URL('./dashboard.html', import.meta.url), 'utf8'));
  const start = dashboard.indexOf('function _creditsResolveFetchOutcome');
  const end = dashboard.indexOf('async function creditsServiceFetch', start);
  const context = { Date, Number, String, Array, Object, _creditsState: state };
  vm.runInNewContext(dashboard.slice(start, end), context);

  const firstFailure = context._creditsResolveFetchOutcome({ status: 'unavailable', balance: null, error: 'HTTP 500', retryable: true, accountKey: 'a' });
  assert.equal(context._creditsApplyFetchOutcome(firstFailure), false);
  assert.equal(state.balance, null);
  assert.equal(state.balanceStatus, 'unavailable');

  const positive = context._creditsResolveFetchOutcome({ status: 'ok', balance: 18229, accountKey: 'a' });
  assert.equal(context._creditsApplyFetchOutcome(positive, { transactions: [] }), true);
  const sameAccountFailure = context._creditsResolveFetchOutcome({ status: 'unavailable', balance: null, error: 'timeout', retryable: true, accountKey: 'a' });
  context._creditsApplyFetchOutcome(sameAccountFailure);
  assert.equal(state.balance, 18229);
  assert.equal(state.balanceStale, true);

  const switchedFailure = context._creditsResolveFetchOutcome({ status: 'unavailable', balance: null, error: 'offline', retryable: true, accountKey: 'b' });
  context._creditsApplyFetchOutcome(switchedFailure);
  assert.equal(state.balance, null, 'another account cannot inherit a stale balance');

  const rejected = context._creditsResolveFetchOutcome({ status: 'auth_rejected', balance: null, error: 'HTTP 401', accountKey: 'b' });
  context._creditsApplyFetchOutcome(rejected);
  assert.equal(state.balance, null, 'an auth rejection clears the previous balance');

  const genuineZero = context._creditsResolveFetchOutcome({ status: 'ok', balance: 0, accountKey: 'b' });
  context._creditsApplyFetchOutcome(genuineZero, { transactions: [] });
  assert.equal(state.balance, 0, 'a verified zero remains a real zero');

  const recovered = context._creditsResolveFetchOutcome({ status: 'ok', balance: 47, accountKey: 'b' });
  context._creditsApplyFetchOutcome(recovered, { transactions: [] });
  assert.equal(state.balance, 47, 'a successful sign-in or refresh replaces unknown state without restart');
  assert.equal(state.balanceStale, false);

  const signedOut = context._creditsResolveFetchOutcome({ status: 'not_signed_in', balance: null, accountKey: null });
  context._creditsApplyFetchOutcome(signedOut);
  assert.equal(state.balance, null, 'sign-out clears the displayed balance');

  const source = String(dashboard);
  assert.match(source, /if \(!hasBalance\) \{[\s\S]*_creditsFetchErrorHtml\(\)/);
  assert.match(source, /if \(typeof bal !== 'number'\) \{[\s\S]*Unavailable/);
  assert.match(source, /if \(_creditsState\.balanceStale\) \{[\s\S]*credits · stale/);
});

test('dashboard retry uses the cache-busting credits route and renders an error banner', async () => {
  const { readFile } = await import('node:fs/promises');
  const dashboard = await readFile(new URL('./dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /async function creditsServiceFetch\(\{ refresh = false \} = \{\}\)/);
  assert.match(dashboard, /fetch\(refresh \? '\/credits\?refresh=true' : '\/credits'/);
  assert.match(dashboard, /creditsForceRefresh\(\{ refresh: true \}\)/);
  assert.match(dashboard, /function _creditsFetchErrorHtml\(\)/);
  assert.match(dashboard, /function _creditsResolveFetchOutcome\(/);
  assert.match(dashboard, /_creditsHeroHtml\(bal, txns, \{ stale: _creditsState\.balanceStale \}\)/);
});
