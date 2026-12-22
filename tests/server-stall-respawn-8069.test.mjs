import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { assessServerRespawn } from '../src/server-respawn-safety.js';
import { mountServerStallDevHook } from '../src/routes/server-stall.js';
import { readFileSync } from 'node:fs';
import { createSingleFlight, settleManagedServerBeforeStart } from '../src/server-manager.js';

test('a short connection failure does not authorize replacement; twenty seconds does', async () => {
  const fetchImpl = async () => { throw Error('connection refused'); };
  assert.equal((await assessServerRespawn({ fetchImpl, unresponsiveSince: 0, now: () => 19_999 })).allowed, false);
  const decision = await assessServerRespawn({ fetchImpl, unresponsiveSince: 0, now: () => 20_000 });
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, 'server-unresponsive');
});

test('a slow HTTP error clears replacement authority after a sustained outage', async t => {
  const server = createServer((_req, res) => {
    setTimeout(() => { res.writeHead(503); res.end('{"responsiveness":{"status":"critical"}}'); }, 80);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const decision = await assessServerRespawn({ origin: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 1000, unresponsiveSince: 0, now: () => 60_000 });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'server-responding');
  assert.equal(decision.responsiveness.observed, 'responding:http-503');
});

test('a reply with a stalled body still preserves the responsive server', async t => {
  const server = createServer((_req, res) => { res.writeHead(200); res.flushHeaders(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const decision = await assessServerRespawn({ origin: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 100, unresponsiveSince: 0, now: () => 60_000 });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'server-responding');
});

test('the final confirmation preserves a response slower than the old eight-second probe', async () => {
  const decision = await assessServerRespawn({ unresponsiveSince: 0, now: () => 29_000,
    fetchImpl: async (_url, { signal }) => {
      const aborted = new Promise((_, reject) => signal.addEventListener('abort',
        () => reject(Object.assign(Error('probe aborted'), { name: 'AbortError' })), { once: true }));
      const response = new Promise(resolve => setTimeout(() => resolve({ status: 200, json: async () => ({}) }), 9000));
      return Promise.race([aborted, response]);
    },
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'server-responding');
});

test('replacement still refuses an unverified server PID', async () => {
  const result = await settleManagedServerBeforeStart({
    readPidState: () => ({ pid: 100, port: 4853 }), managedPid: 101, pidAlive: () => true,
    assessRespawn: async () => ({ allowed: true, reason: 'server-unresponsive' }),
    killExact: () => assert.fail('must not kill an unowned server'),
    log: () => {},
  });
  assert.equal(result.settled, false);
  assert.equal(result.reason, 'server-pid-identity-unverified');
});

test('concurrent replacement starts share one flight until the first start settles', async () => {
  let starts = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const singleFlight = createSingleFlight(async () => {
    starts += 1;
    await gate;
    return 'started';
  });

  const first = singleFlight();
  const second = singleFlight();
  const third = singleFlight();
  assert.strictEqual(second, first);
  assert.strictEqual(third, first);
  await Promise.resolve();
  assert.equal(starts, 1);
  release();
  assert.equal(await first, 'started');
  await Promise.resolve();
  await singleFlight();
  assert.equal(starts, 2);
});

test('health-triggered restart requests join the same server-start flight', () => {
  const manager = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
  const restartScheduler = manager.slice(manager.indexOf('function scheduleUnexpectedRestart('), manager.indexOf('\n/** @type {Set'));
  assert.match(restartScheduler, /const activeStart = _startServerSingleFlight\.inFlight/);
  assert.match(restartScheduler, /joining in-progress server start/);
  assert.match(restartScheduler, /void activeStart\.then/);
});

test('a server child that loses its bind race exits instead of remaining as a non-listener', () => {
  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const startCommand = index.slice(index.indexOf(".command('start')"), index.indexOf('// ---------------------------------------------------------------------------\n// orbit stop'));
  assert.match(startCommand, /await startOrbit\([\s\S]*?catch \(error\) \{[\s\S]*?process\.exit\(1\)/);
});

function hook(env, runs) {
  let handler;
  let blockedMs = null;
  let reads = 0;
  const mounted = mountServerStallDevHook({
    env, app: { post: (_route, auth, fn) => { assert.equal(auth, 'strict-localhost'); handler = fn; } },
    requireLocalhostStrict: 'strict-localhost', readActiveRuns: () => { reads++; return runs; },
    block: ms => { blockedMs = ms; },
  });
  let status;
  let body;
  const res = { status: code => { status = code; return res; }, json: value => { body = value; return res; } };
  handler?.({}, res);
  return { mounted, blockedMs, reads, status, body };
}

const devEnv = { ORBIT_IS_PACKAGED: '0', ORBIT_RUNTIME_MODE: 'development', ORBIT_DEV_STALL_HOOK: '1' };
const canaries = ['canary-a', 'canary-b', 'canary-c'].map((project, i) => ({ id: i + 1, project, status: 'running' }));

test('packaged builds and development without explicit opt-in never mount the hook', () => {
  for (const env of [{ ...devEnv, ORBIT_IS_PACKAGED: '1' }, { ...devEnv, ORBIT_RUNTIME_MODE: 'production' },
    { ...devEnv, ORBIT_DEV_STALL_HOOK: '0' }, {}]) {
    assert.deepEqual(hook(env, canaries), { mounted: false, blockedMs: null, reads: 0, status: undefined, body: undefined });
  }
});

test('stall injection refuses non-canaries, duplicates, missing canaries and active finalization', () => {
  for (const runs of [[], canaries.slice(0, 2), [...canaries, { id: 4, project: 'orbit', status: 'running' }],
    [canaries[0], canaries[0], canaries[2]], [{ ...canaries[0], status: 'finalizing' }, ...canaries.slice(1)], null]) {
    const result = hook(devEnv, runs);
    assert.equal(result.status, 409);
    assert.equal(result.blockedMs, null);
  }
});

test('exactly three running canaries permit the requested synchronous sixty-second block', () => {
  const result = hook(devEnv, canaries);
  assert.equal(result.status, 202);
  assert.equal(result.blockedMs, 60_000);
  assert.deepEqual(result.body.canaryRunIds, [1, 2, 3]);
});
