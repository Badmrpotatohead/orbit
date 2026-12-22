#!/usr/bin/env node
'use strict';

// This process is the vault-injection and policy-enforcement boundary for the
// official RunPod stdio MCP server. Never log environment or JSON-RPC content.
const { spawn } = require('./managed-child-process.cjs');
const { readFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const { dirname, join } = require('node:path');
const {
  readRunpodDisabledTools,
  isRunpodToolDisabled,
} = require('./runpod-mcp-policy.cjs');

const RUNPOD_MCP_ENTRY = join(
  dirname(require.resolve('@runpod/mcp-server/package.json')),
  'dist',
  'stdio.mjs',
);

const MAX_JSONRPC_FRAME_BYTES = 1024 * 1024;
const DEFAULT_ORBIT_PORT = 4853;

function resolveOrbitPort() {
  const configDir = process.env.ORBIT_CONFIG_DIR || join(process.env.USERPROFILE || require('node:os').homedir(), '.orbit');
  try {
    const state = JSON.parse(readFileSync(join(configDir, 'orbit.pid'), 'utf8'));
    const port = Number.parseInt(String(state?.port || ''), 10);
    if (port > 0 && port <= 65535) return port;
  } catch { /* use the inherited port */ }
  return Number.parseInt(String(process.env.ORBIT_PORT || ''), 10) || DEFAULT_ORBIT_PORT;
}
const MAX_JSONRPC_BUFFER_BYTES = 1024 * 1024;

function jsonRpcError(id, code, message) {
  return Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

function hasRequestId(message) {
  return message && Object.prototype.hasOwnProperty.call(message, 'id');
}

function createLineFramer({
  onFrame,
  onOversize,
  maxFrameBytes = MAX_JSONRPC_FRAME_BYTES,
  maxBufferBytes = MAX_JSONRPC_BUFFER_BYTES,
}) {
  let buffer = Buffer.alloc(0);
  let discarding = false;

  return {
    write(chunk) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < data.length) {
        if (discarding) {
          const terminator = data.indexOf(0x0a, offset);
          if (terminator < 0) return;
          discarding = false;
          offset = terminator + 1;
          continue;
        }

        const terminator = data.indexOf(0x0a, offset);
        if (terminator >= 0) {
          const segment = data.subarray(offset, terminator + 1);
          const frameLength = buffer.length + segment.length;
          if (frameLength > maxFrameBytes || frameLength > maxBufferBytes) {
            buffer = Buffer.alloc(0);
            onOversize();
          } else {
            const frame = buffer.length ? Buffer.concat([buffer, segment], frameLength) : segment;
            buffer = Buffer.alloc(0);
            onFrame(frame);
          }
          offset = terminator + 1;
          continue;
        }

        const remainder = data.subarray(offset);
        const nextLength = buffer.length + remainder.length;
        if (nextLength > maxFrameBytes || nextLength > maxBufferBytes) {
          buffer = Buffer.alloc(0);
          discarding = true;
          onOversize();
        } else {
          buffer = buffer.length ? Buffer.concat([buffer, remainder], nextLength) : Buffer.from(remainder);
        }
        return;
      }
    },
  };
}

function createStreamWriter(stream) {
  const queue = [];
  let pumping = false;
  let endRequested = false;
  let ended = false;

  const waitForDrain = () => new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener('drain', onDrain);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (error) => { cleanup(); reject(error); };
    const onClose = () => { cleanup(); reject(new Error('stream closed')); };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
  });

  const finishEnd = () => {
    if (!ended && endRequested && queue.length === 0 && !pumping) {
      ended = true;
      stream.end();
    }
  };

  const pump = async () => {
    if (pumping || ended) return;
    pumping = true;
    try {
      while (queue.length) {
        const item = queue[0];
        const accepted = stream.write(item.bytes);
        if (!accepted) await waitForDrain();
        queue.shift();
        item.resolve();
      }
    } catch (error) {
      while (queue.length) queue.shift().reject(error);
    } finally {
      pumping = false;
      finishEnd();
    }
  };

  return {
    write(bytes) {
      if (ended || endRequested) return Promise.reject(new Error('stream is ending'));
      return new Promise((resolve, reject) => {
        queue.push({ bytes, resolve, reject });
        void pump();
      });
    },
    end() {
      endRequested = true;
      finishEnd();
    },
  };
}

