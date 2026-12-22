// Installed before application modules capture fetch, http.request or https.request.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { urlToHttpOptions } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';

function isLocal(host) {
  return ['localhost', '::1', '[::1]'].includes(host) || (net.isIPv4(host) && host.startsWith('127.'));
}

function blocked(host) {
  return Object.assign(new Error('E2E blocked an outside connection to ' + host), { code: 'E2E_BLOCKED_HOST' });
}

// Re-read for each call. A test learns its twin ports after the preload runs.
function route(host, path) {
  host = String(host).toLowerCase();
  if (isLocal(host)) return null;
  const map = JSON.parse(process.env.E2E_TWINS || '{}');
  const suffix = Object.keys(map).find(key => key.startsWith('.') && host.endsWith(key));
  const base = Object.hasOwn(map, host) ? map[host] : suffix && map[suffix];
  if (!base) throw blocked(host);
  const url = new URL(base);
  if (!isLocal(url.hostname) || url.protocol !== 'http:') throw blocked(url.hostname);
  // R2 virtual-hosted requests carry the bucket before the account label.
  if (!Object.hasOwn(map, host) && suffix === '.r2.cloudflarestorage.com') {
    const labels = host.slice(0, -suffix.length).split('.');
    if (labels.length > 1) path = '/' + labels.slice(0, -1).join('.') + path;
  }
  if (!Object.hasOwn(map, host) && suffix?.startsWith('.s3.')) {
    path = '/' + host.slice(0, -suffix.length) + path;
  }
  return { origin: url.origin, hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port, path };
}

// Undici follows redirects below global fetch. Check the final TCP destination
// as well, including fresh connections from pg, TLS and other Node clients.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options, callback] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  if (options.port == null) return connect.apply(this, args); // local IPC
  const host = String(options.host || 'localhost').toLowerCase();
  if (!isLocal(host)) throw blocked(host);
  const address = host === 'localhost' ? (Number(options.family) === 6 ? '::1' : '127.0.0.1') : host;
  return connect.call(this, { ...options, host: address.replace(/^\[|\]$/g, '') }, callback);
};

const realFetch = globalThis.fetch;
globalThis.fetch = async function e2eFetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  const twin = route(url.hostname, url.pathname + url.search);
  try {
    if (!twin) return await realFetch(input, init);
    // Append the path to a checked origin. A leading double slash remains a path.
    const next = twin.origin + twin.path;
    if (!(input instanceof Request)) return await realFetch(next, init);
    const request = new Request(input, init);
    return await realFetch(new Request(next, request));
  } catch (error) {
    if (error.cause?.code === 'E2E_BLOCKED_HOST') throw error.cause;
    throw error;
  }
};

const requestLocal = http.request;
function wrap(original) {
  return function e2eRequest(input, options, callback) {
    const fromUrl = typeof input === 'string' || input instanceof URL;
    const opts = fromUrl ? { ...urlToHttpOptions(new URL(input)), ...options } : input;
    const twin = route(opts.hostname || opts.host || 'localhost', opts.path || '/');
    if (!twin) return original.apply(this, arguments);
    const cb = typeof options === 'function' ? options : callback;
    return requestLocal({ ...opts, protocol: 'http:', host: undefined, hostname: twin.hostname,
      port: twin.port, path: twin.path, socketPath: undefined, createConnection: undefined, agent: false }, cb);
  };
}
for (const transport of [http, https]) {
  transport.request = wrap(transport.request);
  transport.get = (...args) => transport.request(...args).end();
}
syncBuiltinESMExports();
