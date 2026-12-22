// Prompt #7689 — MemtraceProxy lifecycle generation invalidation.
// Covers: pending ready then shutdown then stale success, failed initialization
// with backoff cleared by shutdown, a stale retry that cannot restart, a stale
// failure that cannot mutate a fresh lifecycle, fresh ready after shutdown, and
// same-generation coalescing.
import test from 'node:test';
import assert from 'node:assert/strict';

import { MemtraceProxy } from '../src/memtrace-proxy.js';

function createProxy() {
  return new MemtraceProxy({
    endpoint: 'http://127.0.0.1:3030',
    monitorIntervalMs: 999999,
    log: () => {},
  });
}

function healthyResponse() {
  return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
}

function reposResponse() {
  return new Response(JSON.stringify({ repositories: [] }), { status: 200 });
}

test('shutdown during a pending ready: stale success cannot set ready or schedule a retry', async () => {
  const originalFetch = globalThis.fetch;
  let resolveHealth = null;
  let healthSignal = null;
  try {
    globalThis.fetch = (url, options = {}) => {
      if (String(url).endsWith('/api/health')) {
        healthSignal = options.signal || null;
        return new Promise((resolve) => { resolveHealth = resolve; });
      }
      return Promise.resolve(reposResponse());
    };

    const proxy = createProxy();
    const readyPromise = proxy.ready();
    assert.equal(proxy.getHealth().initializing, true);

    proxy.shutdown();
    assert.equal(proxy.getHealth().status, 'stopped');
    assert.equal(proxy.getHealth().stopped, true);
    assert.equal(healthSignal?.aborted, true, 'shutdown aborts the pending health probe');

    // The stale probe resolves healthy after shutdown: nothing may publish.
    resolveHealth(healthyResponse());
    await readyPromise;

    assert.equal(proxy._ready, false);
    assert.equal(proxy.getHealth().status, 'stopped');
    assert.equal(proxy.getHealth().initializing, false);
    assert.equal(proxy.getHealth().retryAt, null);
    assert.equal(proxy.getHealth().retryFailures, 0);
    assert.equal(proxy._initializationRetryTimer, null);
    assert.equal(proxy._initializationFailureCount, 0);
    assert.equal(proxy._lastInitializationError, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('shutdown clears failed-initialization backoff and a stale retry cannot restart', async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const retryCallbacks = [];
  let fetchCount = 0;
  globalThis.setTimeout = (callback, delay) => {
    if (delay === 30_000) {
      retryCallbacks.push(callback);
      return 4242;
    }
    return originalSetTimeout(callback, delay);
  };
  try {
    globalThis.fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ status: 'error' }), { status: 500 });
    };
    const proxy = createProxy();

    await proxy.ready();
    assert.equal(proxy.getHealth().status, 'unavailable');
    assert.equal(proxy.getHealth().retryFailures, 1);
    assert.notEqual(proxy.getHealth().retryAt, null);
    assert.equal(retryCallbacks.length, 1);

    proxy.shutdown();
    assert.equal(proxy.getHealth().status, 'stopped');
    assert.equal(proxy.getHealth().retryFailures, 0);
    assert.equal(proxy.getHealth().retryAt, null);
    assert.equal(proxy.getHealth().lastError, null);
    assert.equal(proxy._initializationRetryTimer, null);

    const fetchesAtShutdown = fetchCount;
    retryCallbacks[0]();
    await new Promise((resolve) => originalSetTimeout(resolve, 20));
    assert.equal(fetchCount, fetchesAtShutdown, 'stale retry callback does not re-initialize');
    assert.equal(proxy._ready, false);
    assert.equal(proxy.getHealth().status, 'stopped');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test('a stale failure after shutdown cannot mutate the fresh lifecycle', async () => {
  const originalFetch = globalThis.fetch;
  let healthCalls = 0;
  let rejectHealth = null;
  try {
    globalThis.fetch = (url) => {
      if (String(url).endsWith('/api/health')) {
        healthCalls += 1;
        if (healthCalls === 1) {
          return new Promise((_resolve, reject) => { rejectHealth = reject; });
        }
        return Promise.resolve(healthyResponse());
      }
      return Promise.resolve(reposResponse());
    };
    const proxy = createProxy();

    const staleReady = proxy.ready();
    proxy.shutdown();

    const freshReady = proxy.ready();
    await freshReady;
    assert.equal(proxy._ready, true);
    assert.equal(proxy.getHealth().status, 'ready');

    // The pre-shutdown probe now fails: the fresh lifecycle must be untouched.
    rejectHealth(new Error('stale probe failed'));
    await staleReady;

    assert.equal(proxy._ready, true);
    assert.equal(proxy.getHealth().status, 'ready');
    assert.equal(proxy.getHealth().retryFailures, 0);
    assert.equal(proxy.getHealth().retryAt, null);
    assert.equal(proxy._initializationRetryTimer, null);
    proxy.shutdown();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ready after shutdown starts a fresh lifecycle and reaches ready', async () => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  try {
    globalThis.fetch = async (url) => {
      if (!daemonUp) return new Response(JSON.stringify({ status: 'error' }), { status: 503 });
      if (String(url).endsWith('/api/health')) return healthyResponse();
      return reposResponse();
    };
    const proxy = createProxy();

    await proxy.ready();
    assert.equal(proxy.getHealth().status, 'unavailable');
    assert.equal(proxy._initializationFailureCount, 1);

    proxy.shutdown();
    assert.equal(proxy.getHealth().status, 'stopped');
    assert.equal(proxy.getHealth().stopped, true);

    daemonUp = true;
    await proxy.ready();
    assert.equal(proxy._ready, true);
    assert.equal(proxy.getHealth().status, 'ready');
    assert.equal(proxy.getHealth().stopped, false);
    assert.equal(proxy.getHealth().retryFailures, 0);
    assert.equal(proxy._initializationRetryTimer, null);

    proxy.shutdown();
    assert.equal(proxy.getHealth().status, 'stopped');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('same-generation concurrent ready calls still coalesce on one initialization', async () => {
  const originalFetch = globalThis.fetch;
  let healthFetches = 0;
  let releaseHealth = null;
  try {
    globalThis.fetch = (url) => {
      if (String(url).endsWith('/api/health')) {
        healthFetches += 1;
        return new Promise((resolve) => { releaseHealth = resolve; });
      }
      return Promise.resolve(reposResponse());
    };
    const proxy = createProxy();

    const first = proxy.ready();
    const second = proxy.ready();
    const third = proxy.ready();
    assert.equal(healthFetches, 1);

    releaseHealth(healthyResponse());
    const resolved = await Promise.all([first, second, third]);
    assert.deepEqual(resolved, [proxy, proxy, proxy]);
    assert.equal(healthFetches, 1);
    assert.equal(proxy._ready, true);
    proxy.shutdown();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
