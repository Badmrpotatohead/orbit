// Orbit Capture Proxy — transparent passthrough with usage and cost capture.

import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { captureProxyPort } from './paths.js';
import { log as orbitLog } from './logger.js';
import { recordApiUsage as defaultRecordApiUsage } from './queue.js';
import { calculateCaptureProxyUsageCost } from './model-prices.js';
import { getSharedTokenizer } from './tokenizer-singleton.js';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const captureSessions = new Map();
let captureProxyStatus = { ok: false, unavailable: true, error: 'not_started' };

function safeLog(message, log = orbitLog) {
  try {
    if (typeof log === 'function') log(message);
  } catch {
    // Logging must never affect proxy behavior.
  }
}

function safeIntOrNull(value) {
  if (value == null) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.floor(number));
}

function safeMetricInt(value) {
  if (value == null) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.round(number));
}

function nullableString(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

function extractBenchmarkRunId(headers = {}) {
  return nullableString(headers['x-orbit-benchmark-run'] ?? headers['X-Orbit-Benchmark-Run']);
}

function normalizeSession(input = {}) {
  if (!input || typeof input !== 'object') return null;
  const sessionId = String(input.sessionId || '').trim();
  const upstreamBaseUrl = String(input.upstreamBaseUrl || '').trim();
  if (!sessionId || !upstreamBaseUrl) return null;

  let upstream;
  try {
    upstream = new URL(upstreamBaseUrl);
  } catch {
    return null;
  }
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') return null;

  return {
    sessionId,
    upstreamBaseUrl: upstream.toString().replace(/\/+$/, ''),
    provider: input.provider ?? null,
    model: input.model ?? null,
    project: input.project ?? null,
    agent: input.agent ?? null,
    taskId: input.taskId ?? null,
  };
}

export function registerCaptureSession(input) {
  const session = normalizeSession(input);
  if (!session) return { ok: false, error: 'invalid_capture_session' };
  captureSessions.set(session.sessionId, session);
  return { ok: true, session };
}

export function unregisterCaptureSession(sessionId) {
  return captureSessions.delete(String(sessionId || '').trim());
}

export function clearCaptureSessions() {
  captureSessions.clear();
}

export function getCaptureSession(sessionId) {
  return captureSessions.get(String(sessionId || '').trim()) || null;
}

function stripHopByHopHeaders(headers = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

function parseCaptureRoute(reqUrl) {
  let url;
  try {
    url = new URL(reqUrl || '/', 'http://localhost');
  } catch {
    return null;
  }

  const match = url.pathname.match(/^\/([^/]+)(\/v1(?:\/.*)?|\/v1)$/);
  if (!match) return null;

  return {
    sessionId: decodeURIComponent(match[1]),
    upstreamPath: `${match[2]}${url.search}`,
  };
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function isJsonContentType(value) {
  if (!value) return false;
  const text = Array.isArray(value) ? value.join(',') : String(value);
  return /\bjson\b/i.test(text);
}

function parseJsonBuffer(buffer) {
  if (!buffer || !buffer.length) return null;
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

function isChatCompletionsPath(upstreamPath) {
  try {
    const url = new URL(upstreamPath || '/', 'http://localhost');
    return url.pathname === '/v1/chat/completions';
  } catch {
    return false;
  }
}

function isStreamingRequest(requestBody) {
  const parsed = parseJsonBuffer(requestBody);
  return parsed?.stream === true;
}

function extractRequestModel(requestBody) {
  const parsed = parseJsonBuffer(requestBody);
  return nullableString(parsed?.model);
}

function normalizeContentForTokenization(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (part.type === 'image_url') return '[image]';
      return JSON.stringify(part);
    }).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function serializeMessageForTokenization(message) {
  if (!message || typeof message !== 'object') return '';
  const parts = [];
  if (message.role) parts.push(String(message.role));
  if (message.name) parts.push(String(message.name));
  const content = normalizeContentForTokenization(message.content);
  if (content) parts.push(content);
  if (Array.isArray(message.tool_calls)) parts.push(JSON.stringify(message.tool_calls));
  if (message.function_call) parts.push(JSON.stringify(message.function_call));
  if (message.tool_call_id) parts.push(String(message.tool_call_id));
  return parts.join('\n');
}

async function countTokens(text) {
  const tokenizer = await getSharedTokenizer('o200k_base');
  return tokenizer.encode(String(text || '')).length;
}

function extractUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = safeIntOrNull(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.inputTokens);
  const completionTokens = safeIntOrNull(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.outputTokens);
  const cacheReadInputTokens = safeIntOrNull(
    usage.prompt_tokens_details?.cached_tokens ??
    usage.input_tokens_details?.cached_tokens ??
    usage.cache_read_input_tokens ??
    usage.cacheReadInputTokens,
  );

  if ((promptTokens ?? 0) <= 0 && (completionTokens ?? 0) <= 0) return null;
  return {
    prompt_tokens: promptTokens ?? 0,
    completion_tokens: completionTokens ?? 0,
    cache_read_input_tokens: cacheReadInputTokens ?? 0,
    usage_source: 'reported',
  };
}

function extractNonStreamingContent(parsed) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.choices)) return '';
  return parsed.choices.map((choice) => {
    const message = choice?.message || {};
    return normalizeContentForTokenization(message.content);
  }).filter(Boolean).join('\n');
}

