import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  _setAgyQuotaTestHooks,
  forceRefresh,
  getAgyQuotaData,
  normalizeAgyQuotaPayload,
  parseAgyTier,
  startAgyQuotaPoller,
  _internals,
} from './quota-agy.js';

function fakeTimer() {
  return {
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
}

// A representative pair of Antigravity main.log launch lines. Port + CSRF rotate
// every launch; both must be re-extracted as the LAST match.
const SAMPLE_LOG = [
  '[2026-06-02 14:00:01.001] [info] language server starting',
  '[2026-06-02 14:00:01.220] [info] Local:   https://127.0.0.1:49111/  (stale earlier launch)',
  '[2026-06-02 14:00:01.221] [info] spawn ls_core --csrf_token aaaaaaaa-1111-2222-3333-444444444444',
  '[2026-06-02 14:05:42.880] [info] Local:   https://127.0.0.1:51234/  api.language_server',
  '[2026-06-02 14:05:42.881] [info] spawn ls_core --csrf_token 12345678-1234-1234-1234-123456789abc --port 51234',
].join('\n');

const USER_STATUS = {
  userStatus: {
    planStatus: {
      availablePromptCredits: 500,
      availableFlowCredits: 100,
      planInfo: { monthlyPromptCredits: 50000, monthlyFlowCredits: 150000 },
    },
    userTier: { name: 'Google AI Pro' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        { label: 'Gemini 3 Pro High', quotaInfo: { remainingFraction: 0.42, resetTime: '2026-06-02T00:00:00.000Z' } },
        { label: 'Gemini 3 Pro Low', quotaInfo: { remainingFraction: 0.9, resetTime: 1780358400 } },
      ],
    },
  },
};

function singleLogHook(text) {
  return {
    listLogFiles: () => ['C:/fake/Antigravity/logs/main.log'],
    readLogTail: () => text,
  };
}

function okResponse(body) {
  return { status: 200, ok: true, text: JSON.stringify(body) };
}

test('lastMatch extracts the LAST port and CSRF from a main.log fixture', () => {
  const port = _internals.lastMatch(SAMPLE_LOG, _internals.PORT_RE);
  const csrf = _internals.lastMatch(SAMPLE_LOG, _internals.CSRF_RE);
  assert.equal(port, '51234');
  assert.equal(csrf, '12345678-1234-1234-1234-123456789abc');
});

test('discoverEndpoint returns the live port + CSRF as numbers/strings from the log', async () => {
  _setAgyQuotaTestHooks({ reset: true, ...singleLogHook(SAMPLE_LOG), ...fakeTimer(), probePort: async () => true });
  const ep = await _internals.discoverEndpoint();
  assert.deepEqual(ep, { port: 51234, csrf: '12345678-1234-1234-1234-123456789abc' });
});

// #3977 — a port the log still names but AGY has rotated away from must not be
// returned. When the live probe fails, discoverEndpoint returns null so the gRPC
// caller falls back cleanly instead of hitting a dead socket.
test('discoverEndpoint returns null when the discovered port is dead (rotated away)', async () => {
  _setAgyQuotaTestHooks({ reset: true, ...singleLogHook(SAMPLE_LOG), ...fakeTimer(), probePort: async () => false });
  const ep = await _internals.discoverEndpoint();
  assert.equal(ep, null);
});

// #3977 — a transient dead probe self-heals: re-discovery runs once and the
// second probe finding the port live returns it.
test('discoverEndpoint re-discovers once and returns the port when the second probe is live', async () => {
  let calls = 0;
  _setAgyQuotaTestHooks({ reset: true, ...singleLogHook(SAMPLE_LOG), ...fakeTimer(), probePort: async () => (++calls >= 2) });
  const ep = await _internals.discoverEndpoint();
  assert.deepEqual(ep, { port: 51234, csrf: '12345678-1234-1234-1234-123456789abc' });
});

