import { createTestDatabase } from './db.mjs';
import { startTwins } from './twins/services.mjs';
import { startApiServer } from './servers/api-server.mjs';
import { startWorker } from './servers/worker.mjs';

export { createTestDatabase, startTwins, startApiServer, startWorker };
export { startStoreTwin } from './twins/store.mjs';
export { startReachTwin } from './twins/reach.mjs';
export { startCrewTwin } from './twins/crew.mjs';
export { startPeopleTwin } from './twins/people.mjs';
export { startDailyTwin } from './twins/daily.mjs';
export { defineSignedTwin } from './twins/signed.mjs';
export { makeToneWebm } from './audio.mjs';
export { startRouteServer } from './servers/routes.mjs';
export { startWhisperTwin } from './twins/whisper.mjs';

// App handlers read process.env, so concurrent flows use separate test processes.
let active = false;
export async function startHarness({
  root = process.cwd(), schema, buckets = [], env = {}, seed, worker,
  databaseEnv = 'DATABASE_URL', apiUrlEnv = 'APP_BASE_URL', workerUrlEnv = 'WORKER_WAKE_URL',
  userHeaders = uid => uid ? { 'x-test-uid': uid } : {},
  hostMap = {},
} = {}) {
  if (globalThis.fetch.name !== 'e2eFetch') throw new Error('Preload twins-kit/register.mjs with --import');
  if (active) throw new Error('Stop the active harness before starting another in this process');
  active = true;
  const previous = new Map();
  function setEnv(key, value) {
    if (!previous.has(key)) previous.set(key, process.env[key]);
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  let db, twins, api, workerProc, stopping;
  async function cleanup() {
    const errors = [];
    for (const close of [workerProc?.stop, api?.close, globalThis.__e2eEndNeonPools, twins?.close, db?.drop]) {
      try { await close?.(); } catch (error) { errors.push(error); }
    }
    for (const [key, value] of previous) setEnv(key, value);
    active = false;
    if (errors.length) throw new AggregateError(errors, 'Harness cleanup failed');
  }
  const stop = () => stopping ??= cleanup();
  try {
    db = await createTestDatabase({ schema });
    twins = await startTwins({ buckets });
    const values = typeof env === 'function' ? await env({ db, twins, buckets }) : env;
    for (const [key, value] of Object.entries(values)) setEnv(key, value);
    setEnv('E2E_TWINS', JSON.stringify({ ...twins.hostMap, ...hostMap }));
    setEnv(databaseEnv, db.url);
    api = await startApiServer({ root });
    setEnv(apiUrlEnv, api.url);
    if (worker) {
      workerProc = await startWorker(worker);
      setEnv(workerUrlEnv, workerProc.url);
    }
    const harness = result();
    if (seed) await seed(harness);
    return harness;
  } catch (error) {
    await stop();
    throw error;
  }
  // Authentication headers come from the consuming project.
  async function call(uid, method, urlPath, body) {
    const headers = { ...await userHeaders(uid) };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(api.url + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data = text;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: r.status, data, headers: r.headers };
  }

  function result() {
    return {
      db, twins, api, worker: workerProc ?? null, bucket: buckets[0],
      query: db.query,
      call,
      get: (uid, p) => call(uid, 'GET', p),
      post: (uid, p, b) => call(uid, 'POST', p, b ?? {}),
      patch: (uid, p, b) => call(uid, 'PATCH', p, b ?? {}),
      put: (uid, p, b) => call(uid, 'PUT', p, b ?? {}),
      del: (uid, p, b) => call(uid, 'DELETE', p, b),
      stop,
    };
  }
}

// Waits for an async condition (e.g. the worker finishing a job).
export async function eventually(fn, { timeout = 30000, interval = 200, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`timed out waiting for ${what}` + (last instanceof Error ? ': ' + last.message : ''));
}
