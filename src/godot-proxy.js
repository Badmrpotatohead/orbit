// ============================================================
// Orbit — Godot MCP Proxy
// ============================================================
// Spawns the godot-mcp Node.js server as a child process and
// communicates via the MCP protocol (JSON-RPC over stdio).
// Exposes a simple API for Orbit's server.js to call Godot tools.

import { existsSync } from 'node:fs';
import { dirname, extname, normalize, resolve } from 'node:path';
import { spawnAgent } from './spawn-helpers.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let _child = null;        // child_process handle
let _requestId = 0;       // JSON-RPC request counter
let _pending = new Map();  // requestId → { resolve, reject, timer }
let _buffer = '';          // partial stdout accumulator
let _initialized = false;  // MCP handshake complete?
let _initializing = null;  // Promise while init is in-flight
let _config = null;        // { serverPath, godotPath, enabled }
let _availableTools = [];  // tools reported by godot-mcp

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export function configureGodotProxy(cfg) {
  _config = {
    serverPath: cfg?.serverPath || null,
    godotPath: cfg?.godotPath || null,
    enabled: cfg?.enabled !== false,
  };
}

export function isGodotProxyEnabled() {
  return !!(_config?.enabled && _config?.serverPath);
}

export function getGodotProxyStatus() {
  return {
    enabled: _config?.enabled ?? false,
    configured: !!_config?.serverPath,
    connected: _initialized && _child !== null && _child.exitCode === null,
    tools: _availableTools.map(t => t.name),
  };
}

// ---------------------------------------------------------------------------
// JSON-RPC helpers
// ---------------------------------------------------------------------------

function _sendRequest(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!_child || _child.exitCode !== null) {
      reject(new Error('godot-mcp process is not running'));
      return;
    }

    const id = ++_requestId;
    const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    const timer = setTimeout(() => {
      _pending.delete(id);
      reject(new Error(`godot-mcp request timed out (method: ${method})`));
    }, 30_000);

    _pending.set(id, { resolve, reject, timer });

    try {
      _child.stdin.write(msg);
    } catch (err) {
      _pending.delete(id);
      clearTimeout(timer);
      reject(new Error(`Failed to write to godot-mcp stdin: ${err.message}`));
    }
  });
}

function _handleStdout(chunk) {
  _buffer += chunk.toString();

  // JSON-RPC messages are newline-delimited
  let newlineIdx;
  while ((newlineIdx = _buffer.indexOf('\n')) !== -1) {
    const line = _buffer.slice(0, newlineIdx).trim();
    _buffer = _buffer.slice(newlineIdx + 1);
    if (!line) continue;

    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && _pending.has(msg.id)) {
        const { resolve, reject, timer } = _pending.get(msg.id);
        _pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) {
          reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    } catch {
      // Not valid JSON — ignore (could be Godot stderr leak)
    }
  }
}

// ---------------------------------------------------------------------------
// Allowlist validators (Sprint 3.6)
// ---------------------------------------------------------------------------

function _validateServerPath(p) {
  if (!p || typeof p !== 'string') {
    throw new Error('[godot-proxy] serverPath must be a non-empty string');
  }
  const abs = resolve(normalize(p));
  const ext = extname(abs).toLowerCase();
  if (ext !== '.js' && ext !== '.mjs') {
    throw new Error(`[godot-proxy] serverPath must be a .js or .mjs file, got: ${ext || '(none)'}`);
  }
  if (!existsSync(abs)) {
    throw new Error(`[godot-proxy] serverPath does not exist: ${abs}`);
  }
  return abs;
}