test('normalizeAgyQuotaPayload maps the documented userStatus shape', () => {
  const data = normalizeAgyQuotaPayload(USER_STATUS, 'loopback');

  assert.equal(data.status, 'ok');
  // Credits: available / monthly for both prompt and flow.
  assert.equal(data.credits.prompt.available, 500);
  assert.equal(data.credits.prompt.monthly, 50000);
  assert.equal(data.credits.flow.available, 100);
  assert.equal(data.credits.flow.monthly, 150000);
  assert.equal(data.tier, 'Google AI Pro');

  // Models from clientModelConfigs: remainingFraction -> remainingPercent.
  assert.equal(data.models.length, 2);
  const high = data.models.find(m => m.label === 'Gemini 3 Pro High');
  assert.equal(high.remainingPercent, 42);
  assert.equal(high.resetTime, '2026-06-02T00:00:00.000Z');
  // locked model contract
  assert.deepEqual(Object.keys(high), ['modelId', 'label', 'tier', 'remainingPercent', 'isExhausted', 'resetTime']);
  assert.equal(parseAgyTier('Gemini 3 Pro High'), 'High');
});

// Live GetUserStatus shape: Gemini models carry quotaInfo with ONLY a resetTime
// (no remainingFraction); Claude/Opus/GPT-OSS carry remainingFraction:1. The agy
// panel shows Gemini only, ordered by the Recommended sort group.
const GEMINI_USER_STATUS = {
  userStatus: {
    userTier: { name: 'Google AI Pro' },
    cascadeModelConfigData: {
      clientModelSorts: [
        {
          sortName: 'Recommended',
          modelIds: [
            'gemini-3.5-flash-medium', 'gemini-3.5-flash-high', 'gemini-3.5-flash-low',
            'gemini-3.1-pro-low', 'gemini-3.1-pro-high',
            'claude-sonnet', 'claude-opus', 'gpt-oss',
          ],
        },
      ],
      clientModelConfigs: [
        // Intentionally out of Recommended order to prove the sort reorders them.
        { modelId: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro High', quotaInfo: { resetTime: '2026-06-03T00:00:00.000Z' } },
        { modelId: 'claude-opus', label: 'Claude Opus', quotaInfo: { remainingFraction: 1, resetTime: '2026-06-03T00:00:00.000Z' } },
        { modelId: 'gemini-3.5-flash-medium', label: 'Gemini 3.5 Flash Medium', quotaInfo: { resetTime: '2026-06-03T00:00:00.000Z' } },
        { modelId: 'gpt-oss', label: 'GPT-OSS', quotaInfo: { remainingFraction: 1, resetTime: '2026-06-03T00:00:00.000Z' } },
        { modelId: 'gemini-3.5-flash-low', label: 'Gemini 3.5 Flash Low', quotaInfo: { resetTime: '2026-06-03T00:00:00.000Z' } },
        { modelId: 'claude-sonnet', label: 'Claude Sonnet', quotaInfo: { remainingFraction: 1, resetTime: '2026-06-03T00:00:00.000Z' } },
        { modelId: 'gemini-3.5-flash-high', label: 'Gemini 3.5 Flash High', quotaInfo: { resetTime: '2026-06-03T00:00:00.000Z' } },
        { modelId: 'gemini-3.1-pro-low', label: 'Gemini 3.1 Pro Low', quotaInfo: { resetTime: '2026-06-03T00:00:00.000Z' } },
      ],
    },
  },
};

test('normalizeAgyQuotaPayload keeps a Gemini model that has quotaInfo {resetTime} only, at 0%', () => {
  const data = normalizeAgyQuotaPayload({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { modelId: 'gemini-3.5-flash-low', label: 'Gemini 3.5 Flash Low', quotaInfo: { resetTime: '2026-06-03T00:00:00.000Z' } },
        ],
      },
    },
  }, 'loopback');

  assert.equal(data.models.length, 1);
  const m = data.models[0];
  assert.equal(m.remainingPercent, 0);
  assert.equal(m.isExhausted, true);
  assert.equal(m.resetTime, '2026-06-03T00:00:00.000Z');
});

test('normalizeAgyQuotaPayload excludes Claude / Opus / GPT-OSS from the Antigravity panel', () => {
  const data = normalizeAgyQuotaPayload(GEMINI_USER_STATUS, 'loopback');
  const ids = data.models.map(m => m.modelId);
  assert.equal(ids.every(id => id.includes('gemini')), true);
  assert.equal(ids.includes('claude-sonnet'), false);
  assert.equal(ids.includes('claude-opus'), false);
  assert.equal(ids.includes('gpt-oss'), false);
  // all five Gemini variants survive
  assert.equal(data.models.length, 5);
});

