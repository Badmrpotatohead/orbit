import { withDeadline } from './requestDeadline.js';

const MOBILE_SCOPE_PATH = '/mobile/';
const BUILD_MANIFEST_PATH = '/mobile/build.json';
const SOURCE_FRESHNESS_PATH = '/mobile/source-freshness.json';
const UPDATE_RESULT_KEY = 'orbit-mobile-update-result';

// #7173 — the deployment states this app can be in. Before this there were two
// facts (what I am running, what is deployed) and they were compared to each
// other, so a deployment built from stale source agreed with a stale running app
// and the control said "current". The third fact is what source is actually
// integrated, and it is the one that makes UP_TO_DATE mean something.
export const DEPLOYMENT_STATE = Object.freeze({
  UP_TO_DATE: 'up-to-date',
  NEWER_DEPLOYED: 'newer-deployed',
  BUNDLE_BEHIND_SOURCE: 'bundle-behind-source',
  SOURCE_UNVERIFIED: 'source-unverified',
});

function nonce() {
  return globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
}

function noCacheUrl(path) {
  const url = new URL(path, globalThis.location?.origin || 'https://orbit.invalid');
  url.searchParams.set('orbit-update', nonce());
  return url.pathname + url.search;
}

function waitForEvent(target, eventName, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      target?.removeEventListener?.(eventName, onEvent);
      clearTimeout(timeout);
      resolve(value);
    };
    const onEvent = () => finish(true);
    const timeout = setTimeout(() => finish(false), timeoutMs);
    target?.addEventListener?.(eventName, onEvent, { once: true });
  });
}

function savePendingResult(storage, expectedBuildId) {
  storage?.setItem?.(UPDATE_RESULT_KEY, JSON.stringify({ expectedBuildId }));
}

export function consumePwaUpdateResult(storage, runningBuildId) {
  const raw = storage?.getItem?.(UPDATE_RESULT_KEY);
  if (!raw) return null;
  storage.removeItem?.(UPDATE_RESULT_KEY);
  try {
    const result = JSON.parse(raw);
    return result.expectedBuildId === runningBuildId
      ? 'Orbit is now running the newest deployed build.'
      : 'Orbit reloaded, but the deployed build did not take control. Try Force update and reset app cache.';
  } catch {
    return null;
  }
}

/**
 * The integrated source identity as reported by the server that is serving this
 * app. Absent on a deployment that predates the freshness route (a plain static
 * host, an older Orbit): that is reported honestly as unverified rather than
 * being quietly treated as agreement.
 */
export async function fetchSourceFreshness(fetchImpl = globalThis.fetch, timeoutMs = 15_000) {
  try {
    const response = await withDeadline(() => fetchImpl(noCacheUrl(SOURCE_FRESHNESS_PATH), {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache' },
    }), timeoutMs);
    if (!response.ok) return null;
    const contentType = response.headers?.get?.('content-type') || response.headers?.['content-type'];
    if (contentType && !String(contentType).includes('application/json')) return null;
    const body = await withDeadline(() => response.json(), timeoutMs);
    return body && typeof body === 'object' && typeof body.status === 'string' ? body : null;
  } catch {
    return null;
  }
}

/**
 * Which of the three deployment states this device is in. Pure, so the same rule
 * decides the Settings copy, the toast, and the check/force results.
 *
 * UP_TO_DATE requires all three identities to agree: the build this app is
 * running, the build the deployment serves, and the app source the server has
 * integrated. Anything less is named, never rounded up to "current".
 */
export function classifyDeploymentState({ runningBuildId, build = null, freshness = null } = {}) {
  const deployedBuildId = typeof build?.buildId === 'string' ? build.buildId : null;
  const bundleBehindSource = freshness?.status === 'stale';
  if (deployedBuildId && runningBuildId && deployedBuildId !== runningBuildId) {
    return { state: DEPLOYMENT_STATE.NEWER_DEPLOYED, bundleBehindSource, freshness };
  }
  if (bundleBehindSource) {
    return { state: DEPLOYMENT_STATE.BUNDLE_BEHIND_SOURCE, bundleBehindSource: true, freshness };
  }
  if (freshness?.status === 'fresh') {
    return { state: DEPLOYMENT_STATE.UP_TO_DATE, bundleBehindSource: false, freshness };
  }
  return { state: DEPLOYMENT_STATE.SOURCE_UNVERIFIED, bundleBehindSource: false, freshness };
}

