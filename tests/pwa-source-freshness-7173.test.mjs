// Prompt #7173 — the update control may only say "up to date" when the running
// build, the deployed bundle, AND the integrated app source agree.
//
// Before this, the control compared two facts that were both derived from the
// same stale deployment, so a phone running index-B9ycGQnH.js and a server
// serving index-B9ycGQnH.js agreed with each other and the answer was "current"
// while two integrated prompts were missing from both.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyDeploymentState,
  createPwaUpdateController,
  DEPLOYMENT_STATE,
  fetchSourceFreshness,
} from '../orbit-mobile/src/services/pwaUpdate.js';

function freshnessBody(status, extra = {}) {
  return {
    status,
    reason: status === 'fresh' ? 'bundle-matches-source' : 'bundle-built-from-older-source',
    detail: status === 'fresh'
      ? 'The deployed bundle was built from the integrated app source.'
      : 'The served bundle was built from an older revision of the app source.',
    deployedBundle: { buildId: 'deployed', revision: '964dc3c1', sourceFingerprint: status === 'fresh' ? 'same' : 'old' },
    integratedSource: { fingerprint: status === 'fresh' ? 'same' : 'new', fileCount: 50 },
    rebuild: status === 'fresh' ? null : { id: 'abc123', command: 'cd orbit-mobile && npm run build', instruction: 'Run `npm run build` in orbit-mobile/ and commit orbit-mobile/dist.', detectedAt: '2026-09-05T00:00:00.000Z' },
    recovery: { command: 'cd orbit-mobile && npm run build', instruction: 'Run `npm run build` in orbit-mobile/ and commit orbit-mobile/dist.' },
    checkedAt: '2026-09-05T00:00:00.000Z',
    ...extra,
  };
}

function harness({ running = 'deployed', deployed = 'deployed', freshness = 'fresh', freshnessAvailable = true } = {}) {
  const serviceWorker = new EventTarget();
  serviceWorker.controller = {};
  const registration = {
    scope: 'https://orbit.example/mobile/',
    active: { scriptURL: 'https://orbit.example/mobile/sw.js' },
    waiting: null,
    installing: null,
    update: async () => {},
    unregister: async () => true,
  };
  serviceWorker.getRegistration = async () => registration;
  serviceWorker.getRegistrations = async () => [registration];
  serviceWorker.register = async () => registration;
  const headers = { get: () => 'application/json' };
  const fetchImpl = async (url) => {
    const path = String(url);
    if (path.includes('/build.json')) {
      return { ok: true, status: 200, headers, json: async () => ({ buildId: deployed, version: '1.0.0', buildTime: 'build-time' }) };
    }
    if (path.includes('/source-freshness.json')) {
      if (!freshnessAvailable) return { ok: false, status: 404, headers, json: async () => ({}) };
      return { ok: true, status: 200, headers, json: async () => freshnessBody(freshness) };
    }
    return { ok: true, status: 200, headers, json: async () => ({}) };
  };
  const controller = createPwaUpdateController({
    serviceWorker,
    cacheStorage: { keys: async () => [], delete: async () => true },
    fetchImpl,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { origin: 'https://orbit.example' },
    isOnline: () => true,
    reload: () => {},
    activationTimeoutMs: 20,
    updateDiscoveryTimeoutMs: 1,
  });
  return { controller, running };
}

test('up to date requires the running build, the deployed bundle, and the integrated source', () => {
  const fresh = classifyDeploymentState({ runningBuildId: 'x', build: { buildId: 'x' }, freshness: freshnessBody('fresh') });
  assert.equal(fresh.state, DEPLOYMENT_STATE.UP_TO_DATE);

  const behind = classifyDeploymentState({ runningBuildId: 'x', build: { buildId: 'x' }, freshness: freshnessBody('stale') });
  assert.equal(behind.state, DEPLOYMENT_STATE.BUNDLE_BEHIND_SOURCE);
  assert.equal(behind.bundleBehindSource, true);

  const newer = classifyDeploymentState({ runningBuildId: 'x', build: { buildId: 'y' }, freshness: freshnessBody('fresh') });
  assert.equal(newer.state, DEPLOYMENT_STATE.NEWER_DEPLOYED);

  // A deployment with no freshness route is not evidence of agreement.
  const unverified = classifyDeploymentState({ runningBuildId: 'x', build: { buildId: 'x' }, freshness: null });
  assert.equal(unverified.state, DEPLOYMENT_STATE.SOURCE_UNVERIFIED);
  assert.notEqual(unverified.state, DEPLOYMENT_STATE.UP_TO_DATE);
});

test('a newer deployed build that is itself behind the source says both', () => {
  const result = classifyDeploymentState({ runningBuildId: 'x', build: { buildId: 'y' }, freshness: freshnessBody('stale') });
  assert.equal(result.state, DEPLOYMENT_STATE.NEWER_DEPLOYED);
  assert.equal(result.bundleBehindSource, true);
});

test('check reports current only when the integrated source matches the deployment', async () => {
  const matched = await harness({ freshness: 'fresh' }).controller.check({ runningBuildId: 'deployed' });
  assert.equal(matched.status, 'current');
  assert.equal(matched.deploymentState, DEPLOYMENT_STATE.UP_TO_DATE);
});

test('check refuses to report current while the deployed bundle is behind the app source', async () => {
  const drifted = await harness({ freshness: 'stale' }).controller.check({ runningBuildId: 'deployed' });
  assert.equal(drifted.status, 'bundle-behind-source');
  assert.match(drifted.error, /older revision of the app source/);
  assert.equal(drifted.freshness.rebuild.command, 'cd orbit-mobile && npm run build');
});

test('force reaches the same verdict and never claims currency for a stale deployment', async () => {
  const drifted = await harness({ freshness: 'stale' }).controller.force({ runningBuildId: 'deployed' });
  assert.equal(drifted.status, 'bundle-behind-source');

  const matched = await harness({ freshness: 'fresh' }).controller.force({ runningBuildId: 'deployed' });
  assert.equal(matched.status, 'current');
  assert.equal(matched.deploymentState, DEPLOYMENT_STATE.UP_TO_DATE);
});

test('a deployment without the freshness route degrades to unverified, not to up to date', async () => {
  const result = await harness({ freshnessAvailable: false }).controller.check({ runningBuildId: 'deployed' });
  assert.equal(result.status, 'current');
  assert.equal(result.deploymentState, DEPLOYMENT_STATE.SOURCE_UNVERIFIED);
});

test('fetchSourceFreshness treats a non-JSON or failed response as no evidence', async () => {
  const headers = { get: () => 'text/html' };
  assert.equal(await fetchSourceFreshness(async () => ({ ok: true, status: 200, headers, json: async () => ({ status: 'fresh' }) })), null);
  assert.equal(await fetchSourceFreshness(async () => ({ ok: false, status: 500, headers: { get: () => 'application/json' }, json: async () => ({}) })), null);
  assert.equal(await fetchSourceFreshness(async () => { throw new Error('offline'); }), null);
});
