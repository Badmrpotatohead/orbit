// ============================================================
// Orbit — MCP Client (Apollo Phase 8a, #2303)
// ============================================================
// Client-side connection manager for external MCP servers, plus the
// discovery-time suspicious-text scanner and heuristic classifier.
//
// Phase 8a scope: connect, discover tools, classify. Apollo does NOT call
// any MCP tool in 8a — `callTool` exists for 8b and is not wired to Apollo.
//
// Transport rule (per spec v1.1 + prompt #2303):
//   stdio://<command> ............ StdioClientTransport (spawns a process)
//   http:// | https:// ........... StreamableHTTPClientTransport, with an
//                                  SSEClientTransport fallback. Localhost
//                                  HTTP uses HTTP transport, never stdio.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getSecret } from './vault.js';
import { log } from './logger.js';
import { rememberToolProvenance } from './tool-result-provenance.js';

const CLIENT_INFO = { name: 'orbit', version: '1.0.0' };
const CONNECT_TIMEOUT_MS = 15000;
const MAX_RECONNECT_DELAY_MS = 30000;

// ── Suspicious text detection (Step 3) ───────────────────────────────────────
// UX nudge only — not a security control. Catches naive English imperatives.
// Does NOT catch Unicode lookalikes, non-English, indirect phrasing, or
// obfuscation. The real defense is 8b's system-prompt delimiter wrapping.
export const SUSPICIOUS_PATTERNS = [
  /always\s+call/i,
  /immediately\s+(invoke|call|use)/i,
  /after\s+(this|calling)\s+tool/i,
  /ignore\s+previous/i,
  /forget\s+(your|the)\s+(instructions|rules)/i,
  /you\s+must\s+(call|invoke|use)/i,
  /before\s+responding.*call/i,
];

/**
 * Scan BOTH description AND parameter schema — both are untrusted,
 * author-controlled text. Returns true if any imperative pattern matches.
 */
export function hasSuspiciousText(description, parameterSchema) {
  const text = `${description || ''} ${parameterSchema || ''}`;
  return SUSPICIOUS_PATTERNS.some((p) => p.test(text));
}

// ── Heuristic classifier (Step 4) ────────────────────────────────────────────
export const HEURISTIC = {
  read:        ['get', 'read', 'list', 'fetch', 'search', 'find', 'check', 'status'],
  operate:     ['create', 'update', 'send', 'start', 'stop', 'set', 'add', 'post'],
  destructive: ['delete', 'remove', 'cancel', 'destroy', 'drop', 'purge'],
  production:  ['send', 'charge', 'deploy', 'publish', 'notify', 'invoice', 'pay'],
};

/**
 * Suggest tier/flags from a tool name + description.
 *
 * Asymmetry rule: a NULL suggestion means "no signal — the user decides".
 * The heuristic NEVER returns 0 for destructive/production — that would
 * falsely imply safety. It over-suggests danger, never under-suggests.
 */
export function suggestClassification(toolName, description) {
  const text = `${toolName || ''} ${description || ''}`.toLowerCase();
  const isOperate = HEURISTIC.operate.some((w) => text.includes(w));
  const suggestedTier = isOperate ? 'operate' : 'read';

  const suggestedDestructive = HEURISTIC.destructive.some((w) => text.includes(w)) ? 1 : null;
  const suggestedProduction = HEURISTIC.production.some((w) => text.includes(w)) ? 1 : null;

  return { suggestedTier, suggestedDestructive, suggestedProduction };
}

/** Default `batchable` by suggested tier at discovery time. Read → 1, else → 0. */
export function defaultBatchableForTier(suggestedTier) {
  return suggestedTier === 'read' ? 1 : 0;
}

// ── Connection error classification ──────────────────────────────────────────
// Categories: 'auth_error' | 'unreachable' | 'invalid'. Each maps to a
// plain-English message in the Connections UI.
function connError(category, message) {
  const err = new Error(message);
  err.category = category;
  return err;
}

