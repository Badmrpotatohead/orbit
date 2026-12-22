// Prompt #7626a — the quota drawer shows OpenCode Go usage from OpenCode's own
// local records (opencode.db message table), never a live API (Go exposes none —
// see src/opencode-go-usage.js header). Fixture rows below are shaped exactly
// like `opencode db "<sql>" --format json` returns in production (verified
// live against a real OpenCode 1.18.18 install on 2026-09-18): one row per
// message, `data` a JSON string carrying providerID/modelID/tokens for
// assistant turns.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateOpenCodeGoUsage,
  buildOpenCodeGoModelEntry,
  buildOpenCodeGoQuotaEntries,
  buildOpenCodeGoQuotaSnapshot,
  estimateBucketCostUsd,
  hasOpenCodeGoCredential,
  openCodeGoWindowBounds,
  parseOpenCodeGoMessageRow,
  windowLimitUsd,
} from '../src/opencode-go-usage.js';

// A fixed instant: Wednesday 2026-09-16 14:00 ET (EDT, UTC-4) = 18:00 UTC.
const NOW = Date.UTC(2026, 8, 16, 18, 0, 0);
const HOUR_MS = 60 * 60 * 1000;

function msgRow({ timeCreated, providerID = 'opencode-go', modelID, input = 0, output = 0, cacheRead = 0 }) {
  return {
    time_created: timeCreated,
    data: JSON.stringify({
      role: 'assistant',
      providerID,
      modelID,
      cost: 0,
      tokens: { total: input + output, input, output, reasoning: 0, cache: { write: 0, read: cacheRead } },
      time: { created: timeCreated, completed: timeCreated + 1000 },
    }),
  };
}

test('parseOpenCodeGoMessageRow reads a real-shaped assistant row', () => {
  const row = msgRow({ timeCreated: NOW, modelID: 'deepseek-v4.1-flash', input: 100, output: 10, cacheRead: 5 });
  const ev = parseOpenCodeGoMessageRow(row);
  assert.ok(ev);
  assert.equal(ev.modelId, 'deepseek-v4.1-flash');
  assert.equal(ev.timeMs, NOW);
  assert.equal(ev.input, 100);
  assert.equal(ev.output, 10);
  assert.equal(ev.cacheRead, 5);
});

test('parseOpenCodeGoMessageRow rejects a user-role row (no tokens) and a non-Go provider', () => {
  const userRow = {
    time_created: NOW,
    data: JSON.stringify({ role: 'user', model: { providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash' } }),
  };
  assert.equal(parseOpenCodeGoMessageRow(userRow), null, 'user rows carry no tokens field');

  const otherProvider = msgRow({ timeCreated: NOW, providerID: 'anthropic', modelID: 'claude-sonnet-5', input: 5, output: 5 });
  assert.equal(parseOpenCodeGoMessageRow(otherProvider), null, 'only opencode-go rows are ingested');

  assert.equal(parseOpenCodeGoMessageRow({ time_created: NOW, data: 'not json' }), null);
  assert.equal(parseOpenCodeGoMessageRow(null), null);
});

test('openCodeGoWindowBounds: 5h is rolling, week/month are calendar in America/New_York', () => {
  const bounds = openCodeGoWindowBounds(NOW);
  assert.equal(bounds.fiveHour.start, NOW - 5 * HOUR_MS);
  assert.equal(bounds.fiveHour.kind, 'rolling');
  // Monday 2026-09-14 00:00 ET == 04:00 UTC that day (EDT, UTC-4).
  assert.equal(bounds.week.start, Date.UTC(2026, 8, 14, 4, 0, 0));
  assert.equal(bounds.week.kind, 'calendar');
  // 2026-09-01 00:00 ET == 04:00 UTC.
  assert.equal(bounds.month.start, Date.UTC(2026, 8, 1, 4, 0, 0));
  assert.equal(bounds.month.kind, 'calendar');
});

test('aggregateOpenCodeGoUsage never pools two models together', () => {
  const events = [
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: NOW, modelID: 'deepseek-v4.1-flash', input: 1000, output: 100 })),
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: NOW, modelID: 'kimi-k3', input: 2000, output: 200 })),
  ];
  const { models } = aggregateOpenCodeGoUsage(events, { now: NOW });
  assert.equal(models.length, 2);
  const byId = Object.fromEntries(models.map(m => [m.modelId, m]));
  assert.equal(byId['deepseek-v4.1-flash'].fiveHour.input, 1000);
  assert.equal(byId['kimi-k3'].fiveHour.input, 2000);
  // Neither bucket leaked the other model's tokens.
  assert.notEqual(byId['deepseek-v4.1-flash'].fiveHour.input, byId['kimi-k3'].fiveHour.input);
});

