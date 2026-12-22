// Run: node --test src/capture-proxy.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  clearCaptureSessions,
  getCaptureProxyStatus,
  registerCaptureSession,
  startCaptureProxy,
  startCaptureProxySupervisor,
  stopCaptureProxy,
  unregisterCaptureSession,
} from './capture-proxy.js';

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function startMockUpstream(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({ req, body });
    await handler(req, res, body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requests,
      });
    });
  });
}

async function requestBytes({ port, path, method = 'POST', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for condition');
}

async function withProxyAndUpstream(handler, run, { proxyOptions = {}, session = {} } = {}) {
  clearCaptureSessions();
  const upstream = await startMockUpstream(handler);
  const proxy = await startCaptureProxy({ port: 0, log: () => {}, recordApiUsage: () => {}, ...proxyOptions });
  assert.equal(proxy.ok, true);
  registerCaptureSession({
    sessionId: 'sess_1',
    upstreamBaseUrl: upstream.baseUrl,
    provider: 'mock',
    model: 'mock-model',
    ...session,
  });

  try {
    await run({ proxy, upstream });
  } finally {
    unregisterCaptureSession('sess_1');
    clearCaptureSessions();
    await stopCaptureProxy(proxy.server);
    await new Promise(resolve => upstream.server.close(resolve));
  }
}

test('strips /:sessionId prefix before forwarding /v1 paths', async () => {
  await withProxyAndUpstream((req, res) => {
    res.end('ok');
  }, async ({ proxy, upstream }) => {
    const result = await requestBytes({ port: proxy.port, path: '/sess_1/v1/x?y=1' });
    assert.equal(result.statusCode, 200);
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0].req.url, '/v1/x?y=1');
  });
});

test('unknown session returns 502 and does not forward', async () => {
  clearCaptureSessions();
  const upstream = await startMockUpstream((_req, res) => res.end('should-not-run'));
  const logs = [];
  const proxy = await startCaptureProxy({ port: 0, log: message => logs.push(message) });

  try {
    const result = await requestBytes({ port: proxy.port, path: '/missing/v1/chat/completions' });
    assert.equal(result.statusCode, 502);
    assert.deepEqual(JSON.parse(result.body.toString('utf8')), {
      error: 'unknown_capture_session',
      sessionId: 'missing',
    });
    assert.equal(upstream.requests.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /unknown session missing/);
    assert.doesNotMatch(logs[0], /\/v1\/chat/);
  } finally {
    await stopCaptureProxy(proxy.server);
    await new Promise(resolve => upstream.server.close(resolve));
  }
});

test('strips hop-by-hop request headers and preserves Authorization plus end-to-end headers', async () => {
  await withProxyAndUpstream((_req, res) => {
    res.end('headers');
  }, async ({ proxy, upstream }) => {
    await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/headers',
      headers: {
        Authorization: 'Token test-value',
        'x-provider-feature': 'kept',
        connection: 'x-do-not-forward',
        'keep-alive': 'timeout=5',
        te: 'trailers',
        trailer: 'expires',
        upgrade: 'websocket',
      },
    });

    const headers = upstream.requests[0].req.headers;
    assert.equal(headers.authorization, 'Token test-value');
    assert.equal(headers['x-provider-feature'], 'kept');
    assert.equal(headers['accept-encoding'], 'identity');
    assert.doesNotMatch(headers.connection || '', /x-do-not-forward/);
    for (const name of ['keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']) {
      assert.equal(headers[name], undefined, `${name} must not be forwarded`);
    }
  });
});

test('stream true injects include_usage and recomputes content-length', async () => {
  await withProxyAndUpstream((_req, res) => {
    res.end('mutated');
  }, async ({ proxy, upstream }) => {
    const body = Buffer.from('{"model":"x","stream":true}', 'utf8');
    await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
      },
      body,
    });

    const forwarded = upstream.requests[0];
    const parsed = JSON.parse(forwarded.body.toString('utf8'));
    assert.deepEqual(parsed, {
      model: 'x',
      stream: true,
      stream_options: { include_usage: true },
    });
    assert.equal(forwarded.req.headers['content-length'], String(forwarded.body.length));
    assert.equal(forwarded.req.headers['accept-encoding'], 'identity');
  });
});