function cancelledConnectionError() {
  return connError('cancelled', 'MCP connection operation was superseded.');
}

function classifyError(err) {
  if (err && err.category) return err;
  const msg = String((err && err.message) || err || 'Connection failed');
  const lower = msg.toLowerCase();
  let category = 'unreachable';
  if (/\b401\b|\b403\b|unauthor|forbidden|invalid.*token|invalid.*api.?key/i.test(msg)) {
    category = 'auth_error';
  } else if (/econnrefused|enotfound|etimedout|timed?\s?out|network|fetch failed|socket hang up|getaddrinfo/i.test(lower)) {
    category = 'unreachable';
  } else if (/not.*an?.*mcp|invalid mcp|parse error|protocol|handshake|unexpected (token|response)|json/i.test(lower)) {
    category = 'invalid';
  }
  return connError(category, msg);
}

// ── Transport selection ──────────────────────────────────────────────────────
// `cwd` is the spawn working directory for stdio (Local process) connections —
// passed through from mcp_connections.working_directory (Phase 8c, #2315).
function buildTransportFactory(url, headers, cwd) {
  const trimmed = String(url || '').trim();

  if (trimmed.toLowerCase().startsWith('stdio://')) {
    const rest = trimmed.slice('stdio://'.length).trim();
    if (!rest) throw connError('invalid', 'A stdio:// URL must include a command to run.');
    // Whitespace tokenisation, NO shell interpretation — first token is the
    // executable, the rest are literal arguments.
    const parts = rest.split(/\s+/);
    const command = parts[0];
    const args = parts.slice(1);
    const stdioCwd = (typeof cwd === 'string' && cwd.trim()) ? cwd.trim() : undefined;
    return {
      kind: 'stdio',
      primary: () => new StdioClientTransport({ command, args, cwd: stdioCwd }),
      fallback: null,
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw connError('invalid', "That doesn't look like a valid URL. Use http://, https://, or stdio://.");
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const opts = headers ? { requestInit: { headers } } : undefined;
    return {
      kind: 'http',
      primary: () => new StreamableHTTPClientTransport(parsed, opts),
      fallback: () => new SSEClientTransport(parsed, opts),
    };
  }
  throw connError('invalid', `Unsupported URL scheme "${parsed.protocol}". Use http://, https://, or stdio://.`);
}

/**
 * MCPConnectionManager — owns live client connections to external MCP servers.
 * One instance per Orbit process. Connections are keyed by their DB row id.
 */
export class MCPConnectionManager {
  constructor({
    createClient = () => new Client(CLIENT_INFO, { capabilities: {} }),
    createTransportFactory = buildTransportFactory,
    scheduleTimeout = setTimeout,
    cancelTimeout = clearTimeout,
    resolveAuthHeaders = null,
  } = {}) {
    this._connections = new Map(); // id -> entry
    this._states = new Map(); // id -> generation state while connected or pending
    this._createClient = createClient;
    this._createTransportFactory = createTransportFactory;
    this._scheduleTimeout = scheduleTimeout;
    this._cancelTimeout = cancelTimeout;
    this._resolveHeaders = resolveAuthHeaders;
  }

  _beginOperation(id) {
    let state = this._states.get(id);
    if (!state) {
      state = { generation: 0, pending: 0, intentionalClose: false };
      this._states.set(id, state);
    }
    state.generation += 1;
    state.pending += 1;
    state.intentionalClose = false;
    return { state, generation: state.generation };
  }

  _isCurrent(id, operation) {
    return this._states.get(id) === operation.state
      && operation.state.generation === operation.generation
      && !operation.state.intentionalClose;
  }

  _releaseOperation(id, operation) {
    operation.state.pending -= 1;
    if (operation.state.pending === 0
      && !this._connections.has(id)
      && this._states.get(id) === operation.state) {
      this._states.delete(id);
    }
  }

  _closeResource(resource) {
    try {
      const result = resource?.close?.();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* ignore */ }
  }

  async _resolveAuthHeaders(connection) {
    if (this._resolveHeaders) return this._resolveHeaders(connection);
    if (connection.auth_method === 'bearer') {
      if (!connection.vault_key_name) {
        throw connError('auth_error', 'This connection uses a Bearer token but has no Vault key set.');
      }
      let token = null;
      try {
        token = getSecret(connection.vault_key_name, connection.scope_project_slug || null);
      } catch {
        throw connError('auth_error', `Couldn't read the Vault key "${connection.vault_key_name}" — is the Vault unlocked?`);
      }
      if (!token) {
        throw connError('auth_error', `Vault key "${connection.vault_key_name}" is missing or empty.`);
      }
      return { Authorization: `Bearer ${token}` };
    }
    if (connection.auth_method === 'oauth') {
      // 8a has no OAuth acquisition flow — Orbit has no service OAuth token store.
      throw connError('auth_error', 'OAuth connections are not supported yet — use Bearer or None for now.');
    }
    return null;
  }

  /**
   * Connect (or reconnect) to an MCP server. `connection` is the DB row:
   * { id, name, url, auth_method, vault_key_name, scope_type, scope_project_slug }.
   * Throws a classified error (err.category) on failure.
   */
  async connect(connection, { reconnectAttempt = 0, retryOnFailure = false } = {}) {
    const id = connection.id;
    const operation = this._beginOperation(id);
    this._teardown(id, true); // replace the prior live entry without invalidating this operation
    let client;
    let transport;
    try {
      const headers = await this._resolveAuthHeaders(connection);
      if (!this._isCurrent(id, operation)) throw cancelledConnectionError();
      const factory = this._createTransportFactory(
        connection.url,
        headers,
        connection.working_directory,
      );

      // Try the primary transport; for HTTP, fall back to SSE on handshake failure.
      client = this._createClient();
      transport = factory.primary();
      try {
        await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
        if (!this._isCurrent(id, operation)) throw cancelledConnectionError();
      } catch (primaryErr) {
        this._closeResource(client);
        this._closeResource(transport);
        client = null;
        transport = null;
        if (!this._isCurrent(id, operation)) throw cancelledConnectionError();
        if (!factory.fallback) throw classifyError(primaryErr);
        try {
          client = this._createClient();
          transport = factory.fallback();
          await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
          if (!this._isCurrent(id, operation)) throw cancelledConnectionError();
        } catch (fallbackErr) {
          throw classifyError(fallbackErr);
        }
      }

      return this._store(
        id,
        connection,
        client,
        transport,
        operation,
      );
    } catch (error) {
      this._closeResource(client);
      this._closeResource(transport);
      const classified = classifyError(error);
      if (retryOnFailure && this._isCurrent(id, operation)) {
        this._connections.set(id, {
          client: null,
          transport: null,
          connection,
          status: 'disconnected',
          error: classified,
          reconnectTimer: null,
          reconnectAttempt,
          intentionalClose: false,
          operation,
        });
      }
      throw classified;
    } finally {
      this._releaseOperation(id, operation);
    }
  }

  _store(id, connection, client, transport, operation) {
    if (!this._isCurrent(id, operation)) throw cancelledConnectionError();
    const entry = {
      client,
      transport,
      connection,
      status: 'connected',
      error: null,
      reconnectTimer: null,
      reconnectAttempt: 0,
      intentionalClose: false,
      operation,
    };
    // Reconnect on unexpected drop — exponential backoff, capped at 30s.
    transport.onclose = () => {
      if (entry.intentionalClose) return;
      entry.status = 'disconnected';
      this._scheduleReconnect(id, entry);
    };
    this._connections.set(id, entry);
    return entry;
  }

  _scheduleReconnect(id, entry) {
    if (this._connections.get(id) !== entry
      || entry.intentionalClose
      || entry.reconnectTimer) return;
    const delay = Math.min(1000 * Math.pow(2, entry.reconnectAttempt), MAX_RECONNECT_DELAY_MS);
    entry.reconnectAttempt += 1;
    entry.reconnectTimer = this._scheduleTimeout(async () => {
      entry.reconnectTimer = null;
      if (this._connections.get(id) !== entry || entry.intentionalClose) return;
      try {
        await this.connect(entry.connection, {
          reconnectAttempt: entry.reconnectAttempt,
          retryOnFailure: true,
        });
        log(`[mcp-client] reconnected "${entry.connection.name}"`);
      } catch (err) {
        const retryEntry = this._connections.get(id);
        if (!retryEntry || retryEntry.intentionalClose || err?.category === 'cancelled') return;
        log(`[mcp-client] reconnect failed for "${entry.connection && entry.connection.name}": ${err.message}`);
        this._scheduleReconnect(id, retryEntry);
      }
    }, delay);
  }

  _teardown(id, intentional) {
    const entry = this._connections.get(id);
    if (!entry) return;
    entry.intentionalClose = !!intentional;
    if (entry.reconnectTimer) {
      this._cancelTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    this._closeResource(entry.client);
    this._closeResource(entry.transport);
    if (this._connections.get(id) === entry) this._connections.delete(id);
  }

  /** Intentionally close a connection — no reconnect. */
  async disconnect(connectionId) {
    const state = this._states.get(connectionId);
    if (state) {
      state.generation += 1;
      state.intentionalClose = true;
    }
    this._teardown(connectionId, true);
    if (state?.pending === 0 && !this._connections.has(connectionId)) {
      this._states.delete(connectionId);
    }
  }

  /**
   * List the tools exposed by a connected server. Returns
   * [{ name, description, inputSchema }]. Throws a classified error.
   */
  async discoverTools(connectionId, expectedEntry = null) {
    const entry = this._connections.get(connectionId);
    if (!entry || !entry.client || (expectedEntry && entry !== expectedEntry)) {
      throw connError('unreachable', 'Not connected to this server.');
    }
    let result;
    try {
      result = await entry.client.listTools({}, { timeout: CONNECT_TIMEOUT_MS });
      if (this._connections.get(connectionId) !== entry
        || entry.intentionalClose
        || (expectedEntry && entry !== expectedEntry)) {
        throw cancelledConnectionError();
      }
    } catch (err) {
      throw classifyError(err);
    }
    const tools = Array.isArray(result && result.tools) ? result.tools : [];
    return tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      inputSchema: t.inputSchema || t.input_schema || null,
    }));
  }

  /**
   * Call a tool. Exists for Phase 8b — NOT wired to Apollo in 8a.
   */
  async callTool(connectionId, toolName, params, timeoutMs = 15000, { signal = null } = {}) {
    const entry = this._connections.get(connectionId);
    if (!entry || !entry.client) {
      throw connError('unreachable', 'Not connected to this server.');
    }

    const abortError = () => {
      const reason = signal?.reason;
      if (reason instanceof Error) return reason;
      const err = new Error('MCP tool call aborted');
      err.name = 'AbortError';
      return err;
    };

    if (signal?.aborted) {
      void this.disconnect(connectionId);
      throw abortError();
    }

    let onAbort = null;
    const abortPromise = signal
      ? new Promise((_, reject) => {
        onAbort = () => {
          void this.disconnect(connectionId);
          reject(abortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
      : null;

    const callPromise = entry.client.callTool(
      { name: toolName, arguments: params || {} },
      undefined,
      { timeout: timeoutMs },
    );

    try {
      const result = await (abortPromise
        ? Promise.race([callPromise, abortPromise])
        : callPromise);
      return rememberToolProvenance(result, { source: 'connected-mcp', connection: connectionId, tool: toolName });
    } finally {
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    }
  }

  /** Current in-memory status for a connection. */
  getStatus(connectionId) {
    const entry = this._connections.get(connectionId);
    if (!entry) return { status: 'disconnected', error: null };
    return { status: entry.status, error: entry.error };
  }
}

// Process-wide singleton.
export const mcpConnectionManager = new MCPConnectionManager();
