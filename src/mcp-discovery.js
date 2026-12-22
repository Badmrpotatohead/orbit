import { randomUUID } from 'node:crypto';
import {
  hasSuspiciousText,
  suggestClassification,
  defaultBatchableForTier,
} from './mcp-client.js';

const nowIso = () => new Date().toISOString();

export function getMcpConnectionCounts(db, conn) {
  const tools = db.prepare(
    `SELECT tool_name FROM mcp_tools WHERE connection_id = ? AND deleted = 0`,
  ).all(conn.id);
  let enabled = 0;
  let classified = 0;
  const clsStmt = db.prepare(
    `SELECT enabled, classified FROM mcp_tool_classifications
     WHERE connection_name = ? AND scope_type = ? AND scope_project_slug IS ? AND tool_name = ?`,
  );
  for (const tool of tools) {
    const classification = clsStmt.get(
      conn.name, conn.scope_type, conn.scope_project_slug, tool.tool_name,
    );
    if (classification?.enabled) enabled += 1;
    if (classification?.classified) classified += 1;
  }
  return {
    tool_count: tools.length,
    enabled_count: enabled,
    unclassified_count: tools.length - classified,
  };
}

function applyDiscoveryResult(db, conn, tools, now) {
  const discovered = new Set(tools.map((tool) => tool.name));
  const existing = db.prepare(
    `SELECT tool_name FROM mcp_tools WHERE connection_id = ?`,
  ).all(conn.id);

  for (const row of existing) {
    if (!discovered.has(row.tool_name)) {
      db.prepare(
        `UPDATE mcp_tools SET deleted = 1, updated_at = ?
         WHERE connection_id = ? AND tool_name = ?`,
      ).run(now, conn.id, row.tool_name);
      db.prepare(
        `UPDATE mcp_tool_classifications SET enabled = 0
         WHERE connection_name = ? AND scope_type = ?
           AND scope_project_slug IS ? AND tool_name = ?`,
      ).run(conn.name, conn.scope_type, conn.scope_project_slug, row.tool_name);
    }
  }

  for (const tool of tools) {
    const fullName = `mcp.${conn.name}.${tool.name}`;
    const schemaJson = tool.inputSchema ? JSON.stringify(tool.inputSchema) : null;
    const suspicious = hasSuspiciousText(tool.description, schemaJson) ? 1 : 0;
    const existingTool = db.prepare(
      `SELECT id FROM mcp_tools WHERE connection_id = ? AND tool_name = ?`,
    ).get(conn.id, tool.name);

    if (existingTool) {
      db.prepare(
        `UPDATE mcp_tools SET full_name = ?, description = ?, parameter_schema = ?,
           has_suspicious_text = ?, deleted = 0, updated_at = ? WHERE id = ?`,
      ).run(fullName, tool.description, schemaJson, suspicious, now, existingTool.id);
    } else {
      db.prepare(
        `INSERT INTO mcp_tools
          (id, connection_id, tool_name, full_name, description, parameter_schema,
           has_suspicious_text, deleted, max_result_kb, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,0,10,?,?)`,
      ).run(
        randomUUID(), conn.id, tool.name, fullName, tool.description,
        schemaJson, suspicious, now, now,
      );
    }

    const { suggestedTier, suggestedDestructive, suggestedProduction } =
      suggestClassification(tool.name, tool.description);
    const existingClassification = db.prepare(
      `SELECT id FROM mcp_tool_classifications
       WHERE connection_name = ? AND scope_type = ?
         AND scope_project_slug IS ? AND tool_name = ?`,
    ).get(conn.name, conn.scope_type, conn.scope_project_slug, tool.name);
    if (existingClassification) {
      db.prepare(
        `UPDATE mcp_tool_classifications
         SET suggested_tier = ?, suggested_affects_production = ?, suggested_destructive = ?
         WHERE id = ?`,
      ).run(
        suggestedTier, suggestedProduction, suggestedDestructive, existingClassification.id,
      );
    } else {
      db.prepare(
        `INSERT INTO mcp_tool_classifications
          (id, connection_name, scope_type, scope_project_slug, tool_name, tier,
           affects_production, destructive, batchable, enabled, classified,
           suggested_tier, suggested_affects_production, suggested_destructive)
         VALUES (?,?,?,?,?,NULL,NULL,NULL,?,0,0,?,?,?)`,
      ).run(
        randomUUID(), conn.name, conn.scope_type, conn.scope_project_slug, tool.name,
        defaultBatchableForTier(suggestedTier), suggestedTier,
        suggestedProduction, suggestedDestructive,
      );
    }
  }

  const counts = getMcpConnectionCounts(db, conn);
  db.prepare(
    `UPDATE mcp_connections
     SET status = 'connected', tool_count = ?, enabled_count = ?, updated_at = ?
     WHERE id = ?`,
  ).run(counts.tool_count, counts.enabled_count, now, conn.id);
}

