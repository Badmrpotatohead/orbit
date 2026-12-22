import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { consumePwaUpdateResult, createPwaUpdateController } from '../orbit-mobile/src/services/pwaUpdate.js';

function storage(seed = {}) {
  const values = new Map(Object.entries(seed));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    values,
  };
}

function build(buildId) {
  return { buildId, version: '1.0.0', buildTime: 'build-time', prompt: '7023' };
}

function worker(onMessage) {
  return { postMessage: onMessage };
}

function harness({ running = 'old', deployed = 'new', waiting = null, update = async () => {}, online = true, cacheNames = [] } = {}) {
  const serviceWorker = new EventTarget();
  serviceWorker.controller = {};
  const registration = {
    scope: 'https://orbit.example/mobile/',
    active: { scriptURL: 'https://orbit.example/mobile/sw.js' },
    waiting,
    installing: null,
    update,
    unregister: async () => true,
  };
  serviceWorker.getRegistration = async () => registration;
  serviceWorker.getRegistrations = async () => [registration];
  serviceWorker.register = async () => registration;
  const fetchCalls = [];
  let deployedBuild = deployed;
  const fetchImpl = async (url, options) => {
    fetchCalls.push([String(url), options]);
    if (String(url).includes('/build.json')) return { ok: true, status: 200, json: async () => build(deployedBuild) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const deleted = [];
  const cacheStorage = { keys: async () => cacheNames, delete: async (name) => { deleted.push(name); return true; } };
  const session = storage({ auth: 'keep', settings: 'keep', captures: 'keep', 'offline-actions': 'keep', push: 'keep' });
  let reloads = 0;
  const controller = createPwaUpdateController({
    serviceWorker, cacheStorage, fetchImpl, storage: session,
    location: { origin: 'https://orbit.example' }, isOnline: () => online,
    reload: () => { reloads += 1; }, activationTimeoutMs: 20, updateDiscoveryTimeoutMs: 1,
  });
  return {
    controller, serviceWorker, registration, fetchCalls, deleted, session,
    setDeployed: (value) => { deployedBuild = value; }, get reloads() { return reloads; }, running,
  };
}

test('old active worker with a waiting worker activates before reload and records post-reload proof', async () => {
  const h = harness();
  h.registration.waiting = worker(() => queueMicrotask(() => { h.registration.waiting = null; h.serviceWorker.dispatchEvent(new Event('controllerchange')); }));
  const result = await h.controller.check({ runningBuildId: h.running });
  assert.equal(result.status, 'reloading');
  assert.equal(h.reloads, 1);
  assert.equal(consumePwaUpdateResult(h.session, 'new'), 'Orbit is now running the newest deployed build.');
});

test('updatefound never firing reports current rather than waiting forever', async () => {
  const h = harness({ running: 'new', deployed: 'new' });
  const result = await h.controller.check({ runningBuildId: h.running });
  assert.equal(result.status, 'current');
  assert.equal(h.reloads, 0);
});

test('controllerchange delayed or absent never reloads old code', async () => {
  const h = harness();
  h.registration.waiting = worker(() => {});
  const result = await h.controller.check({ runningBuildId: h.running });
  assert.equal(result.status, 'failed');
  assert.equal(h.reloads, 0);
});

test('force reset removes only Orbit application caches and preserves protected user data', async () => {
  const h = harness({ cacheNames: ['orbit-mobile-v1', 'orbit-mobile-v9', 'other-app-cache'] });
  h.registration.waiting = worker(() => queueMicrotask(() => { h.registration.waiting = null; h.serviceWorker.dispatchEvent(new Event('controllerchange')); }));
  const result = await h.controller.force({ runningBuildId: h.running });
  assert.equal(result.status, 'reloading');
  assert.deepEqual(h.deleted, ['orbit-mobile-v1', 'orbit-mobile-v9']);
  for (const key of ['auth', 'settings', 'captures', 'offline-actions', 'push']) assert.equal(h.session.getItem(key), 'keep');
});

test('force reset fetches stale worker and build identity with no-store', async () => {
  const h = harness();
  h.registration.waiting = worker(() => queueMicrotask(() => { h.registration.waiting = null; h.serviceWorker.dispatchEvent(new Event('controllerchange')); }));
  await h.controller.force({ runningBuildId: h.running });
  assert.ok(h.fetchCalls.some(([url, options]) => url.startsWith('/mobile/build.json?orbit-update=') && options.cache === 'no-store'));
  assert.ok(h.fetchCalls.some(([url, options]) => url.startsWith('/mobile/sw.js?orbit-update=') && options.cache === 'no-store'));
});

test('two rapid update presses remain single-flight', async () => {
  const h = harness();
  h.registration.waiting = worker(() => {});
  const first = h.controller.check({ runningBuildId: h.running });
  const second = await h.controller.force({ runningBuildId: h.running });
  assert.equal(second.status, 'busy');
  await first;
});

test('offline update attempt is retryable and does not clear anything', async () => {
  const h = harness({ online: false, cacheNames: ['orbit-mobile-v9'] });
  const result = await h.controller.force({ runningBuildId: h.running });
  assert.equal(result.status, 'offline');
  assert.deepEqual(h.deleted, []);
  assert.equal(h.session.getItem('offline-actions'), 'keep');
});

test('worker activation waits for delayed controller replacement before reload', async () => {
  const h = harness();
  h.registration.waiting = worker(() => setTimeout(() => { h.registration.waiting = null; h.serviceWorker.dispatchEvent(new Event('controllerchange')); }, 5));
  const result = await h.controller.check({ runningBuildId: h.running });
  assert.equal(result.status, 'reloading');
  assert.equal(h.reloads, 1);
});

test('deployment differing from the running build is surfaced honestly', async () => {
  const h = harness({ running: 'git-branch-build', deployed: 'deployed-build' });
  const result = await h.controller.check({ runningBuildId: h.running });
  assert.equal(result.status, 'deployment-mismatch');
  assert.match(result.error, /deployment may be behind|worker response may be stale/i);
});

test('a deployed app without an Orbit build manifest is reported as deployment-behind', async () => {
  const h = harness();
  const controller = createPwaUpdateController({
    serviceWorker: h.serviceWorker,
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, json: async () => ({}) }),
    location: { origin: 'https://orbit.example' }, isOnline: () => true,
  });
  const result = await controller.check({ runningBuildId: 'old' });
  assert.equal(result.status, 'deployment-behind');
});

