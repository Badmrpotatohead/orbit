import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  fetchGrokOnDemand,
  forceGrokRefresh,
  getGrokQuotaData,
  getGrokUsageSnapshot,
  setGrokAuthReader,
  setGrokBillingRequest,
  setGrokUsageSnapshot,
  setGrokSessionScanner,
  stopGrokQuotaPoller,
} from '../src/quota-grok.js';
import { parseGrokBillingSnapshot } from '../src/quota-grok-usage.js';

const FIXTURE = {
  config: {
    currentPeriod: {
      type: 'USAGE_PERIOD_TYPE_WEEKLY',
      start: '2026-08-08T22:51:19.723281+00:00',
      end: '2026-08-15T22:51:19.723281+00:00',
    },
    creditUsagePercent: 54,
    productUsage: [
      { product: 'GrokBuild', usagePercent: 54 },
      { product: 'GrokChat' },
    ],
    billingPeriodEnd: '2026-08-15T22:51:19.723281+00:00',
  },
};

const ZERO_USAGE_FIXTURE = {
  config: {
    currentPeriod: {
      type: 'USAGE_PERIOD_TYPE_WEEKLY',
      start: '2026-08-08T22:51:19.723281+00:00',
      end: '2026-08-15T22:51:19.723281+00:00',
    },
    billingPeriodStart: '2026-08-08T22:51:19.723281+00:00',
    billingPeriodEnd: '2026-08-15T22:51:19.723281+00:00',
  },
};

test.after(() => {
  setGrokBillingRequest(null);
  setGrokAuthReader(null);
  setGrokUsageSnapshot(null);
  stopGrokQuotaPoller();
});

test.afterEach(() => setGrokSessionScanner(() => null));

test('getGrokQuotaData does not invent 0% when no snapshot exists', () => {
  setGrokUsageSnapshot(null);
  const data = getGrokQuotaData();
  assert.equal(data.weekly, null);
  assert.notEqual(data.weekly?.usedPct, 0);
  assert.ok(data.status === 'not_configured' || data.status === 'error');
});

test('parseGrokBillingSnapshot prefers GrokBuild over the blended credit percent', () => {
  const parsed = parseGrokBillingSnapshot({
    config: {
      ...FIXTURE.config,
      creditUsagePercent: 10,
      productUsage: [{ product: 'GrokBuild', usagePercent: 54 }],
    },
  }, { nowMs: Date.UTC(2026, 7, 13), tier: 'XPremiumPlus' });
  assert.equal(parsed.weekly.usedPct, 54);
  assert.equal(parsed.tier, 'X Premium+');
});

test('parseGrokBillingSnapshot treats an active period without usage fields as zero usage', () => {
  const parsed = parseGrokBillingSnapshot(ZERO_USAGE_FIXTURE, { nowMs: Date.UTC(2026, 7, 13) });
  assert.equal(parsed.weekly.usedPct, 0);
  assert.equal(parsed.weekly.remainingPct, 100);
});

test('parseGrokBillingSnapshot treats billing period start/end metadata as zero usage', () => {
  const parsed = parseGrokBillingSnapshot({
    config: {
      billingPeriodStart: ZERO_USAGE_FIXTURE.config.billingPeriodStart,
      billingPeriodEnd: ZERO_USAGE_FIXTURE.config.billingPeriodEnd,
    },
  }, { nowMs: Date.UTC(2026, 7, 13) });
  assert.equal(parsed.weekly.usedPct, 0);
  assert.equal(parsed.weekly.remainingPct, 100);
});

test('fetchGrokOnDemand stores the billing percent instead of 0', async () => {
  setGrokUsageSnapshot(null);
  setGrokAuthReader(() => ({ token: 'test-token' }));
  setGrokBillingRequest(async (url) => {
    if (String(url).includes('/user')) return { subscriptionTier: 'XPremiumPlus' };
    return FIXTURE;
  });
  const data = await fetchGrokOnDemand();
  assert.equal(data.status, 'ok');
  assert.equal(data.source, 'grok-billing');
  assert.equal(data.weekly.usedPct, 54);
  assert.equal(data.weekly.remainingPct, 46);
  assert.equal(data.tier, 'X Premium+');
  assert.equal(getGrokQuotaData().weekly.usedPct, 54);
});

test('fetchGrokOnDemand and forceGrokRefresh keep zero-usage billing snapshots live', async () => {
  setGrokUsageSnapshot(null);
  setGrokAuthReader(() => ({ token: 'test-token' }));
  setGrokBillingRequest(async (url) => {
    if (String(url).includes('/user')) return { subscriptionTier: 'XPremiumPlus' };
    return ZERO_USAGE_FIXTURE;
  });

  const data = await fetchGrokOnDemand();
  assert.equal(data.status, 'ok');
  assert.equal(data.stale, false);
  assert.equal(data.weekly.usedPct, 0);
  assert.equal(data.weekly.remainingPct, 100);
  assert.equal(getGrokUsageSnapshot().weekly.usedPct, 0);

  const refreshed = await forceGrokRefresh();
  assert.equal(refreshed.status, 'ok');
  assert.equal(refreshed.stale, false);
  assert.equal(refreshed.weekly.usedPct, 0);
  assert.equal(refreshed.weekly.remainingPct, 100);
});

