import { spawn } from '../managed-child-process.js';
import { StringDecoder } from 'node:string_decoder';
import { ACP_CLIENT_CAPABILITIES, ACP_PROTOCOL_VERSION, selectPermissionOption } from './acp-channel.js';

// Request-oriented ACP transport for a host-owned meeting agent. The ordinary
// Agent Sessions channel retains its broker/fold contract unchanged.
export { ACP_CLIENT_CAPABILITIES, ACP_PROTOCOL_VERSION };
export function createAcpRpcConnection(spec, { spawnProcess = spawn, onUpdate = () => {} } = {}) {
  const child = spawnProcess(spec.command, spec.args, { cwd: spec.cwd, env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
  const pending = new Map();
  const utf8 = new StringDecoder('utf8');
  let nextId = 1, buffer = '', closed = false;
  function fail(cause) {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) waiter.reject(cause);
    pending.clear();
    child.kill();
  }
  function send(payload) {
    if (closed) throw new Error('ACP connection closed');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
  }
  function frame(message) {
    if (!message || message.jsonrpc !== '2.0') throw new Error('Invalid ACP frame');
    if (message.method && message.id !== undefined) {
      if (message.method === 'session/request_permission') {
        // This client grants no native authority. Select only the peer's own
        // denial option; never approximate an approval or remember a grant.
        const optionId = selectPermissionOption(message.params?.options, 'deny');
        send({ id: message.id, result: { outcome: optionId
          ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
      } else send({ id: message.id, error: { code: -32601, message: 'Client capability unavailable' } });
      return;
    }
    if (message.method === 'session/update') { onUpdate(message.params); return; }
    if (message.method) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(Object.assign(new Error(String(message.error.message || 'ACP request failed')),
      { rpcCode: message.error.code }));
    else waiter.resolve(message.result);
  }
  child.stdout.on('data', chunk => {
    if (closed) return;
    try {
      buffer += utf8.write(chunk);
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (line.length > 128000) throw new Error('ACP frame too large');
        if (line.trim()) frame(JSON.parse(line));
      }
      if (buffer.length > 128000) throw new Error('ACP frame too large');
    } catch (cause) { fail(cause); }
  });
  // Drain diagnostics without exposing provider text, transcripts or secrets.
  child.stderr.on('data', () => {});
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', () => fail(new Error('ACP process exited before completion')));
  child.stdout.on('end', () => fail(new Error('ACP stream ended')));
  return {
    request(method, params, signal) {
      if (closed) return Promise.reject(new Error('ACP connection closed'));
      if (signal?.aborted) return Promise.reject(new Error('ACP request cancelled'));
      const id = nextId++;
      let abort;
      const promise = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        abort = () => { pending.delete(id); reject(new Error('ACP request cancelled')); };
        signal?.addEventListener('abort', abort, { once: true });
        try { send({ id, method, params }); } catch (cause) { pending.delete(id); reject(cause); }
      });
      return promise.finally(() => signal?.removeEventListener('abort', abort));
    },
    notify(method, params) { send({ method, params }); },
    close() { fail(new Error('ACP connection closed')); },
  };
}