function parseSseResponse(buffer) {
  const text = buffer.toString('utf8');
  const events = text.split(/\r?\n\r?\n/);
  let terminalUsage = null;
  const contentParts = [];

  for (const event of events) {
    const dataLines = [];
    for (const line of event.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    let parsed = null;
    try { parsed = JSON.parse(payload); } catch { continue; }
    const usage = extractUsage(parsed?.usage);
    if (usage) terminalUsage = usage;
    if (Array.isArray(parsed?.choices)) {
      for (const choice of parsed.choices) {
        const deltaContent = normalizeContentForTokenization(choice?.delta?.content);
        if (deltaContent) contentParts.push(deltaContent);
        const messageContent = normalizeContentForTokenization(choice?.message?.content);
        if (messageContent) contentParts.push(messageContent);
      }
    }
  }

  return { usage: terminalUsage, responseContent: contentParts.join('') };
}

async function estimateChatUsage({ requestBody, responseContent }) {
  const parsed = parseJsonBuffer(requestBody);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) return null;
  const promptText = parsed.messages.map(serializeMessageForTokenization).filter(Boolean).join('\n');
  const completionText = normalizeContentForTokenization(responseContent);
  const [promptTokens, completionTokens] = await Promise.all([
    countTokens(promptText),
    countTokens(completionText),
  ]);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    cache_read_input_tokens: 0,
    usage_source: 'estimated',
  };
}

function buildTimingMetrics(requestStartedAt, firstTokenAt, completedAt, completionTokens) {
  const latencyMs = safeMetricInt(completedAt - requestStartedAt);
  const ttftMs = firstTokenAt == null ? null : safeMetricInt(firstTokenAt - requestStartedAt);
  const completionCount = safeIntOrNull(completionTokens);
  const tokensPerSec = completionCount == null || latencyMs == null || latencyMs <= 0
    ? null
    : completionCount / (latencyMs / 1000);
  return { latency_ms: latencyMs, ttft_ms: ttftMs, tokens_per_sec: tokensPerSec };
}

function hasSseDataChunk(buffer) {
  return /(?:^|\r?\n)data:/m.test(buffer.toString('utf8'));
}

function createUsageCapture({
  session,
  upstreamPath,
  requestBody,
  requestHeaders,
  requestStartedAt,
  streaming,
  recordApiUsage,
  log,
}) {
  const responseChunks = [];
  let firstTokenAt = null;
  let responseContentType = '';
  const recorder = typeof recordApiUsage === 'function' ? recordApiUsage : defaultRecordApiUsage;

  return {
    onResponse(upstreamRes) {
      responseContentType = Array.isArray(upstreamRes.headers['content-type'])
        ? upstreamRes.headers['content-type'].join(',')
        : String(upstreamRes.headers['content-type'] || '');
    },
    onChunk(chunk) {
      const copy = Buffer.from(chunk);
      responseChunks.push(copy);
      if (firstTokenAt == null) {
        if (streaming) {
          if (hasSseDataChunk(copy)) firstTokenAt = performance.now();
        } else {
          firstTokenAt = performance.now();
        }
      }
    },
    onEnd() {
      const completedAt = performance.now();
      setImmediate(async () => {
        try {
          const responseBody = Buffer.concat(responseChunks);
          let usage = null;
          let responseContent = '';

          if (streaming || /\btext\/event-stream\b/i.test(responseContentType)) {
            const parsed = parseSseResponse(responseBody);
            usage = parsed.usage;
            responseContent = parsed.responseContent;
          } else {
            const parsed = parseJsonBuffer(responseBody);
            usage = extractUsage(parsed?.usage);
            responseContent = extractNonStreamingContent(parsed);
          }

          if (!usage) {
            if (isChatCompletionsPath(upstreamPath)) {
              usage = await estimateChatUsage({ requestBody, responseContent });
            }
            if (!usage) {
              usage = {
                prompt_tokens: null,
                completion_tokens: null,
                cache_read_input_tokens: null,
                usage_source: 'unsupported_estimation',
              };
            }
          }

          const timing = buildTimingMetrics(requestStartedAt, firstTokenAt, completedAt, usage.completion_tokens);
          const rowModel = nullableString(session.model) || extractRequestModel(requestBody);
          const recordedAt = Date.now();
          const cost = calculateCaptureProxyUsageCost({
            model: rowModel,
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
            cacheReadInputTokens: usage.cache_read_input_tokens,
            upstreamBaseUrl: session.upstreamBaseUrl,
            at: recordedAt,
          });
          try {
            recorder({
              ts: recordedAt,
              provider: nullableString(session.provider),
              model: rowModel,
              call_type: 'capture_proxy',
              project: nullableString(session.project),
              session_id: nullableString(session.sessionId),
              agent: nullableString(session.agent),
              task_id: nullableString(session.taskId),
              prompt_tokens: usage.prompt_tokens,
              completion_tokens: usage.completion_tokens,
              cache_read_input_tokens: usage.cache_read_input_tokens,
              billing_source: 'byok',
              usage_source: usage.usage_source,
              latency_ms: timing.latency_ms,
              ttft_ms: timing.ttft_ms,
              tokens_per_sec: timing.tokens_per_sec,
              cost_usd: cost.cost_usd,
              cost_flag: cost.cost_flag,
              benchmark_run_id: extractBenchmarkRunId(requestHeaders),
            });
          } catch (err) {
            safeLog(`[capture-proxy] usage recording failed: ${err?.message || err}`, log);
          }
        } catch (err) {
          safeLog(`[capture-proxy] usage capture failed: ${err?.message || err}`, log);
        }
      });
    },
  };
}

