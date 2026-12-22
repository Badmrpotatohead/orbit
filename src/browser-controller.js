import { spawn as nodeSpawn } from './managed-child-process.js';
import { visibleWindowOptions, VISIBLE_WINDOW_CONTRACTS } from './managed-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { connect as connectSocket, createServer as createTcpServer } from 'node:net';
import { dirname, join, normalize, resolve } from 'node:path';

import { orbitDir } from './paths.js';

export const BROWSER_CONTROLLER_CAPABILITY = 'browser-controller-v1';
export const WSL_BROWSER_FORWARD_CAPABILITY = 'wsl-browser-forward-v1';
export const BROWSER_AUDIT_PATH = join(orbitDir, 'browser-controller-audit-v1.jsonl');
export const BROWSER_REACHABILITY_TIMEOUT_MS = 3_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPAQUE_PROJECT_ID_RE = /^project_[0-9a-f-]{36}$/i;
const OPAQUE_REGISTRATION_ID_RE = /^registration_[0-9a-f-]{36}$/i;
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ENDPOINT_FIELDS = Object.freeze([
  'serverId',
  'executionId',
  'processStartIdentity',
  'authorityNodeId',
  'networkNamespaceId',
  'protocol',
  'authorityPort',
  'bindClass',
  'readiness',
  'endpointGeneration',
]);
const TYPED_BROWSER_FAILURES = new Set([
  'browser_unavailable',
  'controller_unavailable',
  'node_offline',
  'capability_unsupported',
  'routing_conflict',
  'generation_conflict',
  'server_stopped',
  'server_unreachable',
  'port_collision',
  'redirect_blocked',
  'operation_interrupted',
  'authentication_failed',
  'protocol_incompatible',
]);
const PROCESS_INSTANCE_MARKER = randomUUID();

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function fail(code, message, details = {}) {
  throw new BrowserControllerError(code, message, details);
}

function boundedPort(value, field = 'port', { optional = false } = {}) {
  if (optional && (value == null || value === '')) return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    fail('protocol_incompatible', `${field} must be an integer from 1 through 65535.`);
  }
  return port;
}

export function isControllerNodeId(value) {
  return UUID_RE.test(String(value || '').trim().toLowerCase());
}

/**
 * A machine that has never been provisioned — fresh install, no sign-in — has no Sivants
 * node id, so `controllerNodeId` arrived empty and stableId() threw protocol_incompatible
 * straight out of createApp: the server exited 1 and every new install showed "Startup
 * failed" (regression from #5848, 2026-07-25).
 *
 * The controller only needs an id that is STABLE PER MACHINE for its forwarding registry
 * and audit records — it is not a cloud identity. Derive one from a machine fingerprint
 * rather than refusing to construct. Deliberately not written to the vault: fabricating a
 * sivants-node-id would corrupt real provisioning later.
 */
