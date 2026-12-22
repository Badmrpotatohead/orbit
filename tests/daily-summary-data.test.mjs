import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateDailySummaryData,
  buildDailySummaryMilestones,
  mountDailySummaryRoutes,
} from '../src/routes/daily-summary.js';

test('aggregateDailySummaryData reads completion projection entries', async () => {
  const now = Date.parse('2026-05-26T03:53:00.000Z');
  const config = {
    projects: {
      alpha: { display_name: 'Alpha' },
    },
  };

  const getCompletionProjectionEntries = async () => ([
    { number: '1', date: '2026-05-25T23:30:00-04:00', status: 'Shipped' },
    { number: '2', date: '2026-05-24T22:30:00-04:00', status: 'Shipped' },
    { number: '3', date: '2026-05-25', status: 'Shipped' },
  ]);

  const data = await aggregateDailySummaryData({
    config,
    getCompletionProjectionEntries,
    winKey: '24h',
    now,
  });

  assert.equal(data.window, '24h');
  assert.equal(data.projects.length, 1);
  assert.equal(data.projects[0].name, 'Alpha');
  assert.equal(data.projects[0].count, 2);
  assert.equal(data.projects[0].range, '#1 -> #3');
  assert.equal(data.totals.count, 2);
  assert.equal(data.delta.count, 1);
});

test('projection-only projects are counted, duplicate identities collapse, and real completion hours win', async () => {
  const now = Date.parse('2026-05-27T15:00:00.000Z');
  const config = {
    projects: {
      alpha: { display_name: 'Alpha' },
      'cadenze-api': { display_name: 'Cadenze API' },
      blc: { display_name: 'BLC' },
      solarwidget: { display_name: 'SolarWidget' },
    },
  };
  const entries = {
    alpha: [
      {
        number: '10',
        date: '2026-05-27',
        completedAt: '2026-05-27',
        status: 'completed',
        description: 'Log identity',
        completionLogSpine: true,
      },
      {
        number: '10',
        date: '2026-05-27',
        completedAt: '2026-05-27T08:15:00-04:00',
        status: 'completed',
        description: 'Registered identity',
        queueRowId: 10,
        completionRegistration: true,
      },
    ],
    'cadenze-api': [{ number: '20', completedAt: '2026-05-27T09:05:00.000Z', status: 'completed' }],
    blc: [{ number: '30', date: '2026-05-27T10:10:00.000Z', status: 'completed' }],
    solarwidget: [{ number: '40', timestamp: '2026-05-27T11:20:00.000Z', status: 'completed' }],
  };

  const data = await aggregateDailySummaryData({
    config,
    getCompletionProjectionEntries: async slug => entries[slug] || [],
    winKey: '24h',
    now,
  });

  assert.equal(data.totals.count, 4);
  assert.deepEqual(data.projects.map(project => project.slug).sort(), ['alpha', 'blc', 'cadenze-api', 'solarwidget']);
  const alpha = data.projects.find(project => project.slug === 'alpha');
  assert.equal(alpha.count, 1, 'one completion cannot count twice under log and registration identities');
  assert.equal(alpha.hourly[8], 1, 'the registered completion keeps its real hour');
  assert.equal(alpha.hourly[12], 0, 'the date-only fallback must not replace a real projection timestamp');
});

test('a published projection refreshes the snapshot and invalidates the five-minute route cache', async () => {
  let entries = [{ number: '1', completedAt: new Date().toISOString(), status: 'completed' }];
  let handler;
  const app = {
    get(path, fn) { if (path === '/api/daily-summary') handler = fn; },
    post() {},
  };
  const config = { projects: { alpha: { display_name: 'Alpha' } }, settings: {} };
  const snapshot = {
    current: entries,
    isSnapshotReady: () => true,
    getDailySummary: (_winKey, now) => aggregateDailySummaryData({
      config,
      getCompletionProjectionEntries: async () => snapshot.current,
      winKey: '24h',
      now,
    }),
    async refreshProject() { snapshot.current = entries; },
  };
  const controls = mountDailySummaryRoutes({
    app,
    config,
    snapshot,
    getCompletionProjectionEntries: async () => entries,
    getProjectColor: () => ({ hex: '#123456' }),
    resolveSivantsJwt: () => null,
    resolveGoogleApiKey: () => null,
    callSivants: async () => ({}),
  });
  const request = async (refresh = false) => {
    let body;
    await handler(
      { query: { window: '24h', ...(refresh ? { refresh: '1' } : {}) } },
      { json(value) { body = value; return this; }, status() { return this; }, set() { return this; } },
    );
    return body;
  };

  assert.equal((await request(true)).totals.count, 1);
  entries = [...entries, { number: '2', completedAt: new Date().toISOString(), status: 'completed' }];
  assert.equal((await request()).totals.count, 1, 'the pre-publication response remains cached');
  await controls.projectionUpdated('alpha');
  assert.equal((await request()).totals.count, 2, 'publication bypasses the previous five-minute TTL');
});

test('buildDailySummaryMilestones returns notable ships and deduped focus areas', async () => {
  const milestoneCandidates = [
    { id: 'orbit:1', project: 'Orbit', title: 'Feature: Pipeline dashboard', complexity: 'high', notable: true },
    { id: 'orbit:2', project: 'Orbit', title: 'Add sandbox controls', complexity: 'high_ui', notable: true },
    { id: 'orbit:3', project: 'Orbit', title: 'Fix pipeline retry', complexity: 'medium', notable: false },
    { id: 'orbit:4', project: 'Orbit', title: 'Patch pipeline queue', complexity: 'medium', notable: false },
    { id: 'orbit:5', project: 'Orbit', title: 'Update pipeline logs', complexity: 'medium', notable: false },
    { id: 'orbit:6', project: 'Orbit', title: 'Validation pipeline state', complexity: 'medium', notable: false },
    { id: 'orbit:7', project: 'Orbit', title: 'Pipeline summary cards', complexity: 'medium', notable: false },
    { id: 'orbit:8', project: 'Orbit', title: 'Pipeline chart hover', complexity: 'medium', notable: false },
  ];
  // #8582 — built without a model: themes come from the predefined tags in
  // each title, and a notable ship is described by its own title.
  const milestones = await buildDailySummaryMilestones({
    sourceElapsedMs: 100,
    milestoneCandidates,
  });

  assert.deepEqual(milestones, {
    ships: [
      { project: 'Orbit', text: 'Feature: Pipeline dashboard' },
      { project: 'Orbit', text: 'Add sandbox controls' },
    ],
    clusters: [
      { project: 'Orbit', theme: 'pipeline', count: 6 },
    ],
  });
});

test('buildDailySummaryMilestones hides output below thresholds or after slow fetches', async () => {
  const slow = await buildDailySummaryMilestones({
    sourceElapsedMs: 2001,
    milestoneCandidates: [
      { id: 'orbit:1', project: 'Orbit', title: 'Feature: Pipeline dashboard', complexity: 'high', notable: true },
    ],
  });

  assert.equal(slow, null);

  const lowVolume = await buildDailySummaryMilestones({
    sourceElapsedMs: 100,
    milestoneCandidates: [
      { id: 'orbit:1', project: 'Orbit', title: 'Feature: Pipeline dashboard', complexity: 'high', notable: true },
      { id: 'orbit:2', project: 'Orbit', title: 'Pipeline retry', complexity: 'medium', notable: false },
    ],
  });

  assert.equal(lowVolume, null);
});
