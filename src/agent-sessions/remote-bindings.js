// Durable controller-side provenance for Sessions which live on another node.
// This deliberately has no transcript fields: those remain exclusively on the owner.

function text(value) { return String(value || '').trim(); }

export function saveRemoteBinding(db, binding = {}) {
  const sessionId = text(binding.sessionId || binding.remoteSessionId);
  const ownerNodeId = text(binding.ownerNodeId).toLowerCase();
  if (!sessionId || !ownerNodeId) throw new TypeError('Remote Session bindings require session and owner node ids.');
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO agent_session_remote_bindings
      (session_id, owner_node_id, node_label, project_id, workspace_root, display_path, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      owner_node_id = excluded.owner_node_id, node_label = excluded.node_label,
      project_id = excluded.project_id, workspace_root = excluded.workspace_root,
      display_path = excluded.display_path, updated_at = excluded.updated_at
  `).run(sessionId, ownerNodeId, text(binding.nodeLabel) || ownerNodeId,
    text(binding.projectId) || null, text(binding.workspaceRoot) || null,
    text(binding.displayPath) || null, now, now);
  return { sessionId, ownerNodeId };
}

export function readRemoteBindings(db, limit = 500) {
  const bounded = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 500));
  return db.prepare(`SELECT session_id, owner_node_id, node_label, project_id, workspace_root, display_path, created_at
    FROM agent_session_remote_bindings ORDER BY created_at DESC LIMIT ?`).all(bounded).map(row => ({
    sessionId: row.session_id, remoteSessionId: row.session_id, ownerNodeId: row.owner_node_id,
    nodeLabel: row.node_label, projectId: row.project_id, workspaceRoot: row.workspace_root,
    displayPath: row.display_path, createdAt: row.created_at,
  }));
}

export function deleteRemoteBinding(db, sessionId) {
  return db.prepare('DELETE FROM agent_session_remote_bindings WHERE session_id = ?').run(text(sessionId)).changes > 0;
}

/** Reconcile only a successful owner history answer; an offline node retains its rows. */
export function reconcileRemoteBindings(db, ownerNodeId, sessions = []) {
  const owner = text(ownerNodeId).toLowerCase();
  const known = new Set((Array.isArray(sessions) ? sessions : []).map(row => text(row?.sessionId || row?.session_id)).filter(Boolean));
  const rows = db.prepare('SELECT session_id FROM agent_session_remote_bindings WHERE owner_node_id = ?').all(owner);
  const remove = db.prepare('DELETE FROM agent_session_remote_bindings WHERE session_id = ?');
  let dropped = 0;
  for (const row of rows) if (!known.has(row.session_id)) { remove.run(row.session_id); dropped += 1; }
  return { dropped, retained: rows.length - dropped };
}
