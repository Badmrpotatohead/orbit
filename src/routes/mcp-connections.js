// ── Apollo Phase 8a — MCP Connections API (#2303) ────────────────────────────
// Mounts /api/mcp/* routes: connection CRUD, async tool discovery, and tool
// classification. All routes are localhost-only. Phase 8a deliverable is a
// working Connections tab — Apollo cannot call any MCP tool yet (that is 8b).
//
// Persistence: queue.db tables mcp_connections, mcp_tools,
// mcp_tool_classifications, mcp_classification_history (see src/queue.js).

import express from 'express';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { statSync, openSync, readSync, closeSync } from 'node:fs';
import { getDb } from '../queue.js';
import { listSecrets } from '../vault.js';
import { log, getLogPath } from '../logger.js';
import {
  mcpConnectionManager,
  hasSuspiciousText,
  suggestClassification,
  defaultBatchableForTier,
} from '../mcp-client.js';
import { invalidateMCPBindingCache } from '../apollo/bindings/mcp-registry.js';
import {
  createMcpDiscoveryCoordinator,
  getMcpConnectionCounts,
} from '../mcp-discovery.js';
// Apollo Phase 9a (#2320) — Sivants-curated Connections Gallery bundles.
import { SIVANTS_GALLERY, getBundleById, getBundleTool } from '../mcp-gallery.js';
// Apollo Phase 8c (#2315) — the Developer-tab test endpoint reuses 8b's pure
// envelope helpers (no logging side-effects) and the debug-logging flag.
import {
  processMCPContentBlocks,
  classifyTransportError,
  setMcpDebugLogging,
  isMcpDebugLogging,
  formatDebugParams,
} from '../apollo/bindings/mcp-adapter.js';

const MCP_CONNECTION_ERROR = { error: 'auth_failed', message: 'Authentication failed. Please verify your credentials and try again.' };

function mcpConnectionError(extra = {}) {
  return { ...extra, ...MCP_CONNECTION_ERROR };
}

// ── Apollo Phase 8b (#2310) ──────────────────────────────────────────────────
// Drop Apollo's session-scoped MCP binding cache after any classification or
// connection write so a newly enabled/disabled tool is live on the next turn.
// A global-scope change clears every session (pass null); a project-scope
// change clears only that project's sessions.
function invalidateForConn(conn) {
  if (!conn) { invalidateMCPBindingCache(null); return; }
  invalidateMCPBindingCache(conn.scope_type === 'global' ? null : conn.scope_project_slug);
}

// Connection status refresh throttle — at most one refresh per connection per
// 60s on panel open (Phase 8b Step 8). Keyed by connection id.
const _lastStatusCheck = new Map();
const STATUS_CACHE_TTL_MS = 60_000;

/**
 * Sync the live MCPConnectionManager status into the DB for any connection
 * whose status was last checked more than 60s ago. Non-blocking — never
 * awaited, never blocks the panel-open response.
 */
function refreshConnectionStatuses(connections) {
  const now = Date.now();
  const stale = connections.filter((c) => {
    const last = _lastStatusCheck.get(c.id);
    return !last || (now - last) > STATUS_CACHE_TTL_MS;
  });
  if (stale.length === 0) return;
  setImmediate(() => {
    const db = getDb();
    for (const c of stale) {
      _lastStatusCheck.set(c.id, Date.now());
      try {
        const live = mcpConnectionManager.getStatus(c.id);
        // Only reflect a confident live verdict; never overwrite a richer
        // discovery-time status (auth_error / invalid) with a generic one.
        if (live && live.status === 'connected' && c.status !== 'connected') {
          db.prepare(`UPDATE mcp_connections SET status = 'connected', updated_at = ? WHERE id = ?`)
            .run(new Date().toISOString(), c.id);
        } else if (live && live.status === 'disconnected' && c.status === 'connected') {
          db.prepare(`UPDATE mcp_connections SET status = 'unreachable', updated_at = ? WHERE id = ?`)
            .run(new Date().toISOString(), c.id);
        }
      } catch { /* best-effort status sync */ }
    }
  });
}

const TIERS = ['read', 'queue', 'operate', 'build', 'generate'];
const AUTH_METHODS = ['none', 'bearer', 'oauth'];
const NAME_RE = /^[A-Za-z0-9_-]+$/;
const jsonBody = express.json({ limit: '256kb' });
const GITHUB_IMPORT_TIMEOUT_MS = 10000;
const GITHUB_IMPORT_UA = 'Orbit-App-Importer';
const GITHUB_BUNDLE_PATHS = ['mcp-bundle.json', '.orbit/mcp-bundle.json', 'orbit/mcp-bundle.json'];
const GITHUB_BRANCHES = ['main', 'master'];

// Phase 8c (#2315): characters that would let a "Local process" command string
// reach a shell. Tokenisation is whitespace-only with NO shell interpretation —
// any of these characters is rejected outright. Covers ;  &  &&  |  ||  >  >>
// <  $  backtick  and newlines.
const SHELL_META_RE = /[;&|<>$`\r\n]/;
const LOG_TAIL_BYTES = 256 * 1024;   // first /api/mcp/logs read tails this much

const nowIso = () => new Date().toISOString();

// ── Developer-tab MCP preferences (Phase 8c, #2315) ──────────────────────────
// A tiny key/value store in queue.db (mcp_dev_prefs): the debug-logging toggle
// and per-tool "don't ask again" test-confirmation dismissals.
function getDevPref(db, key) {
  const row = db.prepare(`SELECT value FROM mcp_dev_prefs WHERE key = ?`).get(key);
  return row ? row.value : null;
}
function setDevPref(db, key, value) {
  db.prepare(
    `INSERT INTO mcp_dev_prefs (key, value, updated_at) VALUES (?,?,?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, nowIso());
}

/**
 * Emit an [apollo-mcp-test] audit line. Used ONLY by the Developer-tab test
 * endpoint — never [apollo-mcp], so a test call is never mistaken for a real
 * Apollo tool call. Each call writes a fresh line (Retry → a new entry).
 * Debug mode appends the redacted parameter shape (types only, never values).
 */
function logMcpTest(fullName, status, meta = {}) {
  const parts = ['[apollo-mcp-test]', String(fullName), `status=${status}`];
  if (meta.truncated !== undefined) parts.push(`truncated=${!!meta.truncated}`);
  const durMs = typeof meta.durationMs === 'number' ? meta.durationMs : 0;
  parts.push(`duration=${(durMs / 1000).toFixed(1)}s`);
  if (isMcpDebugLogging() && meta.params !== undefined) {
    parts.push(`params=${formatDebugParams(meta.params)}`);
  }
  log(parts.join(' '));
}

