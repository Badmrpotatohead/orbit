import net from 'node:net';
import tls from 'node:tls';

export const PROXY_OUTCOMES = Object.freeze({
  PREFLIGHT_UNAVAILABLE: 'proxy_preflight_unavailable',
  CONNECT_FAILED_BEFORE_WRITE: 'proxy_connect_failed_before_write',
  REQUEST_OUTCOME_UNKNOWN: 'proxy_request_outcome_unknown',
  RETURNED_ERROR: 'proxy_returned_error',
});

export const PROXY_DIRECT_FALLBACK_COPY =
  'The local proxy is not running. Orbit used the provider directly.';
export const PROXY_AMBIGUOUS_COPY =
  'The proxy connection was interrupted after the request began. Orbit did not retry automatically to avoid sending the request twice.';

const DEFAULT_TIMEOUT_MS = 750;
const DEFAULT_CACHE_TTL_MS = 15_000;
const healthCache = new Map();

function isTlsValidationError(error) {
  const detail = [error?.message, error?.code].filter(Boolean).join(' ');
  return /certificate|self.signed|unable.to.verify|cert_|tls/i.test(detail);
}

export class OptimizationProxyRequestError extends Error {
  constructor(message, { outcome, status = null, requestBytesWritten = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'OptimizationProxyRequestError';
    this.outcome = outcome || PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN;
    this.status = status;
    this.requestBytesWritten = requestBytesWritten;
  }
}

export function routingMetadata(source, fallbackUsed = false) {
  return {
    route: source === 'capture_proxy'
      ? 'capture_proxy'
      : source === 'optimization_proxy'
        ? 'optimization_proxy'
        : 'direct',
    fallbackUsed: fallbackUsed === true,
  };
}

export function safeProxyTarget(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return 'configured local proxy';
  }
}

function cacheKey(baseUrl) {
  const parsed = new URL(baseUrl);
  return `${parsed.protocol}//${parsed.host}`;
}

export function clearOptimizationProxyHealthCache() {
  healthCache.clear();
}

export function probeOptimizationProxy(baseUrl, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const parsed = new URL(baseUrl);
  const secure = parsed.protocol === 'https:';
  const port = Number(parsed.port || (secure ? 443 : 80));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (available, error = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ available, error });
    };
    const options = { host: parsed.hostname, port };
    const socket = secure
      ? tls.connect({ ...options, servername: parsed.hostname })
      : net.connect(options);
    socket.setTimeout(Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    socket.once(secure ? 'secureConnect' : 'connect', () => finish(true));
    socket.once('timeout', () => finish(false, new Error('proxy preflight timed out')));
    socket.once('error', (error) => finish(false, error));
  });
}

export async function cachedOptimizationProxyPreflight(baseUrl, {
  probe = probeOptimizationProxy,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  now = Date.now,
} = {}) {
  const key = cacheKey(baseUrl);
  const current = healthCache.get(key);
  const currentMs = Number(now());
  if (current && current.expiresAt > currentMs) return { ...current.result, cached: true };
  const result = await probe(baseUrl, { timeoutMs });
  const normalized = {
    available: result?.available === true,
    error: result?.error || null,
    tlsValidationFailed: isTlsValidationError(result?.error),
  };
  healthCache.set(key, { expiresAt: currentMs + Math.max(1, Number(cacheTtlMs) || DEFAULT_CACHE_TTL_MS), result: normalized });
  return { ...normalized, cached: false };
}

export async function preflightResolvedRouting({
  routing,
  directBaseUrl,
  directRouting,
  preflight = cachedOptimizationProxyPreflight,
} = {}) {
  if (routing?.source !== 'optimization_proxy') {
    return { routing, metadata: routingMetadata(routing?.source), outcome: null, notice: null };
  }
  const result = await preflight(routing.baseUrl);
  if (result?.available) {
    return { routing, metadata: routingMetadata('optimization_proxy'), outcome: null, notice: null };
  }
  if (result?.tlsValidationFailed || isTlsValidationError(result?.error)) {
    throw new OptimizationProxyRequestError(
      `TLS certificate validation failed for the configured local proxy: ${result?.error?.message || 'certificate error'}`,
      { outcome: PROXY_OUTCOMES.RETURNED_ERROR, cause: result?.error }
    );
  }
  const fallbackRouting = directRouting || { baseUrl: directBaseUrl, source: 'provider_default', warning: null };
  return {
    routing: fallbackRouting,
    metadata: routingMetadata(fallbackRouting.source, true),
    outcome: PROXY_OUTCOMES.PREFLIGHT_UNAVAILABLE,
    notice: PROXY_DIRECT_FALLBACK_COPY,
  };
}

export function classifyProxyRequestFailure(error) {
  if (error?.outcome && Object.values(PROXY_OUTCOMES).includes(error.outcome)) return error.outcome;
  if (error?.requestBytesWritten === 0) return PROXY_OUTCOMES.CONNECT_FAILED_BEFORE_WRITE;
  const status = Number(error?.status || 0);
  if (status === 502 || status === 504) return PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN;
  if (status >= 400) return PROXY_OUTCOMES.RETURNED_ERROR;
  return PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN;
}

export async function executeWithSafeProxyFallback({
  routing,
  directBaseUrl,
  request,
  preflight = cachedOptimizationProxyPreflight,
  onDiagnostic = () => {},
} = {}) {
  let prepared;
  try {
    prepared = await preflightResolvedRouting({ routing, directBaseUrl, preflight });
  } catch (error) {
    const outcome = classifyProxyRequestFailure(error);
    onDiagnostic({
      ...routingMetadata(routing?.source),
      outcome,
      notice: error?.message || 'The local proxy preflight failed.',
    });
    throw error;
  }
  onDiagnostic({ ...prepared.metadata, outcome: prepared.outcome, notice: prepared.notice });
  if (prepared.routing?.source !== 'optimization_proxy') {
    return request(prepared.routing.baseUrl, prepared.metadata);
  }
  try {
    return await request(prepared.routing.baseUrl, prepared.metadata);
  } catch (error) {
    const outcome = classifyProxyRequestFailure(error);
    if (outcome === PROXY_OUTCOMES.CONNECT_FAILED_BEFORE_WRITE) {
      const metadata = routingMetadata('provider_default', true);
      onDiagnostic({ ...metadata, outcome, notice: PROXY_DIRECT_FALLBACK_COPY });
      return request(directBaseUrl, metadata);
    }
    const wrapped = error instanceof OptimizationProxyRequestError
      ? error
      : new OptimizationProxyRequestError(
          outcome === PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN ? PROXY_AMBIGUOUS_COPY : (error?.message || 'The local proxy returned an error.'),
          { outcome, status: error?.status, requestBytesWritten: error?.requestBytesWritten, cause: error }
        );
    onDiagnostic({
      ...routingMetadata('optimization_proxy'),
      outcome,
      notice: outcome === PROXY_OUTCOMES.REQUEST_OUTCOME_UNKNOWN ? PROXY_AMBIGUOUS_COPY : wrapped.message,
    });
    throw wrapped;
  }
}
