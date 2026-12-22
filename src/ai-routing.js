const LOOPBACK_PROXY_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const DEFAULT_OPTIMIZATION_PROXY = Object.freeze({
  enabled: false,
  anthropicBaseUrl: null,
  openaiBaseUrl: null,
});

export const CODEX_CAPTURE_PRIORITY_WARNING =
  'Request capture takes priority for Codex. Codex cannot use both proxies at the same time with the current setup. Other supported AI requests can still use the optimization proxy.';

export class OptimizationProxyConfigError extends Error {
  constructor(message, field = null) {
    super(message);
    this.name = 'OptimizationProxyConfigError';
    this.field = field;
    this.statusCode = 400;
  }
}

function nullableString(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

function normalizeOptimizationProxyUrl(value, field) {
  const raw = nullableString(value);
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new OptimizationProxyConfigError(`${field} must be a valid HTTP URL.`, field);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new OptimizationProxyConfigError(`${field} must use http:// or https://.`, field);
  }
  if (url.username || url.password) {
    throw new OptimizationProxyConfigError(`${field} must not contain credentials.`, field);
  }
  if (!LOOPBACK_PROXY_HOSTS.has(url.hostname.toLowerCase())) {
    throw new OptimizationProxyConfigError(
      `${field} must use 127.0.0.1, localhost, or [::1]. Remote proxy hosts require a separate unsafe-remote opt-in, which is not enabled.`,
      field,
    );
  }
  if (url.search || url.hash) {
    throw new OptimizationProxyConfigError(`${field} must not contain a query string or fragment.`, field);
  }
  return url.toString().replace(/\/+$/, '');
}

export function normalizeOptimizationProxy(value) {
  if (value != null && (typeof value !== 'object' || Array.isArray(value))) {
    throw new OptimizationProxyConfigError('optimizationProxy must be an object.');
  }
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  if (Object.prototype.hasOwnProperty.call(input, 'enabled') && typeof input.enabled !== 'boolean') {
    throw new OptimizationProxyConfigError('optimizationProxy.enabled must be true or false.', 'optimizationProxy.enabled');
  }
  for (const field of ['anthropicBaseUrl', 'openaiBaseUrl']) {
    if (Object.prototype.hasOwnProperty.call(input, field) && input[field] != null && typeof input[field] !== 'string') {
      throw new OptimizationProxyConfigError(`optimizationProxy.${field} must be a URL string or null.`, `optimizationProxy.${field}`);
    }
  }
  return {
    enabled: input.enabled === true,
    anthropicBaseUrl: normalizeOptimizationProxyUrl(input.anthropicBaseUrl, 'optimizationProxy.anthropicBaseUrl'),
    openaiBaseUrl: normalizeOptimizationProxyUrl(input.openaiBaseUrl, 'optimizationProxy.openaiBaseUrl'),
  };
}

function safeOptimizationProxy(value) {
  try {
    return { config: normalizeOptimizationProxy(value), warning: null };
  } catch (error) {
    return {
      config: { ...DEFAULT_OPTIMIZATION_PROXY },
      warning: error?.message || 'The local AI optimization proxy setting is invalid and was ignored.',
    };
  }
}

function inheritedBaseUrl(inheritedEnv, name) {
  if (!inheritedEnv || inheritedEnv[name] === undefined) return null;
  const value = String(inheritedEnv[name]);
  return value.trim() ? value : null;
}

function resolveProtocolRouting({
  optimizationProxy,
  optimizationField,
  providerOverride,
  inheritedEnv,
  inheritedName,
  providerDefault,
}) {
  const normalized = safeOptimizationProxy(optimizationProxy);
  const configured = normalized.config[optimizationField];
  if (normalized.config.enabled && configured) {
    return { baseUrl: configured, source: 'optimization_proxy', warning: normalized.warning };
  }
  const override = nullableString(providerOverride);
  if (override) return { baseUrl: override, source: 'provider_override', warning: normalized.warning };
  const inherited = inheritedBaseUrl(inheritedEnv, inheritedName);
  if (inherited) return { baseUrl: inherited, source: 'inherited_environment', warning: normalized.warning };
  const fallback = nullableString(providerDefault);
  const missingWarning = normalized.config.enabled && !configured
    ? `Local AI optimization proxy is enabled, but ${optimizationField} is not configured.`
    : null;
  return {
    baseUrl: fallback,
    source: 'provider_default',
    warning: normalized.warning || missingWarning,
  };
}

export function resolveAnthropicRouting({
  optimizationProxy,
  inheritedEnv = process.env,
  providerOverride = null,
  providerDefault = null,
} = {}) {
  return resolveProtocolRouting({
    optimizationProxy,
    optimizationField: 'anthropicBaseUrl',
    providerOverride,
    inheritedEnv,
    inheritedName: 'ANTHROPIC_BASE_URL',
    providerDefault,
  });
}

export function resolveCodexRouting({
  captureProxy,
  optimizationProxy,
  inheritedEnv = process.env,
  providerOverride = null,
  providerDefault = null,
} = {}) {
  const captureBaseUrl = captureProxy?.applied === true
    ? nullableString(captureProxy.proxyBaseUrl || captureProxy.baseUrl)
    : null;
  if (captureBaseUrl) {
    const optimization = safeOptimizationProxy(optimizationProxy);
    return {
      baseUrl: captureBaseUrl,
      source: 'capture_proxy',
      warning: optimization.warning || (optimization.config.enabled ? CODEX_CAPTURE_PRIORITY_WARNING : null),
    };
  }
  return resolveProtocolRouting({
    optimizationProxy,
    optimizationField: 'openaiBaseUrl',
    providerOverride,
    inheritedEnv,
    inheritedName: 'OPENAI_BASE_URL',
    providerDefault,
  });
}

export function resolveDeepseekRouting({
  optimizationProxy,
  providerOverride = null,
  providerDefault,
} = {}) {
  const normalized = safeOptimizationProxy(optimizationProxy);
  if (normalized.config.enabled && normalized.config.openaiBaseUrl) {
    return { baseUrl: normalized.config.openaiBaseUrl, source: 'optimization_proxy' };
  }
  const override = nullableString(providerOverride);
  if (override) return { baseUrl: override, source: 'provider_override' };
  return { baseUrl: nullableString(providerDefault), source: 'provider_default' };
}

export function applyAnthropicRoutingToEnv(inheritedEnv, routing) {
  const env = { ...(inheritedEnv || {}) };
  if (routing?.source === 'optimization_proxy' || routing?.source === 'provider_override') {
    env.ANTHROPIC_BASE_URL = routing.baseUrl;
  }
  return env;
}

export function applyCodexRoutingToSpawn({ args = [], inheritedEnv = {}, routing } = {}) {
  const env = { ...(inheritedEnv || {}) };
  const nextArgs = Array.isArray(args) ? [...args] : [];
  if (['capture_proxy', 'optimization_proxy', 'provider_override'].includes(routing?.source) && routing?.baseUrl) {
    delete env.OPENAI_BASE_URL;
    nextArgs.push('-c', `openai_base_url="${routing.baseUrl}"`);
  }
  return { args: nextArgs, env };
}
