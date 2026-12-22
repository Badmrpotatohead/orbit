// Tunnel HTTP paths are attacker-controlled until Orbit's normal request
// authentication runs. The server supplies its boot-time route policy instead
// of keeping a second, hand-maintained copy of dashboard request roots here.
import { DEFAULT_ORBIT_PORT } from './orbit-port.js';

const TUNNEL_HTTP_ORIGIN = `http://localhost:${DEFAULT_ORBIT_PORT}`;

let getTunnelHttpPathPolicy = null;

export function setTunnelHttpPathPolicyProvider(provider) {
  getTunnelHttpPathPolicy = typeof provider === 'function' ? provider : null;
}

export function getTunnelHttpPathDenyReason(requestPath) {
  try {
    const root = new URL(String(requestPath || ''), TUNNEL_HTTP_ORIGIN).pathname.split('/')[1] ?? '';
    return getTunnelHttpPathPolicy?.()?.deniedRoots?.get(root) ?? null;
  } catch {
    return null;
  }
}

export function resolveAllowedTunnelHttpTarget(requestPath) {
  try {
    // URL normalization rejects dot-segment traversal such as /api/../vault.
    const candidate = new URL(String(requestPath || ''), TUNNEL_HTTP_ORIGIN);
    if (candidate.origin !== TUNNEL_HTTP_ORIGIN) return null;
    const root = candidate.pathname.split('/')[1] ?? '';
    const policy = getTunnelHttpPathPolicy?.();
    return policy?.allowedRoots?.has(root) ? candidate : null;
  } catch {
    return null;
  }
}