test('billing HTTP 401 exposes expired authentication without cached usage and recovers on Retry', async () => {
  setGrokUsageSnapshot(null);
  setGrokAuthReader(() => ({ token: 'expired-token' }));
  setGrokBillingRequest(null);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"error":"Unauthorized"}', { status: 401 });
  try {
    const expired = await fetchGrokOnDemand();
    assert.equal(expired.authExpired, true);
    assert.equal(expired.status, 'auth_expired');
    assert.equal(expired.stale, true);
    assert.equal(expired.weekly, null);
    assert.equal(getGrokQuotaData().authExpired, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
  setGrokAuthReader(() => ({ token: 'refreshed-token' }));
  setGrokBillingRequest(async (_url, token) => {
    assert.equal(token, 'refreshed-token');
    return FIXTURE;
  });
  const recovered = await forceGrokRefresh();
  assert.equal(recovered.authExpired, false);
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.stale, false);
});

test('expired billing preserves last-known usage even when the session scanner replays it', async () => {
  const snapshot = parseGrokBillingSnapshot(FIXTURE, { nowMs: Date.UTC(2026, 7, 13) });
  setGrokUsageSnapshot(snapshot);
  setGrokSessionScanner(() => setGrokUsageSnapshot(snapshot));
  setGrokAuthReader(() => ({ token: 'expired-token' }));
  setGrokBillingRequest(async () => { throw Object.assign(new Error('Unauthorized'), { status: 401 }); });
  const expired = await fetchGrokOnDemand();
  assert.equal(expired.authExpired, true);
  assert.equal(expired.stale, true);
  assert.deepEqual(expired.weekly, snapshot.weekly);
  assert.equal(expired.lastUpdated, snapshot.lastUpdated);
  assert.equal(getGrokQuotaData().authExpired, true);
});

test('explicit expiration responses are recognized while ordinary errors stay generic', async () => {
  setGrokAuthReader(() => ({ token: 'test-token' }));
  for (const body of [{ error: { code: 'TOKEN_EXPIRED' } }, { message: 'Session has expired' }, 'jwt expired']) {
    setGrokUsageSnapshot(null);
    setGrokBillingRequest(async () => { throw Object.assign(new Error('billing failed'), { status: 403, body }); });
    assert.equal((await fetchGrokOnDemand()).authExpired, true);
  }
  setGrokUsageSnapshot(null);
  setGrokBillingRequest(async () => { throw Object.assign(new Error('server unavailable'), { status: 500 }); });
  const generic = await fetchGrokOnDemand();
  assert.equal(generic.authExpired, false);
  assert.equal(generic.status, 'error');
});

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
function dashboardFunction(name) {
  const match = dashboard.match(new RegExp(`(?:async )?function ${name}\\([^]*?^}`, 'm'));
  assert.ok(match, `${name} must exist`);
  return match[0];
}

test('Grok drawer renders CLI refresh guidance and stale usage through the provider card', () => {
  const render = new Function(`
    const esc = String;
    const _quotaIcon = () => '';
    const _quotaProviderHead = () => '<h3>Grok</h3>';
    const _quotaGrokStatusActions = () => 'stale';
    const _quotaPct = Number;
    const _quotaUsageZone = () => 'low';
    const QD_ZONE = { low: { text: 'var(--theme-ink)' } };
    const _quotaBarHtml = () => '';
    const _quotaCountdown = () => 'later';
    const _quotaChip = () => '';
    const _quotaErrorCard = () => 'Unable to retrieve quota data';
    const _quotaSetupCard = () => 'setup';
    ${dashboardFunction('_quotaRetryAction')}
    ${dashboardFunction('_quotaGrokHasUsage')}
    ${dashboardFunction('_quotaGrokCard')}
    ${dashboardFunction('_quotaProviderCardHtml')}
    return grok => _quotaProviderCardHtml('grok', { grok }, { grokHasUsage: !!grok.weekly });
  `)();
  for (const weekly of [null, { usedPct: 54 }]) {
    const html = render({ authExpired: true, stale: true, error: 'HTTP 401', weekly });
    assert.match(html, /Grok sign-in expired/);
    assert.match(html, /Open the Grok CLI to refresh your token, then click Retry/);
    assert.match(html, /onclick="dtQuotaRetryGrok\(\)"[^>]*>Retry/);
    assert.doesNotMatch(html, /Unable to retrieve quota data/);
    if (weekly) {
      assert.match(html, /Last-known usage.*stale/);
      assert.match(html, /54<small>%/);
    }
  }
  assert.match(render({ error: 'HTTP 500' }), /Unable to retrieve quota data/);
  assert.doesNotMatch(render({ weekly: { usedPct: 54 }, authExpired: false }), /sign-in expired/);
});

test('Grok Retry posts the refresh endpoint and reloads the shared quota snapshot', async () => {
  const calls = [];
  const retry = new Function('fetch', 'refreshQuotaSnapshot', `
    let _quotaGrokRefreshInFlight = null;
    const getQuotaSnapshot = () => ({});
    const renderQuotaViews = () => {};
    ${dashboardFunction('dtQuotaRetryGrok')}
    return dtQuotaRetryGrok;
  `)(async (url, opts) => calls.push([url, opts.method]), async reason => calls.push(reason));
  await retry();
  assert.deepEqual(calls, [['/api/devtools/quota/retry-grok', 'POST'], 'devtools:retry-grok']);
});
