import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateDailySummaryData, mountDailySummaryRoutes } from '../src/routes/daily-summary.js';

test('fleet scope (default) counts every machine and reports a machine breakdown', async () => {
  const now = Date.parse('2026-05-27T15:00:00.000Z');
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  const entries = [
    { number: '1', completedAt: '2026-05-27T09:00:00.000Z', status: 'completed', queueRowId: 1 },
    { number: '2', completedAt: '2026-05-27T10:00:00.000Z', status: 'completed', ranOnAnotherNode: true, sourceNode: 'chris@Chris-PC (win32)' },
    { number: '3', completedAt: '2026-05-27T11:00:00.000Z', status: 'failed', ranOnAnotherNode: true, sourceNode: 'chris@Chris-PC (win32)' },
  ];

  const data = await aggregateDailySummaryData({
    config,
    getCompletionProjectionEntries: async () => entries,
    winKey: '24h',
    now,
  });

  assert.equal(data.scope, 'fleet');
  assert.equal(data.totals.count, 3, 'every completion entry counts, shipped or not');
  assert.equal(data.totals.fail, 1);
  assert.deepEqual(
    data.machines.map((m) => ({ id: m.id, label: m.label, count: m.count, fail: m.fail })).sort((a, b) => a.label.localeCompare(b.label)),
    [
      { id: '__local__', label: 'This machine', count: 1, fail: 0 },
      { id: 'chris@Chris-PC (win32)', label: 'chris@Chris-PC (win32)', count: 2, fail: 1 },
    ].sort((a, b) => a.label.localeCompare(b.label)),
  );
});

test('local scope keeps only entries this machine ran and drops the fleet-wide highs source', async () => {
  const now = Date.parse('2026-05-27T15:00:00.000Z');
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  const entries = [
    { number: '1', completedAt: '2026-05-27T09:00:00.000Z', status: 'completed', queueRowId: 1 },
    { number: '2', completedAt: '2026-05-27T10:00:00.000Z', status: 'completed', ranOnAnotherNode: true, sourceNode: 'another-node' },
  ];
  // A fleet-wide precomputed map that would leak another machine's history into
  // a "this machine" all-time high if local scope used it.
  const precomputedDailyCounts = new Map([['2026-01-01', 999]]);

  const local = await aggregateDailySummaryData({
    config,
    getCompletionProjectionEntries: async () => entries,
    winKey: '24h',
    now,
    scope: 'local',
    precomputedDailyCounts,
  });

  assert.equal(local.scope, 'local');
  assert.equal(local.totals.count, 1, 'the remote entry is excluded from the local total');
  assert.equal(local.projects[0].count, 1);
  assert.equal(local.machines.length, 1);
  assert.equal(local.machines[0].id, '__local__');
  assert.notEqual(local.highAllTime?.count, 999, 'local highs must not read the fleet-wide precomputed map');

  const fleet = await aggregateDailySummaryData({
    config,
    getCompletionProjectionEntries: async () => entries,
    winKey: '24h',
    now,
    scope: 'fleet',
  });
  assert.equal(fleet.totals.count, 2, 'fleet scope is unaffected by the local filter');
});

test('duplicate identities across sources collapse into one entry regardless of scope', async () => {
  const now = Date.parse('2026-05-27T15:00:00.000Z');
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  // The same prompt logged twice: once as a cross-node completion-log spine
  // entry and once with this machine's own queue-row evidence. Both identify
  // prompt #10, so they must collapse to a single counted completion.
  const entries = [
    { number: '10', date: '2026-05-27', completedAt: '2026-05-27T08:00:00.000Z', status: 'completed', completionLogSpine: true, ranOnAnotherNode: true, sourceNode: 'another-node' },
    { number: '10', date: '2026-05-27', completedAt: '2026-05-27T08:00:00.000Z', status: 'completed', queueRowId: 10, completionRegistration: true },
  ];

  const data = await aggregateDailySummaryData({
    config,
    getCompletionProjectionEntries: async () => entries,
    winKey: '24h',
    now,
  });

  assert.equal(data.totals.count, 1, 'one completion must not be double-counted across sources');
  assert.equal(data.machines.reduce((sum, m) => sum + m.count, 0), 1, 'the machine breakdown must not double-count the deduped entry either');
});

test('the route threads scope through the query param, caching each scope separately', async () => {
  const entries = [
    { number: '1', completedAt: new Date().toISOString(), status: 'completed', queueRowId: 1 },
    { number: '2', completedAt: new Date().toISOString(), status: 'completed', ranOnAnotherNode: true, sourceNode: 'another-node' },
  ];
  let handler;
  const app = {
    get(path, fn) { if (path === '/api/daily-summary') handler = fn; },
    post() {},
  };
  const config = { projects: { alpha: { display_name: 'Alpha' } }, settings: {} };
  mountDailySummaryRoutes({
    app,
    config,
    getCompletionProjectionEntries: async () => entries,
    getProjectColor: () => ({ hex: '#123456' }),
    resolveSivantsJwt: () => null,
    resolveGoogleApiKey: () => null,
    callSivants: async () => ({}),
  });

  const request = async (scope) => {
    let body;
    await handler(
      { query: { window: '24h', refresh: '1', ...(scope ? { scope } : {}) } },
      { json(value) { body = value; return this; }, status() { return this; }, set() { return this; } },
    );
    return body;
  };

  const fleet = await request('fleet');
  assert.equal(fleet.scope, 'fleet');
  assert.equal(fleet.totals.count, 2);

  const local = await request('local');
  assert.equal(local.scope, 'local');
  assert.equal(local.totals.count, 1);

  const fleetAgain = await request('fleet');
  assert.equal(fleetAgain.totals.count, 2, 'the local request must not have clobbered the fleet cache entry');

  const unscoped = await request();
  assert.equal(unscoped.scope, 'fleet', 'omitting scope defaults to fleet, preserving existing behavior');
});
