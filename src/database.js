// ============================================================
// Orbit — Database Integration (Neon + Supabase)
// ============================================================
// Provides query helpers for Neon (Postgres) and Supabase.
// Neon project resolution: vault → Neon API discovery (session-cached).

import { getSecret, setSecret, listSecrets, isKeyAvailableForProject } from './vault.js';
import { cacheGet, cacheSet, matchProjectsForSlug } from './platform-discovery.js';
import { log } from './logger.js';

// ── Structured error helper ─────────────────────────────────
function dbError(code, message) {
  return { error: true, code, message };
}

// ── SQL safety ──────────────────────────────────────────────

const WRITE_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE)\b/i;
const ORBIT_WRITE_COMMENT = /\/\*\s*orbit:write\s*\*\//;
const ROW_LIMIT = 100;

function isWriteQuery(sql) {
  return WRITE_PATTERN.test(sql);
}

function hasWriteApproval(sql) {
  return ORBIT_WRITE_COMMENT.test(sql);
}

/**
 * Validate a SQL query. Returns null if OK, or an error object if blocked.
 */
function validateQuery(sql) {
  if (!sql || typeof sql !== 'string' || !sql.trim()) {
    return dbError('INVALID_QUERY', 'SQL query is required and must be a non-empty string.');
  }
  if (isWriteQuery(sql) && !hasWriteApproval(sql)) {
    return dbError('WRITE_BLOCKED',
      'Write queries (INSERT/UPDATE/DELETE/DROP/TRUNCATE/ALTER/CREATE/GRANT/REVOKE) are blocked by default. ' +
      'To allow a write query, wrap it in a /* orbit:write */ comment, e.g.:\n' +
      '/* orbit:write */ UPDATE users SET name = \'foo\' WHERE id = 1');
  }
  return null;
}

// ── Neon helpers ────────────────────────────────────────────

// DEFAULT_NEON_PROJECT is returned when no project param is provided.
export const DEFAULT_NEON_PROJECT = 'sivants-api';

// Neon HTTP SQL API endpoint for a connection string's host.
function neonSqlUrl(connStr) {
  const host = new URL(connStr).hostname;
  return `https://${host}/sql`;
}

// Extract non-secret connection metadata for the `resolved` transparency
// object. NEVER returns the password or the full connection string.
function parseConnMeta(connStr) {
  try {
    const u = new URL(connStr);
    return { host: u.hostname, database: (u.pathname || '').replace(/^\/+/, '') || null };
  } catch {
    return { host: null, database: null };
  }
}

/**
 * Probe a candidate Neon connection string over the SAME HTTP SQL API the
 * tools use. Read-only: runs `SELECT 1` only — never the user's query.
 * ~5s timeout. Returns { ok: true } or { ok: false, reason }.
 */
async function probeNeon(connStr) {
  let url;
  try {
    url = neonSqlUrl(connStr);
  } catch {
    return { ok: false, reason: 'invalid_conn' };
  }
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Neon-Connection-String': connStr,
      },
      body: JSON.stringify({ query: 'SELECT 1', params: [] }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    return { ok: false, reason: err?.name === 'TimeoutError' ? 'timeout' : `network_error: ${err.message}` };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: 'auth_failed' };
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const snippet = body ? `: ${body.slice(0, 120)}` : '';
    // A missing database/role typically surfaces here as a 4xx with a
    // descriptive body — reported as wrong_db when recognizable.
    const reason = /database .* does not exist|role .* does not exist/i.test(body)
      ? `wrong_db${snippet}`
      : `http_${res.status}${snippet}`;
    return { ok: false, reason };
  }
  return { ok: true };
}

/**
 * Persist a probe-winning connection string to the canonical vault name
 * `neon_<project>` (encrypted vault — NOT plaintext config). Overwrite-safe
 * by construction: we only gather when the canonical name did not resolve,
 * so the canonical name is absent. A vault reject is treated as already-cached.
 */
async function cacheWinnerToVault(project, connStr) {
  try {
    await setSecret(`neon_${project}`, connStr, 'auto-resolved by Orbit', project);
    log(`[neon] cached resolved connection to vault as neon_${project}`);
  } catch (err) {
    // The in-memory cache still carries the winner for this session.
    log(`[neon] cacheWinnerToVault(neon_${project}) skipped: ${err.message}`);
  }
}

