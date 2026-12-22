'use strict';
const { validate } = require('./contract');
const { version } = require('./manifest.json');
const DEFAULT_BASE_URL = 'https://triage.studioanchor.app/api/bridge/v1';

class TriageError extends Error {
  constructor(call, status = 0, retryAfterSec = 0) {
    // Never include remote text, URLs, request bodies or credentials in errors.
    super(`Triage ${call} failed${status ? ` (HTTP ${status})` : ''}.`);
    this.status = status;
    this.call = call;
    this.retryAfterSec = retryAfterSec;
  }
}

function normalizeBaseUrl(raw = DEFAULT_BASE_URL) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Enter a valid Triage bridge address.'); }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) && !!url.port;
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && local)) {
    throw new Error('Use HTTPS, or HTTP with a localhost port for testing.');
  }
  return url.href.replace(/\/+$/, '');
}

function createClient({ baseUrl, getToken, fetchImpl = globalThis.fetch }) {
  const base = normalizeBaseUrl(baseUrl);
  async function call(name, { id, keyId, body } = {}) {
    const routes = {
      modules: ['GET', '/modules', null, 'modulesResponse'],
      ensureModule: ['POST', '/modules/ensure', 'ensureModuleRequest', 'ensureModuleResponse'],
      makeKey: ['POST', `/modules/${id}/app-keys`, 'makeKeyRequest', 'makeKeyResponse'],
      revokeKey: ['DELETE', `/modules/${id}/app-keys/${keyId}`, null, 'ackResponse'],
      mapModule: ['PUT', `/modules/${id}/project`, 'mapModuleRequest', 'ackResponse'],
      tickets: ['GET', `/modules/${id}/tickets`, null, 'ticketsResponse'],
      pair: ['POST', '/pair', 'pairRequest', 'pairResponse'],
      heartbeat: ['POST', '/heartbeat', 'heartbeatRequest', 'heartbeatResponse'],
      work: ['GET', '/work', null, 'workResponse'],
      claim: ['POST', `/fix-requests/${id}/claim`, null, 'claimResponse'],
      queued: ['POST', `/fix-requests/${id}/queued`, 'queuedRequest', 'ackResponse'],
      rejected: ['POST', `/fix-requests/${id}/rejected`, 'rejectedRequest', 'ackResponse'],
      report: ['POST', `/fix-requests/${id}/report`, 'reportRequest', 'ackResponse'],
      unpair: ['POST', '/unpair', null, 'unpairResponse'],
    };
    if (!Object.hasOwn(routes, name)) throw new TriageError('unknown call');
    if (['makeKey', 'revokeKey', 'mapModule', 'tickets'].includes(name) && !/^[a-f0-9-]{36}$/i.test(id || '')) throw new TriageError(name, 400);
    if (name === 'revokeKey' && !/^[a-f0-9-]{36}$/i.test(keyId || '')) throw new TriageError(name, 400);
    if (['claim', 'queued', 'rejected', 'report'].includes(name) && !/^[a-f0-9-]{36}$/i.test(id || '')) throw new TriageError(name, 400);
    const [method, path, requestSchema, responseSchema] = routes[name];
    if (requestSchema) validate(requestSchema, body);
    const token = getToken();
    if (name !== 'pair' && !token) throw new TriageError(name, 401);
    const headers = { 'Content-Type': 'application/json', 'Triage-Bridge-Version': '1' };
    if (name !== 'pair') {
      headers.Authorization = `Bearer ${token}`;
      headers['Triage-Plugin-Version'] = version;
    }
    const json = body === undefined ? undefined : JSON.stringify(body);
    if (json && Buffer.byteLength(json, 'utf8') > 65536) throw new TriageError(name, 400);
    let response;
    try {
      response = await fetchImpl(base + path, { method, headers, body: json, redirect: 'error', signal: AbortSignal.timeout(20000) });
    } catch { throw new TriageError(name); }
    let result;
    try { result = await response.json(); } catch { result = null; }
    if (!response.ok) {
      // Platform 5xx responses need not be JSON. Treat malformed error bodies safely too.
      const retry = Math.max(Number(response.headers.get('Retry-After')) || 0, Number(result?.retryAfterSec) || 0);
      throw new TriageError(name, response.status, Number.isFinite(retry) ? Math.max(0, retry) : 0);
    }
    try { return validate(responseSchema, result); } catch { throw new TriageError(name); }
  }
  return { call };
}
module.exports = { DEFAULT_BASE_URL, TriageError, normalizeBaseUrl, createClient };
