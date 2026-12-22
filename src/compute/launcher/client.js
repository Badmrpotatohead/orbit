/**
 * Orbit's side of the Windows compute launcher pipe (prompt #8621).
 *
 * The launcher is a LocalSystem service (OrbitComputeLauncher.cs) that alone may
 * start Blender, as a dedicated worker account inside a Job Object. Orbit never
 * starts Blender itself. Each request is one connection:
 *
 *   server -> {"type":"challenge","nonce":sn}
 *   client -> {"nonce":cn,"payload":"<json>","mac":HMAC(key,"client\n"+sn+"\n"+cn+"\n"+payload)}
 *   server -> {"payload":"<json>","mac":HMAC(key,"server\n"+cn+"\n"+payload)}
 *
 * The key never crosses the pipe. Only the owner account and SYSTEM can read it
 * (and the pipe ACL admits only those two), and the server's reply is verified,
 * so a process squatting on the pipe name can neither impersonate the launcher
 * nor learn anything it could replay.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { launcherPaths } from './platform.js';

// #8624: macOS and Linux launchers (posix/launcher-daemon.mjs) speak the same
// protocol over an owner-only Unix socket; platform.js names each endpoint.
const PLATFORM_PATHS = launcherPaths(process.platform);
export const LAUNCHER_PIPE_PATH = PLATFORM_PATHS?.endpoint || '\\\\.\\pipe\\orbit-compute-launcher';
export const LAUNCHER_STATE_DIR = PLATFORM_PATHS?.stateDir || join(process.env.ProgramData || 'C:\\ProgramData', 'OrbitCompute');
export const LAUNCHER_KEY_PATH = PLATFORM_PATHS?.keyPath || join(LAUNCHER_STATE_DIR, 'launcher.key');
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export const LAUNCHER_ERRORS = Object.freeze({
  ISOLATION_UNAVAILABLE: 'isolation_unavailable',
  POLICY_VIOLATION: 'policy_violation',
  LAUNCHER_NOT_INSTALLED: 'launcher_not_installed',
  LAUNCHER_AUTH_FAILED: 'launcher_auth_failed',
  LAUNCHER_PROTOCOL: 'launcher_protocol_error',
});

export class LauncherError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LauncherError';
    this.code = code;
  }
}

function hmac(key, text) {
  return createHmac('sha256', key).update(text, 'utf8').digest('hex');
}

function macEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function readLauncherKey(keyPath = LAUNCHER_KEY_PATH) {
  let text;
  try {
    text = readFileSync(keyPath, 'utf8').trim();
  } catch (error) {
    throw new LauncherError(LAUNCHER_ERRORS.LAUNCHER_NOT_INSTALLED,
      `The compute launcher is not installed (cannot read its key: ${error.code || error.message}).`);
  }
  if (!/^[0-9a-f]{64,}$/i.test(text)) throw new LauncherError(LAUNCHER_ERRORS.LAUNCHER_AUTH_FAILED, 'The launcher key is malformed.');
  return Buffer.from(text, 'hex');
}

/** One authenticated request over the pipe. Exported for tests with a fake server. */
export function launcherRequest(request, { pipePath = LAUNCHER_PIPE_PATH, key, keyPath = LAUNCHER_KEY_PATH, timeoutMs = 60_000 } = {}) {
  const keyBytes = key || readLauncherKey(keyPath);
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipePath);
    const clientNonce = randomBytes(16).toString('hex');
    let buffer = '';
    let stage = 'challenge';
    let settled = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    timer = setTimeout(() => finish(new LauncherError(LAUNCHER_ERRORS.LAUNCHER_PROTOCOL,
      `The compute launcher did not answer within ${timeoutMs} ms.`)), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('error', error => finish(error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
      ? new LauncherError(LAUNCHER_ERRORS.LAUNCHER_NOT_INSTALLED, 'The compute launcher service is not running.')
      : error));
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) return finish(new LauncherError(LAUNCHER_ERRORS.LAUNCHER_PROTOCOL, 'Launcher reply too large.'));
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message;
        try { message = JSON.parse(line); } catch {
          return finish(new LauncherError(LAUNCHER_ERRORS.LAUNCHER_PROTOCOL, 'Launcher sent invalid JSON.'));
        }
        if (stage === 'challenge') {
          if (message?.type !== 'challenge' || typeof message.nonce !== 'string' || message.nonce.length < 16) {
            return finish(new LauncherError(LAUNCHER_ERRORS.LAUNCHER_PROTOCOL, 'Launcher did not send a challenge.'));
          }
          const payload = JSON.stringify(request);
          const mac = hmac(keyBytes, `client\n${message.nonce}\n${clientNonce}\n${payload}`);
          socket.write(`${JSON.stringify({ nonce: clientNonce, payload, mac })}\n`);
          stage = 'reply';
          continue;
        }
        if (typeof message?.payload !== 'string' || !macEquals(message.mac, hmac(keyBytes, `server\n${clientNonce}\n${message.payload}`))) {
          return finish(new LauncherError(LAUNCHER_ERRORS.LAUNCHER_AUTH_FAILED, 'The launcher reply failed authentication.'));
        }
        let reply;
        try { reply = JSON.parse(message.payload); } catch {
          return finish(new LauncherError(LAUNCHER_ERRORS.LAUNCHER_PROTOCOL, 'Launcher reply payload is not JSON.'));
        }
        if (!reply.ok) return finish(new LauncherError(reply.code || 'launcher_error', reply.message || 'Launcher refused the request.'));
        return finish(null, reply.result);
      }
    });
    socket.on('end', () => finish(new LauncherError(LAUNCHER_ERRORS.LAUNCHER_PROTOCOL, 'Launcher closed the pipe early.')));
  });
}

export function createLauncherClient(options = {}) {
  const call = (op, fields = {}, timeoutMs) => launcherRequest({ op, ...fields }, { ...options, ...(timeoutMs ? { timeoutMs } : {}) });
  return {
    status: () => call('status'),
    prepare: jobId => call('prepare', { jobId }),
    launch: ({ jobId, template, argv, executable, gpuIndex, maxRuntimeSec }) =>
      call('launch', { jobId, template, argv, ...(executable ? { executable } : {}),
        ...(Number.isInteger(gpuIndex) ? { gpuIndex } : {}), ...(maxRuntimeSec ? { maxRuntimeSec } : {}) }),
    wait: (jobId, timeoutMs = 60_000) => call('wait', { jobId, timeoutMs }, timeoutMs + 30_000),
    cancel: jobId => call('cancel', { jobId }, 90_000),
    remove: jobId => call('remove', { jobId }),
    // #8622: in/ becomes read-only to the owner after every input arrived.
    seal: jobId => call('seal', { jobId }),
    selftest: ({ mode = 'native', canaries = [], scenePath, jobId } = {}) =>
      call('selftest', { mode, canaries, ...(scenePath ? { scenePath } : {}), ...(jobId ? { jobId } : {}) }, 420_000),
  };
}