// Build the itemized all-candidates-failed error (lists each try + reason).
function neonResolveError(project, attempts) {
  const tried = attempts.length
    ? attempts.map(a => `  - ${a.candidate}: ${a.reason}`).join('\n')
    : '  (no project-scoped neon candidates found)';
  return dbError('NOT_FOUND',
    `No working Neon connection for '${project}'. Tried:\n${tried}\n` +
    `Add one with 'orbit vault set neon_${project} <conn-string>', ` +
    `or add 'neon_api_key' to enable Neon API discovery.`);
}

/**
 * Resolve a Neon connection for `project`, returning { connStr, resolved }.
 * resolved = { source, host, database } — NEVER contains a credential.
 *
 * Resolution is LOOSE on the vault entry NAME but STRICT on SCOPE:
 *   1. in-memory session cache (this session's winner)
 *   2. exact canonical `neon_<project>` (no probe needed)
 *   3. loose gather — any project-scoped /neon/i entry, probed in rank order
 *   4. Neon API discovery (neon_api_key) — LOWEST priority
 * Candidates in steps 3-4 are filtered to project_id === project BEFORE the
 * probe loop; a global or other-project entry is never probed or used.
 *
 * The gather → scope-filter → probe → cache-to-vault shape is intentionally
 * reusable for Supabase / Railway-Postgres / Firestore in a later prompt.
 */
async function resolveNeonConnection(project) {
  const cacheKey = `neon:conn:${project}`;

  // 1. In-memory session cache.
  const cachedConn = project ? cacheGet(cacheKey) : null;
  if (cachedConn) {
    return { connStr: cachedConn, resolved: { source: 'cache', ...parseConnMeta(cachedConn) } };
  }

  // 2. Exact canonical neon_<project> — use directly, no probe.
  if (project) {
    const canonical = getSecret(`neon_${project}`, project);
    if (canonical) {
      cacheSet(cacheKey, canonical);
      return { connStr: canonical, resolved: { source: 'cache', ...parseConnMeta(canonical) } };
    }
  }

  const attempts = [];

  // 3. LOOSE GATHER — project-scoped /neon/i entries, mis-named or not.
  //    STRICT SCOPE: project_id === project (excludes globals/other projects).
  if (project) {
    const canonicalService = `neon_${project}`.toLowerCase();
    const candidates = listSecrets()
      .filter(e =>
        !e.disabled &&
        e.project_id != null &&                    // not global
        isKeyAvailableForProject(e, project) &&    // === this project
        /neon/i.test(e.service || '') &&
        e.service !== canonicalService             // canonical already tried in step 2
      )
      // Deprioritize recovery/backup copies to the bottom of the group.
      .sort((a, b) => {
        const ra = /recovery|backup/i.test(`${a.service} ${a.label}`) ? 1 : 0;
        const rb = /recovery|backup/i.test(`${b.service} ${b.label}`) ? 1 : 0;
        return ra - rb;
      });

    for (const cand of candidates) {
      const connStr = getSecret(cand.service, project);
      if (!connStr) { attempts.push({ candidate: cand.id, reason: 'not_found' }); continue; }
      const probe = await probeNeon(connStr);
      if (probe.ok) {
        await cacheWinnerToVault(project, connStr);
        cacheSet(cacheKey, connStr);
        return { connStr, resolved: { source: cand.id, ...parseConnMeta(connStr) } };
      }
      attempts.push({ candidate: cand.id, reason: probe.reason });
    }
  }

  // 4. Neon API discovery — LOWEST priority, after all project-scoped entries.
  const apiKey = getSecret('neon_api_key') || getSecret('NEON_API_KEY');
  if (!apiKey) {
    attempts.push({ candidate: 'neon_api_key', reason: 'not_configured' });
    throw neonResolveError(project, attempts);
  }

  // Fetch project list once per session (cached)
  const listKey = 'neon:projects';
  let projects = cacheGet(listKey);
  if (!projects) {
    const res = await fetch('https://console.neon.tech/api/v2/projects?limit=100', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 || res.status === 403) {
      throw dbError('AUTH_FAILED', "Neon API key is invalid. Verify 'neon_api_key' in vault.");
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw dbError('API_ERROR', `Neon project discovery error ${res.status}: ${body}`);
    }
    const data = await res.json();
    projects = (data.projects || []).map(p => ({ id: p.id, name: p.name }));
    cacheSet(listKey, projects);
  }

  const matches = matchProjectsForSlug(projects, project);
  if (matches.length === 0) {
    attempts.push({ candidate: `neon-api:${project}`, reason: 'no_matching_project' });
    throw neonResolveError(project, attempts);
  }
  if (matches.length > 1) {
    throw dbError('AMBIGUOUS',
      `Multiple Neon projects match '${project}': ` +
      `${matches.map(p => p.name).join(', ')}. Please specify a more unique name.`);
  }

  const proj = matches[0];

  // Fetch the connection URI for the matched project
  const uriRes = await fetch(
    `https://console.neon.tech/api/v2/projects/${encodeURIComponent(proj.id)}/connection_uri` +
      `?role_name=neondb_owner&database_name=neondb`,
    { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000) }
  );
  if (!uriRes.ok) {
    const body = await uriRes.text().catch(() => '');
    throw dbError('API_ERROR',
      `Neon connection_uri error for '${proj.name}' (${uriRes.status}): ${body}`);
  }
  const uriData = await uriRes.json();
  const connStr = uriData.uri;
  if (!connStr) {
    throw dbError('API_ERROR',
      `Neon project '${proj.name}' returned no connection URI. ` +
      `Add connection string manually as 'neon_${project}' in vault.`);
  }

  await cacheWinnerToVault(project, connStr);
  cacheSet(cacheKey, connStr);
  return { connStr, resolved: { source: `neon-api:${proj.id}`, ...parseConnMeta(connStr) } };
}

