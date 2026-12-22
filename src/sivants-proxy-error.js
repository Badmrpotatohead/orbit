const MAX_SAFE_TEXT_CHARS = 300;
const MAX_SAFE_HEADER_CHARS = 160;

function bounded(value, max = MAX_SAFE_TEXT_CHARS) {
  return String(value ?? '').slice(0, max);
}

export function sanitizeProxyErrorText(value) {
  const text = bounded(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9._-]+\b/g, '[redacted]')
    .replace(/(["']?(?:authorization|token|api[_-]?key|prompt|input|messages|contents)["']?\s*[:=]\s*)[^,;}\r\n]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return bounded(text);
}

function safeCode(value) {
  const code = bounded(value, 80).trim();
  return /^[A-Za-z0-9._:-]+$/.test(code) ? code : null;
}

function safeHeader(value) {
  const header = bounded(value, MAX_SAFE_HEADER_CHARS).trim();
  return /^[A-Za-z0-9._:/-]+$/.test(header) ? header : null;
}

export function proxyCorrelationIds(headers) {
  const values = {};
  for (const [field, label] of [
    ['cf-ray', 'cfRay'],
    ['x-request-id', 'requestId'],
    ['request-id', 'requestId'],
    ['openai-request-id', 'providerRequestId'],
    ['x-provider-request-id', 'providerRequestId'],
  ]) {
    if (values[label]) continue;
    const value = safeHeader(headers?.get?.(field));
    if (value) values[label] = value;
  }
  return values;
}

function structuredProviderDetail(parsed, httpStatus) {
  if (!parsed || typeof parsed !== 'object' || httpStatus >= 500) return {};
  const error = parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
  const providerCode = safeCode(error?.code ?? parsed.code);
  const providerMessage = sanitizeProxyErrorText(error?.message ?? parsed.error ?? parsed.message);
  return {
    ...(providerCode ? { providerCode } : {}),
    ...(providerMessage ? { providerMessage } : {}),
  };
}

export function buildSivantsProxyErrorDetails({
  provider,
  model,
  callType,
  httpStatus = null,
  contentType = null,
  correlationIds = {},
  parsedBody = null,
  networkError = null,
} = {}) {
  const status = Number.isInteger(httpStatus) ? httpStatus : null;
  const networkName = String(networkError?.name || '');
  const networkCode = safeCode(networkError?.code || networkError?.cause?.code);
  const timedOut = /^(AbortError|TimeoutError)$/i.test(networkName)
    || /TIMEOUT/i.test(networkCode || '');
  const retryable = status === 408 || status === 429 || (status != null && status >= 500)
    || (status == null && networkError != null);
  const idempotencyConflict = status === 409;
  const reasonCode = idempotencyConflict
    ? 'REVIEW_IDEMPOTENCY_CONFLICT'
    : timedOut
      ? 'REVIEW_PROXY_TIMEOUT'
      : status == null
        ? 'REVIEW_PROXY_NETWORK_ERROR'
        : retryable
          ? 'REVIEW_SERVICE_TEMPORARILY_UNAVAILABLE'
          : status === 402
            ? 'INSUFFICIENT_SIVANTS_CREDITS'
            : 'REVIEW_PROXY_REJECTED';
  const statusSuffix = status == null ? '' : ` (${status})`;
  const subject = callType === 'apollo_chat' ? 'Apollo'
    : callType === 'apollo_review' ? 'Review service' : 'Provider service';
  const safeWork = callType === 'apollo_chat' ? 'Your question is safe.'
    : callType === 'apollo_review' ? 'Your prompt is safe.' : 'Your request is safe.';
  const retry = callType === 'apollo_chat' ? 'Retry the message.'
    : callType === 'apollo_review' ? 'Retry the review.' : 'Retry the request.';
  const unavailable = callType === 'apollo_review'
    ? 'Review service temporarily unavailable'
    : `${subject} is temporarily unavailable`;
  const message = idempotencyConflict
    ? (callType === 'apollo_review'
      ? 'Orbit could not safely match this retry to the original review. Your prompt is safe; use Deep Review for a new review.'
      : `${subject} could not safely match this retry to the original request. ${safeWork}`)
    : retryable
      ? `${unavailable}${statusSuffix}. ${safeWork} ${retry}`
      : status === 402
        ? `Insufficient Sivants credits for this ${callType === 'apollo_chat' ? 'message' : callType === 'apollo_review' ? 'review' : 'request'}. ${safeWork}`
        : `${subject} request failed${statusSuffix}. ${safeWork}`;
  return {
    reasonCode,
    httpStatus: status,
    provider: bounded(provider, 40) || 'unknown',
    model: bounded(model, 120) || 'unknown',
    callType: bounded(callType, 80) || 'other',
    contentType: bounded(String(contentType || '').split(';')[0].trim().toLowerCase(), 80) || null,
    correlationIds: Object.fromEntries(Object.entries(correlationIds || {}).slice(0, 3)
      .map(([key, value]) => [bounded(key, 40), safeHeader(value)]).filter(([, value]) => value)),
    executionPhase: status == null ? 'dispatched_outcome_unknown' : 'response_received',
    retryable,
    idempotencyConflict,
    message,
    ...structuredProviderDetail(parsedBody, status),
  };
}

export function createSivantsProxyError(details) {
  const error = new Error(details.message);
  error.name = 'SivantsProxyError';
  Object.assign(error, details);
  return error;
}