// ── Small helpers ────────────────────────────────────────────────────────────

function isRemoteUrl(url) {
  const t = String(url || '').trim().toLowerCase();
  if (t.startsWith('stdio://')) return false;
  try {
    const host = new URL(t).hostname.replace(/^\[|\]$/g, '');
    return !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost'));
  } catch {
    return true;
  }
}

function toBoolInt(v) {
  if (v === null || v === undefined) return null;
  return v ? 1 : 0;
}

function normalizeGithubRepoUrl(repoUrl) {
  let u;
  try {
    u = new URL(String(repoUrl || '').trim());
  } catch {
    const err = new Error('Paste a GitHub repository URL.');
    err.code = 'not_github';
    throw err;
  }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') {
    const err = new Error('Only https://github.com/{owner}/{repo} URLs can be imported.');
    err.code = 'not_github';
    throw err;
  }
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 2) {
    const err = new Error('GitHub URL must include an owner and repository.');
    err.code = 'not_github';
    throw err;
  }
  const owner = parts[0];
  let repo = parts[1].replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    const err = new Error('GitHub owner or repository name is invalid.');
    err.code = 'not_github';
    throw err;
  }
  return {
    owner,
    repo,
    repoUrl: `https://github.com/${owner}/${repo}`,
  };
}

function ensureImportRateLimit(db) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS mcp_gallery_import_rate_limits (
      key TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (key, window_start)
    )`,
  );
}

function checkGalleryImportRateLimit(db) {
  ensureImportRateLimit(db);
  const now = Date.now();
  const windowStart = Math.floor(now / 60000) * 60000;
  db.prepare(`DELETE FROM mcp_gallery_import_rate_limits WHERE window_start < ?`).run(windowStart - 120000);
  const key = 'github-import:local-instance';
  const row = db.prepare(
    `SELECT count FROM mcp_gallery_import_rate_limits WHERE key = ? AND window_start = ?`,
  ).get(key, windowStart);
  if (row && row.count >= 10) return false;
  db.prepare(
    `INSERT INTO mcp_gallery_import_rate_limits (key, window_start, count, updated_at)
     VALUES (?,?,1,?)
     ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at`,
  ).run(key, windowStart, nowIso());
  return true;
}

function isPrivateIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const p = ip.split('.').map((n) => Number(n));
    return p[0] === 10
      || p[0] === 127
      || (p[0] === 172 && p[1] >= 16 && p[1] <= 31)
      || (p[0] === 192 && p[1] === 168)
      || (p[0] === 169 && p[1] === 254)
      || p[0] === 0;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:');
  }
  return false;
}

async function assertExternalHttpsUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    const err = new Error('serverUrl must be a valid HTTPS URL.');
    err.code = 'schema_error';
    throw err;
  }
  if (u.protocol !== 'https:') {
    const err = new Error('serverUrl must use HTTPS.');
    err.code = 'schema_error';
    throw err;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || isPrivateIp(host)) {
    const err = new Error('serverUrl must be an external HTTPS URL.');
    err.code = 'schema_error';
    throw err;
  }
  try {
    const addresses = await lookup(host, { all: true });
    if (addresses.some((a) => isPrivateIp(a.address))) {
      const err = new Error('serverUrl resolves to an internal or local network address.');
      err.code = 'schema_error';
      throw err;
    }
  } catch (err) {
    if (err && err.code === 'schema_error') throw err;
    const e = new Error('Could not verify serverUrl DNS.');
    e.code = 'network_error';
    throw e;
  }
}

function rejectUnexpectedKeys(obj, allowed, path) {
  for (const key of Object.keys(obj || {})) {
    if (!allowed.includes(key)) {
      const err = new Error(`${path} contains unexpected field "${key}".`);
      err.code = 'schema_error';
      throw err;
    }
  }
}

function requireString(obj, key, path) {
  if (typeof obj[key] !== 'string' || !obj[key].trim()) {
    const err = new Error(`${path}.${key} is required.`);
    err.code = 'schema_error';
    throw err;
  }
  obj[key] = obj[key].trim();
}

async function validateCommunityBundle(input, repoUrl) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const err = new Error('mcp-bundle.json must contain a JSON object.');
    err.code = 'schema_error';
    throw err;
  }
  const allowedBundleKeys = [
    'id', 'version', 'displayName', 'description', 'category', 'verifiedBadge',
    'serverName', 'serverUrl', 'authMethod', 'altAuthMethod', 'oauthNote',
    'vaultKeyLabel', 'vaultKeyHint', 'tools',
  ];
  rejectUnexpectedKeys(input, allowedBundleKeys, 'bundle');
  const bundle = { ...input };
  for (const key of ['version', 'displayName', 'description', 'category', 'serverName', 'serverUrl', 'authMethod']) {
    requireString(bundle, key, 'bundle');
  }
  if (bundle.id !== undefined && typeof bundle.id !== 'string') {
    const err = new Error('bundle.id must be a string when provided.');
    err.code = 'schema_error';
    throw err;
  }
  if (!NAME_RE.test(bundle.serverName) || bundle.serverName.toLowerCase().startsWith('orbit')) {
    const err = new Error('bundle.serverName must use letters, numbers, hyphens, or underscores and cannot start with orbit.');
    err.code = 'schema_error';
    throw err;
  }
  if (!AUTH_METHODS.includes(bundle.authMethod) || (bundle.altAuthMethod !== undefined && bundle.altAuthMethod !== null && !AUTH_METHODS.includes(bundle.altAuthMethod))) {
    const err = new Error('bundle auth method is invalid.');
    err.code = 'schema_error';
    throw err;
  }
  await assertExternalHttpsUrl(bundle.serverUrl);
  if (!Array.isArray(bundle.tools) || bundle.tools.length === 0) {
    const err = new Error('bundle.tools must include at least one tool.');
    err.code = 'schema_error';
    throw err;
  }
  const suspiciousTools = [];
  const heuristicWarnings = [];
  bundle.tools = bundle.tools.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const err = new Error(`bundle.tools[${idx}] must be an object.`);
      err.code = 'schema_error';
      throw err;
    }
    rejectUnexpectedKeys(raw, ['toolName', 'tier', 'affectsProduction', 'destructive', 'batchable'], `bundle.tools[${idx}]`);
    const t = { ...raw };
    requireString(t, 'toolName', `bundle.tools[${idx}]`);
    if (!TIERS.includes(t.tier)) {
      const err = new Error(`${t.toolName} has an invalid tier.`);
      err.code = 'schema_error';
      throw err;
    }
    for (const key of ['affectsProduction', 'destructive', 'batchable']) {
      if (typeof t[key] !== 'boolean' && t[key] !== 0 && t[key] !== 1) {
        const err = new Error(`${t.toolName}.${key} must be boolean-like.`);
        err.code = 'schema_error';
        throw err;
      }
      t[key] = t[key] ? 1 : 0;
    }
    const suspicious = hasSuspiciousText(t.toolName, '');
    if (suspicious) suspiciousTools.push(t.toolName);
    const h = suggestClassification(t.toolName, '');
    const warning = {
      toolName: t.toolName,
      declaredTier: t.tier,
      suggestedTier: h.suggestedTier,
      declaredAffectsProduction: t.affectsProduction ? 1 : 0,
      suggestedAffectsProduction: h.suggestedProduction,
      declaredDestructive: t.destructive ? 1 : 0,
      suggestedDestructive: h.suggestedDestructive,
    };
    if (warning.declaredTier !== warning.suggestedTier
      || (warning.suggestedAffectsProduction === 1 && warning.declaredAffectsProduction !== 1)
      || (warning.suggestedDestructive === 1 && warning.declaredDestructive !== 1)) {
      heuristicWarnings.push(warning);
    }
    return t;
  });
  const suspiciousDescriptions = [
    ['description', bundle.description],
    ['oauthNote', bundle.oauthNote],
    ['vaultKeyLabel', bundle.vaultKeyLabel],
    ['vaultKeyHint', bundle.vaultKeyHint],
  ].filter(([, value]) => typeof value === 'string' && hasSuspiciousText(value, ''));
  for (const [field] of suspiciousDescriptions) suspiciousTools.push(`bundle.${field}`);
  return {
    bundle: {
      ...bundle,
      id: repoUrl,
      verifiedBadge: false,
      communityBundle: true,
      altAuthMethod: bundle.altAuthMethod ?? null,
      oauthNote: bundle.oauthNote ?? null,
      vaultKeyLabel: bundle.vaultKeyLabel ?? null,
      vaultKeyHint: bundle.vaultKeyHint ?? null,
    },
    suspiciousTools,
    heuristicWarnings,
  };
}

async function fetchCommunityBundle(normalized) {
  let lastNetworkError = null;
  for (const branch of GITHUB_BRANCHES) {
    for (const path of GITHUB_BUNDLE_PATHS) {
      const rawUrl = `https://raw.githubusercontent.com/${normalized.owner}/${normalized.repo}/${branch}/${path}`;
      let res;
      try {
        res = await fetch(rawUrl, {
          headers: { 'User-Agent': GITHUB_IMPORT_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(GITHUB_IMPORT_TIMEOUT_MS),
        });
      } catch (err) {
        lastNetworkError = err;
        continue;
      }
      if (res.status === 404) continue;
      if (!res.ok) {
        const err = new Error(`GitHub returned ${res.status}.`);
        err.code = 'network_error';
        throw err;
      }
      let parsed;
      try {
        parsed = await res.json();
      } catch {
        const err = new Error('mcp-bundle.json is not valid JSON.');
        err.code = 'invalid_json';
        throw err;
      }
      return { parsed, fetchedFrom: rawUrl };
    }
  }
  if (lastNetworkError && lastNetworkError.name === 'TimeoutError') {
    const err = new Error('GitHub request timed out.');
    err.code = 'network_error';
    throw err;
  }
  const err = new Error('No mcp-bundle.json found in this repository.');
  err.code = 'not_found';
  throw err;
}