/**
 * Execute a SQL query against Neon using the HTTP SQL API.
 * Uses the Neon serverless driver protocol over HTTP.
 */
export async function neonQuery(project, sql) {
  const resolvedProject = project || DEFAULT_NEON_PROJECT;
  const validation = validateQuery(sql);
  if (validation) return validation;

  const { connStr, resolved } = await resolveNeonConnection(resolvedProject);
  const start = Date.now();

  // Parse connection string to extract host for the SQL-over-HTTP endpoint
  // Format: postgres://host/dbname?sslmode=require
  let url;
  try {
    const parsed = new URL(connStr);
    const host = parsed.hostname;
    url = `https://${host}/sql`;
  } catch {
    throw dbError('INVALID_CONFIG', 'Neon connection string is not a valid URL. Expected format: postgres://host/dbname');
  }

  // Extract user:pass from connection string for auth
  const parsed = new URL(connStr);
  const authToken = Buffer.from(`${parsed.username}:${decodeURIComponent(parsed.password)}`).toString('base64');

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': connStr,
    },
    body: JSON.stringify({ query: sql, params: [] }),
    signal: AbortSignal.timeout(30000),
  });

  if (res.status === 401 || res.status === 403) {
    throw dbError('AUTH_FAILED', 'Neon authentication failed. Check your connection string in vault.');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw dbError('API_ERROR', `Neon API error ${res.status}: ${body}`);
  }

  const data = await res.json();
  const elapsed = Date.now() - start;

  // Neon HTTP API returns { fields: [...], rows: [...], rowCount: n }
  const fields = data.fields || [];
  const allRows = data.rows || [];
  const totalRows = allRows.length;
  const rows = allRows.slice(0, ROW_LIMIT);
  const truncated = totalRows > ROW_LIMIT;

  return {
    resolved,
    columns: fields.map(f => f.name),
    rows,
    rowCount: totalRows,
    executionTime: `${elapsed}ms`,
    ...(truncated ? { note: `Truncated — ${totalRows} total rows, showing first ${ROW_LIMIT}.` } : {}),
  };
}

/**
 * List tables in the public schema with sizes.
 */