export function createMcpDiscoveryCoordinator({
  getDatabase,
  connectionManager,
  invalidateConnection,
  publishEvent,
  writeLog,
  clock = nowIso,
}) {
  // A connection has one current operation token. New refreshes and explicit
  // cancellation supersede it. State is retained only while work is pending,
  // so disconnecting many connection ids cannot grow this map indefinitely.
  const operations = new Map();

  const begin = (connectionId) => {
    let state = operations.get(connectionId);
    if (!state) {
      state = { generation: 0, active: 0, cancelled: false };
      operations.set(connectionId, state);
    }
    state.generation += 1;
    state.active += 1;
    state.cancelled = false;
    return { state, generation: state.generation };
  };

  const isCurrent = (connectionId, operation) => (
    operations.get(connectionId) === operation.state
    && operation.state.generation === operation.generation
    && !operation.state.cancelled
  );

  const release = (connectionId, operation) => {
    operation.state.active -= 1;
    if (operation.state.active === 0 && operations.get(connectionId) === operation.state) {
      operations.delete(connectionId);
    }
  };

  const cancel = (connectionId) => {
    const state = operations.get(connectionId);
    if (!state) return;
    state.generation += 1;
    state.cancelled = true;
    if (state.active === 0) operations.delete(connectionId);
  };

  const emit = (connectionId, operation, status, extra = {}) => {
    if (!isCurrent(connectionId, operation) || typeof publishEvent !== 'function') return;
    try {
      publishEvent({ type: 'mcp:discovery', connectionId, status, ...extra });
    } catch { /* event publication is best-effort */ }
  };

  const run = async (connectionId) => {
    const db = getDatabase();
    const conn = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(connectionId);
    if (!conn) return;
    const operation = begin(connectionId);

    try {
      db.prepare(`UPDATE mcp_connections SET status = 'discovering', updated_at = ? WHERE id = ?`)
        .run(clock(), connectionId);
      emit(connectionId, operation, 'discovering');

      let tools;
      try {
        const connectedEntry = await connectionManager.connect(conn);
        if (!isCurrent(connectionId, operation)) return;
        tools = await connectionManager.discoverTools(connectionId, connectedEntry);
      } catch (error) {
        if (!isCurrent(connectionId, operation)) return;
        const category = error?.category || 'unreachable';
        db.prepare(`UPDATE mcp_connections SET status = ?, updated_at = ? WHERE id = ?`)
          .run(category, clock(), connectionId);
        writeLog(`[mcp] discovery failed for "${conn.name}" — ${category}: ${error.message}`);
        emit(connectionId, operation, category, {
          error: 'auth_failed',
          message: 'Authentication failed. Please verify your credentials and try again.',
        });
        return;
      }

      if (!isCurrent(connectionId, operation)) return;
      const stillExists = db.prepare(`SELECT 1 FROM mcp_connections WHERE id = ?`).get(connectionId);
      if (!stillExists) return;
      const now = clock();
      db.transaction(() => applyDiscoveryResult(db, conn, tools, now))();
      invalidateConnection(conn);
      writeLog(`[mcp] discovery ok for "${conn.name}" — ${tools.length} tool(s)`);
      emit(connectionId, operation, 'connected', { toolCount: tools.length });
    } finally {
      release(connectionId, operation);
    }
  };

  return { run, cancel };
}
