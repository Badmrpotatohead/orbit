import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { connect as connectSocket } from 'node:net';
import { dirname, join } from 'node:path';

import { orbitDir } from './paths.js';

export const MANAGED_SERVER_PROTOCOLS = Object.freeze(['http', 'https']);
export const MANAGED_SERVER_BIND_CLASSES = Object.freeze(['loopback', 'node_lan']);
export const PORT_RESERVATION_CLASSES = Object.freeze([
  'service_control_plane',
  'managed_server',
  'browser_forwarding',
  'developer_tools',
]);

const STORE_VERSION = 1;
const DEFAULT_STORE_PATH = join(orbitDir, 'managed-server-endpoints-v1.json');
const activeReservations = new Map();

function typedError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function positiveGeneration(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw typedError('generation_conflict', `${field} must be a positive integer.`);
  }
  return number;
}

function boundedPort(value, { optional = false } = {}) {
  if (optional && (value == null || value === '')) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 65_535) {
    throw typedError('protocol_incompatible', 'authorityPort must be an integer from 1 through 65535.');
  }
  return number;
}

function stableIdentity(value, field) {
  const text = String(value || '').trim().toLowerCase();
  if ((field === 'authorityNodeId' || field === 'callerNodeId')
      && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(text)) {
    throw typedError('protocol_incompatible', `${field} is not a stable authority identity.`);
  }
  if (!/^[a-z0-9][a-z0-9._:-]{7,255}$/.test(text)) {
    throw typedError('protocol_incompatible', `${field} is not a stable authority identity.`);
  }
  return text;
}

function endpointKey(slug, name) {
  return `${encodeURIComponent(String(slug))}\u0000${encodeURIComponent(String(name))}`;
}

function reservationKey(authorityNodeId, networkNamespaceId, protocol, port) {
  return [authorityNodeId, networkNamespaceId, protocol, port].join('\u0000');
}

function defaultNamespaceIdentity() {
  if (process.platform === 'linux') {
    try {
      const raw = readlinkSync('/proc/self/ns/net');
      const match = String(raw).match(/^net:\[(\d+)\]$/);
      if (match) return `linux-netns:${match[1]}`;
    } catch {
      // A missing namespace identity is a typed authority failure below.
    }
  }
  return `${process.platform}-process-netns:${process.pid}`;
}

function normalizeRequest(request = {}, { nodeLanEnabled = false } = {}) {
  const allowed = new Set(['protocol', 'authorityPort', 'bindClass']);
  const unknown = Object.keys(request || {}).filter((field) => !allowed.has(field));
  if (unknown.length) {
    throw typedError(
      'protocol_incompatible',
      `Unsupported endpoint fields: ${unknown.join(', ')}.`,
    );
  }
  const protocol = String(request.protocol || 'http').toLowerCase();
  if (!MANAGED_SERVER_PROTOCOLS.includes(protocol)) {
    throw typedError('protocol_incompatible', 'Managed servers support only HTTP and HTTPS.');
  }
  const bindClass = String(request.bindClass || 'loopback').toLowerCase();
  if (!MANAGED_SERVER_BIND_CLASSES.includes(bindClass)) {
    throw typedError('protocol_incompatible', 'Managed servers support only loopback and node_lan binding.');
  }
  if (bindClass === 'node_lan' && nodeLanEnabled !== true) {
    throw typedError('capability_unsupported', 'node_lan binding is not enabled on this authority.');
  }
  return {
    protocol,
    bindClass,
    authorityPort: boundedPort(request.authorityPort, { optional: true }),
  };
}

function publicEndpoint(record) {
  if (!record) return null;
  return Object.freeze({
    serverId: record.serverId,
    executionId: record.executionId,
    processStartIdentity: record.processStartIdentity,
    authorityNodeId: record.authorityNodeId,
    networkNamespaceId: record.networkNamespaceId,
    protocol: record.protocol,
    authorityPort: record.authorityPort,
    bindClass: record.bindClass,
    readiness: record.readiness,
    endpointGeneration: record.endpointGeneration,
  });
}

