import { randomBytes } from 'node:crypto';
import { localServiceUrl } from './local-origin.js';

const OPENAI_COMPATIBLE_PROVIDERS = new Set(['openai', 'deepseek', 'custom']);
const BYOK_AUTH_MODES = new Set(['api_key', 'apikey', 'byok']);

function nullableString(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

export function isCaptureProxyByokAuthMode(authMode) {
  return BYOK_AUTH_MODES.has(String(authMode || '').trim().toLowerCase());
}

export function isCaptureProxyOpenAiCompatibleProvider(provider) {
  return OPENAI_COMPATIBLE_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

export function normalizeCaptureProxyBaseUrl(value) {
  const raw = nullableString(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function upstreamIncludesV1(upstreamBaseUrl) {
  try {
    const url = new URL(upstreamBaseUrl);
    return /(?:^|\/)v1\/?$/i.test(url.pathname || '');
  } catch {
    return false;
  }
}

export function buildCaptureProxyBaseUrl({ proxyOrigin, sessionId, upstreamBaseUrl }) {
  const origin = normalizeCaptureProxyBaseUrl(proxyOrigin);
  const sid = nullableString(sessionId);
  const upstream = normalizeCaptureProxyBaseUrl(upstreamBaseUrl);
  if (!origin || !sid || !upstream) return null;
  const suffix = upstreamIncludesV1(upstream) ? '/v1' : '';
  return `${origin}/${encodeURIComponent(sid)}${suffix}`;
}

export function createCaptureProxySessionId(taskId, random = () => randomBytes(4).toString('hex')) {
  const task = nullableString(taskId) || 'session';
  const safeTask = task.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'session';
  const rand = nullableString(random())?.replace(/[^a-zA-Z0-9]+/g, '').slice(0, 12) || randomBytes(4).toString('hex');
  return `cap_${safeTask}_${rand}`;
}

export function prepareCaptureProxyRoute({
  provider,
  authMode,
  upstreamBaseUrl,
  model = null,
  project = null,
  agent = null,
  taskId = null,
  capturePort,
  getStatus,
  register,
  unregister,
  log,
  sessionId = null,
} = {}) {
  const normalizedProvider = String(provider || '').trim().toLowerCase();
  if (!isCaptureProxyOpenAiCompatibleProvider(normalizedProvider)) {
    return { applied: false, reason: 'provider_out_of_scope' };
  }
  if (!isCaptureProxyByokAuthMode(authMode)) {
    return { applied: false, reason: 'auth_mode_out_of_scope' };
  }
  const originalBaseUrl = normalizeCaptureProxyBaseUrl(upstreamBaseUrl);
  if (!originalBaseUrl) {
    return { applied: false, reason: 'missing_upstream_base_url' };
  }

  const status = typeof getStatus === 'function' ? (getStatus() || {}) : {};
  if (!status.ok || status.unavailable) {
    try { log?.(`[capture-proxy] skipped for ${agent || normalizedProvider}: proxy unavailable`); } catch { /* best-effort */ }
    return { applied: false, reason: 'proxy_unavailable', upstreamBaseUrl: originalBaseUrl };
  }

  const sid = nullableString(sessionId) || createCaptureProxySessionId(taskId);
  const proxyOrigin = localServiceUrl(Number(status.port || capturePort) || capturePort);
  const proxyBaseUrl = buildCaptureProxyBaseUrl({
    proxyOrigin,
    sessionId: sid,
    upstreamBaseUrl: originalBaseUrl,
  });
  if (!proxyBaseUrl) {
    return { applied: false, reason: 'invalid_proxy_base_url', upstreamBaseUrl: originalBaseUrl };
  }

  const registered = typeof register === 'function'
    ? register({
        sessionId: sid,
        upstreamBaseUrl: originalBaseUrl,
        provider: normalizedProvider,
        model,
        project,
        agent,
        taskId,
      })
    : { ok: false, error: 'register_unavailable' };
  if (!registered?.ok) {
    try { log?.(`[capture-proxy] skipped for ${agent || normalizedProvider}: session registration failed`); } catch { /* best-effort */ }
    return { applied: false, reason: registered?.error || 'registration_failed', upstreamBaseUrl: originalBaseUrl };
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return false;
    cleaned = true;
    try {
      if (typeof unregister === 'function') unregister(sid);
    } catch {
      // Capture cleanup must never affect the agent lifecycle.
    }
    return true;
  };

  return {
    applied: true,
    sessionId: sid,
    upstreamBaseUrl: originalBaseUrl,
    proxyBaseUrl,
    cleanup,
  };
}