export function deriveLocalControllerNodeId(fingerprintParts = []) {
  const parts = fingerprintParts.filter(Boolean).map(String);
  const hex = sha256(parts.join('|') || 'orbit-local-controller');
  const variant = '89ab'[parseInt(hex[16], 16) % 4];
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function stableId(value, field) {
  const text = String(value || '').trim().toLowerCase();
  if ((field === 'authorityNodeId' || field === 'controllerNodeId') && !UUID_RE.test(text)) {
    fail('protocol_incompatible', `${field} is invalid.`);
  }
  if (!text || text.length > 256 || !/^[a-z0-9][a-z0-9._:-]*$/.test(text)) {
    fail('protocol_incompatible', `${field} is invalid.`);
  }
  return text;
}

function endpointNonceDigest(endpoint, nonce) {
  return sha256([
    nonce,
    ...ENDPOINT_FIELDS.map((field) => endpoint[field]),
  ].join('\n'));
}

function endpointKey(endpoint) {
  return [
    endpoint.authorityNodeId,
    endpoint.networkNamespaceId,
    endpoint.serverId,
    endpoint.executionId,
    endpoint.endpointGeneration,
  ].join('\0');
}

function validateEndpoint(endpoint) {
  if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)
      || Object.keys(endpoint).some((field) => !ENDPOINT_FIELDS.includes(field))) {
    fail('protocol_incompatible', 'The authority endpoint is not structured endpoint metadata.');
  }
  const result = {
    serverId: stableId(endpoint.serverId, 'serverId'),
    executionId: stableId(endpoint.executionId, 'executionId'),
    processStartIdentity: stableId(endpoint.processStartIdentity, 'processStartIdentity'),
    authorityNodeId: stableId(endpoint.authorityNodeId, 'authorityNodeId'),
    networkNamespaceId: stableId(endpoint.networkNamespaceId, 'networkNamespaceId'),
    protocol: String(endpoint.protocol || '').toLowerCase(),
    authorityPort: boundedPort(endpoint.authorityPort, 'authorityPort'),
    bindClass: String(endpoint.bindClass || '').toLowerCase(),
    readiness: String(endpoint.readiness || '').toLowerCase(),
    endpointGeneration: Number(endpoint.endpointGeneration),
  };
  if (!['http', 'https'].includes(result.protocol)) {
    fail('protocol_incompatible', 'Only HTTP and HTTPS authority endpoints may be opened.');
  }
  if (!['loopback', 'node_lan'].includes(result.bindClass)) {
    fail('protocol_incompatible', 'The authority endpoint bind class is unsupported.');
  }
  if (!Number.isSafeInteger(result.endpointGeneration) || result.endpointGeneration < 1) {
    fail('generation_conflict', 'The authority endpoint generation is invalid.');
  }
  if (result.readiness === 'stopped') fail('server_stopped', 'The managed server is stopped.');
  if (result.readiness === 'interrupted') {
    fail('operation_interrupted', 'The managed-server owner could not be verified after restart.');
  }
  if (result.readiness !== 'ready') fail('server_unreachable', 'The managed server is not ready.');
  return Object.freeze(result);
}

function sameEndpoint(left, right) {
  return ENDPOINT_FIELDS.every((field) => String(left?.[field]) === String(right?.[field]));
}

export class BrowserControllerError extends Error {
  constructor(code, message, {
    retryable = false,
    reconcileRequired = false,
    authorityPort = null,
    localPort = null,
  } = {}) {
    super(message);
    this.name = 'BrowserControllerError';
    this.code = TYPED_BROWSER_FAILURES.has(code) ? code : 'protocol_incompatible';
    this.retryable = retryable;
    this.reconcileRequired = reconcileRequired;
    this.authorityPort = authorityPort;
    this.localPort = localPort;
  }
}

export function browserControllerResult({
  requestId = null,
  projectId = null,
  authorityNodeId = null,
  controllerNodeId = null,
  status = 'completed',
  code = null,
  message = null,
  retryable = false,
  reconcileRequired = false,
  data = null,
} = {}) {
  return {
    resultVersion: 1,
    requestId,
    projectId,
    authorityNodeId,
    controllerNodeId,
    status,
    code,
    error: code ? { code, message: String(message || 'The browser request failed.').slice(0, 1_024) } : null,
    retryable: retryable === true,
    reconcileRequired: reconcileRequired === true,
    data,
  };
}

export function browserControllerFailure(error, context = {}) {
  return browserControllerResult({
    ...context,
    status: error?.code === 'node_offline' ? 'offline' : 'failed',
    code: error?.code || 'protocol_incompatible',
    message: error?.message,
    retryable: error?.retryable === true,
    reconcileRequired: error?.reconcileRequired === true,
    data: (error?.authorityPort || error?.localPort) ? {
      authorityPort: error.authorityPort || null,
      localPort: error.localPort || null,
    } : null,
  });
}

export class BrowserControllerAuditV1 {
  constructor({ filePath = BROWSER_AUDIT_PATH, append = appendFileSync } = {}) {
    this.filePath = filePath;
    this.append = append;
  }

