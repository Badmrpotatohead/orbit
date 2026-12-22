import assert from 'node:assert/strict';
import test from 'node:test';
import { createDailyCountsSnapshot } from '../src/daily-counts-snapshot.js';

function isoDaysAgo(now, days) {
  return new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
}

test('cold build aggregates per-project counts entirely from memory', async () => {
  const now = Date.now();
  const config = { projects: { alpha: { display_name: 'Alpha' }, beta: { display_name: 'Beta' } } };
  let reads = 0;
  const getCompletionProjectionEntries = async (slug) => {
    reads++;
    if (slug === 'alpha') {
      return [
        { number: '1', date: isoDaysAgo(now, 0), status: 'Shipped' },
        { number: '2', date: isoDaysAgo(now, 0), status: 'Shipped' },
      ];
    }
    return [{ number: '9', date: isoDaysAgo(now, 0), status: 'Shipped' }];
  };

  const snap = createDailyCountsSnapshot({ config, getCompletionProjectionEntries });
  await snap.buildSnapshotFromProjection();
  assert.equal(snap.isSnapshotReady(), true);

  const readsAfterBuild = reads;
  const summary = await snap.getDailySummary('day', now);
  // No further file reads happened to serve the request.
  assert.equal(reads, readsAfterBuild);
  assert.equal(summary.totals.count, 3);
  const alpha = summary.projects.find((p) => p.name === 'Alpha');
  assert.equal(alpha.count, 2);
});

test('completion events update counts without re-reading on the request path', async () => {
  const now = Date.now();
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  let store = [{ number: '1', date: isoDaysAgo(now, 0), status: 'Shipped' }];
  const getCompletionProjectionEntries = async () => store.slice();

  const snap = createDailyCountsSnapshot({ config, getCompletionProjectionEntries });
  await snap.buildSnapshotFromProjection();

  let s = await snap.getDailySummary('day', now);
  assert.equal(s.totals.count, 1);

  // A new prompt ships, then a completion event fires.
  store = store.concat([{ number: '2', date: isoDaysAgo(now, 0), status: 'Shipped' }]);
  await snap._resyncSlug('alpha', now);

  s = await snap.getDailySummary('day', now);
  assert.equal(s.totals.count, 2);
});

test('events arriving before build completes are buffered then applied', async () => {
  const now = Date.now();
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  const getCompletionProjectionEntries = async () => [{ number: '1', date: isoDaysAgo(now, 0), status: 'Shipped' }];
  const snap = createDailyCountsSnapshot({ config, getCompletionProjectionEntries });

  // Event before ready — must not throw and must be buffered.
  assert.equal(snap.isSnapshotReady(), false);
  snap.queueEvent('alpha');

  await snap.buildSnapshotFromProjection();
  const s = await snap.getDailySummary('day', now);
  assert.equal(s.totals.count, 1);
});

test('global daily counts retain history beyond the entry window for all-time highs', async () => {
  const now = Date.now();
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  const getCompletionProjectionEntries = async () => ([
    // 100 days ago — outside the 35-day entry retention but inside count retention.
    { number: '1', date: isoDaysAgo(now, 100), status: 'Shipped' },
    { number: '2', date: isoDaysAgo(now, 100), status: 'Shipped' },
    { number: '3', date: isoDaysAgo(now, 100), status: 'Shipped' },
    { number: '4', date: isoDaysAgo(now, 0), status: 'Shipped' },
  ]);
  const snap = createDailyCountsSnapshot({ config, getCompletionProjectionEntries });
  await snap.buildSnapshotFromProjection();

  const global = snap.getGlobalDailyCounts();
  // The 100-day-old day still contributes 3 to the all-time count map.
  const maxDay = Math.max(...[...global.values()]);
  assert.equal(maxDay, 3);

  const s = await snap.getDailySummary('day', now);
  assert.equal(s.highAllTime.count, 3);
  // But today's window only counts today's single prompt.
  assert.equal(s.totals.count, 1);
});

test('concurrent events for one slug collapse without losing the final state', async () => {
  const now = Date.now();
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  let store = [{ number: '1', date: isoDaysAgo(now, 0), status: 'Shipped' }];
  const getCompletionProjectionEntries = async () => store.slice();
  const snap = createDailyCountsSnapshot({ config, getCompletionProjectionEntries });
  await snap.buildSnapshotFromProjection();

  store = store.concat([
    { number: '2', date: isoDaysAgo(now, 0), status: 'Shipped' },
    { number: '3', date: isoDaysAgo(now, 0), status: 'Shipped' },
  ]);
  // Fire several resyncs concurrently; final state must reflect the store.
  await Promise.all([
    snap._resyncSlug('alpha', now),
    snap._resyncSlug('alpha', now),
    snap._resyncSlug('alpha', now),
  ]);
  const s = await snap.getDailySummary('day', now);
  assert.equal(s.totals.count, 3);
});

test('getDailySummary threads scope through the lean in-memory cache (Prompt #7208a)', async () => {
  const now = Date.now();
  const config = { projects: { alpha: { display_name: 'Alpha' } } };
  const getCompletionProjectionEntries = async () => ([
    { number: '1', date: isoDaysAgo(now, 0), status: 'Shipped', queueRowId: 1 },
    { number: '2', date: isoDaysAgo(now, 0), status: 'Shipped', ranOnAnotherNode: true, sourceNode: 'another-node' },
    // A day-old day-only entry sets a fleet-wide all-time high that local scope
    // must not see, since it never touches the (fleet-only) precomputed map.
    { number: '3', date: isoDaysAgo(now, 100), status: 'Shipped', ranOnAnotherNode: true, sourceNode: 'another-node' },
    { number: '4', date: isoDaysAgo(now, 100), status: 'Shipped', ranOnAnotherNode: true, sourceNode: 'another-node' },
    { number: '5', date: isoDaysAgo(now, 100), status: 'Shipped', ranOnAnotherNode: true, sourceNode: 'another-node' },
  ]);
  const snap = createDailyCountsSnapshot({ config, getCompletionProjectionEntries });
  await snap.buildSnapshotFromProjection();

  const fleet = await snap.getDailySummary('day', now, 'fleet');
  assert.equal(fleet.scope, 'fleet');
  assert.equal(fleet.totals.count, 2);
  assert.equal(fleet.highAllTime.count, 3, 'fleet highs read the precomputed global map');

  const local = await snap.getDailySummary('day', now, 'local');
  assert.equal(local.scope, 'local');
  assert.equal(local.totals.count, 1, 'the ranOnAnotherNode entry is excluded from the local total');
  assert.notEqual(local.highAllTime?.count, 3, 'local scope must not read the fleet-wide precomputed highs');
});
