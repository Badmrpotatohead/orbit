export const INTEGRITY_FLAG_BLOCKING_POSTURE = 'blocking';
export const INTEGRITY_FLAG_RECORD_ONLY_POSTURE = 'record_only';
export const COMPLETION_LOG_MISSING_ENTRY_CLASS = 'completion_log_missing_entry';

export function normalizeIntegrityFlagPosture(value) {
  return value === INTEGRITY_FLAG_RECORD_ONLY_POSTURE
    ? INTEGRITY_FLAG_RECORD_ONLY_POSTURE
    : INTEGRITY_FLAG_BLOCKING_POSTURE;
}

export function ensureIntegrityFlagsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS integrity_flags (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id  INTEGER NOT NULL,
      prompt_number TEXT,
      class         TEXT NOT NULL,
      severity      TEXT NOT NULL,
      posture       TEXT NOT NULL DEFAULT 'blocking',
      detail        TEXT,
      evidence      TEXT,
      detected_at   TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      resolved_at   TEXT DEFAULT NULL,
      triage_text   TEXT DEFAULT NULL,
      triage_action TEXT DEFAULT NULL,
      triage_unavailable_until TEXT DEFAULT NULL,
      triage_attempts INTEGER NOT NULL DEFAULT 0,
      triage_failed_at TEXT DEFAULT NULL,
      triage_failure_reason TEXT DEFAULT NULL,
      UNIQUE(queue_row_id, class)
    );
    CREATE INDEX IF NOT EXISTS idx_integrity_flags_open ON integrity_flags(resolved_at, severity);
    CREATE INDEX IF NOT EXISTS idx_integrity_flags_row ON integrity_flags(queue_row_id);
  `);

  const columns = db.prepare(`PRAGMA table_info(integrity_flags)`).all().map(row => row.name);
  if (!columns.includes('triage_unavailable_until')) {
    db.exec(`ALTER TABLE integrity_flags ADD COLUMN triage_unavailable_until TEXT DEFAULT NULL`);
  }
  if (!columns.includes('posture')) {
    db.exec(`ALTER TABLE integrity_flags ADD COLUMN posture TEXT NOT NULL DEFAULT 'blocking'`);
  }
  if (!columns.includes('triage_attempts')) {
    db.exec(`ALTER TABLE integrity_flags ADD COLUMN triage_attempts INTEGER NOT NULL DEFAULT 0`);
  }
  if (!columns.includes('triage_failed_at')) {
    db.exec(`ALTER TABLE integrity_flags ADD COLUMN triage_failed_at TEXT DEFAULT NULL`);
  }
  if (!columns.includes('triage_failure_reason')) {
    db.exec(`ALTER TABLE integrity_flags ADD COLUMN triage_failure_reason TEXT DEFAULT NULL`);
  }

  // This class has always declared itself observe-only. Promote that existing
  // contract into the first-class column for open rows created before posture
  // was added; all other legacy flag classes retain the blocking default.
  db.prepare(`
    UPDATE integrity_flags
       SET posture = ?
     WHERE class = ?
       AND resolved_at IS NULL
  `).run(INTEGRITY_FLAG_RECORD_ONLY_POSTURE, COMPLETION_LOG_MISSING_ENTRY_CLASS);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_integrity_flags_triage_cooldown
    ON integrity_flags(resolved_at, triage_text, triage_failed_at, triage_unavailable_until);
  `);
}