export async function fetchNewestBuild(fetchImpl = globalThis.fetch, timeoutMs = 15_000) {
  const response = await withDeadline(() => fetchImpl(noCacheUrl(BUILD_MANIFEST_PATH), {
    cache: 'no-store',
    headers: { 'Cache-Control': 'no-cache' },
  }), timeoutMs);
  if (!response.ok) throw new Error(`Build manifest request failed (${response.status})`);
  const contentType = response.headers?.get?.('content-type') || response.headers?.['content-type'];
  if (contentType && !String(contentType).includes('application/json')) {
    throw new Error('The deployed application did not return an Orbit build manifest. Its deployment is behind this release.');
  }
  let build;
  try {
    build = await withDeadline(() => response.json(), timeoutMs);
  } catch {
    throw new Error('The deployed application did not return an Orbit build manifest. Its deployment is behind this release.');
  }
  if (!build?.buildId || typeof build.buildId !== 'string') throw new Error('Build manifest is missing its build identity');
  return build;
}

function isMobileRegistration(registration, origin) {
  return registration?.scope === `${origin}${MOBILE_SCOPE_PATH}`;
}

async function activateWaitingWorker(registration) {
  const worker = registration?.waiting || registration?.installing;
  if (!worker) return false;
  worker.postMessage({ type: 'ORBIT_MOBILE_SKIP_WAITING' });
  return true;
}