  record(event = {}) {
    const safe = {
      schemaVersion: 1,
      requestId: event.requestId || null,
      projectId: event.projectId || null,
      registrationId: event.registrationId || null,
      authorityNodeId: event.authorityNodeId || null,
      controllerNodeId: event.controllerNodeId || null,
      serverId: event.serverId || null,
      executionId: event.executionId || null,
      endpointGeneration: Number(event.endpointGeneration) || null,
      authorityPort: Number(event.authorityPort) || null,
      localPort: Number(event.localPort) || null,
      reservationGeneration: Number(event.reservationGeneration) || null,
      decision: event.decision || null,
      outcome: event.outcome || null,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.append(this.filePath, `${JSON.stringify(safe)}\n`, { encoding: 'utf8', mode: 0o600 });
    return safe;
  }
}

export class WindowsLocalForwardingRegistryV1 {
  constructor({
    controllerNodeId,
    listen = null,
    connectAuthority = null,
    processStartIdentity = sha256(`${process.pid}\n${PROCESS_INSTANCE_MARKER}`),
  } = {}) {
    this.controllerNodeId = stableId(controllerNodeId, 'controllerNodeId');
    this.listen = listen || ((server, port) => new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolveListen(server.address()));
    }));
    this.connectAuthority = connectAuthority || ((endpoint) => connectSocket({
      host: '127.0.0.1',
      port: endpoint.authorityPort,
    }));
    this.processStartIdentity = stableId(processStartIdentity, 'processStartIdentity');
    this.records = new Map();
    this.byEndpoint = new Map();
    this.reservationGeneration = 0;
  }

  async create({ endpoint, localPort = null }) {
    const approved = validateEndpoint(endpoint);
    const requestedPort = boundedPort(localPort, 'localPort', { optional: true });
    const previousId = this.byEndpoint.get(endpointKey(approved));
    const forwarderId = `forwarder_${randomUUID()}`;
    const sockets = new Set();
    const server = createTcpServer((downstream) => {
      let upstream;
      sockets.add(downstream);
      downstream.once('close', () => sockets.delete(downstream));
      try {
        upstream = this.connectAuthority(approved);
        sockets.add(upstream);
        upstream.once('close', () => sockets.delete(upstream));
        upstream.once('error', () => downstream.destroy());
        downstream.once('error', () => upstream.destroy());
        upstream.pipe(downstream);
        downstream.pipe(upstream);
      } catch {
        downstream.destroy();
      }
    });
    let address;
    try {
      address = await this.listen(server, requestedPort || 0);
    } catch (error) {
      try { server.close(); } catch { /* never listened */ }
      if (error?.code === 'EADDRINUSE' && requestedPort) {
        fail('port_collision', `Local forwarding port ${requestedPort} is already in use.`, {
          authorityPort: approved.authorityPort,
          localPort: requestedPort,
        });
      }
      fail('server_unreachable', 'The Windows controller could not create a local forwarder.', {
        authorityPort: approved.authorityPort,
        localPort: requestedPort,
      });
    }
    const ownedPort = boundedPort(address?.port, 'localPort');
    const record = Object.freeze({
      forwardingId: forwarderId,
      authorityNodeId: approved.authorityNodeId,
      controllerNodeId: this.controllerNodeId,
      serverId: approved.serverId,
      executionId: approved.executionId,
      endpointGeneration: approved.endpointGeneration,
      authorityPort: approved.authorityPort,
      localPort: ownedPort,
      forwardingProcessStartIdentity: this.processStartIdentity,
      reservationGeneration: ++this.reservationGeneration,
      replacedForwardingId: previousId || null,
      endpoint: approved,
    });
    this.records.set(forwarderId, { ...record, server, sockets });
    this.byEndpoint.set(endpointKey(approved), forwarderId);
    return record;
  }

  get(forwardingId) {
    const record = this.records.get(String(forwardingId || ''));
    if (!record) return null;
    const { server: _server, sockets: _sockets, ...publicRecord } = record;
    return Object.freeze(publicRecord);
  }

  async close(forwardingId, expected = {}) {
    const record = this.records.get(String(forwardingId || ''));
    if (!record) return { closed: false, code: 'operation_interrupted' };
    const identityFields = [
      'controllerNodeId',
      'forwardingProcessStartIdentity',
      'reservationGeneration',
      'serverId',
      'executionId',
      'endpointGeneration',
      'localPort',
    ];
    if (identityFields.some((field) => String(expected?.[field]) !== String(record[field]))) {
      return { closed: false, code: 'operation_interrupted' };
    }
    this.records.delete(record.forwardingId);
    const key = endpointKey(record.endpoint);
    if (this.byEndpoint.get(key) === record.forwardingId) {
      if (record.replacedForwardingId && this.records.has(record.replacedForwardingId)) {
        this.byEndpoint.set(key, record.replacedForwardingId);
      } else {
        this.byEndpoint.delete(key);
      }
    }
    for (const socket of record.sockets) {
      try { socket.destroy(); } catch { /* already closed */ }
    }
    await new Promise((resolveClose) => {
      try { record.server.close(() => resolveClose()); } catch { resolveClose(); }
    });
    return { closed: true, forwardingId: record.forwardingId };
  }

  async closeController(controllerNodeId = this.controllerNodeId) {
    const target = stableId(controllerNodeId, 'controllerNodeId');
    const owned = [...this.records.values()].filter((record) => (
      record.controllerNodeId === target
      && record.forwardingProcessStartIdentity === this.processStartIdentity
    ));
    const results = [];
    for (const record of owned) results.push(await this.close(record.forwardingId, record));
    return { closed: results.filter((entry) => entry.closed).length, results };
  }
}

