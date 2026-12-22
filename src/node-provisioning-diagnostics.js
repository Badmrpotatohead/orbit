const DEFAULT_BODY_LIMIT = 2_000;

const SECRET_FIELD_RE = /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|bearer|jwt|password|secret|token|key)/i;

function redactJsonValue(value) {
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    key,
    SECRET_FIELD_RE.test(key) ? '[REDACTED]' : redactJsonValue(entry),
  ]));
}

export function redactNodeProvisioningText(value, limit = DEFAULT_BODY_LIMIT) {
  const raw = String(value ?? '');
  let text = raw;
  try {
    text = JSON.stringify(redactJsonValue(JSON.parse(raw)));
  } catch {
    text = raw
      .replace(/(authorization\s*:\s*bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
      .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
      .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|jwt|password|secret)\s*[=:]\s*)[^\s,;&]+/gi, '$1[REDACTED]')
      .replace(/[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/g, '[REDACTED_JWT]');
  }
  const normalized = text.replace(/\0/g, '').trim();
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_BODY_LIMIT;
  return normalized.length > max ? `${normalized.slice(0, max)}… [truncated]` : normalized;
}

export function sanitizeNodeProvisioningEndpoint(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'unknown';
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_FIELD_RE.test(key)) url.searchParams.set(key, '[REDACTED]');
    }
    return url.toString();
  } catch {
    return redactNodeProvisioningText(raw, 500);
  }
}

export function createNodeProvisioningFailure(message, details = {}) {
  const error = new Error(redactNodeProvisioningText(message || 'Node provisioning failed', 1_000));
  error.name = 'NodeProvisioningError';
  error.status = Number.isFinite(Number(details.status)) ? Number(details.status) : 0;
  error.responseBody = redactNodeProvisioningText(details.responseBody || details.body || '', DEFAULT_BODY_LIMIT);
  error.endpoint = sanitizeNodeProvisioningEndpoint(details.endpoint);
  error.nodeId = redactNodeProvisioningText(details.nodeId || '', 200);
  if (details.cause) error.cause = details.cause;
  return error;
}

export function buildNodeProvisioningDiagnostic(error, details = {}) {
  const timestamp = String(details.timestamp || new Date().toISOString());
  const statusCandidate = details.status ?? error?.status;
  const status = Number.isFinite(Number(statusCandidate)) ? Number(statusCandidate) : 0;
  const endpoint = sanitizeNodeProvisioningEndpoint(details.endpoint || error?.endpoint);
  const nodeId = redactNodeProvisioningText(details.nodeId || error?.nodeId || '', 200) || 'unknown';
  const message = redactNodeProvisioningText(error?.message || error || 'Node provisioning failed', 1_000);
  const responseBody = redactNodeProvisioningText(
    details.responseBody ?? error?.responseBody ?? error?.body ?? message,
    DEFAULT_BODY_LIMIT,
  ) || message;
  const statusLabel = status || 'unavailable';
  const detail = [
    `HTTP status: ${statusLabel}`,
    `Message: ${message}`,
    `Response: ${responseBody}`,
    `Endpoint: ${endpoint}`,
    `Node ID: ${nodeId}`,
    `Timestamp: ${timestamp}`,
  ].join('\n');
  return {
    message,
    status,
    responseBody,
    endpoint,
    nodeId,
    timestamp,
    detail,
  };
}

export function normalizeStoredNodeProvisioningDiagnostic(value) {
  if (!value) return null;
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { parsed = { message: value }; }
  }
  if (!parsed || typeof parsed !== 'object') parsed = { message: String(parsed) };
  if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
    return {
      ...parsed,
      message: parsed.message || parsed.error || parsed.detail,
      status: Number.isFinite(Number(parsed.status)) ? Number(parsed.status) : 0,
      responseBody: parsed.responseBody || parsed.body || parsed.message || parsed.error || '',
      endpoint: parsed.endpoint || 'unknown',
      nodeId: parsed.nodeId || parsed.node_id || 'unknown',
      timestamp: parsed.timestamp || parsed.at || parsed.lastAttempted || null,
      detail: parsed.detail,
    };
  }
  const timestamp = parsed.timestamp || parsed.at || parsed.lastAttempted || null;
  const diagnostic = buildNodeProvisioningDiagnostic(
    { message: parsed.message || parsed.error || String(value), status: parsed.status, responseBody: parsed.responseBody || parsed.body },
    {
      timestamp: timestamp || 'unknown',
      endpoint: parsed.endpoint,
      nodeId: parsed.nodeId || parsed.node_id,
    },
  );
  return { ...diagnostic, timestamp };
}

export function formatNodeProvisionAttemptLog({ attempt, result, diagnostic = null }) {
  const outcome = result === 'success' ? 'success' : 'failure';
  const status = outcome === 'success' ? 'ok' : (diagnostic?.status || 'unavailable');
  const endpoint = sanitizeNodeProvisioningEndpoint(diagnostic?.endpoint || 'unknown');
  const nodeId = redactNodeProvisioningText(diagnostic?.nodeId || 'unknown', 200);
  const message = outcome === 'success'
    ? 'provisioning completed'
    : redactNodeProvisioningText(diagnostic?.message || 'Node provisioning failed', 500);
  return `[sivants] node-provision attempt=${attempt} result=${outcome} status=${status} endpoint=${endpoint} node=${nodeId} message=${message}`;
}
