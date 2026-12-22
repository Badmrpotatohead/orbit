// ── Network utility helpers ──────────────────────────────────────────────────
// Centralizes loopback detection logic that was previously duplicated across
// auth.js and request-pipeline.js.
//
// Two functions are exported because they serve different purposes:
//   isLocalhost(req)      — auth decisions (also checks x-orbit-tunneled)
//   isSocketLoopback(req) — defense middleware (raw TCP only, no header checks)
//
// The split exists because `trust proxy` causes Express to override req.ip
// with the X-Forwarded-For value set by Cloudflare. The socket's remoteAddress
// is unaffected and reflects the actual TCP source.

// Raw TCP loopback check. Does NOT inspect headers. Use this when you need to
// know the physical connection source regardless of proxy headers — specifically
// in the defense-in-depth X-Orbit-Tunneled strip middleware, which must
// preserve the header for relay-client (TCP loopback) while stripping it from
// external attackers (TCP non-loopback), independent of what x-orbit-tunneled says.
export function isSocketLoopback(req) {
  const rawIp = req.socket?.remoteAddress || req.connection?.remoteAddress || '';
  return rawIp === '127.0.0.1' || rawIp === '::1' || rawIp === '::ffff:127.0.0.1' || rawIp === 'localhost';
}

// Auth-oriented loopback check. Returns false for relay/tunnel requests
// (x-orbit-tunneled: 1) even if the TCP source is loopback. Falls back to
// req.socket.remoteAddress when req.ip is overridden by trust proxy — this
// correctly identifies cloudflared sessions, which connect via TCP loopback
// but carry an external X-Forwarded-For that trust proxy promotes to req.ip.
export function isLocalhost(req) {
  if (req.headers && req.headers['x-orbit-tunneled'] === '1') return false;
  // A forwarded request traversed a proxy/tunnel. The loopback socket is the
  // proxy, not a local caller. Fail closed: never treat it as localhost, even
  // if nothing stamped X-Orbit-Tunneled (e.g. a direct cloudflared tunnel that
  // bypasses relay-client.js).
  if (req.headers?.['x-forwarded-for'] || req.headers?.['cf-connecting-ip'] || req.headers?.['x-real-ip']) return false;
  const ip = req.ip || req.connection?.remoteAddress || '';
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost') return true;
  return isSocketLoopback(req);
}