test('stream false request body is forwarded untouched while accept-encoding is forced', async () => {
  await withProxyAndUpstream((_req, res) => {
    res.end('untouched');
  }, async ({ proxy, upstream }) => {
    const body = Buffer.from('{"model":"x", "stream":false}', 'utf8');
    await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
        'accept-encoding': 'gzip',
      },
      body,
    });

    const forwarded = upstream.requests[0];
    assert.equal(forwarded.body.equals(body), true);
    assert.equal(forwarded.req.headers['content-length'], String(body.length));
    assert.equal(forwarded.req.headers['accept-encoding'], 'identity');
  });
});

test('non-streaming upstream response body bytes are byte-identical', async () => {
  const upstreamBytes = Buffer.from([0, 1, 2, 3, 255, 10, 13, 65, 66]);
  await withProxyAndUpstream((_req, res) => {
    res.writeHead(207, {
      'content-type': 'application/octet-stream',
      'content-length': String(upstreamBytes.length),
      'x-upstream': 'kept',
    });
    res.end(upstreamBytes);
  }, async ({ proxy }) => {
    const result = await requestBytes({ port: proxy.port, path: '/sess_1/v1/binary' });
    assert.equal(result.statusCode, 207);
    assert.equal(result.body.equals(upstreamBytes), true);
    assert.equal(result.headers['x-upstream'], 'kept');
  });
});

test('streaming upstream response body bytes are byte-identical and tee receives copies', async () => {
  clearCaptureSessions();
  const chunks = [
    Buffer.from('data: one\n\n', 'utf8'),
    Buffer.from([0, 255, 10]),
    Buffer.from('data: [DONE]\n\n', 'utf8'),
  ];
  const upstream = await startMockUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of chunks) res.write(chunk);
    res.end();
  });
  const teeChunks = [];
  const proxy = await startCaptureProxy({
    port: 0,
    log: () => {},
    recordApiUsage: () => {},
    onResponseChunk: chunk => teeChunks.push(chunk),
  });
  registerCaptureSession({ sessionId: 'sess_1', upstreamBaseUrl: upstream.baseUrl });

  try {
    const result = await requestBytes({ port: proxy.port, path: '/sess_1/v1/stream' });
    const expected = Buffer.concat(chunks);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.equals(expected), true);
    assert.equal(Buffer.concat(teeChunks).equals(expected), true);
  } finally {
    clearCaptureSessions();
    await stopCaptureProxy(proxy.server);
    await new Promise(resolve => upstream.server.close(resolve));
  }
});

test('non-streaming usage extraction records reported prompt, completion, and cached tokens', async () => {
  const records = [];
  const upstreamBody = Buffer.from(JSON.stringify({
    id: 'chatcmpl_test',
    choices: [{ message: { content: 'hello' } }],
    usage: {
      prompt_tokens: 17,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 3 },
    },
  }), 'utf8');

  await withProxyAndUpstream((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': String(upstreamBody.length),
    });
    res.end(upstreamBody);
  }, async ({ proxy }) => {
    const result = await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] }), 'utf8'),
    });

    assert.equal(result.body.equals(upstreamBody), true);
    await waitFor(() => records.length === 1);
    assert.equal(records[0].prompt_tokens, 17);
    assert.equal(records[0].completion_tokens, 5);
    assert.equal(records[0].cache_read_input_tokens, 3);
    assert.equal(records[0].usage_source, 'reported');
    assert.equal(records[0].billing_source, 'byok');
    assert.equal(records[0].cost_usd, (3 * 0.000000028) + (14 * 0.00000028) + (5 * 0.00000042));
    assert.equal(records[0].cost_flag, null);
    assert.equal(records[0].agent, 'codex');
    assert.equal(records[0].task_id, 'q7539');
    assert.equal(Number.isFinite(records[0].latency_ms), true);
    assert.equal(Number.isFinite(records[0].ttft_ms), true);
    assert.equal(records[0].tokens_per_sec > 0, true);
  }, {
    proxyOptions: { recordApiUsage: row => records.push(row) },
    session: { agent: 'codex', taskId: 'q7539', project: 'orbit', model: 'deepseek-v4-pro' },
  });
});