/** Live tool counts for a connection (non-deleted tools only). */
function connectionCounts(db, conn) {
  return getMcpConnectionCounts(db, conn);
}

/** Resolve a tool row id → { tool, conn, cls }. cls is created if absent. */
function resolveTool(db, toolId) {
  const tool = db.prepare(`SELECT * FROM mcp_tools WHERE id = ?`).get(toolId);
  if (!tool) return null;
  const conn = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(tool.connection_id);
  if (!conn) return null;
  let cls = db.prepare(
    `SELECT * FROM mcp_tool_classifications
     WHERE connection_name = ? AND scope_type = ? AND scope_project_slug IS ? AND tool_name = ?`,
  ).get(conn.name, conn.scope_type, conn.scope_project_slug, tool.tool_name);
  if (!cls) {
    const { suggestedTier, suggestedDestructive, suggestedProduction } =
      suggestClassification(tool.tool_name, tool.description);
    db.prepare(
      `INSERT INTO mcp_tool_classifications
        (id, connection_name, scope_type, scope_project_slug, tool_name, tier,
         affects_production, destructive, batchable, enabled, classified,
         suggested_tier, suggested_affects_production, suggested_destructive)
       VALUES (?,?,?,?,?,NULL,NULL,NULL,?,0,0,?,?,?)`,
    ).run(
      randomUUID(), conn.name, conn.scope_type, conn.scope_project_slug, tool.tool_name,
      defaultBatchableForTier(suggestedTier), suggestedTier, suggestedProduction, suggestedDestructive,
    );
    cls = db.prepare(
      `SELECT * FROM mcp_tool_classifications
       WHERE connection_name = ? AND scope_type = ? AND scope_project_slug IS ? AND tool_name = ?`,
    ).get(conn.name, conn.scope_type, conn.scope_project_slug, tool.tool_name);
  }
  return { tool, conn, cls };
}

