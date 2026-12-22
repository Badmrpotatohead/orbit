import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  OptimizationProxyRequestError,
  PROXY_AMBIGUOUS_COPY,
  PROXY_DIRECT_FALLBACK_COPY,
  PROXY_OUTCOMES,
  cachedOptimizationProxyPreflight,
  clearOptimizationProxyHealthCache,
  executeWithSafeProxyFallback,
  safeProxyTarget,
} from '../src/optimization-proxy-runtime.js';

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const proxyRoute = (baseUrl) => ({ baseUrl, source: 'optimization_proxy' });

test('preflight unavailable falls back before sending and records direct diagnostics', async () => {
  const calls = [];
  const diagnostics = [];
  const result = await executeWithSafeProxyFallback({
    routing: proxyRoute('http://127.0.0.1:9'),
    directBaseUrl: 'https://api.deepseek.com',
    preflight: async () => ({ available: false }),
    onDiagnostic: (value) => diagnostics.push(value),
    request: async (baseUrl) => {
      calls.push(baseUrl);
      return 'direct-result';
    },
  });
  assert.equal(result, 'direct-result');
  assert.deepEqual(calls, ['https://api.deepseek.com']);
  assert.deepEqual(diagnostics[0], {
    route: 'direct',
    fallbackUsed: true,
    outcome: PROXY_OUTCOMES.PREFLIGHT_UNAVAILABLE,
    notice: PROXY_DIRECT_FALLBACK_COPY,
  });
});

test('an attested zero-byte connect failure falls back exactly once', async () => {
  const calls = [];
  const diagnostics = [];
  const result = await executeWithSafeProxyFallback({
    routing: proxyRoute('http://127.0.0.1:4010'),
    directBaseUrl: 'https://api.deepseek.com',
    preflight: async () => ({ available: true }),
    onDiagnostic: (value) => diagnostics.push(value),
    request: async (baseUrl) => {
      calls.push(baseUrl);
      if (calls.length === 1) {
        throw new OptimizationProxyRequestError('connect refused before write', {
          outcome: PROXY_OUTCOMES.CONNECT_FAILED_BEFORE_WRITE,
          requestBytesWritten: 0,
        });
      }
      return 'direct-result';
    },
  });
  assert.equal(result, 'direct-result');
  assert.deepEqual(calls, ['http://127.0.0.1:4010', 'https://api.deepseek.com']);
  assert.equal(diagnostics.at(-1).fallbackUsed, true);
  assert.equal(diagnostics.at(-1).outcome, PROXY_OUTCOMES.CONNECT_FAILED_BEFORE_WRITE);
});

test('mid-request interruption is ambiguous and is never retried direct', async () => {
  let accepted = 0;
  const proxy = await listen((req, res) => {
    accepted += 1;
    req.once('data', () => req.socket.destroy());
    req.resume();
  });
  const calls = [];
  try {
    await assert.rejects(
      executeWithSafeProxyFallback({
        routing: proxyRoute(proxy.baseUrl),
        directBaseUrl: 'https://api.deepseek.com',
        preflight: async () => ({ available: true }),
        request: async (baseUrl) => {
          calls.push(baseUrl);
          return fetch(`${baseUrl}/v1/chat/completions`, { method: 'POST', body: '{"prompt":"redacted"}' });
        },
      }),
      (error) => error.outcome === PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN
        && error.message === PROXY_AMBIGUOUS_COPY
    );
    assert.equal(accepted, 1);
    assert.deepEqual(calls, [proxy.baseUrl]);
  } finally {
    await proxy.close();
  }
});

test('proxy 502 is ambiguous and never sends a duplicate direct request', async () => {
  let accepted = 0;
  const proxy = await listen((req, res) => {
    accepted += 1;
    req.resume();
    res.writeHead(502).end('bad gateway');
  });
  const calls = [];
  try {
    await assert.rejects(
      executeWithSafeProxyFallback({
        routing: proxyRoute(proxy.baseUrl),
        directBaseUrl: 'https://api.deepseek.com',
        preflight: async () => ({ available: true }),
        request: async (baseUrl) => {
          calls.push(baseUrl);
          const response = await fetch(baseUrl, { method: 'POST', body: '{}' });
          if (!response.ok) {
            throw new OptimizationProxyRequestError('HTTP 502', {
              outcome: PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN,
              status: response.status,
            });
          }
          return response;
        },
      }),
      (error) => error.outcome === PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN
    );
    assert.equal(accepted, 1);
    assert.deepEqual(calls, [proxy.baseUrl]);
  } finally {
    await proxy.close();
  }
});

test('timeout after send is ambiguous and never retried', async () => {
  let calls = 0;
  await assert.rejects(
    executeWithSafeProxyFallback({
      routing: proxyRoute('http://127.0.0.1:4014'),
      directBaseUrl: 'https://api.deepseek.com',
      preflight: async () => ({ available: true }),
      request: async () => {
        calls += 1;
        throw new OptimizationProxyRequestError('request timed out', {
          outcome: PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN,
          requestBytesWritten: 42,
        });
      },
    }),
    (error) => error.outcome === PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN
  );
  assert.equal(calls, 1);
});

test('clear proxy errors remain visible and are not automatically retried', async () => {
  let calls = 0;
  await assert.rejects(
    executeWithSafeProxyFallback({
      routing: proxyRoute('http://127.0.0.1:4011'),
      directBaseUrl: 'https://api.deepseek.com',
      preflight: async () => ({ available: true }),
      request: async () => {
        calls += 1;
        throw new OptimizationProxyRequestError('request rejected before forwarding', {
          outcome: PROXY_OUTCOMES.RETURNED_ERROR,
          status: 429,
        });
      },
    }),
    (error) => error.outcome === PROXY_OUTCOMES.RETURNED_ERROR
  );
  assert.equal(calls, 1);
});

test('TLS validation failure is surfaced and never weakened into direct fallback', async () => {
  let calls = 0;
  await assert.rejects(
    executeWithSafeProxyFallback({
      routing: proxyRoute('https://localhost:4013'),
      directBaseUrl: 'https://api.deepseek.com',
      preflight: async () => ({
        available: false,
        error: Object.assign(new Error('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
      }),
      request: async () => {
        calls += 1;
      },
    }),
    /TLS certificate validation failed/
  );
  assert.equal(calls, 0);
});

test('bounded health checks are cached and safe target labels omit paths and secrets', async () => {
  clearOptimizationProxyHealthCache();
  let probes = 0;
  const options = {
    cacheTtlMs: 10_000,
    now: () => 100,
    probe: async () => {
      probes += 1;
      return { available: true };
    },
  };
  await cachedOptimizationProxyPreflight('http://localhost:4012/private?token=secret', options);
  const cached = await cachedOptimizationProxyPreflight('http://localhost:4012/other?token=different', options);
  assert.equal(probes, 1);
  assert.equal(cached.cached, true);
  assert.equal(safeProxyTarget('http://user:pass@localhost:4012/private?token=secret'), 'http://localhost:4012');
});