function parseFrame(frame) {
  const end = frame.length && frame[frame.length - 1] === 0x0a ? frame.length - 1 : frame.length;
  const jsonEnd = end > 0 && frame[end - 1] === 0x0d ? end - 1 : end;
  return JSON.parse(frame.subarray(0, jsonEnd).toString('utf8'));
}

function mediateRunpodMcp({
  child,
  disabledTools,
  parentInput = process.stdin,
  parentOutput = process.stdout,
  parentError = process.stderr,
  lifecycle = process,
  maxFrameBytes = MAX_JSONRPC_FRAME_BYTES,
  maxBufferBytes = MAX_JSONRPC_BUFFER_BYTES,
}) {
  const pendingMethods = new Map();
  const childWriter = createStreamWriter(child.stdin);
  const parentWriter = createStreamWriter(parentOutput);
  let closed = false;

  const writeChild = (bytes) => {
    void childWriter.write(bytes).catch(() => {
      if (!closed) lifecycle.exitCode = 1;
    });
  };
  const writeParent = (bytes) => {
    void parentWriter.write(bytes).catch(() => {
      if (!closed) lifecycle.exitCode = 1;
    });
  };

  const clientFramer = createLineFramer({
    maxFrameBytes,
    maxBufferBytes,
    onOversize: () => writeParent(jsonRpcError(null, -32700, 'JSON-RPC frame exceeds Orbit limits.')),
    onFrame: (frame) => {
      let message;
      try {
        message = parseFrame(frame);
      } catch {
        writeParent(jsonRpcError(null, -32700, 'Malformed JSON-RPC frame.'));
        return;
      }

      if (Array.isArray(message)) {
        writeParent(jsonRpcError(null, -32600, 'JSON-RPC batch requests are not supported.'));
        return;
      }
      if (!message || typeof message !== 'object') {
        writeParent(jsonRpcError(null, -32600, 'Invalid JSON-RPC request.'));
        return;
      }

      const requestIdPresent = hasRequestId(message);
      if (message.method === 'tools/call'
          && isRunpodToolDisabled(message.params?.name, disabledTools)) {
        if (requestIdPresent) {
          writeParent(jsonRpcError(message.id, -32601, 'Tool is disabled by Orbit policy.'));
        }
        return;
      }

      if (requestIdPresent && typeof message.method === 'string') {
        pendingMethods.set(message.id, message.method);
      }
      writeChild(frame);
    },
  });

  const childFramer = createLineFramer({
    maxFrameBytes,
    maxBufferBytes,
    onOversize: () => {
      if (!closed) parentError.write('RunPod MCP emitted an oversized JSON-RPC frame.\n');
    },
    onFrame: (frame) => {
      let message;
      try {
        message = parseFrame(frame);
      } catch {
        if (!closed) parentError.write('RunPod MCP emitted a malformed JSON-RPC frame.\n');
        return;
      }

      if (!message || typeof message !== 'object' || Array.isArray(message) || !hasRequestId(message)) {
        writeParent(frame);
        return;
      }

      const method = pendingMethods.get(message.id);
      if (method !== undefined) pendingMethods.delete(message.id);
      if (method !== 'tools/list' || !Array.isArray(message.result?.tools)) {
        writeParent(frame);
        return;
      }

      const filteredTools = message.result.tools.filter(
        (tool) => !isRunpodToolDisabled(tool?.name, disabledTools),
      );
      const filtered = {
        ...message,
        result: { ...message.result, tools: filteredTools },
      };
      writeParent(Buffer.from(`${JSON.stringify(filtered)}\n`));
    },
  });

  const onParentData = (chunk) => clientFramer.write(chunk);
  const onChildData = (chunk) => childFramer.write(chunk);
  const onChildStderr = (chunk) => {
    if (!closed) parentError.write(chunk);
  };
  const closeChildInput = () => childWriter.end();
  const terminateChild = () => {
    try { child.kill(); } catch { /* best effort */ }
  };
  const onChildError = () => {
    if (!closed) {
      parentError.write('RunPod MCP launch failed.\n');
      lifecycle.exitCode = 1;
    }
  };
  const onChildInputError = () => {
    if (!closed) lifecycle.exitCode = 1;
  };
  const onChildExit = (code, signal) => {
    if (closed) return;
    closed = true;
    parentInput.removeListener('data', onParentData);
    parentInput.removeListener('end', closeChildInput);
    parentInput.removeListener('close', closeChildInput);
    parentInput.pause?.();
    parentWriter.end();
    lifecycle.exitCode = Number.isInteger(code) ? code : (signal ? 1 : 0);
    lifecycle.removeListener?.('SIGINT', terminateChild);
    lifecycle.removeListener?.('SIGTERM', terminateChild);
    child.stdin.removeListener('error', onChildInputError);
  };

  parentInput.on('data', onParentData);
  parentInput.once('end', closeChildInput);
  parentInput.once('close', closeChildInput);
  child.stdout.on('data', onChildData);
  child.stderr.on('data', onChildStderr);
  child.stdin.on('error', onChildInputError);
  child.once('error', onChildError);
  child.once('exit', onChildExit);
  lifecycle.once?.('SIGINT', terminateChild);
  lifecycle.once?.('SIGTERM', terminateChild);

  return {
    pendingMethods,
    close() {
      if (closed) return;
      closed = true;
      parentInput.removeListener('data', onParentData);
      child.stdout.removeListener('data', onChildData);
      child.stderr.removeListener('data', onChildStderr);
      child.stdin.removeListener('error', onChildInputError);
      lifecycle.removeListener?.('SIGINT', terminateChild);
      lifecycle.removeListener?.('SIGTERM', terminateChild);
      closeChildInput();
      terminateChild();
    },
  };
}