export async function neonTables(project) {
  const resolvedProject = project || DEFAULT_NEON_PROJECT;
  const { connStr, resolved } = await resolveNeonConnection(resolvedProject);

  let url;
  try {
    const parsed = new URL(connStr);
    url = `https://${parsed.hostname}/sql`;
  } catch {
    throw dbError('INVALID_CONFIG', 'Neon connection string is not a valid URL.');
  }

  const sql = `
    SELECT table_name,
           pg_size_pretty(pg_total_relation_size(quote_ident(table_name))) AS size
    FROM information_schema.tables
    WHERE table_schema = 'public'
    ORDER BY table_name
  `;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': connStr,
    },
    body: JSON.stringify({ query: sql, params: [] }),
    signal: AbortSignal.timeout(30000),
  });

  if (res.status === 401 || res.status === 403) {
    throw dbError('AUTH_FAILED', 'Neon authentication failed.');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw dbError('API_ERROR', `Neon API error ${res.status}: ${body}`);
  }

  const data = await res.json();
  const rows = data.rows || [];
  return {
    resolved,
    tables: rows.map(r => ({ name: r[0] || r.table_name, size: r[1] || r.size })),
    count: rows.length,
  };
}

/**
 * Get schema info. If table provided, return columns for that table.
 * If no table, return all tables with column counts.
 */
export async function neonSchema(project, table) {
  const resolvedProject = project || DEFAULT_NEON_PROJECT;
  const { connStr, resolved } = await resolveNeonConnection(resolvedProject);

  let url;
  try {
    const parsed = new URL(connStr);
    url = `https://${parsed.hostname}/sql`;
  } catch {
    throw dbError('INVALID_CONFIG', 'Neon connection string is not a valid URL.');
  }

  let sql;
  if (table) {
    sql = `
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = '${table.replace(/'/g, "''")}'
      ORDER BY ordinal_position
    `;
  } else {
    sql = `
      SELECT t.table_name, COUNT(c.column_name) AS column_count
      FROM information_schema.tables t
      LEFT JOIN information_schema.columns c
        ON c.table_schema = t.table_schema AND c.table_name = t.table_name
      WHERE t.table_schema = 'public'
      GROUP BY t.table_name
      ORDER BY t.table_name
    `;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': connStr,
    },
    body: JSON.stringify({ query: sql, params: [] }),
    signal: AbortSignal.timeout(30000),
  });

  if (res.status === 401 || res.status === 403) {
    throw dbError('AUTH_FAILED', 'Neon authentication failed.');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw dbError('API_ERROR', `Neon API error ${res.status}: ${body}`);
  }

  const data = await res.json();
  const fields = data.fields || [];
  const rows = data.rows || [];

  if (table) {
    return {
      resolved,
      table,
      columns: rows.map(r => ({
        name: r[0] || r.column_name,
        type: r[1] || r.data_type,
        nullable: (r[2] || r.is_nullable) === 'YES',
        default: r[3] || r.column_default || null,
      })),
    };
  }

  return {
    resolved,
    tables: rows.map(r => ({
      name: r[0] || r.table_name,
      columns: parseInt(r[1] || r.column_count, 10),
    })),
  };
}


// ── Supabase helpers ────────────────────────────────────────

function getSupabaseConfig(project) {
  // Vault key: supabase_{project} stores JSON: { url, serviceRoleKey }
  // Or separate keys: supabase_{project}_url and supabase_{project}_key
  const combined = project ? getSecret(`supabase_${project}`) : null;
  if (combined) {
    try {
      const parsed = JSON.parse(combined);
      if (parsed.url && parsed.serviceRoleKey) return parsed;
    } catch { /* not JSON, try as URL */ }
  }

  // Try separate keys
  const url = project ? getSecret(`supabase_${project}_url`) : getSecret('supabase_url');
  const key = project ? getSecret(`supabase_${project}_key`) : getSecret('supabase_key');
  if (url && key) return { url: url.replace(/\/$/, ''), serviceRoleKey: key };

  throw dbError('AUTH_FAILED',
    'Supabase not configured in vault. Add credentials with:\n' +
    `  orbit vault set supabase_${project || '{project}'} '{"url":"https://xxx.supabase.co","serviceRoleKey":"..."}'`);
}