function maybeInjectStreamUsage(body, headers) {
  if (!body.length || !isJsonContentType(headers['content-type'])) {
    return { body, mutated: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return { body, mutated: false };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.stream !== true) {
    return { body, mutated: false };
  }

  const streamOptions = parsed.stream_options;
  if (streamOptions && typeof streamOptions === 'object' && !Array.isArray(streamOptions)) {
    if (Object.prototype.hasOwnProperty.call(streamOptions, 'include_usage')) {
      return { body, mutated: false };
    }
    parsed.stream_options = { ...streamOptions, include_usage: true };
  } else if (streamOptions === undefined) {
    parsed.stream_options = { include_usage: true };
  } else {
    return { body, mutated: false };
  }

  return { body: Buffer.from(JSON.stringify(parsed), 'utf8'), mutated: true };
}

function writeJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': String(body.length),
  });
  res.end(body);
}

function buildUpstreamUrl(session, upstreamPath) {
  const base = new URL(session.upstreamBaseUrl);
  return new URL(upstreamPath.replace(/^\/+/, ''), `${base.toString().replace(/\/+$/, '')}/`);
}

function sendToUpstream({ req, res, session, upstreamPath, body, headers, onResponse, onResponseChunk, onResponseEnd, log }) {
  return new Promise((resolve) => {
    const upstreamUrl = buildUpstreamUrl(session, upstreamPath);
    const client = upstreamUrl.protocol === 'https:' ? https : http;
    const requestOptions = {
      protocol: upstreamUrl.protocol,
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port,
      method: req.method,
      path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
      headers,
    };

    const upstreamReq = client.request(requestOptions, (upstreamRes) => {
      if (typeof onResponse === 'function') {
        try { onResponse(upstreamRes); } catch { /* capture hook must not affect bytes */ }
      }
      const responseHeaders = stripHopByHopHeaders(upstreamRes.headers);
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);

      upstreamRes.on('data', (chunk) => {
        if (typeof onResponseChunk === 'function') {
          try { onResponseChunk(Buffer.from(chunk)); } catch { /* parsing hook must not affect bytes */ }
        }
        res.write(chunk);
      });
      upstreamRes.on('end', () => {
        res.end();
        if (typeof onResponseEnd === 'function') {
          try { onResponseEnd(); } catch { /* capture hook must not affect bytes */ }
        }
        resolve();
      });
      upstreamRes.on('error', () => {
        if (!res.headersSent) writeJson(res, 502, { error: 'capture_proxy_upstream_error' });
        else res.destroy();
        resolve();
      });
    });

    upstreamReq.on('error', (err) => {
      safeLog(`[capture-proxy] upstream unavailable for session ${session.sessionId}: ${err?.code || 'request_error'}`, log);
      if (!res.headersSent) writeJson(res, 502, { error: 'capture_proxy_upstream_unavailable' });
      else res.destroy();
      resolve();
    });

    if (body.length) upstreamReq.write(body);
    upstreamReq.end();
  });
}