async function resolveRunpodApiKeyFromOrbit({
  fetchImpl = globalThis.fetch,
  port = resolveOrbitPort(),
  timeoutMs = 5_000,
} = {}) {
  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error('RunPod MCP unavailable: Orbit vault endpoint is not configured.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('RunPod MCP unavailable: HTTP vault access is unsupported.');
  }

  const response = await fetchImpl(`http://127.0.0.1:${parsedPort}/vault/runpod`, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`RunPod MCP unavailable: Orbit vault read failed (HTTP ${response.status}).`);
  }
  const body = await response.json();
  if (typeof body?.key !== 'string' || !body.key) {
    throw new Error('RunPod MCP unavailable: Vault service "runpod" is not configured.');
  }
  return body.key;
}

function spawnRunpodUpstream(apiKey, { spawnImpl = spawn } = {}) {
  return spawnImpl(process.execPath, [RUNPOD_MCP_ENTRY], {
    env: { ...process.env, RUNPOD_API_KEY: apiKey },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });
}

async function main() {
  const [{ getConfigPath }] = await Promise.all([
    import(pathToFileURL(join(__dirname, 'config.js')).href),
  ]);
  const disabledTools = readRunpodDisabledTools(getConfigPath());
  const apiKey = await resolveRunpodApiKeyFromOrbit();
  const child = spawnRunpodUpstream(apiKey);
  mediateRunpodMcp({ child, disabledTools });
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  MAX_JSONRPC_FRAME_BYTES,
  MAX_JSONRPC_BUFFER_BYTES,
  createLineFramer,
  createStreamWriter,
  mediateRunpodMcp,
  resolveRunpodApiKeyFromOrbit,
  spawnRunpodUpstream,
};
