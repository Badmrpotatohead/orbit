// Operator-facing alarms must say what happened, show the evidence, and name
// one usable action.  Evidence contradictions are telemetry, never warnings.
export const SUPPRESSED_FALSE_ALARM_EVENT = 'suppressed-false-alarm';

function text(value) {
  return String(value || '').trim();
}

function normalizedFiles(files) {
  return Array.isArray(files) ? files.map(text).filter(Boolean) : [];
}

export function evaluateOperatorMessage({
  kind = 'operator-message',
  severity = 'warning',
  whatHappened = '',
  evidenceSummary = '',
  actionRequired = false,
  action = null,
  evidence = {},
} = {}) {
  const files = normalizedFiles(evidence.files);
  const ahead = evidence.ahead == null ? null : Number(evidence.ahead);
  const behind = evidence.behind == null ? null : Number(evidence.behind);
  const conflictingPaths = normalizedFiles(evidence.conflictingPaths);
  let suppressionReason = null;

  if (kind === 'auto-push-divergence' && ahead === 0 && behind === 0 && conflictingPaths.length === 0) {
    suppressionReason = 'already-in-sync';
  } else if (kind === 'files-gate' && files.length === 0) {
    suppressionReason = 'no-files-to-review';
  } else if (kind === 'merge-marker-pause' && evidence.porcelainClean === true) {
    suppressionReason = 'pause-trigger-no-longer-exists';
  }

  const actionText = typeof action === 'string' ? text(action) : text(action?.label || action?.step);
  const actionable = actionRequired === true && Boolean(actionText);
  const requiredFieldsPresent = Boolean(text(whatHappened) && text(evidenceSummary));
  const informational = !actionable || !requiredFieldsPresent;

  return {
    kind,
    suppressed: Boolean(suppressionReason),
    suppressionReason,
    severity: suppressionReason || informational ? 'info' : severity,
    whatHappened: text(whatHappened),
    evidenceSummary: text(evidenceSummary),
    actionRequired: actionable,
    action: actionable ? action : null,
    evidence: { ...evidence, files, conflictingPaths },
  };
}

export function recordSuppressedFalseAlarmTelemetry(db, message, { project = null, logger = null } = {}) {
  if (!message?.suppressed) return null;
  const event = {
    type: SUPPRESSED_FALSE_ALARM_EVENT,
    kind: message.kind,
    reason: message.suppressionReason,
    project,
    evidence: message.evidence || {},
  };
  try {
    if (db?.exec && db?.prepare) {
      db.exec(`CREATE TABLE IF NOT EXISTS operator_message_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        message_kind TEXT NOT NULL,
        suppression_reason TEXT NOT NULL,
        project TEXT,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      db.prepare(`INSERT INTO operator_message_telemetry
        (event_type, message_kind, suppression_reason, project, evidence_json)
        VALUES (?, ?, ?, ?, ?)`).run(event.type, event.kind, event.reason, project, JSON.stringify(event.evidence));
    }
  } catch (error) {
    logger?.(`[operator-message] telemetry persistence failed: ${error?.message || error}`);
  }
  logger?.(`[operator-message] ${JSON.stringify(event)}`);
  return event;
}
