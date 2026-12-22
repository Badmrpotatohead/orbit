// Derived queue authority is valid only within the approved member/project and
// lifetime. The capability is an in-process object, never a JSON receipt.
const capabilities = new WeakMap();

// Seek live, unexpired runs before inspecting any session-member JSON. The
// run row remains the authority for permissions, revocation and extensions.
const ACTIVE_SWARM = "(CASE WHEN json_valid(data_json) THEN data_json ->> '$.state' END) IN ('starting', 'running')";
const WALL_CLOCK_DEADLINE = "((data_json ->> '$.runtime.startedAt') + (data_json ->> '$.plan.guardrails.wallClockMs'))";
const SWARM_DEADLINE = `CASE WHEN NOT json_valid(data_json) THEN NULL
  WHEN json_type(data_json, '$.runtime.startedAt') IN ('integer', 'real')
    AND json_type(data_json, '$.plan.guardrails.wallClockMs') IN ('integer', 'real')
    AND COALESCE(json_type(data_json, '$.plan.guardrails.endAt'), 'null') IN ('null', 'integer', 'real')
  THEN MIN(${WALL_CLOCK_DEADLINE}, COALESCE(data_json ->> '$.plan.guardrails.endAt', ${WALL_CLOCK_DEADLINE}))
END`;

export function ensureSwarmNodeRunSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orbit_swarm_node_runs (id TEXT PRIMARY KEY, data_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS orbit_swarm_queue_live_deadline ON orbit_swarm_node_runs (${SWARM_DEADLINE})
      WHERE ${ACTIVE_SWARM};
  `);
}

function grant(db, sessionId, project, now = Date.now()) {
  if (typeof sessionId !== 'string' || typeof project !== 'string'
      || !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orbit_swarm_node_runs'").get()) return null;
  const row = db.prepare(`WITH matching_runs AS MATERIALIZED (
      SELECT rowid AS run_order, data_json, (
        SELECT candidate.value FROM json_each(data_json, '$.runtime.members') AS candidate
        WHERE (CASE WHEN candidate.type = 'object' THEN candidate.value ->> '$.sessionId' END) = ?
        ORDER BY candidate.key LIMIT 1
      ) AS member
      FROM orbit_swarm_node_runs
      WHERE ${ACTIVE_SWARM} AND (${SWARM_DEADLINE}) > ?
        AND json_type(data_json, '$.runtime.members') = 'array'
        AND json_type(data_json, '$.plan.queueMembers') = 'array'
    )
    SELECT data_json ->> '$.id' AS swarm_id, member ->> '$.id' AS member_id
    FROM matching_runs
    WHERE json_type(data_json, '$.id') = 'text' AND json_type(member, '$.id') = 'text'
      AND (member ->> '$.project') = ? AND (member ->> '$.state') = 'running'
      AND (member ->> '$.id') IN (SELECT value FROM json_each(data_json, '$.plan.queueMembers'))
    ORDER BY run_order LIMIT 1`).get(sessionId, now, project);
  return row ? { kind: 'swarm_approval', swarmId: row.swarm_id, memberId: row.member_id, sessionId, project } : null;
}

export function issueSwarmQueueCapability(db, sessionId, project) {
  const context = grant(db, sessionId, project); if (!context) return null;
  const capability = Object.freeze({}); capabilities.set(capability, { db, context }); return capability;
}
export function swarmQueueCapabilityContext(capability, db, project) {
  const issued = capability && capabilities.get(capability);
  if (issued?.db !== db || issued.context.project !== project) return null;
  return grant(db, issued.context.sessionId, project);
}
export function hasSwarmQueueReceipt(db, receipt, row) {
  if (receipt?.surface !== 'swarm' || !row) return false;
  let context; try { context = JSON.parse(receipt.approval_context || '{}'); } catch { return false; }
  if (context?.kind !== 'swarm_approval' || typeof context.swarmId !== 'string' || typeof context.memberId !== 'string') return false;
  const current = grant(db, context.sessionId, row.project);
  return !!current && current.swarmId === context.swarmId && current.memberId === context.memberId;
}
