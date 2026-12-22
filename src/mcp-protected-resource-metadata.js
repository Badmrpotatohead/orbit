// Request-scoped origin selection for RFC 9728 protected-resource metadata.
//
// The relay stamps trusted requests with X-Orbit-Tunneled after it has received
// them over the public tunnel. Forwarded headers are only meaningful on those
// requests; accepting them from a direct caller would let that caller choose
// the advertised OAuth resource identifier.

function firstHeaderValue(headers, name) {
  const value = headers?.[name];
  const normalized = Array.isArray(value) ? value[0] : value;
  return String(normalized || '').split(',')[0].trim();
}

function normalizeProtocol(value) {
  const protocol = String(value || '').replace(/:$/, '').toLowerCase();
  return protocol === 'http' || protocol === 'https' ? protocol : null;
}

function originFrom(protocol, host) {
  if (!protocol || !host || /[\\/\\\\@?#\s]/.test(host)) return null;
  try {
    const parsed = new URL(`${protocol}://${host}`);
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(origin) {
  try {
    const hostname = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return hostname === 'localhost'
      || hostname === '::1'
      || hostname === '::ffff:127.0.0.1'
      || hostname === '::ffff:7f00:1'
      || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}

// Returns the remote metadata resource or a refusal reason. Direct localhost
// clients already bypass MCP authentication, so advertising OAuth to them only
// creates an unnecessary refresh-token lifecycle.
export function resolveProtectedResourceMetadata({ req, isLocalRequest }) {
  const headers = req?.headers || {};
  const tunneled = headers['x-orbit-tunneled'] === '1';
  const forwardedHost = firstHeaderValue(headers, 'x-forwarded-host');
  const forwardedProtocol = normalizeProtocol(firstHeaderValue(headers, 'x-forwarded-proto'));
  const requestHost = firstHeaderValue(headers, 'host');

  if (tunneled) {
    const requestedOrigin = originFrom(
      forwardedProtocol || 'https',
      forwardedHost || requestHost,
    );
    if (requestedOrigin && !isLoopbackOrigin(requestedOrigin)) {
      return {
        status: 200,
        mcpUrl: `${requestedOrigin}/mcp-v2`,
        requestedOrigin,
        derivedOrigin: requestedOrigin,
      };
    }
    return {
      status: 503,
      mcpUrl: null,
      requestedOrigin,
      derivedOrigin: requestedOrigin,
      reason: 'no_non_loopback_tunnel_origin',
    };
  }

  // Local desktop clients are trusted by the request pipeline and do not need
  // OAuth discovery. A 404 tells MCP clients to use the direct local transport
  // without creating an OAuth session that can later expire or race refreshes.
  if (isLocalRequest) {
    return {
      status: 404,
      mcpUrl: null,
      requestedOrigin: null,
      derivedOrigin: null,
      reason: 'local_auth_not_required',
    };
  }

  return {
    status: 503,
    mcpUrl: null,
    requestedOrigin: null,
    derivedOrigin: null,
    reason: 'untrusted_nonlocal_request',
  };
}
