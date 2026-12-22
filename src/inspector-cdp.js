import { WebSocket } from 'ws';

export async function listInspectorTargets(port, { timeoutMs = 2000 } = {}) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const targets = await response.json();
    return Array.isArray(targets) && targets.length ? targets : null;
  } catch {
    return null;
  }
}

export function connectInspector(url, { maxPayload = 1024 * 1024 * 1024, signal } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { maxPayload });
    const pending = new Map();
    const listeners = new Map();
    let nextId = 1;
    let settled = false;
    if (signal) signal.addEventListener('abort', () => socket.terminate(), { once: true });
    if (signal?.aborted) socket.terminate();
    const fail = error => {
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
      for (const entries of listeners.values()) for (const entry of entries) entry.reject(error);
      listeners.clear();
      if (!settled) { settled = true; reject(error); }
    };
    socket.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.id && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
      }
      if (message.method && listeners.has(message.method)) {
        const entries = listeners.get(message.method);
        listeners.delete(message.method);
        for (const entry of entries) entry.resolve(message.params);
      }
    });
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('Inspector socket closed')));
    socket.on('open', () => {
      settled = true;
      resolve({
        send(method, params = {}) {
          return new Promise((resolveCommand, rejectCommand) => {
            if (socket.readyState !== WebSocket.OPEN) return rejectCommand(new Error('Inspector socket closed'));
            const id = nextId++;
            pending.set(id, { resolve: resolveCommand, reject: rejectCommand });
            socket.send(JSON.stringify({ id, method, params }), error => {
              if (error && pending.delete(id)) rejectCommand(error);
            });
          });
        },
        once(method) {
          return new Promise((resolveEvent, rejectEvent) => {
            if (socket.readyState !== WebSocket.OPEN) return rejectEvent(new Error('Inspector socket closed'));
            const entries = listeners.get(method) || [];
            entries.push({ resolve: resolveEvent, reject: rejectEvent });
            listeners.set(method, entries);
          });
        },
        close() { socket.terminate(); },
      });
    });
  });
}