test('three sequential releases each require controller replacement and preserve user data', async () => {
  const h = harness({ running: 'release-0', deployed: 'release-1' });
  for (let release = 1; release <= 3; release += 1) {
    h.setDeployed(`release-${release}`);
    h.registration.waiting = worker(() => queueMicrotask(() => { h.registration.waiting = null; h.serviceWorker.dispatchEvent(new Event('controllerchange')); }));
    const result = await h.controller.check({ runningBuildId: `release-${release - 1}` });
    assert.equal(result.status, 'reloading');
    assert.equal(consumePwaUpdateResult(h.session, `release-${release}`), 'Orbit is now running the newest deployed build.');
    for (const key of ['auth', 'settings', 'captures', 'offline-actions', 'push']) assert.equal(h.session.getItem(key), 'keep');
  }
});

test('a worker still waiting after controller replacement prevents an unsafe reload', async () => {
  const h = harness();
  h.registration.waiting = worker(() => queueMicrotask(() => h.serviceWorker.dispatchEvent(new Event('controllerchange'))));
  const result = await h.controller.check({ runningBuildId: h.running });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /still waiting/i);
  assert.equal(h.reloads, 0);
});

test('persistent Settings controls and recovery-critical responses cannot use stale application caches', () => {
  const settings = readFileSync(new URL('../orbit-mobile/src/components/Settings.tsx', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../orbit-mobile/public/sw.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(settings, /Check for updates/);
  assert.match(settings, /Force update and reset app cache/);
  assert.match(settings, /Newest deployed build/);
  assert.match(worker, /url\.pathname === '\/mobile\/sw\.js' \|\| url\.pathname === '\/mobile\/build\.json'/);
  assert.match(worker, /fetch\(e\.request, \{ cache: 'no-store' \}\)/);
  assert.match(server, /app\.get\('\/mobile\/build\.json'/);
  assert.match(server, /Cache-Control', 'no-store, no-cache, must-revalidate'/);
});