export function createPwaUpdateController({
  serviceWorker = globalThis.navigator?.serviceWorker,
  cacheStorage = globalThis.caches,
  fetchImpl = globalThis.fetch,
  location = globalThis.location,
  storage = globalThis.sessionStorage,
  isOnline = () => globalThis.navigator?.onLine !== false,
  reload = () => globalThis.location?.reload(),
  activationTimeoutMs = 8_000,
  updateDiscoveryTimeoutMs = 1_500,
  operationTimeoutMs = 15_000,
} = {}) {
  let inFlight = false;
  const origin = location?.origin || globalThis.location?.origin;
  const bounded = (operation) => withDeadline(operation, operationTimeoutMs, 'Update timed out. Check your connection and retry.');

  async function newestBuild() {
    if (!isOnline()) return { status: 'offline' };
    try {
      const build = await fetchNewestBuild(fetchImpl, operationTimeoutMs);
      const freshness = await fetchSourceFreshness(fetchImpl, operationTimeoutMs);
      return { status: 'ok', build, freshness };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Could not fetch the deployed build identity';
      return {
        status: /deployment is behind/i.test(errorMessage) ? 'deployment-behind' : 'failed',
        error: errorMessage,
      };
    }
  }

  // #7173 — "this app equals the deployment" is no longer sufficient to answer
  // `current`. When the deployment itself was built from source older than what
  // the server has integrated, the honest answer is that a rebuild is owed, and
  // no amount of updating this device will produce it.
  function currentResult(newest, runningBuildId) {
    const classification = classifyDeploymentState({
      runningBuildId,
      build: newest.build,
      freshness: newest.freshness,
    });
    if (classification.state === DEPLOYMENT_STATE.BUNDLE_BEHIND_SOURCE) {
      return {
        status: 'bundle-behind-source',
        build: newest.build,
        freshness: newest.freshness,
        error: newest.freshness?.detail || 'The deployed bundle is behind the integrated app source.',
      };
    }
    return {
      status: 'current',
      build: newest.build,
      freshness: newest.freshness,
      deploymentState: classification.state,
    };
  }

  async function waitForReplacement(registration, expectedBuildId) {
    const changed = await waitForEvent(serviceWorker, 'controllerchange', activationTimeoutMs);
    if (!changed) return { status: 'failed', error: 'The new worker activated but did not take control. You can retry safely.' };
    // controllerchange is the activation proof, but do not reload into another
    // update loop while the registration still reports a waiting worker.
    await Promise.resolve();
    const currentRegistration = await bounded(() => serviceWorker.getRegistration(MOBILE_SCOPE_PATH));
    if (currentRegistration?.waiting) {
      return { status: 'failed', error: 'The replacement worker is still waiting. Retry the update before reloading.' };
    }
    savePendingResult(storage, expectedBuildId);
    reload();
    return { status: 'reloading', buildId: expectedBuildId };
  }

  async function withLock(action) {
    if (inFlight) return { status: 'busy', error: 'An update is already in progress.' };
    inFlight = true;
    try {
      return await action();
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : 'Update failed. Please retry.' };
    } finally {
      inFlight = false;
    }
  }

  async function check({ runningBuildId }) {
    return withLock(async () => {
      const newest = await newestBuild();
      if (newest.status !== 'ok') return newest;
      if (!serviceWorker) return { status: 'failed', error: 'Service workers are unavailable in this browser.' };

      const registration = await bounded(() => serviceWorker.getRegistration(MOBILE_SCOPE_PATH));
      if (!registration) return { status: 'failed', error: 'Orbit has no active service-worker registration yet. Try Force update and reset app cache.' };

      const updateFound = waitForEvent(registration, 'updatefound', updateDiscoveryTimeoutMs);
      await bounded(() => registration.update());
      if (registration.waiting || registration.installing) {
        const replacement = waitForReplacement(registration, newest.build.buildId);
        await activateWaitingWorker(registration);
        return replacement;
      }

      // Give a newly discovered worker a chance to enter installing. Some browsers
      // dispatch updatefound after update() resolves.
      const found = await updateFound;
      if (found && (registration.waiting || registration.installing)) {
        const replacement = waitForReplacement(registration, newest.build.buildId);
        await activateWaitingWorker(registration);
        return replacement;
      }

      if (runningBuildId === newest.build.buildId) return currentResult(newest, runningBuildId);
      return {
        status: 'deployment-mismatch',
        build: newest.build,
        error: 'The deployed build differs from this app, but no replacement worker was installed. The deployment may be behind or the worker response may be stale.',
      };
    });
  }

  async function force({ runningBuildId }) {
    return withLock(async () => {
      const newest = await newestBuild();
      if (newest.status !== 'ok') return newest;
      if (!serviceWorker || !origin) return { status: 'failed', error: 'Service workers are unavailable in this browser.' };

      try {
        // Fetch both recovery-critical resources outside the service worker and cache.
        const workerResponse = await bounded(() => fetchImpl(noCacheUrl('/mobile/sw.js'), {
          cache: 'no-store', headers: { 'Cache-Control': 'no-cache' },
        }));
        if (!workerResponse.ok) throw new Error(`Service worker request failed (${workerResponse.status})`);

        const registrations = (await bounded(() => serviceWorker.getRegistrations())).filter((registration) => isMobileRegistration(registration, origin));
        await bounded(() => Promise.all(registrations
          .filter((registration) => !registration.active || !new URL(registration.active.scriptURL).pathname.startsWith('/mobile/sw.js'))
          .map((registration) => registration.unregister())));

        const cacheNames = await bounded(() => cacheStorage?.keys?.()) || [];
        await bounded(() => Promise.all(cacheNames
          .filter((cacheName) => cacheName.startsWith('orbit-mobile-'))
          .map((cacheName) => cacheStorage.delete(cacheName))));

        const registration = await bounded(() => serviceWorker.register(noCacheUrl('/mobile/sw.js'), { scope: MOBILE_SCOPE_PATH, updateViaCache: 'none' }));
        const updateFound = waitForEvent(registration, 'updatefound', updateDiscoveryTimeoutMs);
        await bounded(() => registration.update());
        if (!(registration.waiting || registration.installing)) await updateFound;
        if (registration.waiting || registration.installing) {
          const replacement = waitForReplacement(registration, newest.build.buildId);
          await activateWaitingWorker(registration);
          return replacement;
        }

        if (runningBuildId === newest.build.buildId && serviceWorker.controller) {
          return currentResult(newest, runningBuildId);
        }
        return { status: 'failed', error: 'The fresh service worker did not activate. Your data was preserved; retry when the connection is stable.' };
      } catch (error) {
        return { status: 'failed', error: error instanceof Error ? error.message : 'Could not reset the Orbit app cache' };
      }
    });
  }

  return { check, force, newestBuild, get inFlight() { return inFlight; } };
}
