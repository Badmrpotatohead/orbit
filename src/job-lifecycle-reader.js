function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function readShadowJobLifecycleEvents(db, { queueRowId = null, limit = 10_000 } = {}) {
  if (!db || !tableExists(db, 'job_lifecycle_events')) return [];
  const boundedLimit = Math.max(1, Math.min(Number(limit) || 10_000, 100_000));
  if (Number.isSafeInteger(Number(queueRowId)) && Number(queueRowId) > 0) {
    return db.prepare('SELECT * FROM job_lifecycle_events WHERE queue_row_id = ? ORDER BY id LIMIT ?')
      .all(Number(queueRowId), boundedLimit);
  }
  return db.prepare('SELECT * FROM job_lifecycle_events ORDER BY id LIMIT ?').all(boundedLimit);
}

export function readRestartObservationCandidates(db, { serverInstanceId, limit = 50 } = {}) {
  if (!db || !tableExists(db, 'job_lifecycle_events')) return [];
  const processJoin = tableExists(db, 'agent_cli_processes')
    ? `LEFT JOIN agent_cli_processes process
         ON process.queue_row_id = registered.queue_row_id
        AND process.session_id = registered.process_session_id
        AND process.pid = registered.process_pid`
    : '';
  const exactIdentity = processJoin ? ', process.os_start_identity AS exact_process_started_at' : '';
  return db.prepare(`
    SELECT registered.*${exactIdentity}
      FROM job_lifecycle_events registered
      ${processJoin}
     WHERE registered.event_type = 'process_registered'
       AND registered.server_instance_id <> ?
       AND NOT EXISTS (
         SELECT 1 FROM job_lifecycle_events ended
          WHERE ended.event_type = 'process_exited'
            AND ended.queue_row_id = registered.queue_row_id
            AND COALESCE(ended.process_session_id, '') = COALESCE(registered.process_session_id, '')
       )
     ORDER BY registered.id
     LIMIT ?
  `).all(String(serverInstanceId || ''), Math.max(1, Math.min(Number(limit) || 50, 500)));
}

export function shadowLifecycleTableExists(db) {
  return tableExists(db, 'job_lifecycle_events');
}