function reachabilityIdentity(endpoint, nonce) {
  return sha256([
    nonce,
    endpoint.serverId,
    endpoint.executionId,
    endpoint.processStartIdentity,
    endpoint.authorityNodeId,
    endpoint.networkNamespaceId,
    endpoint.protocol,
    endpoint.authorityPort,
    endpoint.bindClass,
    endpoint.readiness,
    endpoint.endpointGeneration,
  ].join('\n'));
}

function boundedNonce(value) {
  const nonce = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    throw typedError('protocol_incompatible', 'The reachability nonce is invalid.');
  }
  return nonce;
}

function assertEndpointIdentity(record, expected = {}) {
  const fields = [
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
  ];
  for (const field of fields) {
    if (expected[field] == null || String(expected[field]) !== String(record[field])) {
      throw typedError(
        field === 'endpointGeneration' ? 'generation_conflict' : 'operation_interrupted',
        'The managed-server endpoint identity changed before browser resolution.',
      );
    }
  }
}

function defaultStore() {
  return { version: STORE_VERSION, records: {}, stopResults: {} };
}

export class ManagedServerEndpointAuthorityV1 {
  constructor({
    storePath = DEFAULT_STORE_PATH,
    namespaceIdentity = defaultNamespaceIdentity,
    listen = null,
  } = {}) {
    this.storePath = storePath;
    this.namespaceIdentity = namespaceIdentity;
    this.listen = listen || (({ port, host }) => new Promise((resolve, reject) => {
      const socket = createServer();
      socket.unref?.();
      socket.once('error', reject);
      socket.listen({ port, host, exclusive: true }, () => {
        const address = socket.address();
        resolve({ socket, port: Number(address?.port) });
      });
    }));
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8'));
      if (parsed?.version === STORE_VERSION && parsed.records && parsed.stopResults) return parsed;
    } catch {
      // Missing or corrupt metadata cannot authorize process control.
    }
    return defaultStore();
  }

  save(store) {
    mkdirSync(dirname(this.storePath), { recursive: true });
    const temp = `${this.storePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, this.storePath);
  }

  get(slug, name) {
    return this.load().records[endpointKey(slug, name)] || null;
  }

  status(slug, name) {
    const record = this.get(slug, name);
    return record ? {
      endpoint: publicEndpoint(record),
      state: record.state,
      failure: record.failure || null,
      listenerIdentity: record.listenerIdentity || null,
      processTreeIdentity: record.processTreeIdentity || null,
    } : null;
  }

  async authorizeReachability(slug, name, request = {}, {
    timeoutMs = 2_000,
    connect = connectSocket,
  } = {}) {
    const nonce = boundedNonce(request.reachabilityNonce);
    const record = this.get(slug, name);
    if (!record || record.state === 'terminal' || record.readiness === 'stopped') {
      throw typedError('server_stopped', 'The managed server is stopped.');
    }
    assertEndpointIdentity(record, request);
    if (record.state !== 'active' || record.readiness !== 'ready') {
      throw typedError(
        record.readiness === 'interrupted' ? 'operation_interrupted' : 'server_unreachable',
        record.readiness === 'interrupted'
          ? 'The managed-server owner could not be verified after restart.'
          : 'The managed server is not ready on its authority.',
      );
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      let socket;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket?.destroy(); } catch { /* already closed */ }
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(
        () => finish(typedError('server_unreachable', 'The authority readiness listener did not accept the nonce probe.')),
        Math.max(100, Math.min(Number(timeoutMs) || 2_000, 5_000)),
      );
      timer.unref?.();
      try {
        socket = connect({
          host: record.bindClass === 'loopback' ? '127.0.0.1' : '127.0.0.1',
          port: record.authorityPort,
        });
        socket.once('connect', () => finish());
        socket.once('error', () => finish(
          typedError('server_unreachable', 'The authority readiness listener rejected the nonce probe.'),
        ));
      } catch {
        finish(typedError('server_unreachable', 'The authority readiness listener could not be probed.'));
      }
    });
    const endpoint = publicEndpoint(record);
    return Object.freeze({
      nonceDigest: reachabilityIdentity(endpoint, nonce),
      endpoint,
    });
  }

  async reserve({
    slug,
    name,
    authorityNodeId,
    request = {},
    nodeLanEnabled = false,
    networkNamespaceId = null,
  }) {
    const normalizedAuthority = stableIdentity(authorityNodeId, 'authorityNodeId');
    const namespace = stableIdentity(
      networkNamespaceId || this.namespaceIdentity(),
      'networkNamespaceId',
    );
    const endpointRequest = normalizeRequest(request, { nodeLanEnabled });
    const host = endpointRequest.bindClass === 'node_lan' ? '0.0.0.0' : '127.0.0.1';
    let held;
    try {
      held = await this.listen({ port: endpointRequest.authorityPort || 0, host });
    } catch (error) {
      if (error?.code === 'EADDRINUSE' && endpointRequest.authorityPort) {
        throw typedError(
          'port_collision',
          `Authority port ${endpointRequest.authorityPort} is already occupied in the selected network namespace.`,
          { authorityPort: endpointRequest.authorityPort },
        );
      }
      throw typedError('server_unreachable', 'The authority could not reserve a managed-server port.');
    }
    const authorityPort = boundedPort(held.port);
    const identity = reservationKey(
      normalizedAuthority,
      namespace,
      endpointRequest.protocol,
      authorityPort,
    );
    if (activeReservations.has(identity)) {
      held.socket.close();
      throw typedError('port_collision', `Authority port ${authorityPort} is already reserved.`, { authorityPort });
    }
    const reservation = {
      reservationClass: 'managed_server',
      identity,
      authorityNodeId: normalizedAuthority,
      networkNamespaceId: namespace,
      protocol: endpointRequest.protocol,
      authorityPort,
      bindClass: endpointRequest.bindClass,
      host,
      slug: String(slug),
      name: String(name),
      released: false,
      release: () => {
        if (reservation.released) return;
        reservation.released = true;
        activeReservations.delete(identity);
        try { held.socket.close(); } catch { /* already closed */ }
      },
    };
    activeReservations.set(identity, reservation);
    return reservation;
  }

  beginExecution(reservation, {
    executionId,
    processIdentity,
    processTreeIdentity,
  }) {
    if (!reservation?.identity) {
      throw typedError('operation_interrupted', 'The managed-server port reservation is unavailable.');
    }
    if (!executionId || !processIdentity?.startMarker || !processTreeIdentity) {
      throw typedError('operation_interrupted', 'The managed-server process identity is incomplete.');
    }
    const store = this.load();
    const key = endpointKey(reservation.slug, reservation.name);
    const previous = store.records[key];
    const record = {
      serverId: previous?.serverId || `server_${randomUUID()}`,
      executionId: String(executionId),
      processStartIdentity: sha256(`${processIdentity.pid}\n${processIdentity.startMarker}`),
      authorityNodeId: reservation.authorityNodeId,
      networkNamespaceId: reservation.networkNamespaceId,
      protocol: reservation.protocol,
      authorityPort: reservation.authorityPort,
      bindClass: reservation.bindClass,
      readiness: 'starting',
      endpointGeneration: Math.max(0, Number(previous?.endpointGeneration) || 0) + 1,
      processTreeIdentity: String(processTreeIdentity),
      listenerIdentity: null,
      state: 'active',
      failure: null,
    };
    store.records[key] = record;
    this.save(store);
    return publicEndpoint(record);
  }

  updateReadiness(slug, name, {
    endpointGeneration,
    readiness,
    listenerIdentity = null,
    failure = null,
  }) {
    if (!['starting', 'ready', 'failed', 'interrupted', 'stopped'].includes(readiness)) {
      throw typedError('protocol_incompatible', 'Unsupported managed-server readiness state.');
    }
    const store = this.load();
    const key = endpointKey(slug, name);
    const record = store.records[key];
    if (!record || record.endpointGeneration !== positiveGeneration(endpointGeneration, 'endpointGeneration')) {
      throw typedError('generation_conflict', 'The managed-server endpoint generation changed.');
    }
    record.readiness = readiness;
    record.listenerIdentity = listenerIdentity ? sha256(listenerIdentity) : record.listenerIdentity;
    record.failure = failure?.code ? {
      code: String(failure.code),
      message: String(failure.message || '').slice(0, 2_048),
    } : null;
    if (readiness === 'interrupted') record.state = 'interrupted';
    if (readiness === 'stopped') record.state = 'terminal';
    this.save(store);
    return publicEndpoint(record);
  }

  assertLiveControl(slug, name, control = {}) {
    const record = this.get(slug, name);
    if (!record) throw typedError('server_unreachable', 'The authority has no durable managed-server owner.');
    const expectedGeneration = positiveGeneration(control.expectedEndpointGeneration, 'expectedEndpointGeneration');
    if (record.endpointGeneration !== expectedGeneration) {
      throw typedError('generation_conflict', 'The managed-server endpoint generation changed.');
    }
    const checks = [
      ['serverId', record.serverId],
      ['executionId', record.executionId],
      ['processStartIdentity', record.processStartIdentity],
    ];
    for (const [field, expected] of checks) {
      if (String(control[field] || '').toLowerCase() !== String(expected || '').toLowerCase()) {
        throw typedError(
          'operation_interrupted',
          'The stop request does not match the durable managed-server owner.',
        );
      }
    }
    stableIdentity(control.callerNodeId, 'callerNodeId');
    if (record.state !== 'active') {
      throw typedError('operation_interrupted', 'The managed-server owner is no longer active.');
    }
    return record;
  }

  completeStop(slug, name, control = {}) {
    const idempotencyKey = String(control.idempotencyKey || '').trim();
    if (!idempotencyKey) throw typedError('protocol_incompatible', 'An idempotency key is required.');
    const store = this.load();
    const replay = store.stopResults[idempotencyKey];
    if (replay) return { ...replay, replayed: true };
    const record = this.assertLiveControl(slug, name, control);
    const key = endpointKey(slug, name);
    const next = {
      ...record,
      readiness: 'stopped',
      state: 'terminal',
      failure: null,
    };
    store.records[key] = next;
    const result = {
      stopped: true,
      serverId: next.serverId,
      executionId: next.executionId,
      endpointGeneration: next.endpointGeneration,
    };
    store.stopResults[idempotencyKey] = result;
    this.save(store);
    return result;
  }

  reconcile(slug, name, inspection = {}) {
    const record = this.get(slug, name);
    if (!record || record.state !== 'active') return { state: record?.state || 'missing', endpoint: publicEndpoint(record) };
    if (inspection.owner === 'verified'
      && inspection.executionId === record.executionId
      && inspection.processStartIdentity === record.processStartIdentity
      && inspection.processTreeIdentity === record.processTreeIdentity
      && inspection.listenerIdentity
      && inspection.networkNamespaceId === record.networkNamespaceId
      && inspection.endpointGeneration === record.endpointGeneration) {
      const endpoint = this.updateReadiness(slug, name, {
        endpointGeneration: record.endpointGeneration,
        readiness: 'ready',
        listenerIdentity: inspection.listenerIdentity,
      });
      return { state: 'preserved', endpoint };
    }
    if (inspection.owner === 'dead') {
      const endpoint = this.updateReadiness(slug, name, {
        endpointGeneration: record.endpointGeneration,
        readiness: 'stopped',
      });
      return { state: 'dead', endpoint };
    }
    const endpoint = this.updateReadiness(slug, name, {
      endpointGeneration: record.endpointGeneration,
      readiness: 'interrupted',
      failure: {
        code: 'operation_interrupted',
        message: 'Durable process, tree, listener, namespace, or generation ownership could not be verified.',
      },
    });
    return { state: 'interrupted', endpoint };
  }
}

export const managedServerEndpointAuthority = new ManagedServerEndpointAuthorityV1();

export function managedServerEndpointPublic(record) {
  return publicEndpoint(record);
}

export const _managedServerEndpointInternalsForTests = Object.freeze({
  assertEndpointIdentity,
  boundedPort,
  boundedNonce,
  defaultNamespaceIdentity,
  normalizeRequest,
  reachabilityIdentity,
  reservationKey,
  sha256,
});