function recordHistory(db, conn, toolName, field, oldVal, newVal) {
  db.prepare(
    `INSERT INTO mcp_classification_history
      (connection_name, scope_type, scope_project_slug, tool_name, field, old_value, new_value, changed_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    conn.name, conn.scope_type, conn.scope_project_slug, toolName, field,
    oldVal === null || oldVal === undefined ? null : String(oldVal),
    newVal === null || newVal === undefined ? null : String(newVal),
    nowIso(),
  );
}

// ── Route mount ──────────────────────────────────────────────────────────────

export function mountMcpConnectionsRoutes({ app, requireLocalhost, publishEvent }) {
  const guard = requireLocalhost || ((_req, _res, next) => next());
  const discovery = createMcpDiscoveryCoordinator({
    getDatabase: getDb,
    connectionManager: mcpConnectionManager,
    invalidateConnection: invalidateForConn,
    publishEvent,
    writeLog: log,
  });

  // GET /api/mcp/connections — list all with live counts.
  app.get('/api/mcp/connections', guard, (_req, res) => {
    try {
      const db = getDb();
      const rows = db.prepare(`SELECT * FROM mcp_connections ORDER BY created_at DESC`).all();
      const connections = rows.map((c) => ({ ...c, ...connectionCounts(db, c) }));
      refreshConnectionStatuses(rows); // non-blocking; throttled 60s/connection
      res.json({ connections });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/connections — add a connection + trigger async discovery.
  app.post('/api/mcp/connections', guard, jsonBody, (req, res) => {
    try {
      const db = getDb();
      const body = req.body || {};
      const name = String(body.name || '').trim();
      const connectionType = String(body.connection_type || '').trim().toLowerCase();
      // A "Local process" connection is a spawned command, not a URL.
      const isProcess = connectionType === 'process' || (!body.url && !!body.command);
      let url = String(body.url || '').trim();
      let authMethod = String(body.auth_method || '').trim();
      const scopeType = String(body.scope_type || '').trim();
      let scopeSlug = body.scope_project_slug ? String(body.scope_project_slug).trim() : null;
      const vaultKeyName = body.vault_key_name ? String(body.vault_key_name).trim() : null;
      const ackNoAuth = body.ack_no_auth === true;
      let workingDirectory = null;

      // Name validation.
      if (!name) return res.status(400).json({ error: 'name_required', message: 'A server name is required.' });
      if (name.length > 64 || !NAME_RE.test(name)) {
        return res.status(400).json({ error: 'name_invalid', message: 'Use only letters, numbers, hyphens and underscores (max 64 characters).' });
      }
      if (name.toLowerCase() === 'orbit') {
        return res.status(400).json({ error: 'name_reserved', message: '"orbit" is reserved — it collides with Orbit\'s own tool namespace.' });
      }

      // Local process (stdio) connection — derive a stdio:// URL from the
      // command, force auth to None, and resolve the working directory. The
      // command is whitespace-tokenised with NO shell — shell metacharacters
      // are rejected here, the server-side gate (the UI also validates).
      if (isProcess) {
        const command = String(body.command || '').trim();
        if (!command) {
          return res.status(400).json({ error: 'command_required', message: 'Enter a command to run.' });
        }
        if (SHELL_META_RE.test(command)) {
          return res.status(400).json({ error: 'command_shell_chars', message: 'Shell characters are not allowed in commands.' });
        }
        url = `stdio://${command}`;
        authMethod = 'none';
        workingDirectory = body.working_directory ? String(body.working_directory).trim() : '';
        if (!workingDirectory) workingDirectory = homedir();
      }

      if (!url) return res.status(400).json({ error: 'url_required', message: 'A server URL is required.' });
      if (!AUTH_METHODS.includes(authMethod)) {
        return res.status(400).json({ error: 'auth_invalid', message: 'Auth method must be none, bearer or oauth.' });
      }
      if (scopeType !== 'global' && scopeType !== 'project') {
        return res.status(400).json({ error: 'scope_invalid', message: 'Scope must be global or project.' });
      }
      if (scopeType === 'global') scopeSlug = null;
      if (scopeType === 'project' && !scopeSlug) {
        return res.status(400).json({ error: 'scope_project_required', message: 'Choose a project for a project-scoped connection.' });
      }

      // Bearer — the referenced Vault key MUST exist before we save the row.
      if (authMethod === 'bearer') {
        if (!vaultKeyName) {
          return res.status(400).json({ error: 'vault_key_required', message: 'Choose a Vault key for the Bearer token.' });
        }
        let secrets;
        try {
          secrets = listSecrets();
        } catch {
          return res.status(400).json({ error: 'vault_unavailable', message: 'Couldn\'t verify the Vault key — unlock the Vault and try again.' });
        }
        const exists = secrets.some((s) => String(s.service || '') === vaultKeyName);
        if (!exists) {
          return res.status(400).json({ error: 'vault_key_missing', message: `No Vault key named "${vaultKeyName}" — add it to the Vault first.` });
        }
      }

      // Remote + no auth — require the explicit acknowledgment. Localhost exempt.
      if (authMethod === 'none' && isRemoteUrl(url) && !ackNoAuth) {
        return res.status(400).json({ error: 'ack_required', message: 'This remote server has no authentication — confirm you understand before connecting.' });
      }

      // Same URL must not be connected in both global and project scope.
      const otherScopeRows = db.prepare(
        `SELECT name, scope_type FROM mcp_connections WHERE url = ? AND scope_type != ?`,
      ).all(url, scopeType);
      if (otherScopeRows.length > 0) {
        const other = otherScopeRows[0];
        return res.status(409).json({
          error: 'scope_conflict',
          message: other.scope_type === 'global'
            ? 'This server is already connected globally. Remove the global connection first, or use a different server.'
            : 'This server is already connected for a project. Remove that connection first, or use a different server.',
        });
      }

      // Name unique within scope.
      const dup = db.prepare(
        `SELECT id FROM mcp_connections WHERE name = ? AND scope_type = ? AND scope_project_slug IS ?`,
      ).get(name, scopeType, scopeSlug);
      if (dup) {
        return res.status(409).json({ error: 'name_taken', message: `A connection named "${name}" already exists in this scope.` });
      }

      const id = randomUUID();
      const now = nowIso();
      db.prepare(
        `INSERT INTO mcp_connections
          (id, name, url, scope_type, scope_project_slug, auth_method, vault_key_name,
           oauth_token_ref, working_directory, status, tool_count, enabled_count, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,NULL,?,'discovering',0,0,?,?)`,
      ).run(id, name, url, scopeType, scopeSlug, authMethod, vaultKeyName, workingDirectory, now, now);

      res.status(202).json({ id, status: 'discovering' });
      discovery.run(id).catch((err) => log(`[mcp] runDiscovery error: ${err.message}`));
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // DELETE /api/mcp/connections/:id — remove. Classifications are RETAINED.
  app.delete('/api/mcp/connections/:id', guard, (req, res) => {
    try {
      const db = getDb();
      const conn = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(req.params.id);
      if (!conn) return res.status(404).json({ error: 'not_found' });
      discovery.cancel(conn.id);
      mcpConnectionManager.disconnect(conn.id).catch(() => {});
      // queue.db has foreign_keys OFF — delete tool rows explicitly. The
      // mcp_tool_classifications rows are deliberately NOT deleted.
      db.prepare(`DELETE FROM mcp_tools WHERE connection_id = ?`).run(conn.id);
      db.prepare(`DELETE FROM mcp_connections WHERE id = ?`).run(conn.id);
      _lastStatusCheck.delete(conn.id);
      invalidateForConn(conn); // its tools must leave the Apollo binding surface
      log(`[mcp] removed connection "${conn.name}" (classifications retained)`);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/connections/:id/refresh — re-discover tools.
  app.post('/api/mcp/connections/:id/refresh', guard, (req, res) => {
    try {
      const db = getDb();
      const conn = db.prepare(`SELECT id FROM mcp_connections WHERE id = ?`).get(req.params.id);
      if (!conn) return res.status(404).json({ error: 'not_found' });
      res.status(202).json({ id: conn.id, status: 'discovering' });
      discovery.run(conn.id).catch((err) => log(`[mcp] refresh error: ${err.message}`));
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // GET /api/mcp/connections/:id/tools — tools with classification state.
  app.get('/api/mcp/connections/:id/tools', guard, (req, res) => {
    try {
      const db = getDb();
      const conn = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(req.params.id);
      if (!conn) return res.status(404).json({ error: 'not_found' });
      const toolRows = db.prepare(
        `SELECT * FROM mcp_tools WHERE connection_id = ? ORDER BY deleted ASC, tool_name ASC`,
      ).all(conn.id);
      const clsStmt = db.prepare(
        `SELECT * FROM mcp_tool_classifications
         WHERE connection_name = ? AND scope_type = ? AND scope_project_slug IS ? AND tool_name = ?`,
      );
      // Phase 9a (#2320): for a bundle-installed connection, mark each tool with
      // its bundle provenance — 'verified' (still matches the Sivants pre-fill),
      // 'modified' (the user has overridden the pre-fill), or null (not a bundle
      // tool — e.g. a tool the server added after install). Lets the UI render
      // the blue "Verified by Sivants" badge instead of the amber heuristic chip.
      const bundle = conn.installed_from_bundle_id ? getBundleById(conn.installed_from_bundle_id) : null;
      const isCommunityBundle = !!conn.installed_from_bundle_id
        && /^https:\/\/github\.com\/[^/]+\/[^/]+$/i.test(conn.installed_from_bundle_id)
        && !bundle;
      const tools = toolRows.map((t) => {
        const cls = clsStmt.get(conn.name, conn.scope_type, conn.scope_project_slug, t.tool_name) || {};
        let bundleState = null;
        const bt = bundle ? getBundleTool(bundle, t.tool_name) : null;
        if (bt) {
          const matches = (cls.tier ?? null) === bt.tier
            && (cls.affects_production ?? 0) === (bt.affectsProduction ? 1 : 0)
            && (cls.destructive ?? 0) === (bt.destructive ? 1 : 0)
            && (cls.batchable ?? 0) === (bt.batchable ? 1 : 0);
          bundleState = matches ? 'verified' : 'modified';
        } else if (isCommunityBundle) {
          bundleState = 'community';
        }
        return {
          id: t.id,
          tool_name: t.tool_name,
          full_name: t.full_name,
          description: t.description,
          parameter_schema: t.parameter_schema,
          has_suspicious_text: t.has_suspicious_text,
          deleted: t.deleted,
          max_result_kb: t.max_result_kb,
          bundle_state: bundleState,
          classification: {
            tier: cls.tier ?? null,
            affects_production: cls.affects_production ?? null,
            destructive: cls.destructive ?? null,
            batchable: cls.batchable ?? null,
            enabled: cls.enabled ?? 0,
            classified: cls.classified ?? 0,
            suggested_tier: cls.suggested_tier ?? null,
            suggested_affects_production: cls.suggested_affects_production ?? null,
            suggested_destructive: cls.suggested_destructive ?? null,
          },
        };
      });
      res.json({ connection: { ...conn, ...connectionCounts(db, conn) }, tools });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/connections/:id/suggest-read-unclassified — bulk hint.
  // Sets suggested_tier='read' on every UNCLASSIFIED tool. Never confirms or
  // enables anything.
  app.post('/api/mcp/connections/:id/suggest-read-unclassified', guard, (req, res) => {
    try {
      const db = getDb();
      const conn = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(req.params.id);
      if (!conn) return res.status(404).json({ error: 'not_found' });
      const result = db.prepare(
        `UPDATE mcp_tool_classifications SET suggested_tier = 'read'
         WHERE connection_name = ? AND scope_type = ? AND scope_project_slug IS ?
           AND classified = 0
           AND tool_name IN (SELECT tool_name FROM mcp_tools WHERE connection_id = ? AND deleted = 0)`,
      ).run(conn.name, conn.scope_type, conn.scope_project_slug, conn.id);
      res.json({ ok: true, updated: result.changes });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // PATCH /api/mcp/tools/:id — update classification. Records every changed
  // field to history, atomically. Never touches `enabled`.
  app.patch('/api/mcp/tools/:id', guard, jsonBody, (req, res) => {
    try {
      const db = getDb();
      const ctx = resolveTool(db, req.params.id);
      if (!ctx) return res.status(404).json({ error: 'not_found' });
      const { conn, tool, cls } = ctx;
      const body = req.body || {};

      const changes = [];
      if ('tier' in body) {
        const tier = body.tier === null ? null : String(body.tier);
        if (tier !== null && !TIERS.includes(tier)) {
          return res.status(400).json({ error: 'tier_invalid', message: 'Unknown tier.' });
        }
        if (tier !== cls.tier) changes.push(['tier', cls.tier, tier]);
      }
      for (const field of ['affects_production', 'destructive', 'batchable']) {
        if (field in body) {
          const next = toBoolInt(body[field]);
          if (next !== (cls[field] ?? null)) changes.push([field, cls[field] ?? null, next]);
        }
      }
      if ('classified' in body) {
        const next = body.classified ? 1 : 0;
        if (next !== cls.classified) changes.push(['classified', cls.classified, next]);
      }

      if (changes.length === 0) {
        return res.json({ ok: true, classification: cls });
      }

      const apply = db.transaction(() => {
        for (const [field, oldVal, newVal] of changes) {
          recordHistory(db, conn, tool.tool_name, field, oldVal, newVal);
          db.prepare(`UPDATE mcp_tool_classifications SET ${field} = ? WHERE id = ?`).run(newVal, cls.id);
        }
      });
      apply();
      invalidateForConn(conn); // classification change — re-read on next Apollo turn

      const updated = db.prepare(`SELECT * FROM mcp_tool_classifications WHERE id = ?`).get(cls.id);
      res.json({ ok: true, classification: updated });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/tools/:id/enable — 400 if not yet classified.
  app.post('/api/mcp/tools/:id/enable', guard, (req, res) => {
    try {
      const db = getDb();
      const ctx = resolveTool(db, req.params.id);
      if (!ctx) return res.status(404).json({ error: 'not_found' });
      const { conn, tool, cls } = ctx;
      if (!cls.classified) {
        return res.status(400).json({ error: 'not_classified', message: 'Confirm the classification before enabling this tool.' });
      }
      if (!cls.enabled) {
        const apply = db.transaction(() => {
          recordHistory(db, conn, tool.tool_name, 'enabled', cls.enabled, 1);
          db.prepare(`UPDATE mcp_tool_classifications SET enabled = 1 WHERE id = ?`).run(cls.id);
        });
        apply();
        invalidateForConn(conn); // tool is now live for Apollo
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/tools/:id/disable.
  app.post('/api/mcp/tools/:id/disable', guard, (req, res) => {
    try {
      const db = getDb();
      const ctx = resolveTool(db, req.params.id);
      if (!ctx) return res.status(404).json({ error: 'not_found' });
      const { conn, tool, cls } = ctx;
      if (cls.enabled) {
        const apply = db.transaction(() => {
          recordHistory(db, conn, tool.tool_name, 'enabled', cls.enabled, 0);
          db.prepare(`UPDATE mcp_tool_classifications SET enabled = 0 WHERE id = ?`).run(cls.id);
        });
        apply();
        invalidateForConn(conn); // tool removed from the Apollo binding surface
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // GET /api/mcp/tools/:id/history — classification audit trail.
  app.get('/api/mcp/tools/:id/history', guard, (req, res) => {
    try {
      const db = getDb();
      const ctx = resolveTool(db, req.params.id);
      if (!ctx) return res.status(404).json({ error: 'not_found' });
      const { conn, tool } = ctx;
      const history = db.prepare(
        `SELECT field, old_value, new_value, changed_at FROM mcp_classification_history
         WHERE connection_name = ? AND scope_type = ? AND scope_project_slug IS ? AND tool_name = ?
         ORDER BY changed_at DESC, id DESC`,
      ).all(conn.name, conn.scope_type, conn.scope_project_slug, tool.tool_name);
      res.json({ history });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // ── Apollo Phase 9a (#2320) — Connections Gallery ──────────────────────────

  // GET /api/mcp/gallery — the Sivants-curated bundle catalogue. Static; the UI
  // cross-references the connections list to know which bundles are installed.
  app.get('/api/mcp/gallery', guard, (_req, res) => {
    try {
      res.json({ gallery: SIVANTS_GALLERY });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/gallery/import/preview — fetch and validate a community
  // mcp-bundle.json from a GitHub repository before any install is allowed.
  app.post('/api/mcp/gallery/import/preview', guard, jsonBody, async (req, res) => {
    try {
      const db = getDb();
      if (!checkGalleryImportRateLimit(db)) {
        return res.status(429).json({ error: 'rate_limited', message: 'Too many imports. Try again in a minute.' });
      }
      const normalized = normalizeGithubRepoUrl((req.body || {}).repoUrl);
      const fetched = await fetchCommunityBundle(normalized);
      const validated = await validateCommunityBundle(fetched.parsed, normalized.repoUrl);
      res.json({
        ok: true,
        repoUrl: normalized.repoUrl,
        fetchedFrom: fetched.fetchedFrom,
        bundle: validated.bundle,
        suspiciousTools: validated.suspiciousTools,
        heuristicWarnings: validated.heuristicWarnings,
      });
    } catch (err) {
      const code = err && err.code ? err.code : 'network_error';
      const status = code === 'rate_limited' ? 429
        : code === 'not_github' || code === 'schema_error' || code === 'invalid_json' ? 400
          : code === 'not_found' ? 404
            : 502;
      res.status(status).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/gallery/:bundleId/install — install a bundle as a new
  // connection. Bundles install at GLOBAL scope under their canonical server
  // name. The connection lands in `pending_auth` (no credentials yet) and tool
  // classifications are PRE-FILLED but never confirmed or enabled — the user
  // still reviews each one. A name clash never overwrites: it returns a typed
  // conflict instead.
  app.post('/api/mcp/gallery/:bundleId/install', guard, jsonBody, async (req, res) => {
    try {
      const db = getDb();
      let bundle = getBundleById(req.params.bundleId);
      let communityRepoUrl = null;
      if (!bundle && req.body && req.body.bundle && req.body.repoUrl) {
        const normalized = normalizeGithubRepoUrl(req.body.repoUrl);
        const validated = await validateCommunityBundle(req.body.bundle, normalized.repoUrl);
        bundle = validated.bundle;
        communityRepoUrl = normalized.repoUrl;
      }
      if (!bundle) {
        return res.status(404).json({ error: 'bundle_not_found', message: 'Unknown gallery bundle.' });
      }

      // Name conflict — a global connection already uses the canonical name.
      const existing = db.prepare(
        `SELECT id, installed_from_bundle_id, installed_from_bundle_version
         FROM mcp_connections
         WHERE name = ? AND scope_type = 'global' AND scope_project_slug IS NULL`,
      ).get(bundle.serverName);
      if (existing) {
        if (existing.installed_from_bundle_id === bundle.id) {
          // Same bundle already installed — offer a classification re-sync.
          return res.json({
            conflict: 'version_update',
            existingConnectionId: existing.id,
            currentVersion: existing.installed_from_bundle_version || '0.0.0',
            newVersion: bundle.version,
          });
        }
        // A different connection (manual, or a different bundle) owns the name.
        return res.json({ conflict: 'name_taken', existingConnectionId: existing.id });
      }

      const id = randomUUID();
      const now = nowIso();
      const installAll = db.transaction(() => {
        db.prepare(
          `INSERT INTO mcp_connections
            (id, name, url, scope_type, scope_project_slug, auth_method, vault_key_name,
             oauth_token_ref, working_directory, installed_from_bundle_id,
             installed_from_bundle_version, status, tool_count, enabled_count,
             created_at, updated_at)
           VALUES (?,?,?,'global',NULL,?,NULL,NULL,NULL,?,?,'pending_auth',?,0,?,?)`,
        ).run(
          id, bundle.serverName, bundle.serverUrl, bundle.authMethod,
          bundle.id, bundle.version, bundle.tools.length, now, now,
        );

        // A prior connection of the same name may have left retained
        // classification rows — 8a keeps them on removal so they re-attach on
        // reconnect. Clear them first: a bundle install is a clean, reviewed
        // slate, the bundle pre-fills are authoritative, and a stale
        // confirmed/enabled state must never carry over. (The UNIQUE index
        // cannot dedupe these — SQLite treats the NULL scope_project_slug as
        // distinct — so an explicit delete is required, not ON CONFLICT.)
        db.prepare(
          `DELETE FROM mcp_tool_classifications
           WHERE connection_name = ? AND scope_type = 'global' AND scope_project_slug IS NULL`,
        ).run(bundle.serverName);

        for (const t of bundle.tools) {
          // An mcp_tools row so the 8a classification UI can render the tool
          // before discovery ever runs. Discovery (after credentials are added)
          // reconciles these rows — enriching matched ones, marking absent ones
          // deleted, and adding any new server tools as unclassified.
          db.prepare(
            `INSERT INTO mcp_tools
              (id, connection_id, tool_name, full_name, description, parameter_schema,
               has_suspicious_text, deleted, max_result_kb, created_at, updated_at)
             VALUES (?,?,?,?,NULL,NULL,0,0,10,?,?)`,
          ).run(randomUUID(), id, t.toolName, `mcp.${bundle.serverName}.${t.toolName}`, now, now);

          // Classification pre-fill. tier + the three flags carry the bundle's
          // verified values; classified=0 and enabled=0 so nothing reaches
          // Apollo unreviewed; suggested_* are NULL — a bundle pre-fill is a
          // verified value, NOT a heuristic suggestion.
          db.prepare(
            `INSERT INTO mcp_tool_classifications
              (id, connection_name, scope_type, scope_project_slug, tool_name, tier,
               affects_production, destructive, batchable, enabled, classified,
               suggested_tier, suggested_affects_production, suggested_destructive)
             VALUES (?,?,'global',NULL,?,?,?,?,?,0,0,NULL,NULL,NULL)`,
          ).run(
            randomUUID(), bundle.serverName, t.toolName, t.tier,
            t.affectsProduction ? 1 : 0, t.destructive ? 1 : 0, t.batchable ? 1 : 0,
          );
        }
      });
      installAll();

      log(`[mcp] installed gallery bundle "${bundle.id}" v${bundle.version} as connection "${bundle.serverName}" (pending_auth, ${bundle.tools.length} tools pre-classified)`);
      res.json({
        ok: true,
        connectionId: id,
        authMethod: bundle.authMethod,
        altAuthMethod: bundle.altAuthMethod || null,
        requiresGoogleCloud: bundle.id === 'gmail',
        repoUrl: communityRepoUrl,
      });
    } catch (err) {
      const code = err && err.code ? err.code : 'install_failed';
      const status = code === 'not_github' || code === 'schema_error' ? 400 : 500;
      res.status(status).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/connections/:id/activate — supply credentials to a
  // `pending_auth` connection (the API-key path) and trigger discovery. Moves
  // the connection out of `pending_auth`. The OAuth path is not wired in 9a —
  // Orbit's MCP client has no OAuth acquisition flow (see mcp-client.js).
  app.post('/api/mcp/connections/:id/activate', guard, jsonBody, (req, res) => {
    try {
      const db = getDb();
      const conn = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(req.params.id);
      if (!conn) return res.status(404).json({ error: 'not_found' });

      const vaultKeyName = String((req.body || {}).vault_key_name || '').trim();
      if (!vaultKeyName) {
        return res.status(400).json({ error: 'vault_key_required', message: 'Choose a Vault key for the API key.' });
      }
      let secrets;
      try {
        secrets = listSecrets();
      } catch {
        return res.status(400).json({ error: 'vault_unavailable', message: 'Couldn\'t verify the Vault key — unlock the Vault and try again.' });
      }
      if (!secrets.some((s) => String(s.service || '') === vaultKeyName)) {
        return res.status(400).json({ error: 'vault_key_missing', message: `No Vault key named "${vaultKeyName}" — add it to the Vault first.` });
      }

      db.prepare(
        `UPDATE mcp_connections
         SET auth_method = 'bearer', vault_key_name = ?, status = 'discovering', updated_at = ?
         WHERE id = ?`,
      ).run(vaultKeyName, nowIso(), conn.id);

      res.status(202).json({ id: conn.id, status: 'discovering' });
      discovery.run(conn.id).catch((err) => log(`[mcp] activate discovery error: ${err.message}`));
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // ── Apollo Phase 8c (#2315) — Developer tooling ────────────────────────────

  // POST /api/mcp/connections/:id/test — run a single tool call from the
  // Developer tab's test UI. Calls MCPConnectionManager.callTool() directly:
  // it does NOT go through the Mode 1/2/3 classifier and does NOT require the
  // tool to be classified or enabled. Records [apollo-mcp-test] only.
  app.post('/api/mcp/connections/:id/test', guard, jsonBody, async (req, res) => {
    try {
      const db = getDb();
      const conn = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(req.params.id);
      if (!conn) return res.status(404).json({ error: 'not_found' });

      const body = req.body || {};
      const toolName = String(body.toolName || '').trim();
      const params = (body.params && typeof body.params === 'object' && !Array.isArray(body.params))
        ? body.params : {};
      if (!toolName) {
        return res.status(400).json({ error: 'tool_required', message: 'Choose a tool to test.' });
      }

      const toolRow = db.prepare(
        `SELECT * FROM mcp_tools WHERE connection_id = ? AND tool_name = ?`,
      ).get(conn.id, toolName);
      const fullName = toolRow ? toolRow.full_name : `mcp.${conn.name}.${toolName}`;
      const maxBytes = Math.max(1, Number((toolRow && toolRow.max_result_kb) || 10)) * 1024;

      const startTime = Date.now();
      let rawResult = null;
      let threw = null;
      try {
        const live = mcpConnectionManager.getStatus(conn.id);
        if (!live || live.status !== 'connected') {
          await mcpConnectionManager.connect(conn);
        }
        rawResult = await mcpConnectionManager.callTool(conn.id, toolName, params, 15000);
      } catch (err) {
        threw = err;
      }
      const durationMs = Date.now() - startTime;

      let raw;
      let envelope;
      let truncated = false;
      if (threw) {
        // Transport-level failure — the call never produced a result.
        const reason = classifyTransportError(threw);
        raw = { error: String((threw && threw.message) || reason), code: (threw && threw.code) || reason };
        envelope = {
          status: 'failed_recoverable',
          reason: `Transport error: ${String((threw && threw.message) || reason).slice(0, 200)}`,
          summary: `Could not reach ${conn.name} — connection failed.`,
        };
      } else if (rawResult && (rawResult.isError || rawResult.error)) {
        // Tool-level failure — the protocol call succeeded but the tool errored.
        raw = (Array.isArray(rawResult.content) && rawResult.content.length > 0)
          ? rawResult.content
          : (rawResult.error || rawResult.content || { error: 'tool_error' });
        const rawReason = (rawResult.content && rawResult.content[0] && rawResult.content[0].text)
          || (rawResult.error && rawResult.error.message)
          || 'tool_error';
        const reason = String(rawReason).slice(0, 200);
        envelope = {
          status: 'failed_recoverable',
          reason,
          summary: `${conn.name} tool failed — ${reason}`,
        };
      } else {
        // Success — shape exactly as 8b's envelope adapter would.
        raw = (rawResult && rawResult.content !== undefined) ? rawResult.content : [];
        const clean = processMCPContentBlocks(raw, maxBytes);
        truncated = clean.wasTruncated;
        envelope = {
          status: 'ok',
          data: clean.data,
          summary: null,
          _truncated: clean.wasTruncated,
          _suspicious: !!(toolRow && toolRow.has_suspicious_text),
        };
      }

      logMcpTest(fullName, envelope.status === 'ok' ? 'ok' : 'failed_recoverable',
        { durationMs, truncated, params });
      res.json({ raw, envelope, durationMs, truncated });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // GET /api/mcp/dev-prefs — debug toggle state + per-tool test-confirm
  // dismissals for the Developer tab.
  app.get('/api/mcp/dev-prefs', guard, (_req, res) => {
    try {
      const db = getDb();
      const rows = db.prepare(`SELECT key, value FROM mcp_dev_prefs`).all();
      let debugLogging = false;
      const testConfirmDismissed = {};
      for (const r of rows) {
        if (r.key === 'debug_logging') {
          debugLogging = r.value === '1';
        } else if (r.key.startsWith('test_confirm_dismissed:') && r.value === '1') {
          testConfirmDismissed[r.key.slice('test_confirm_dismissed:'.length)] = true;
        }
      }
      res.json({ debugLogging, testConfirmDismissed });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/debug-mode — flip the MCP debug-logging toggle. Persisted +
  // applied to the live [apollo-mcp] / [apollo-mcp-test] loggers immediately.
  app.post('/api/mcp/debug-mode', guard, jsonBody, (req, res) => {
    try {
      const db = getDb();
      const enabled = (req.body || {}).enabled === true;
      setDevPref(db, 'debug_logging', enabled ? '1' : '0');
      setMcpDebugLogging(enabled);
      log(`[mcp] debug logging ${enabled ? 'enabled' : 'disabled'}`);
      res.json({ ok: true, enabled });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // POST /api/mcp/test-confirm-dismiss — remember "don't ask again" for a
  // production-affecting tool's test-call confirmation dialog.
  app.post('/api/mcp/test-confirm-dismiss', guard, jsonBody, (req, res) => {
    try {
      const db = getDb();
      const body = req.body || {};
      const connectionId = String(body.connectionId || '').trim();
      const toolName = String(body.toolName || '').trim();
      if (!connectionId || !toolName) {
        return res.status(400).json({ error: 'bad_request', message: 'connectionId and toolName are required.' });
      }
      setDevPref(db, `test_confirm_dismissed:${connectionId}:${toolName}`, '1');
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // GET /api/mcp/logs — offset-based incremental tail of orbit.log, filtered to
  // [apollo-mcp] and [apollo-mcp-test] lines only. The first call (no offset)
  // tails the last LOG_TAIL_BYTES; subsequent polls pass `offset` and read ONLY
  // the new bytes. A file smaller than the offset means rotation — offset
  // resets to 0 and `reset:true` is returned.
  app.get('/api/mcp/logs', guard, (req, res) => {
    try {
      const logPath = getLogPath();
      let size = 0;
      try { size = statSync(logPath).size; } catch { size = 0; }

      const hasOffset = req.query.offset !== undefined && req.query.offset !== '';
      let off;
      let reset = false;
      let tailing = false;
      if (!hasOffset) {
        off = Math.max(0, size - LOG_TAIL_BYTES);
        tailing = off > 0;
      } else {
        off = parseInt(req.query.offset, 10);
        if (!Number.isFinite(off) || off < 0) off = 0;
        if (off > size) { off = 0; reset = true; }
      }

      let text = '';
      const len = size - off;
      if (len > 0) {
        const fd = openSync(logPath, 'r');
        try {
          const buf = Buffer.alloc(len);
          const bytesRead = readSync(fd, buf, 0, len, off);
          text = buf.toString('utf8', 0, bytesRead);
        } finally {
          closeSync(fd);
        }
      }

      // Consume only complete (newline-terminated) lines so a partial trailing
      // line is re-read intact on the next poll — never a full re-read.
      const lastNl = text.lastIndexOf('\n');
      let consumed = 0;
      let complete = '';
      if (lastNl >= 0) {
        complete = text.slice(0, lastNl + 1);
        consumed = Buffer.byteLength(complete, 'utf8');
      }
      let lines = complete.split('\n').filter((l) => l.length > 0);
      // A tailing first read starts mid-line — drop the partial leading line.
      if (tailing && lines.length > 0) lines = lines.slice(1);
      lines = lines.filter((l) => l.includes('[apollo-mcp]') || l.includes('[apollo-mcp-test]'));

      res.json({ lines, offset: off + consumed, reset });
    } catch (err) {
      res.status(500).json(mcpConnectionError());
    }
  });

  // Prime the debug-logging flag from the persisted preference at mount time.
  try {
    setMcpDebugLogging(getDevPref(getDb(), 'debug_logging') === '1');
  } catch { /* db not ready — defaults to off */ }

  log('[mcp] /api/mcp/* routes mounted');
}