test('streaming terminal usage extraction records reported usage without altering bytes', async () => {
  const records = [];
  const chunks = [
    Buffer.from('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n', 'utf8'),
    Buffer.from('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n', 'utf8'),
    Buffer.from('data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":1}}}\n\n', 'utf8'),
    Buffer.from('data: [DONE]\n\n', 'utf8'),
  ];

  await withProxyAndUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of chunks) res.write(chunk);
    res.end();
  }, async ({ proxy }) => {
    const requestBody = Buffer.from(JSON.stringify({
      model: 'mock-model',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }), 'utf8');
    const result = await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'content-length': String(requestBody.length) },
      body: requestBody,
    });

    assert.equal(result.body.equals(Buffer.concat(chunks)), true);
    await waitFor(() => records.length === 1);
    assert.equal(records[0].prompt_tokens, 11);
    assert.equal(records[0].completion_tokens, 2);
    assert.equal(records[0].cache_read_input_tokens, 1);
    assert.equal(records[0].usage_source, 'reported');
    assert.equal(records[0].billing_source, 'byok');
    assert.equal(records[0].cost_usd, (1 * 0.000000028) + (10 * 0.00000028) + (2 * 0.00000042));
    assert.equal(records[0].cost_flag, null);
  }, {
    proxyOptions: { recordApiUsage: row => records.push(row) },
    session: { model: 'deepseek-v4-flash' },
  });
});

test('chat response without usage records estimated non-zero local token counts', async () => {
  const records = [];
  await withProxyAndUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'estimated response tokens' } }] }));
  }, async ({ proxy }) => {
    const requestBody = Buffer.from(JSON.stringify({
      model: 'mock-model',
      messages: [
        { role: 'system', content: 'You are brief.' },
        { role: 'user', content: 'Count this locally.' },
      ],
    }), 'utf8');
    await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'content-length': String(requestBody.length) },
      body: requestBody,
    });

    await waitFor(() => records.length === 1);
    assert.equal(records[0].usage_source, 'estimated');
    assert.equal(records[0].prompt_tokens > 0, true);
    assert.equal(records[0].completion_tokens > 0, true);
    assert.equal(records[0].billing_source, 'byok');
    assert.equal(records[0].cost_usd, 0);
    assert.equal(records[0].cost_flag, 'local_model_pricing');
  }, {
    proxyOptions: { recordApiUsage: row => records.push(row) },
  });
});

test('non-chat endpoint without usage records unsupported_estimation with null counts', async () => {
  const records = [];
  await withProxyAndUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'model-1' }] }));
  }, async ({ proxy }) => {
    await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/models',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}', 'utf8'),
    });

    await waitFor(() => records.length === 1);
    assert.equal(records[0].usage_source, 'unsupported_estimation');
    assert.equal(records[0].prompt_tokens, null);
    assert.equal(records[0].completion_tokens, null);
    assert.equal(records[0].cache_read_input_tokens, null);
    assert.equal(records[0].billing_source, 'byok');
    assert.equal(records[0].cost_usd, 0);
    assert.equal(records[0].cost_flag, 'local_model_pricing');
  }, {
    proxyOptions: { recordApiUsage: row => records.push(row) },
  });
});

test('recorder throwing does not affect forwarded response', async () => {
  const upstreamBody = Buffer.from(JSON.stringify({
    choices: [{ message: { content: 'ok' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }), 'utf8');
  const logs = [];

  await withProxyAndUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(upstreamBody);
  }, async ({ proxy }) => {
    const result = await requestBytes({
      port: proxy.port,
      path: '/sess_1/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }), 'utf8'),
    });

    assert.equal(result.statusCode, 200);
    assert.equal(result.body.equals(upstreamBody), true);
    await waitFor(() => logs.some(line => /usage recording failed/.test(line)));
  }, {
    proxyOptions: {
      log: message => logs.push(message),
      recordApiUsage: () => { throw new Error('record failed'); },
    },
  });
});

test('supervised capture proxy startup failure reports unavailable without throwing', async () => {
  const logs = [];
  const result = await startCaptureProxySupervisor({
    log: message => logs.push(message),
  }, {
    startFn: async () => { throw new Error('simulated start failure'); },
  });

  assert.equal(result.ok, false);
  assert.equal(result.unavailable, true);
  assert.equal(result.status.unavailable, true);
  assert.match(result.error, /simulated start failure/);
  assert.equal(getCaptureProxyStatus().unavailable, true);
  assert.equal(logs.some(line => /startup failed/.test(line)), true);
});
