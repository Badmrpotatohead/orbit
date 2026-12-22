import { createConnection } from 'node:net';
import { getOrbitRuntimeMode, WSL_NODE_MODE } from './runtime-mode.js';

const MAX_FRAME_BYTES = 8192;
const DEFAULT_TIMEOUT_MS = 3000;
const LOCKED_CODES = new Set([
  'authentication_failed',
  'corrupt_record',
  'invalid_master_key',
  'record_binding_mismatch',
  'rollback_detected',
  'unsafe_record',
]);

export class SecureStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SecureStoreError';
    this.code = code;
  }
}

function mapBrokerError(code) {
  if (LOCKED_CODES.has(code)) {
    return new SecureStoreError('credentials_locked', 'Orbit credentials are locked and require administrative repair.');
  }
  return new SecureStoreError('secure_store_unavailable', 'Orbit secure storage is unavailable.');
}

function decodeResponseFrame(buffer) {
  if (buffer.length < 4) return null;
  const size = buffer.readUInt32BE(0);
  if (size < 1 || size > MAX_FRAME_BYTES) throw mapBrokerError('response_too_large');
  if (buffer.length < size + 4) return null;
  let response;
  try {
    response = JSON.parse(buffer.subarray(4, size + 4).toString('utf8'));
  } catch {
    throw mapBrokerError('malformed_response');
  }
  if (!response || typeof response !== 'object') throw mapBrokerError('malformed_response');
  return response;
}

export class WslCredentialBrokerStore {
  constructor({ socketPath, accountId, timeoutMs = DEFAULT_TIMEOUT_MS, connect = createConnection } = {}) {
    if (!socketPath || !accountId) throw new SecureStoreError('secure_store_unavailable', 'Orbit secure storage configuration is incomplete.');
    this.socketPath = socketPath;
    this.accountId = accountId;
    this.timeoutMs = timeoutMs;
    this.connect = connect;
  }

  async request(operation, secret) {
    const payload = {
      operation,
      namespace: 'vault',
      accountId: this.accountId,
      ...(secret === undefined ? {} : { secret: Buffer.from(secret, 'utf8').toString('base64') }),
    };
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    if (raw.length > MAX_FRAME_BYTES) throw mapBrokerError('request_too_large');
    const frame = Buffer.allocUnsafe(raw.length + 4);
    frame.writeUInt32BE(raw.length, 0);
    raw.copy(frame, 4);

    return new Promise((resolve, reject) => {
      let settled = false;
      let received = Buffer.alloc(0);
      let socket;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket?.destroy();
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(mapBrokerError('request_timeout')), this.timeoutMs);
      try {
        socket = this.connect({ path: this.socketPath });
        socket.once('connect', () => socket.write(frame));
        socket.on('data', (chunk) => {
          received = Buffer.concat([received, chunk], received.length + chunk.length);
          if (received.length > MAX_FRAME_BYTES + 4) return finish(mapBrokerError('response_too_large'));
          try {
            const response = decodeResponseFrame(received);
            if (!response) return;
            if (response.ok !== true) {
              if (response.error === 'not_found') return finish(null, { absent: true });
              return finish(mapBrokerError(response.error));
            }
            finish(null, response);
          } catch (error) {
            finish(error instanceof SecureStoreError ? error : mapBrokerError('malformed_response'));
          }
        });
        socket.once('error', () => finish(mapBrokerError('connection_failed')));
        socket.once('end', () => {
          if (!settled) finish(mapBrokerError('truncated_response'));
        });
      } catch {
        finish(mapBrokerError('connection_failed'));
      }
    });
  }

  async availability() {
    try {
      await this.request('get');
      return { available: true };
    } catch (error) {
      return { available: false, code: error.code };
    }
  }

  async get() {
    const result = await this.request('get');
    if (result.absent) return null;
    try {
      return Buffer.from(result.secret, 'base64').toString('utf8');
    } catch {
      throw mapBrokerError('malformed_response');
    }
  }

  async set(secret) {
    if (!secret || typeof secret !== 'string') throw new SecureStoreError('credentials_locked', 'A non-empty vault credential is required.');
    await this.request('set', secret);
  }

  async delete() {
    const result = await this.request('delete');
    if (!result.absent) {
      const readback = await this.get();
      if (readback !== null) throw mapBrokerError('delete_verification_failed');
    }
    return { ok: true, verifiedAbsent: true, status: result.absent ? 'already-absent' : 'deleted', error: null };
  }
}

let injectedStore;
let cachedStore;
export function getSecureStore() {
  if (injectedStore) return injectedStore;
  const mode = getOrbitRuntimeMode();
  if (mode.kind !== WSL_NODE_MODE) return null;
  if (!cachedStore) {
    cachedStore = new WslCredentialBrokerStore({
      socketPath: mode.brokerSocket,
      accountId: mode.credentialAccountId,
    });
  }
  return cachedStore;
}

export function __setSecureStoreForTests(store) {
  injectedStore = store || undefined;
  cachedStore = undefined;
}
