export const LOCAL_LOOPBACK_HOST = '127.0.0.1';

export function isLocalLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  return host === 'localhost'
    || host === LOCAL_LOOPBACK_HOST
    || host === '::1'
    || host === '[::1]'
    || host === '::ffff:127.0.0.1';
}

export function canonicalLocalOrigin(port, protocol = 'http:') {
  const n = Number(port);
  if (!Number.isFinite(n) || n <= 0) return null;
  const scheme = String(protocol || 'http:').replace(/:$/, '');
  return `${scheme}://${LOCAL_LOOPBACK_HOST}:${n}`;
}

// All Orbit-managed services that bind only to IPv4 loopback must be reached
// through this builder. It keeps probes, renderer embeds, and server-to-server
// calls on the same address instead of relying on the platform's localhost
// resolution order.
export function localServiceUrl(port, path = '', protocol = 'http:') {
  const origin = canonicalLocalOrigin(port, protocol);
  if (!origin) return null;
  if (path == null || path === '') return origin;
  return new URL(String(path), `${origin}/`).toString();
}

export function normalizeLocalUrl(rawUrl, { baseUrl } = {}) {
  try {
    const raw = String(rawUrl || '');
    const url = new URL(String(rawUrl || ''), baseUrl || undefined);
    if (!isLocalLoopbackHost(url.hostname)) return url.toString();
    url.hostname = LOCAL_LOOPBACK_HOST;
    if (url.pathname === '/' && !url.search && !url.hash && !/[/?#]$/.test(raw)) return url.origin;
    return url.toString();
  } catch {
    return rawUrl;
  }
}