export function verifiedLocalBrowserUrl({ protocol, localPort, pathname = '/' } = {}) {
  const scheme = String(protocol || '').toLowerCase();
  if (!['http', 'https'].includes(scheme)) {
    fail('protocol_incompatible', 'Only HTTP and HTTPS browser URLs are allowed.');
  }
  const port = boundedPort(localPort, 'localPort');
  const path = typeof pathname === 'string' && pathname.startsWith('/') ? pathname : '/';
  const candidate = new URL(`${scheme}://localhost:${port}${path}`);
  candidate.username = '';
  candidate.password = '';
  candidate.hash = '';
  if (!LOCALHOST_HOSTS.has(candidate.hostname.toLowerCase())
      || candidate.port !== String(port)
      || candidate.protocol !== `${scheme}:`
      || candidate.username
      || candidate.password
      || candidate.hash) {
    fail('protocol_incompatible', 'The browser URL is outside the verified localhost policy.');
  }
  return candidate.toString();
}

export function validateBrowserAdapterUrl(value, ownedForwarding) {
  let url;
  try { url = new URL(String(value || '')); } catch {
    fail('protocol_incompatible', 'The browser URL is invalid.');
  }
  const endpoint = ownedForwarding?.endpoint;
  if (!endpoint || !['http:', 'https:'].includes(url.protocol)
      || url.protocol !== `${endpoint.protocol}:`
      || !LOCALHOST_HOSTS.has(url.hostname.toLowerCase())
      || boundedPort(url.port || (url.protocol === 'https:' ? 443 : 80)) !== ownedForwarding.localPort
      || url.username || url.password || url.hash) {
    fail('protocol_incompatible', 'The browser URL is not owned by this controller forwarding record.');
  }
  url.username = '';
  url.password = '';
  url.hash = '';
  return url.toString();
}

export async function probeVerifiedBrowserUrl(urlValue, ownedForwarding, {
  timeoutMs = BROWSER_REACHABILITY_TIMEOUT_MS,
  maxRedirects = 3,
  requestHttp = http.request,
  requestHttps = https.request,
} = {}) {
  let current = new URL(validateBrowserAdapterUrl(urlValue, ownedForwarding));
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const result = await new Promise((resolveProbe, reject) => {
      const request = (current.protocol === 'https:' ? requestHttps : requestHttp)({
        protocol: current.protocol,
        hostname: current.hostname,
        port: current.port,
        path: `${current.pathname}${current.search}`,
        method: 'GET',
        lookup: (_hostname, options, callback) => (
          options?.all
            ? callback(null, [{ address: '127.0.0.1', family: 4 }])
            : callback(null, '127.0.0.1', 4)
        ),
        headers: {
          'x-orbit-browser-probe': sha256(`${ownedForwarding.forwardingId}\n${ownedForwarding.endpointGeneration}`),
        },
      }, (response) => {
        response.resume();
        response.once('end', () => resolveProbe({
          statusCode: Number(response.statusCode) || 0,
          location: response.headers.location || null,
        }));
      });
      const timer = setTimeout(() => request.destroy(
        new BrowserControllerError('server_unreachable', 'The ready server was unreachable from this controller.'),
      ), Math.max(100, Math.min(Number(timeoutMs) || BROWSER_REACHABILITY_TIMEOUT_MS, 10_000)));
      timer.unref?.();
      request.once('error', (error) => {
        clearTimeout(timer);
        reject(error instanceof BrowserControllerError ? error : new BrowserControllerError(
          'server_unreachable',
          'The ready server was unreachable from this controller.',
          { retryable: true },
        ));
      });
      request.once('close', () => clearTimeout(timer));
      request.end();
    });
    if (result.statusCode < 300 || result.statusCode > 399 || !result.location) {
      return { reachable: true, statusCode: result.statusCode, redirects };
    }
    let redirected;
    try { redirected = new URL(result.location, current); } catch {
      fail('redirect_blocked', 'The server returned an invalid browser redirect.');
    }
    if (redirected.origin !== current.origin || redirected.username || redirected.password || redirected.hash) {
      fail('redirect_blocked', 'The server redirected outside the verified localhost endpoint.');
    }
    if (redirects === maxRedirects) fail('redirect_blocked', 'The server exceeded the browser redirect limit.');
    current = redirected;
  }
  fail('redirect_blocked', 'The server exceeded the browser redirect limit.');
}

