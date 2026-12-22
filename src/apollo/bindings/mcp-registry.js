// ============================================================
// Orbit — Apollo MCP Binding Registry (Phase 8b, #2310)
// ============================================================
// Turns classified + enabled MCP tools (delivered by Phase 8a) into live
// Apollo capabilities. getMCPBindings() reads the mcp_* tables and returns
// binding objects shaped to match the native OrbitService binding metadata
// (tier / destructive / affectsProduction / batchable) so the SAME approval
// classifier (apollo/approval-modes.js) and the SAME audit trail apply — no
// special path.
//
// Read eligibility on every turn and dispatch. Session-cached bindings could
// retain connection state after reconnect. Scope and eligibility come from the
// current database rows, without another cache invalidation authority.
//
// 8a schema note: max_result_kb lives on mcp_tools (column t.max_result_kb),
// NOT on mcp_tool_classifications. The prompt's illustrative SQL used
// `cl.max_result_kb`; this file uses the correct `t.max_result_kb`. See
// context/apollo-phase8b-preflight.md audit points 8 and 9.

import { getDb } from '../../queue.js';
import { log } from '../../logger.js';

// Compatibility hooks for existing route/test callers; there is no cache.
export function invalidateMCPBindingCache() {}

// JOIN keyed exactly as 8a keys classifications:
// connection_name + scope_type + scope_project_slug + tool_name.
const GET_BINDINGS_SQL = `
  SELECT c.name             AS serverName,
         t.tool_name        AS tool_name,
         t.full_name        AS full_name,
         t.description      AS description,
         t.parameter_schema AS parameter_schema,
         t.has_suspicious_text AS has_suspicious_text,
         t.max_result_kb    AS max_result_kb,
         cl.tier            AS tier,
         cl.affects_production AS affects_production,
         cl.destructive     AS destructive,
         cl.batchable       AS batchable,
         c.id               AS connectionId
  FROM mcp_tools t
  JOIN mcp_connections c ON t.connection_id = c.id
  JOIN mcp_tool_classifications cl
    ON cl.connection_name = c.name
    AND cl.scope_type = c.scope_type
    AND (
      (c.scope_type = 'global' AND cl.scope_project_slug IS NULL)
      OR (c.scope_type = 'project' AND cl.scope_project_slug = c.scope_project_slug)
    )
    AND cl.tool_name = t.tool_name
  WHERE t.deleted = 0
    AND cl.enabled = 1
    AND cl.classified = 1
    AND c.status = 'connected'
    AND (c.scope_type = 'global'
         OR (c.scope_type = 'project' AND c.scope_project_slug = ?))
`;

/**
 * Map a raw joined DB row to an Apollo MCP binding object. Exported for tests.
 * A corrupt parameter_schema NEVER throws — it degrades to {}.
 */
export function mapToolRowToBinding(t) {
  let paramSchema = {};
  try {
    paramSchema = JSON.parse(t.parameter_schema || '{}') || {};
    if (typeof paramSchema !== 'object') paramSchema = {};
  } catch {
    log(`[apollo-mcp] corrupt parameter_schema for ${t.full_name} — using {}`);
    paramSchema = {};
  }
  return {
    name: t.full_name,                       // mcp.<server>.<tool>
    tier: t.tier,
    affectsProduction: !!t.affects_production,
    destructive: !!t.destructive,
    batchable: !!t.batchable,
    maxResultKb: t.max_result_kb || 10,
    description: t.description || '',
    parameterSchema: paramSchema,
    hasSuspiciousText: !!t.has_suspicious_text,
    serverName: t.serverName,
    _mcpMeta: {
      connectionId: t.connectionId,
      serverName: t.serverName,
      toolName: t.tool_name,
    },
  };
}

/**
 * Return the live MCP binding surface for an Apollo turn.
 *
 * @param {string|null} projectSlug  Active project. Global tools always
 *                                   appear; project-scoped tools appear only
 *                                   for their project.
 * @param {string} [sessionId]       Accepted for caller compatibility only.
 * @param {object} [_db]             Test seam — a better-sqlite3 handle.
 *                                   Defaults to the shared queue DB.
 * @returns {Array<object>} Binding objects (empty array on any DB error).
 */
export function getMCPBindings(projectSlug, sessionId, _db) {
  const scope = projectSlug ?? null;

  let rows;
  try {
    const db = _db || getDb();
    rows = db.prepare(GET_BINDINGS_SQL).all(scope);
  } catch (err) {
    log(`[apollo-mcp] getMCPBindings query failed — ${err.message}`);
    return [];
  }

  return rows.map(mapToolRowToBinding);
}

/** Legacy test hook; binding reads no longer cache. */
export function _clearMCPBindingCacheForTests() {}
