import { scrubSecurity } from './safety.js';

// Replaces the transient-only Security update notification path. This is a
// durable record of user-facing scan events, never a queue or dispatch authority.
export function createSecurityNotificationStore(db, { now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS security_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL, message TEXT NOT NULL, run_id TEXT,
    finding_id TEXT, project_id TEXT, created_at TEXT NOT NULL
  );`);
  function recordSecurityNotification({ key, type = 'info', message, runId = null, findingId = null, project = null }) {
    if (!key || !message || !['info', 'warning', 'error', 'success'].includes(type)) throw new Error('Invalid Security notification.');
    db.prepare('INSERT OR IGNORE INTO security_notifications (event_key,type,message,run_id,finding_id,project_id,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(String(key).slice(0, 256), type, scrubSecurity(String(message).slice(0, 1000)), runId, findingId, project, now());
  }
  function listSecurityNotifications({ after = 0, limit = 100 } = {}) {
    const cursor = Number.isSafeInteger(after) && after > 0 ? after : 0;
    const count = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, limit)) : 100;
    const rows = cursor
      ? db.prepare('SELECT * FROM security_notifications WHERE id>? ORDER BY id ASC LIMIT ?').all(cursor, count)
      : db.prepare('SELECT * FROM security_notifications ORDER BY id DESC LIMIT ?').all(count).reverse();
    return rows.map(row => ({ id: `security-${row.id}`, sequence: row.id, type: row.type, message: row.message,
      timestamp: row.created_at, category: 'security', dedupeKey: `security:${row.event_key}`,
      meta: { kind: 'security', runId: row.run_id, findingId: row.finding_id, project: row.project_id } }));
  }
  return { recordSecurityNotification, listSecurityNotifications };
}
