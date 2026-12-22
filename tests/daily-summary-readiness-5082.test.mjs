import assert from 'node:assert/strict';
import test from 'node:test';
import { createDailyCountsSnapshot } from '../src/daily-counts-snapshot.js';
import { mountDailySummaryRoutes } from '../src/routes/daily-summary.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function routeHarness(snapshot) {
  let handler;
  const app = {
    get(path, fn) { if (path === '/api/daily-summary') handler = fn; },
    post() {},
  };
  const config = { projects: { alpha: { display_name: 'Alpha' } }, settings: {} };
  mountDailySummaryRoutes({
    app,
    config,
    snapshot,
    getCompletionProjectionEntries: async () => [],
    getProjectColor: () => ({ hex: '#123456' }),
    resolveSivantsJwt: () => null,
    resolveGoogleApiKey: () => null,
    callSivants: async () => ({}),
  });

  return async function request() {
    const result = { statusCode: 200, headers: {}, body: null };
    const res = {
      set(name, value) { result.headers[name] = value; return res; },
      status(code) { result.statusCode = code; return res; },
      json(body) { result.body = body; return res; },
    };
    await handler({ query: { refresh: '1', window: 'day' } }, res);
    return result;
  };
}

test('abandoned startup warm self-heals with one exact shared build operation', async () => {
  const gate = deferred();
  let builds = 0;
  const snapshot = createDailyCountsSnapshot({
    config: { projects: { alpha: { display_name: 'Alpha' } } },
    getCompletionProjectionEntries: async () => { builds++; return gate.promise; },
  });
  const request = routeHarness(snapshot);

  const [first, simultaneous] = await Promise.all([request(), request()]);
  assert.equal(first.statusCode, 503);
  assert.equal(first.body.error, 'snapshot_warming');
  assert.equal(first.body.message, 'Updating project summaries…');
  assert.equal(simultaneous.statusCode, 503);
  assert.equal(builds, 1);

  const sharedA = snapshot.ensureBuilding();
  const sharedB = snapshot.ensureBuilding();
  assert.strictEqual(sharedA, sharedB, 'ensureBuilding exposes the exact shared operation');

  gate.resolve([{ number: '1', date: new Date().toISOString(), status: 'Shipped' }]);
  await sharedA;
  const ready = await request();
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.body.totals.count, 1);
  snapshot.stop();
});

test('failed lazy build is explicit and retries only after bounded backoff', async () => {
  let clock = 10_000;
  const attempts = [deferred(), deferred()];
  let builds = 0;
  const snapshot = createDailyCountsSnapshot({
    config: { projects: { alpha: { display_name: 'Alpha' } } },
    getCompletionProjectionEntries: async () => attempts[builds++].promise,
    now: () => clock,
  });
  const request = routeHarness(snapshot);

  const first = await request();
  assert.equal(first.body.error, 'snapshot_warming');
  attempts[0].reject(new Error('controlled cold-build failure'));
  await snapshot.ensureBuilding().catch(() => {});

  const failed = await request();
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.body.error, 'snapshot_temporarily_unavailable');
  assert.equal(failed.body.state, 'failed');
  assert.equal(failed.body.message, 'Project summaries are temporarily unavailable. Orbit will retry automatically.');
  assert.equal(builds, 1, 'request inside backoff must not immediately rebuild');

  clock += 1999;
  await request();
  assert.equal(builds, 1);
  clock += 1;
  const retrying = await request();
  assert.equal(retrying.body.error, 'snapshot_warming');
  assert.equal(builds, 2);
  attempts[1].resolve([]);
  await snapshot.ensureBuilding();
  snapshot.stop();
});

test('stop prevents lazy builds and post-stop mutation', async () => {
  const gate = deferred();
  const snapshot = createDailyCountsSnapshot({
    config: { projects: { alpha: { display_name: 'Alpha' } } },
    getCompletionProjectionEntries: async () => gate.promise,
  });
  const build = snapshot.ensureBuilding();
  snapshot.stop();
  gate.resolve([{ number: '1', date: new Date().toISOString(), status: 'Shipped' }]);
  await build;
  assert.equal(snapshot.isSnapshotReady(), false);
  assert.equal(snapshot.ensureBuilding(), null);
  assert.equal(snapshot._entriesBySlug.size, 0);
});
