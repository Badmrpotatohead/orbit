import test from 'node:test';
import assert from 'node:assert/strict';

import { MemtraceProxy } from '../src/memtrace-proxy.js';

test('MemtraceProxy schedules a retry after 30 seconds if initialization fails', async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  
  let fetchCallCount = 0;
  let setTimeoutCallbacks = [];
  
  globalThis.setTimeout = (callback, delay) => {
    if (delay === 30_000) {
      setTimeoutCallbacks.push({ callback, delay });
      return 123;
    }
    return originalSetTimeout(callback, delay);
  };

  try {
    // 1st request fails, 2nd request succeeds
    globalThis.fetch = async (url) => {
      fetchCallCount++;
      if (fetchCallCount === 1) {
        return new Response(JSON.stringify({ status: 'error' }), { status: 500 });
      }
      if (url.toString().endsWith('/api/health')) {
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      }
      return new Response(JSON.stringify({ repositories: [] }), { status: 200 });
    };

    const proxy = new MemtraceProxy({
      endpoint: 'http://127.0.0.1:3030',
      monitorIntervalMs: 999999,
      log: () => {},
    });

    await proxy.ready();
    
    assert.equal(proxy._ready, false);
    assert.equal(proxy._initializationState, 'unavailable');
    assert.equal(setTimeoutCallbacks.length, 1);
    assert.equal(setTimeoutCallbacks[0].delay, 30_000);

    // Trigger the scheduled retry manually and wait for the promise to resolve
    setTimeoutCallbacks[0].callback();
    await proxy._initializing;

    assert.equal(proxy._ready, true);
    assert.equal(proxy._initializationState, 'ready');
    assert.equal(fetchCallCount > 1, true);

  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test('MemtraceProxy coalesces ready calls during initialization backoff and rate-limits repeated warnings', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCallCount = 0;
  const logs = [];
  try {
    globalThis.fetch = async () => {
      fetchCallCount += 1;
      return new Response(JSON.stringify({ status: 'error' }), { status: 500 });
    };
    const proxy = new MemtraceProxy({
      endpoint: 'http://127.0.0.1:3030',
      monitorIntervalMs: 999999,
      initializationRetryBaseMs: 60_000,
      warningBackoffBaseMs: 60_000,
      log: message => logs.push(message),
    });

    await proxy.ready();
    const callsAfterFailure = fetchCallCount;
    await Promise.all([proxy.ready(), proxy.ready(), proxy.ready()]);
    proxy._warn('same failure');
    proxy._warn('same failure');
    proxy._warn('same failure');

    assert.equal(fetchCallCount, callsAfterFailure);
    assert.equal(logs.filter(line => line.includes('same failure')).length, 1);
    assert.equal(proxy.getHealth().retryFailures, 1);
    clearTimeout(proxy._initializationRetryTimer);
    proxy._initializationRetryTimer = null;
    proxy._reset();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