async function supabaseFetch(project, path, options = {}) {
  const { url, serviceRoleKey } = getSupabaseConfig(project);
  const fullUrl = `${url}${path}`;
  const res = await fetch(fullUrl, {
    ...options,
    headers: {
      'apikey': serviceRoleKey,
      'Authorization': `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 401 || res.status === 403) {
    throw dbError('AUTH_FAILED', 'Supabase authentication failed. Check your service role key.');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw dbError('API_ERROR', `Supabase API error ${res.status}: ${body}`);
  }
  if (res.status === 204) return {};
  return res.json();
}

/**
 * Execute a SQL query against Supabase using the RPC endpoint (pg_query).
 * Falls back to the REST /rest/v1/rpc endpoint.
 */
export async function supabaseQuery(project, sql) {
  const validation = validateQuery(sql);
  if (validation) return validation;

  const { url, serviceRoleKey } = getSupabaseConfig(project);
  const start = Date.now();

  // Use Supabase's /pg endpoint for raw SQL (available on newer instances)
  // Falls back to /rest/v1/rpc if needed
  const res = await fetch(`${url}/pg`, {
    method: 'POST',
    headers: {
      'apikey': serviceRoleKey,
      'Authorization': `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: sql }),
    signal: AbortSignal.timeout(30000),
  });

  if (res.status === 401 || res.status === 403) {
    throw dbError('AUTH_FAILED', 'Supabase authentication failed.');
  }
  if (res.status === 404) {
    // /pg endpoint not available — try REST RPC fallback
    throw dbError('NOT_AVAILABLE',
      'Raw SQL endpoint (/pg) not available on this Supabase instance. ' +
      'Use orbit_supabase_schema to inspect tables, or create an RPC function for custom queries.');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw dbError('API_ERROR', `Supabase SQL error ${res.status}: ${body}`);
  }

  const data = await res.json();
  const elapsed = Date.now() - start;

  // Handle array-of-objects response (most common)
  const allRows = Array.isArray(data) ? data : (data.rows || []);
  const totalRows = allRows.length;
  const rows = allRows.slice(0, ROW_LIMIT);
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  const truncated = totalRows > ROW_LIMIT;

  return {
    columns,
    rows,
    rowCount: totalRows,
    executionTime: `${elapsed}ms`,
    ...(truncated ? { note: `Truncated — ${totalRows} total rows, showing first ${ROW_LIMIT}.` } : {}),
  };
}

/**
 * Get Supabase schema — list all tables with column info via OpenAPI spec.
 */
export async function supabaseSchema(project) {
  const { url, serviceRoleKey } = getSupabaseConfig(project);

  // The REST endpoint root returns OpenAPI spec
  const res = await fetch(`${url}/rest/v1/`, {
    headers: {
      'apikey': serviceRoleKey,
      'Authorization': `Bearer ${serviceRoleKey}`,
      'Accept': 'application/openapi+json',
    },
    signal: AbortSignal.timeout(30000),
  });

  if (res.status === 401 || res.status === 403) {
    throw dbError('AUTH_FAILED', 'Supabase authentication failed.');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw dbError('API_ERROR', `Supabase API error ${res.status}: ${body}`);
  }

  const spec = await res.json();
  const definitions = spec.definitions || {};
  const tables = Object.entries(definitions).map(([tableName, schema]) => {
    const props = schema.properties || {};
    const required = schema.required || [];
    const columns = Object.entries(props).map(([colName, colDef]) => ({
      name: colName,
      type: colDef.format || colDef.type || 'unknown',
      nullable: !required.includes(colName),
      description: colDef.description || null,
    }));
    return { name: tableName, columns };
  });

  return { tables, count: tables.length };
}

/**
 * List Supabase storage buckets, or files in a specific bucket.
 */