test('normalizeAgyQuotaPayload orders Gemini models by the Recommended sort group', () => {
  const data = normalizeAgyQuotaPayload(GEMINI_USER_STATUS, 'loopback');
  assert.deepEqual(data.models.map(m => m.modelId), [
    'gemini-3.5-flash-medium', 'gemini-3.5-flash-high', 'gemini-3.5-flash-low',
    'gemini-3.1-pro-low', 'gemini-3.1-pro-high',
  ]);
  // top 4 (panel default) are the first four Recommended Gemini models
  assert.deepEqual(data.models.slice(0, 4).map(m => m.modelId), [
    'gemini-3.5-flash-medium', 'gemini-3.5-flash-high', 'gemini-3.5-flash-low', 'gemini-3.1-pro-low',
  ]);
  // every shown model reports as exhausted (0%) since none carries a fraction
  assert.equal(data.models.every(m => m.remainingPercent === 0 && m.isExhausted), true);
});

test('normalizeAgyQuotaPayload treats explicit empty configs as available with no limits reached', () => {
  const data = normalizeAgyQuotaPayload({
    userStatus: {
      planStatus: { availablePromptCredits: 500, planInfo: { monthlyPromptCredits: 50000 } },
      cascadeModelConfigData: { clientModelConfigs: [] },
    },
  }, 'loopback');

  assert.equal(data.status, 'ok');
  assert.equal(data.noLimitsReached, true);
  assert.deepEqual(data.models, []);
  assert.equal(data.credits.prompt.available, 500);
});

test('forceRefresh returns ok with mapped credits when the local server answers 200', async () => {
  _setAgyQuotaTestHooks({
    reset: true,
    ...singleLogHook(SAMPLE_LOG),
    requestUserStatus: async ({ port, csrf }) => {
      // confirm discovery fed the correct rotated port + CSRF into the call
      assert.equal(port, 51234);
      assert.equal(csrf, '12345678-1234-1234-1234-123456789abc');
      return okResponse(USER_STATUS);
    },
    probePort: async () => true,
    ...fakeTimer(),
  });

  const result = await forceRefresh();
  assert.equal(result.status, 'ok');
  assert.equal(result.source, 'loopback');
  assert.equal(result.credits.prompt.available, 500);
  assert.equal(result.models.length, 2);
});

test('forceRefresh falls back to the newest rotated segment when the active log has no port', async () => {
  const activeNoPort = '[info] language server shutting down\n[info] no Local line here';
  const fileText = {
    'C:/fake/logs/main.log': activeNoPort,
    'C:/fake/logs/main.log.1': SAMPLE_LOG,
  };
  _setAgyQuotaTestHooks({
    reset: true,
    listLogFiles: () => ['C:/fake/logs/main.log', 'C:/fake/logs/main.log.1'],
    readLogTail: (path) => fileText[path] ?? '',
    requestUserStatus: async ({ port }) => {
      assert.equal(port, 51234);
      return okResponse(USER_STATUS);
    },
    probePort: async () => true,
    ...fakeTimer(),
  });

  const result = await forceRefresh();
  assert.equal(result.status, 'ok');
  assert.equal(result.models.length, 2);
});

test('forceRefresh degrades to unavailable when no live port is found (not running)', async () => {
  const logs = [];
  _setAgyQuotaTestHooks({
    reset: true,
    listLogFiles: () => ['C:/fake/logs/main.log'],
    readLogTail: () => '[info] nothing useful here',
    requestUserStatus: async () => { throw new Error('should not be called'); },
    logger: (line) => logs.push(line),
    ...fakeTimer(),
  });

  const result = await forceRefresh();
  assert.equal(result.status, 'unavailable');
  assert.equal(result.error, 'No Antigravity launch line found in active or rotated main.log tails');
  assert.equal(logs.some(l => l.includes('No Antigravity launch line found')), true);
});