async function handleProxyRequest(req, res, options = {}) {
  const requestStartedAt = performance.now();
  const route = parseCaptureRoute(req.url);
  if (!route) {
    writeJson(res, 404, { error: 'capture_proxy_route_not_found' });
    return;
  }

  const session = getCaptureSession(route.sessionId);
  if (!session) {
    safeLog(`[capture-proxy] unknown session ${route.sessionId} method ${req.method || 'UNKNOWN'}`, options.log);
    writeJson(res, 502, { error: 'unknown_capture_session', sessionId: route.sessionId });
    return;
  }

  const originalHeaders = stripHopByHopHeaders(req.headers);
  const originalBody = await readRequestBody(req);
  const mutation = maybeInjectStreamUsage(originalBody, originalHeaders);
  const usageCapture = createUsageCapture({
    session,
    upstreamPath: route.upstreamPath,
    requestBody: mutation.body,
    requestHeaders: originalHeaders,
    requestStartedAt,
    streaming: isStreamingRequest(mutation.body),
    recordApiUsage: options.recordApiUsage,
    log: options.log,
  });
  const upstreamHeaders = {
    ...originalHeaders,
    host: new URL(session.upstreamBaseUrl).host,
    'accept-encoding': 'identity',
  };

  if (mutation.body.length) upstreamHeaders['content-length'] = String(mutation.body.length);
  else delete upstreamHeaders['content-length'];

  await sendToUpstream({
    req,
    res,
    session,
    upstreamPath: route.upstreamPath,
    body: mutation.body,
    headers: upstreamHeaders,
    onResponse: usageCapture.onResponse,
    onResponseChunk: (chunk) => {
      usageCapture.onChunk(chunk);
      if (typeof options.onResponseChunk === 'function') options.onResponseChunk(chunk);
    },
    onResponseEnd: usageCapture.onEnd,
    log: options.log,
  });
}

async function listenOnAvailablePort(server, host, preferredPort, maxAttempts) {
  let lastError = null;
  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const port = preferredPort === 0 ? 0 : preferredPort + offset;
    const result = await new Promise((resolve) => {
      const onError = (err) => {
        server.off('listening', onListening);
        resolve({ ok: false, error: err });
      };
      const onListening = () => {
        server.off('error', onError);
        resolve({ ok: true });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    if (result.ok) return server.address().port;
    lastError = result.error;
    if (preferredPort === 0 || result.error?.code !== 'EADDRINUSE') break;
  }
  throw lastError || new Error('capture proxy unavailable');
}

export async function startCaptureProxy({
  port = captureProxyPort,
  host = '127.0.0.1',
  maxPortAttempts = 10,
  log = orbitLog,
  onResponseChunk = null,
  recordApiUsage = defaultRecordApiUsage,
} = {}) {
  const server = http.createServer((req, res) => {
    handleProxyRequest(req, res, { log, onResponseChunk, recordApiUsage }).catch((err) => {
      safeLog(`[capture-proxy] request failed: ${err?.code || err?.name || 'request_error'}`, log);
      if (!res.headersSent) writeJson(res, 502, { error: 'capture_proxy_unavailable' });
      else res.destroy();
    });
  });

  try {
    const actualPort = await listenOnAvailablePort(server, host, Number(port), Number(maxPortAttempts) || 1);
    return { ok: true, server, port: actualPort, host };
  } catch (err) {
    try {
      if (server.listening) {
        server.close();
        await once(server, 'close');
      }
    } catch {
      // Ignore cleanup errors; startup already failed.
    }
    safeLog(`[capture-proxy] unavailable: ${err?.code || err?.message || 'listen_failed'}`, log);
    return { ok: false, unavailable: true, error: err?.message || 'capture proxy unavailable' };
  }
}

export function stopCaptureProxy(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

export function getCaptureProxyStatus() {
  const { server, ...status } = captureProxyStatus || {};
  void server;
  return { ...status };
}

export async function startCaptureProxySupervisor(options = {}, { startFn = startCaptureProxy } = {}) {
  const log = options?.log || orbitLog;
  try {
    const result = await startFn(options);
    captureProxyStatus = result?.ok
      ? { ok: true, unavailable: false, host: result.host, port: result.port, server: result.server }
      : { ok: false, unavailable: true, error: result?.error || 'capture proxy unavailable' };
    return { ...result, status: getCaptureProxyStatus() };
  } catch (err) {
    captureProxyStatus = { ok: false, unavailable: true, error: err?.message || 'capture proxy unavailable' };
    safeLog(`[capture-proxy] startup failed: ${err?.message || err}`, log);
    return { ok: false, unavailable: true, error: captureProxyStatus.error, status: getCaptureProxyStatus() };
  }
}

export async function stopCaptureProxySupervisor(handle = null) {
  const server = handle?.server || captureProxyStatus?.server || null;
  await stopCaptureProxy(server);
  captureProxyStatus = { ok: false, unavailable: true, error: 'stopped' };
}