function _validateGodotPath(p) {
  if (!p || typeof p !== 'string') {
    throw new Error('[godot-proxy] godotPath must be a non-empty string');
  }
  const abs = resolve(normalize(p));
  if (!existsSync(abs)) {
    throw new Error(`[godot-proxy] godotPath does not exist: ${abs}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

async function _spawnAndInit() {
  if (!_config?.serverPath) {
    throw new Error('godot-mcp serverPath not configured');
  }

  const serverPath = _validateServerPath(_config.serverPath);
  const godotPath = _config.godotPath ? _validateGodotPath(_config.godotPath) : null;

  // Build env via spawnAgent's buildChildEnv allowlist — no process.env spread.
  // LD_LIBRARY_PATH passed explicitly so Linux/macOS shared-library resolution
  // survives the env allowlist filter.
  const extraEnv = {};
  if (godotPath) extraEnv.GODOT_PATH = godotPath;
  if (process.env.LD_LIBRARY_PATH) extraEnv.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH;
  // In packaged Orbit, process.execPath is the Electron/Orbit executable.
  // godot-mcp is a plain Node stdio server, so force Electron's Node mode.
  extraEnv.ELECTRON_RUN_AS_NODE = '1';

  let resolveSpawned, rejectSpawned;
  const spawnedPromise = new Promise((res, rej) => {
    resolveSpawned = res;
    rejectSpawned = rej;
  });

  // spawnAgent provides shell:false, buildChildEnv-based env allowlist,
  // structured logging, and timeout + SIGTERM/SIGKILL lifecycle enforcement.
  // stdin:'' opens stdio[0] as a pipe; onSpawn replaces child.stdin.end with
  // a no-op so the MCP JSON-RPC session can write ongoing requests after init.
  // (The ops.stdinMode:'pipe' sentinel needed to do this cleanly is tracked
  // in Sprint 3.3.C — this workaround is intentional until that ships.)
  const lifetimePromise = spawnAgent({
    cmd: process.execPath,
    args: [serverPath],
    cwd: dirname(serverPath),
    projectRoot: dirname(serverPath),
    env: extraEnv,
    stdin: '',
    timeoutMs: 120_000,
    label: `godot-launch:godot-mcp`,
    onSpawn(child) {
      _child = child;
      // Prevent spawnAgent from closing stdin — ongoing MCP writes need it open.
      child.stdin.end = () => {};
      resolveSpawned();
    },
    onStdout(chunk) {
      _handleStdout(chunk);
    },
    onStderr(chunk) {
      const lines = chunk.toString().split('\n').filter(l => l.trim());
      for (const line of lines) {
        console.log(`[godot-mcp] ${line}`);
      }
    },
  });

  lifetimePromise
    .then(({ code, signal }) => {
      console.log(`[godot-mcp] Process exited (code=${code}, signal=${signal})`);
      _cleanup();
    })
    .catch((err) => {
      rejectSpawned(err);
      console.error(`[godot-mcp] Process error: ${err.message}`);
      _cleanup();
    });

  await spawnedPromise;

  // MCP initialize handshake
  await _sendRequest('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'orbit-godot-proxy', version: '1.0.0' },
  });

  // Send initialized notification (no response expected)
  const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n';
  _child.stdin.write(notif);

  // List available tools
  const toolsResult = await _sendRequest('tools/list', {});
  _availableTools = toolsResult?.tools || [];

  _initialized = true;
  console.log(`[godot-mcp] Connected. ${_availableTools.length} tools available: ${_availableTools.map(t => t.name).join(', ')}`);
}

function _cleanup() {
  _initialized = false;
  _initializing = null;
  for (const [, { reject, timer }] of _pending) {
    clearTimeout(timer);
    reject(new Error('godot-mcp process terminated'));
  }
  _pending.clear();
  _buffer = '';
  _child = null;
}

async function _ensureConnected() {
  if (_initialized && _child && _child.exitCode === null) return;

  if (_initializing) return _initializing;

  _initializing = _spawnAndInit().catch((err) => {
    console.error(`[godot-mcp] Init failed: ${err.message}`);
    _cleanup();
    throw err;
  });

  try {
    await _initializing;
  } finally {
    _initializing = null;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Call a tool on the godot-mcp server.
 * @param {string} toolName — the godot-mcp tool name (e.g. 'list_projects')
 * @param {object} args — tool arguments
 * @returns {Promise<object>} — MCP-formatted response { content: [...] }
 */
export async function callGodotTool(toolName, args = {}) {
  if (!isGodotProxyEnabled()) {
    return {
      content: [{ type: 'text', text: 'Godot MCP proxy is not enabled. Configure godotMcp in the canonical Orbit config file.' }],
      isError: true,
    };
  }

  try {
    await _ensureConnected();
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Godot MCP proxy failed to connect: ${err.message}` }],
      isError: true,
    };
  }

  try {
    const result = await _sendRequest('tools/call', { name: toolName, arguments: args });
    return result;
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Godot MCP tool '${toolName}' failed: ${err.message}` }],
      isError: true,
    };
  }
}

/**
 * Shut down the godot-mcp child process gracefully.
 */
export function shutdownGodotProxy() {
  if (!_child) return;

  console.log('[godot-mcp] Shutting down proxy...');
  try {
    _child.kill('SIGTERM');
  } catch { /* best effort */ }

  // Force kill after 3 seconds if still alive
  const forceTimer = setTimeout(() => {
    if (_child && _child.exitCode === null) {
      try { _child.kill('SIGKILL'); } catch { /* best effort */ }
    }
  }, 3000);
  forceTimer.unref();

  _cleanup();
}