test('missing logs and an expired launch port produce distinct discovery diagnostics', async () => {
  _setAgyQuotaTestHooks({
    reset: true,
    listLogFiles: () => [],
    requestUserStatus: async () => { throw new Error('should not be called'); },
    ...fakeTimer(),
  });
  const neverLaunched = await forceRefresh();
  assert.equal(neverLaunched.status, 'unavailable');
  assert.equal(neverLaunched.error, 'No Antigravity launch log found');

  _setAgyQuotaTestHooks({
    reset: true,
    ...singleLogHook(SAMPLE_LOG),
    requestUserStatus: async () => { throw new Error('should not be called'); },
    probePort: async () => false,
    ...fakeTimer(),
  });
  const expired = await forceRefresh();
  assert.equal(expired.status, 'unavailable');
  assert.equal(expired.error, 'Antigravity launch found, but its discovered local port is no longer listening');
});

test('poller startup immediately replaces silent not_configured with discovered quota', async () => {
  _setAgyQuotaTestHooks({
    reset: true,
    ...singleLogHook(SAMPLE_LOG),
    requestUserStatus: async () => okResponse(USER_STATUS),
    probePort: async () => true,
    ...fakeTimer(),
  });
  assert.equal(getAgyQuotaData().status, 'not_configured');
  await startAgyQuotaPoller();
  assert.equal(getAgyQuotaData().status, 'ok');
  assert.equal(getAgyQuotaData().source, 'loopback');
  assert.equal(getAgyQuotaData().models.length, 2);
});

test('forceRefresh degrades on connection refused without throwing', async () => {
  _setAgyQuotaTestHooks({
    reset: true,
    ...singleLogHook(SAMPLE_LOG),
    requestUserStatus: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
    probePort: async () => true,
    ...fakeTimer(),
  });

  const result = await forceRefresh();
  assert.equal(result.status, 'unavailable');
  assert.equal(result.error, 'Unable to retrieve quota data');
});

test('forceRefresh degrades on 401 and non-2xx without throwing', async () => {
  for (const status of [401, 503]) {
    _setAgyQuotaTestHooks({
      reset: true,
      ...singleLogHook(SAMPLE_LOG),
      requestUserStatus: async () => ({ status, ok: false, text: '{"error":"nope"}' }),
      probePort: async () => true,
      ...fakeTimer(),
    });

    const result = await forceRefresh();
    assert.equal(result.status, 'unavailable');
    assert.equal(result.error, 'Unable to retrieve quota data');
  }
});

test('forceRefresh serves stale cache after a prior success', async () => {
  let fail = false;
  _setAgyQuotaTestHooks({
    reset: true,
    ...singleLogHook(SAMPLE_LOG),
    requestUserStatus: async () => {
      if (fail) return { status: 503, ok: false, text: '{}' };
      return okResponse(USER_STATUS);
    },
    probePort: async () => true,
    ...fakeTimer(),
  });

  const fresh = await forceRefresh();
  assert.equal(fresh.status, 'ok');
  assert.equal(fresh.models.length, 2);

  fail = true;
  const stale = await forceRefresh();
  assert.equal(stale.status, 'unavailable');
  assert.equal(stale.source, 'cache');
  assert.equal(stale.stale, true);
  assert.equal(stale.models.length, 2);
});

test('TLS bypass is scoped to the loopback request, not global', async () => {
  const source = await readFile(new URL('./quota-agy.js', import.meta.url), 'utf8');
  // never weaken TLS globally
  assert.equal(source.includes('NODE_TLS_REJECT_UNAUTHORIZED'), false);
  // scoped bypass present, attached to a per-request https.Agent on 127.0.0.1
  assert.equal(/rejectUnauthorized:\s*false/.test(source), true);
  assert.equal(source.includes("hostname: '127.0.0.1'"), true);
  assert.equal(source.includes("'x-codeium-csrf-token'"), true);
});

test('quota-agy does not read or write Antigravity oauth credentials', async () => {
  const source = await readFile(new URL('./quota-agy.js', import.meta.url), 'utf8');
  // dead Cloud Code API / OAuth-token path removed
  assert.equal(source.includes('oauth_creds.json'), false);
  assert.equal(source.includes('cloudcode-pa.googleapis.com'), false);
  // does not persist anything to disk (req.write for the HTTP body is fine)
  assert.equal(/writeFileSync|writeFile|appendFile|createWriteStream/.test(source), false);
});