export async function supabaseStorage(project, bucket) {
  if (bucket) {
    // List files in bucket
    const data = await supabaseFetch(project, `/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      method: 'POST',
      body: JSON.stringify({ prefix: '', limit: 100, offset: 0 }),
    });
    const files = Array.isArray(data) ? data : [];
    return {
      bucket,
      files: files.map(f => ({
        name: f.name,
        size: f.metadata?.size || null,
        type: f.metadata?.mimetype || null,
        created: f.created_at || null,
        updated: f.updated_at || null,
      })),
      count: files.length,
    };
  }

  // List all buckets
  const data = await supabaseFetch(project, '/storage/v1/bucket');
  const buckets = Array.isArray(data) ? data : [];
  return {
    buckets: buckets.map(b => ({
      id: b.id,
      name: b.name,
      public: b.public || false,
      created: b.created_at || null,
    })),
    count: buckets.length,
  };
}


// ── Firebase / Firestore helpers ─────────────────────────────

let _adminModule = null;
async function getAdminModule() {
  if (!_adminModule) {
    const mod = await import('firebase-admin');
    _adminModule = mod.default ?? mod;
  }
  return _adminModule;
}

// Cached Firestore instances, keyed by project slug. Never re-initialized.
const _firestoreApps = new Map();

function getFirebaseCredentialJson(project) {
  const rawKey = getSecret('firebase_service_account', project);
  if (!rawKey) {
    throw dbError('firebase_credentials_missing',
      `No Firebase service account in vault for project "${project}". ` +
      `Set it via: orbit_vault_set('firebase_service_account', '<full service account json>', { project: '${project}' })`);
  }
  let credential;
  try {
    credential = JSON.parse(rawKey);
  } catch {
    throw dbError('firebase_credentials_invalid',
      `Firebase service account for project "${project}" is not valid JSON — ` +
      'expected a Firebase Admin SDK service account key file (JSON with "type": "service_account").');
  }
  if (typeof credential !== 'object' || credential.type !== 'service_account') {
    throw dbError('firebase_credentials_invalid',
      `Firebase service account for project "${project}" is not a valid service account — ` +
      'expected an object with "type": "service_account". ' +
      'Download from Firebase Console → Project Settings → Service accounts → Generate new private key.');
  }
  return credential;
}

async function getFirestoreDb(project) {
  if (_firestoreApps.has(project)) return _firestoreApps.get(project);
  const admin = await getAdminModule();
  const credential = getFirebaseCredentialJson(project);
  const appName = `orbit-${project}`;
  let app;
  try {
    app = admin.app(appName);
  } catch {
    app = admin.initializeApp({ credential: admin.credential.cert(credential) }, appName);
  }
  const db = admin.firestore(app);
  _firestoreApps.set(project, db);
  return db;
}

function getCollectionRef(db, collectionPath) {
  const segments = collectionPath.split('/').filter(Boolean);
  if (segments.length === 0 || segments.length % 2 === 0) {
    throw dbError('INVALID_QUERY',
      `Invalid collection path: "${collectionPath}" — must have an odd number of path segments (e.g. "users" or "users/uid123/posts")`);
  }
  let ref = db;
  for (let i = 0; i < segments.length; i++) {
    ref = i % 2 === 0 ? ref.collection(segments[i]) : ref.doc(segments[i]);
  }
  return ref;
}

const VALID_FIRESTORE_OPERATORS = [
  '==', '!=', '<', '<=', '>', '>=',
  'in', 'not-in', 'array-contains', 'array-contains-any',
];

function wrapFirestoreError(err) {
  if (err.error) return err;
  const msg = err.message || String(err);
  if (err.code === 'permission-denied' || msg.includes('PERMISSION_DENIED')) {
    return dbError('AUTH_FAILED', 'Firestore permission denied — check service account IAM roles');
  }
  return dbError('API_ERROR', msg);
}

/**
 * Query a Firestore collection. Read-only.
 * where: array of [field, op, value] 3-tuples
 * orderBy: { field, direction? } object
 * Returns { documents, count, collection, truncated, durationMs }
 */
export async function firestoreQuery(project, collection, where, orderBy, limit) {
  const cleanCollection = (collection || '').replace(/^\/+|\/+$/g, '');
  if (!cleanCollection) {
    throw dbError('INVALID_QUERY', '"collection" must be a non-empty string with no leading/trailing slashes.');
  }

  const requestedLimit = typeof limit === 'number' ? limit : 100;
  if (requestedLimit <= 0) {
    throw dbError('INVALID_QUERY', `"limit" must be between 1 and 100 (got ${requestedLimit}).`);
  }
  const effectiveLimit = Math.min(requestedLimit, 100);

  if (where !== undefined && where !== null) {
    if (!Array.isArray(where)) {
      throw dbError('INVALID_QUERY', '"where" must be an array of [field, op, value] tuples.');
    }
    for (let i = 0; i < where.length; i++) {
      const clause = where[i];
      if (!Array.isArray(clause) || clause.length !== 3) {
        throw dbError('INVALID_QUERY',
          `where[${i}] must be a 3-element array [field, op, value] — got: ${JSON.stringify(clause)}`);
      }
      const [, op] = clause;
      if (!VALID_FIRESTORE_OPERATORS.includes(op)) {
        throw dbError('INVALID_QUERY',
          `Unsupported operator "${op}" in where[${i}]. Allowed: ${VALID_FIRESTORE_OPERATORS.join(', ')}`);
      }
    }
  }

  if (orderBy !== undefined && orderBy !== null) {
    if (typeof orderBy !== 'object' || !orderBy.field) {
      throw dbError('INVALID_QUERY', '"orderBy" must be an object with a "field" property and optional "direction" ("asc"|"desc").');
    }
    if (orderBy.direction && !['asc', 'desc'].includes(orderBy.direction)) {
      throw dbError('INVALID_QUERY', `"orderBy.direction" must be "asc" or "desc" (got "${orderBy.direction}").`);
    }
  }

  const db = await getFirestoreDb(project);
  let ref = getCollectionRef(db, cleanCollection);

  if (Array.isArray(where)) {
    for (const [field, op, value] of where) {
      ref = ref.where(field, op, value);
    }
  }
  if (orderBy && orderBy.field) {
    ref = ref.orderBy(orderBy.field, orderBy.direction || 'asc');
  }
  ref = ref.limit(effectiveLimit);

  const startMs = Date.now();
  try {
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(Object.assign(new Error('timeout'), { _firestoreTimeout: true })), 10000)
    );
    const snapshot = await Promise.race([ref.get(), timeoutPromise]);
    const durationMs = Date.now() - startMs;

    const documents = [];
    snapshot.forEach(doc => {
      documents.push({ id: doc.id, data: doc.data(), path: doc.ref.path });
    });

    return {
      documents,
      count: documents.length,
      collection: cleanCollection,
      truncated: documents.length === effectiveLimit,
      durationMs,
    };
  } catch (err) {
    if (err._firestoreTimeout) {
      throw dbError('query_failed', 'Firestore query timed out after 10s — try a more specific where clause or reduce limit.');
    }
    const msg = err.message || String(err);
    if (err.code === 'permission-denied' || msg.includes('PERMISSION_DENIED')) {
      throw dbError('query_failed', 'Firestore permission denied — check service account IAM roles (needs Cloud Datastore User or Firestore roles).');
    }
    throw dbError('query_failed', msg);
  }
}

/**
 * List Firestore collections at root or under a document path.
 * path (optional): document path like "users/abc123" — lists its subcollections.
 * Returns { collections: string[], parent: string|null }
 */
export async function firestoreSchema(project, path) {
  const db = await getFirestoreDb(project);
  try {
    let refs;
    const parent = path || null;
    if (parent) {
      refs = await db.doc(parent).listCollections();
    } else {
      refs = await db.listCollections();
    }
    return {
      collections: refs.map(c => c.id),
      parent,
    };
  } catch (err) {
    const msg = err.message || String(err);
    if (err.code === 'permission-denied' || msg.includes('PERMISSION_DENIED')) {
      throw dbError('query_failed', 'Firestore permission denied — check service account IAM roles.');
    }
    throw dbError('query_failed', msg);
  }
}

/**
 * List all top-level Firestore collections.
 */
export async function firestoreCollections(project) {
  const db = await getFirestoreDb(project);
  try {
    const refs = await db.listCollections();
    return {
      collections: refs.map(c => ({ id: c.id })),
      count: refs.length,
    };
  } catch (err) {
    throw wrapFirestoreError(err);
  }
}