const WINDOWS_BROWSER_ALLOWLIST = Object.freeze({
  edge: {
    name: 'Microsoft Edge',
    capability: 'edge-structured-open-v1',
    candidates: [
      ['ProgramFiles(x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'],
      ['ProgramFiles', 'Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ],
  },
  chrome: {
    name: 'Google Chrome',
    capability: 'chrome-structured-open-v1',
    candidates: [
      ['ProgramFiles', 'Google', 'Chrome', 'Application', 'chrome.exe'],
      ['ProgramFiles(x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'],
    ],
  },
  firefox: {
    name: 'Mozilla Firefox',
    capability: 'firefox-structured-open-v1',
    candidates: [
      ['ProgramFiles', 'Mozilla Firefox', 'firefox.exe'],
      ['ProgramFiles(x86)', 'Mozilla Firefox', 'firefox.exe'],
    ],
  },
});

function browserExecutableCandidates(browser, env = process.env) {
  return browser.candidates.map(([root, ...parts]) => {
    const base = env[root];
    return base ? normalize(resolve(base, ...parts)) : null;
  }).filter(Boolean);
}

export class FixedWindowsBrowserAdapterV1 {
  constructor({
    selectedBrowserId = null,
    configuredExecutable = null,
    env = process.env,
    exists = existsSync,
    spawn = nodeSpawn,
  } = {}) {
    this.selectedBrowserId = String(selectedBrowserId || '').trim().toLowerCase();
    this.configuredExecutable = configuredExecutable ? normalize(resolve(configuredExecutable)) : null;
    this.env = env;
    this.exists = exists;
    this.spawn = spawn;
  }

  status() {
    const definition = WINDOWS_BROWSER_ALLOWLIST[this.selectedBrowserId];
    if (!definition) return { available: false, code: 'browser_unavailable', browserId: null, browserName: null };
    const candidates = browserExecutableCandidates(definition, this.env);
    const executable = this.configuredExecutable || candidates.find((candidate) => this.exists(candidate)) || null;
    if (!executable || !candidates.some((candidate) => candidate.toLowerCase() === executable.toLowerCase())
        || !this.exists(executable)) {
      return {
        available: false,
        code: 'browser_unavailable',
        browserId: this.selectedBrowserId,
        browserName: definition.name,
      };
    }
    return {
      available: true,
      browserId: this.selectedBrowserId,
      browserName: definition.name,
      capability: definition.capability,
      executable,
    };
  }

  async open(url) {
    const status = this.status();
    if (!status.available) fail('browser_unavailable', 'The selected browser is unavailable on this PC.');
    await new Promise((resolveAccepted, reject) => {
      let child;
      try {
        child = this.spawn(status.executable, [url], visibleWindowOptions({
          shell: false,
          detached: true,
          stdio: 'ignore',
        }, VISIBLE_WINDOW_CONTRACTS.browserController));
      } catch {
        reject(new BrowserControllerError('browser_unavailable', 'The selected browser did not accept the request.'));
        return;
      }
      child.once('spawn', () => {
        child.unref?.();
        resolveAccepted();
      });
      child.once('error', () => reject(
        new BrowserControllerError('browser_unavailable', 'The selected browser did not accept the request.'),
      ));
    });
    return { accepted: true, browserId: status.browserId, browserName: status.browserName };
  }
}

export class WindowsBrowserControllerV1 {
  constructor({
    controllerNodeId,
    resolveEndpoint,
    forwardingRegistry = null,
    browserAdapter = new FixedWindowsBrowserAdapterV1(),
    probe = probeVerifiedBrowserUrl,
    audit = new BrowserControllerAuditV1(),
  } = {}) {
    this.controllerNodeId = stableId(controllerNodeId, 'controllerNodeId');
    this.resolveEndpoint = resolveEndpoint;
    this.forwarding = forwardingRegistry || new WindowsLocalForwardingRegistryV1({
      controllerNodeId: this.controllerNodeId,
    });
    this.browserAdapter = browserAdapter;
    this.probe = probe;
    this.audit = audit;
    this.active = new Set();
  }

  status({ authorityBinding } = {}) {
    if (!authorityBinding?.online) {
      return browserControllerFailure(new BrowserControllerError('node_offline', 'The project authority is offline.', {
        retryable: true,
      }), {
        projectId: authorityBinding?.projectId || null,
        authorityNodeId: authorityBinding?.authorityNodeId || null,
        controllerNodeId: this.controllerNodeId,
      });
    }
    const capabilities = Array.isArray(authorityBinding.capabilities) ? authorityBinding.capabilities : [];
    if (!capabilities.includes('managed-server-v1')
        || !capabilities.includes(WSL_BROWSER_FORWARD_CAPABILITY)) {
      return browserControllerFailure(new BrowserControllerError(
        'capability_unsupported',
        'The project authority does not support authenticated browser forwarding.',
      ), {
        projectId: authorityBinding.projectId,
        authorityNodeId: authorityBinding.authorityNodeId,
        controllerNodeId: this.controllerNodeId,
      });
    }
    const adapter = this.browserAdapter?.status?.() || { available: false };
    if (!adapter.available) {
      return browserControllerFailure(new BrowserControllerError(
        adapter.code || 'browser_unavailable',
        'The selected browser is unavailable on this PC.',
      ), {
        projectId: authorityBinding.projectId,
        authorityNodeId: authorityBinding.authorityNodeId,
        controllerNodeId: this.controllerNodeId,
      });
    }
    return browserControllerResult({
      projectId: authorityBinding.projectId,
      authorityNodeId: authorityBinding.authorityNodeId,
      controllerNodeId: this.controllerNodeId,
      data: {
        controllerCapability: BROWSER_CONTROLLER_CAPABILITY,
        forwardingCapability: WSL_BROWSER_FORWARD_CAPABILITY,
        browserId: adapter.browserId,
        browserName: adapter.browserName,
        browserCapability: adapter.capability,
        available: true,
      },
    });
  }

  async open({
    projection,
    authorityBinding,
    serverName,
    endpoint,
    localPort = null,
  } = {}) {
    const requestId = randomUUID();
    const context = {
      requestId,
      projectId: projection?.projectId || null,
      authorityNodeId: projection?.authorityNodeId || null,
      controllerNodeId: this.controllerNodeId,
    };
    const activationKey = `${projection?.projectId || ''}\0${serverName || ''}`;
    if (this.active.has(activationKey)) {
      return browserControllerFailure(new BrowserControllerError(
        'routing_conflict',
        'A browser authorization or launch is already active for this server.',
      ), context);
    }
    this.active.add(activationKey);
    let forwarding = null;
    try {
      if (!OPAQUE_PROJECT_ID_RE.test(String(projection?.projectId || ''))
          || !OPAQUE_REGISTRATION_ID_RE.test(String(projection?.registrationId || ''))
          || projection.authorityNodeId !== authorityBinding?.authorityNodeId) {
        fail('routing_conflict', 'The browser request does not match the authenticated project projection.', {
          reconcileRequired: true,
        });
      }
      const status = this.status({ authorityBinding });
      if (status.status !== 'completed') return status;
      const expected = validateEndpoint(endpoint);
      if (expected.authorityNodeId !== projection.authorityNodeId) {
        fail('routing_conflict', 'The endpoint belongs to a different project authority.', {
          reconcileRequired: true,
        });
      }
      const nonce = randomUUID().replace(/-/g, '');
      const resolved = await this.resolveEndpoint({
        requestId,
        projection,
        serverName: stableId(serverName, 'serverName'),
        expectedEndpoint: expected,
        reachabilityNonce: nonce,
      });
      if (resolved?.status !== 'completed') {
        throw new BrowserControllerError(
          resolved?.code || 'server_unreachable',
          resolved?.error?.message || 'The authority endpoint could not be resolved.',
          {
            retryable: resolved?.retryable === true,
            reconcileRequired: resolved?.reconcileRequired === true,
          },
        );
      }
      const current = validateEndpoint(resolved?.data?.reachability?.endpoint);
      if (!sameEndpoint(expected, current)) {
        fail('generation_conflict', 'The managed-server endpoint changed before browser open.', {
          reconcileRequired: true,
        });
      }
      if (resolved.data.reachability.nonceDigest !== endpointNonceDigest(current, nonce)) {
        fail('authentication_failed', 'The endpoint reachability proof did not match this request.');
      }
      forwarding = await this.forwarding.create({ endpoint: current, localPort });
      const url = verifiedLocalBrowserUrl({
        protocol: current.protocol,
        localPort: forwarding.localPort,
      });
      const safeUrl = validateBrowserAdapterUrl(url, forwarding);
      const reachability = await this.probe(safeUrl, forwarding);
      const accepted = await this.browserAdapter.open(safeUrl);
      if (forwarding.replacedForwardingId) {
        const replaced = this.forwarding.get?.(forwarding.replacedForwardingId);
        if (replaced) await this.forwarding.close(forwarding.replacedForwardingId, replaced);
      }
      this.audit?.record?.({
        requestId,
        projectId: projection.projectId,
        registrationId: projection.registrationId,
        authorityNodeId: current.authorityNodeId,
        controllerNodeId: this.controllerNodeId,
        serverId: current.serverId,
        executionId: current.executionId,
        endpointGeneration: current.endpointGeneration,
        authorityPort: current.authorityPort,
        localPort: forwarding.localPort,
        reservationGeneration: forwarding.reservationGeneration,
        decision: 'opened',
        outcome: 'adapter_accepted',
      });
      return browserControllerResult({
        ...context,
        data: {
          accepted: accepted?.accepted === true,
          browserId: accepted?.browserId || status.data.browserId,
          browserName: accepted?.browserName || status.data.browserName,
          browserCapability: status.data.browserCapability,
          controllerCapability: BROWSER_CONTROLLER_CAPABILITY,
          endpoint: current,
          browserReachable: reachability?.reachable === true,
          localForwardingPort: forwarding.localPort,
          forwardingId: forwarding.forwardingId,
          forwardingProcessStartIdentity: forwarding.forwardingProcessStartIdentity,
          reservationGeneration: forwarding.reservationGeneration,
          openedDisplay: `Opened on this PC at localhost:${forwarding.localPort}`,
        },
      });
    } catch (error) {
      if (forwarding) await this.forwarding.close(forwarding.forwardingId, forwarding);
      const typed = error instanceof BrowserControllerError
        ? error
        : new BrowserControllerError('server_unreachable', 'The browser controller could not reach the managed server.');
      this.audit?.record?.({
        requestId,
        projectId: projection?.projectId || null,
        registrationId: projection?.registrationId || null,
        authorityNodeId: projection?.authorityNodeId || null,
        controllerNodeId: this.controllerNodeId,
        serverId: endpoint?.serverId || null,
        executionId: endpoint?.executionId || null,
        endpointGeneration: endpoint?.endpointGeneration || null,
        authorityPort: endpoint?.authorityPort || null,
        localPort: localPort || null,
        decision: 'rejected',
        outcome: typed.code,
      });
      return browserControllerFailure(typed, context);
    } finally {
      this.active.delete(activationKey);
    }
  }

  async close() {
    return this.forwarding.closeController(this.controllerNodeId);
  }
}

export const _browserControllerInternalsForTests = Object.freeze({
  ENDPOINT_FIELDS,
  LOCALHOST_HOSTS,
  WINDOWS_BROWSER_ALLOWLIST,
  endpointKey,
  endpointNonceDigest,
  sameEndpoint,
  validateEndpoint,
});