test('aggregateOpenCodeGoUsage buckets by window correctly, including a session with no Orbit metadata', () => {
  // This row has no Orbit-specific fields at all — exactly what a session
  // launched directly through `opencode run` (never through Orbit) looks like
  // in opencode.db. The reader has no launch-origin filter, so it is counted
  // the same as any other row.
  const events = [
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: NOW - 1 * HOUR_MS, modelID: 'deepseek-v4.1-flash', input: 10, output: 1 })), // in 5h, week, month
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: NOW - 6 * HOUR_MS, modelID: 'deepseek-v4.1-flash', input: 20, output: 2 })), // out of 5h, in week+month
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: NOW - 10 * 24 * HOUR_MS, modelID: 'deepseek-v4.1-flash', input: 40, output: 4 })), // out of 5h+week, in month
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: Date.UTC(2026, 7, 15, 12, 0, 0), modelID: 'deepseek-v4.1-flash', input: 80, output: 8 })), // last month — out of all
  ];
  const { models } = aggregateOpenCodeGoUsage(events, { now: NOW });
  const m = models.find(x => x.modelId === 'deepseek-v4.1-flash');
  assert.equal(m.fiveHour.input, 10, 'only the trailing-5h event counts');
  assert.equal(m.fiveHour.requests, 1);
  assert.equal(m.week.input, 10 + 20, 'this-week events count (Mon-Sun ET)');
  assert.equal(m.week.requests, 2);
  assert.equal(m.month.input, 10 + 20 + 40, 'this-month events count');
  assert.equal(m.month.requests, 3);
});

test('estimateBucketCostUsd computes a known price and flags an unknown one', () => {
  const bucket = { input: 1_000_000, output: 100_000, cacheRead: 0, requests: 3 };
  const known = estimateBucketCostUsd(bucket, { input: 0.00000015, output: 0.0000006, cacheRead: 0.000000003 });
  assert.equal(known.unknown, false);
  assert.ok(Math.abs(known.costUsd - (0.15 + 0.06)) < 1e-9);

  const unknown = estimateBucketCostUsd(bucket, null);
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.costUsd, null);

  // A used token category (cacheRead > 0) with no rate for it is unknown too,
  // even though input/output are priced.
  const partial = estimateBucketCostUsd({ input: 10, output: 10, cacheRead: 500, requests: 1 }, { input: 0.001, output: 0.002, cacheRead: null });
  assert.equal(partial.unknown, true);

  const zeroRequests = estimateBucketCostUsd({ input: 0, output: 0, cacheRead: 0, requests: 0 }, null);
  assert.equal(zeroRequests.unknown, false);
  assert.equal(zeroRequests.costUsd, 0);
});

test('windowLimitUsd derives 5h=20%, week=50%, month=100% of the monthly limit', () => {
  assert.equal(windowLimitUsd(60, 'fiveHour'), 12);
  assert.equal(windowLimitUsd(60, 'week'), 30);
  assert.equal(windowLimitUsd(60, 'month'), 60);
  assert.equal(windowLimitUsd(null, 'month'), null);
});

test('buildOpenCodeGoModelEntry: priced model gets headroom, unpriced model shows requests + unknown', () => {
  const priceTable = { 'deepseek-v4.1-flash': { input: 0.00000015, output: 0.0000006, cacheRead: 0.000000003 } };
  const limitTable = { 'deepseek-v4.1-flash': { monthlyLimitUsd: 60 } };

  const priced = buildOpenCodeGoModelEntry(
    { modelId: 'deepseek-v4.1-flash', fiveHour: { input: 1_000_000, output: 0, cacheRead: 0, requests: 5 }, week: { input: 0, output: 0, cacheRead: 0, requests: 0 }, month: { input: 0, output: 0, cacheRead: 0, requests: 0 } },
    { priceTable, limitTable },
  );
  assert.equal(priced.priceKnown, true);
  assert.equal(priced.windows.fiveHour.costUnknown, false);
  assert.ok(Math.abs(priced.windows.fiveHour.estimatedCostUsd - 0.15) < 1e-9);
  assert.equal(priced.windows.fiveHour.limitUsd, 12);
  assert.ok(priced.windows.fiveHour.headroomUsd > 0);

  const unpriced = buildOpenCodeGoModelEntry(
    { modelId: 'some-new-model', fiveHour: { input: 500, output: 20, cacheRead: 0, requests: 4 }, week: { input: 0, output: 0, cacheRead: 0, requests: 0 }, month: { input: 0, output: 0, cacheRead: 0, requests: 0 } },
    { priceTable, limitTable },
  );
  assert.equal(unpriced.priceKnown, false);
  assert.equal(unpriced.windows.fiveHour.costUnknown, true);
  assert.equal(unpriced.windows.fiveHour.estimatedCostUsd, null);
  assert.equal(unpriced.windows.fiveHour.requests, 4, 'request count is still shown when the dollar figure is unknown');
});

