// #8573 — orbit_web_fetch (and Apollo's fetchWebPage) reach only the public
// internet. A URL that names, resolves to, or redirects to a loopback,
// private-network, link-local (cloud metadata), or otherwise reserved address
// is refused before any connection is made.
//
// The address is checked where the socket connects (the lookup hook below), not
// only when the URL is read, so a name that resolves to a public address for
// the check and a private one for the connection (DNS rebinding) is refused
// too. Literal IP hosts skip DNS, so they are checked from the URL itself.

import net from 'node:net';
import dns from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';

export const WEB_FETCH_BLOCKED_CODE = 'WEB_FETCH_BLOCKED';
const MAX_REDIRECTS = 5;

function ipv4Blocked(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = p;
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)   // carrier-grade NAT
    || (a === 169 && b === 254)             // link-local, cloud metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19)) // benchmarking
    || a >= 224;                             // multicast, reserved, broadcast
}

function expandIpv6(ip) {
  let s = ip.toLowerCase().split('%')[0];
  // Trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) becomes two hex groups.
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const p = dotted[2].split('.').map(Number);
    s = `${dotted[1]}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, null];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = tail === null ? [] : new Array(8 - h.length - t.length).fill('0');
  const groups = [...h, ...fill, ...t].map(g => parseInt(g || '0', 16));
  return groups.length === 8 && groups.every(g => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function ipv6Blocked(ip) {
  const g = expandIpv6(ip);
  if (!g) return true;
  if (g.every(x => x === 0)) return true;                        // ::
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return true; // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) carry a v4 address.
  if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return ipv4Blocked(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) {                         // NAT64 well-known prefix
    return ipv4Blocked(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  return (g[0] & 0xfe00) === 0xfc00   // unique local fc00::/7
    || (g[0] & 0xffc0) === 0xfe80     // link-local fe80::/10
    || (g[0] & 0xffc0) === 0xfec0     // site-local (deprecated) fec0::/10
    || (g[0] & 0xff00) === 0xff00     // multicast
    || (g[0] === 0x2001 && g[1] === 0x0db8); // documentation
}

/** True when an IP address is not on the public internet. Non-IPs are blocked. */
export function isBlockedAddress(ip) {
  const value = String(ip || '').replace(/^\[|\]$/g, '');
  const family = net.isIP(value);
  if (family === 4) return ipv4Blocked(value);
  if (family === 6) return ipv6Blocked(value);
  return true;
}

function blockedError(url, why) {
  const host = (() => { try { return new URL(url).host; } catch { return String(url); } })();
  const err = new Error(
    `Refused: ${host} ${why}. orbit_web_fetch only fetches public internet addresses. `
    + 'To look at a local dev server, use a browser tool or orbit_devtools instead.',
  );
  err.code = WEB_FETCH_BLOCKED_CODE;
  return err;
}

/**
 * Parse a URL and refuse anything that is not http(s) on a public host.
 * Host names are checked again at connect time by the guarded lookup.
 */
export function assertFetchableUrl(rawUrl, { isBlocked = isBlockedAddress } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    const err = new Error('Invalid URL.');
    err.code = 'WEB_FETCH_INVALID_URL';
    throw err;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const err = new Error(`Only http and https URLs can be fetched (got ${u.protocol}).`);
    err.code = 'WEB_FETCH_INVALID_URL';
    throw err;
  }
  if (u.username || u.password) {
    const err = new Error('URLs with embedded credentials are not fetched.');
    err.code = 'WEB_FETCH_INVALID_URL';
    throw err;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw blockedError(u.href, 'has no host');
  if (host === 'localhost' || host.endsWith('.localhost')) throw blockedError(u.href, 'is this machine');
  if (net.isIP(host) && isBlocked(host)) throw blockedError(u.href, 'is a local or private network address');
  return u;
}

function makeGuardedLookup({ lookup = dns.lookup, isBlocked = isBlockedAddress } = {}) {
  return function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
    lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
      if (!list.length) return callback(Object.assign(new Error(`No address for ${hostname}`), { code: 'ENOTFOUND' }));
      if (list.some(a => isBlocked(a.address))) {
        return callback(blockedError(`http://${hostname}`, 'resolves to a local or private network address'));
      }
      if (opts.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

function findBlockedCause(err) {
  for (let e = err, i = 0; e && i < 6; e = e.cause, i += 1) {
    if (e.code === WEB_FETCH_BLOCKED_CODE) return e;
  }
  return null;
}

/**
 * Build a fetch that only reaches public addresses, following up to five
 * redirects and checking every hop. Options are for tests.
 */
export function createGuardedFetch({ lookup, isBlocked = isBlockedAddress, maxRedirects = MAX_REDIRECTS } = {}) {
  const dispatcher = new Agent({ connect: { lookup: makeGuardedLookup({ lookup, isBlocked }) } });
  return async function guardedFetch(rawUrl, init = {}) {
    let url = assertFetchableUrl(rawUrl, { isBlocked });
    for (let hop = 0; ; hop += 1) {
      let res;
      try {
        res = await undiciFetch(url.href, { ...init, redirect: 'manual', dispatcher });
      } catch (err) {
        const blocked = findBlockedCause(err);
        if (blocked) throw blocked;
        throw err;
      }
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!location) return res;
      try { await res.body?.cancel(); } catch { /* drained */ }
      if (hop >= maxRedirects) throw new Error(`Too many redirects (more than ${maxRedirects}).`);
      url = assertFetchableUrl(new URL(location, url).href, { isBlocked });
    }
  };
}

export const guardedFetch = createGuardedFetch();