test('buildOpenCodeGoQuotaEntries sorts by monthly cost and keeps every model separate', () => {
  const events = [
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: NOW, modelID: 'kimi-k3', input: 1000, output: 100 })),
    parseOpenCodeGoMessageRow(msgRow({ timeCreated: NOW, modelID: 'deepseek-v4.1-flash', input: 1_000_000, output: 100_000 })),
  ];
  const priceTable = {
    'kimi-k3': { input: 0.000003, output: 0.000015, cacheRead: 0.0000003 },
    'deepseek-v4.1-flash': { input: 0.00000015, output: 0.0000006, cacheRead: 0.000000003 },
  };
  const { entries } = buildOpenCodeGoQuotaEntries(events, { now: NOW, priceTable, limitTable: {} });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].modelId, 'deepseek-v4.1-flash', 'higher monthly estimate sorts first');
});

test('hasOpenCodeGoCredential reads the same auth-list output real `opencode auth list` prints', async () => {
  const present = await hasOpenCodeGoCredential({
    execFileImpl: async () => 'Provider          Method\nOpenCode Go api   api\nanthropic         oauth\n',
  });
  assert.equal(present, true);

  const absent = await hasOpenCodeGoCredential({
    execFileImpl: async () => 'Provider    Method\nanthropic   oauth\n',
  });
  assert.equal(absent, false);

  const errored = await hasOpenCodeGoCredential({
    execFileImpl: async () => { throw new Error('opencode not found'); },
  });
  assert.equal(errored, false, 'a probe failure must never crash the drawer — treated as absent');
});

test('buildOpenCodeGoQuotaSnapshot is absent (not_configured) without the opencode-go credential', async () => {
  const snapshot = await buildOpenCodeGoQuotaSnapshot({
    now: NOW,
    execFileImpl: async (bin, args) => {
      if (args[0] === 'auth') return 'Provider    Method\nanthropic   oauth\n';
      throw new Error('db should not be queried when there is no credential');
    },
  });
  assert.equal(snapshot.status, 'not_configured');
  assert.equal(snapshot.credentialed, false);
  assert.equal(snapshot.models.length, 0);
});

test('buildOpenCodeGoQuotaSnapshot: end-to-end fixture -> labelled estimate, console link, per-model windows', async () => {
  const rows = [
    msgRow({ timeCreated: NOW - 1 * HOUR_MS, modelID: 'deepseek-v4.1-flash', input: 1_000_000, output: 100_000, cacheRead: 0 }),
    msgRow({ timeCreated: NOW - 2 * HOUR_MS, modelID: 'kimi-k3', input: 1000, output: 100 }),
  ];
  const snapshot = await buildOpenCodeGoQuotaSnapshot({
    now: NOW,
    execFileImpl: async (bin, args) => {
      if (args[0] === 'auth') return 'Provider          Method\nOpenCode Go api   api\n';
      if (args[0] === 'db') return JSON.stringify(rows);
      throw new Error(`unexpected call: ${args.join(' ')}`);
    },
  });
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.credentialed, true);
  assert.equal(snapshot.estimate, true, 'must be labelled an estimate');
  assert.equal(snapshot.consoleUrl, 'https://opencode.ai/auth', 'must link to the official console');
  assert.equal(snapshot.models.length, 2);
  const deepseek = snapshot.models.find(m => m.modelId === 'deepseek-v4.1-flash');
  assert.ok(deepseek);
  assert.equal(deepseek.priceKnown, true, 'seeded from the checked-in Go price table');
  assert.equal(deepseek.windows.fiveHour.requests, 1);
  assert.ok(deepseek.windows.fiveHour.estimatedCostUsd > 0);
});

test('buildOpenCodeGoQuotaSnapshot preserves the cache on a DB read failure rather than crashing', async () => {
  const snapshot = await buildOpenCodeGoQuotaSnapshot({
    now: NOW,
    execFileImpl: async (bin, args) => {
      if (args[0] === 'auth') return 'Provider          Method\nOpenCode Go api   api\n';
      throw new Error('db locked');
    },
  });
  assert.equal(snapshot.status, 'error');
  assert.match(snapshot.error, /db locked/);
  assert.deepEqual(snapshot.models, []);
});
