import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateOperatorMessage,
  recordSuppressedFalseAlarmTelemetry,
  SUPPRESSED_FALSE_ALARM_EVENT,
} from '../src/operator-message-contract.js';
import { buildAutoPushRecoveryRecord } from '../src/auto-push-divergence-recovery.js';

function telemetryDb() {
  const rows = [];
  return {
    rows,
    exec() {},
    prepare(sql) {
      if (/INSERT INTO operator_message_telemetry/i.test(sql)) {
        return { run(eventType, messageKind, suppressionReason, project, evidenceJson) {
          rows.push({ event_type: eventType, message_kind: messageKind, suppression_reason: suppressionReason, project, evidence_json: evidenceJson });
        } };
      }
      throw new Error(`Unexpected telemetry SQL: ${sql}`);
    },
  };
}

function suppressed(kind, evidence) {
  return evaluateOperatorMessage({
    kind,
    severity: 'warning',
    whatHappened: 'Orbit detected a condition.',
    evidenceSummary: 'Evidence was collected.',
    actionRequired: true,
    action: { label: 'Resolve the named condition.' },
    evidence,
  });
}

test('#6309 known false alarms are suppressed and recorded as telemetry', () => {
  const db = telemetryDb();
  const cases = [
    suppressed('auto-push-divergence', { ahead: 0, behind: 0, conflictingPaths: [] }),
    suppressed('files-gate', { files: [] }),
    suppressed('merge-marker-pause', { porcelainClean: true, files: [] }),
  ];
  for (const message of cases) {
    assert.equal(message.suppressed, true);
    assert.equal(message.severity, 'info');
    assert.equal(recordSuppressedFalseAlarmTelemetry(db, message, { project: 'orbit' }).type, SUPPRESSED_FALSE_ALARM_EVENT);
  }
  const events = db.rows.map(({ event_type, message_kind, suppression_reason }) => ({ event_type, message_kind, suppression_reason }));
  assert.deepEqual(events, [
    { event_type: SUPPRESSED_FALSE_ALARM_EVENT, message_kind: 'auto-push-divergence', suppression_reason: 'already-in-sync' },
    { event_type: SUPPRESSED_FALSE_ALARM_EVENT, message_kind: 'files-gate', suppression_reason: 'no-files-to-review' },
    { event_type: SUPPRESSED_FALSE_ALARM_EVENT, message_kind: 'merge-marker-pause', suppression_reason: 'pause-trigger-no-longer-exists' },
  ]);
});

test('#6309 a real dirty-file gate names files and has one usable re-scan action', () => {
  const message = evaluateOperatorMessage({
    kind: 'files-gate', severity: 'warning',
    whatHappened: 'Orbit paused before launch because tracked files need review.',
    evidenceSummary: 'Affected files: src/server.js, tests/server.test.mjs.',
    actionRequired: true,
    action: { label: 'Commit or ignore the listed files, then re-scan working tree.' },
    evidence: { files: ['src/server.js', 'tests/server.test.mjs'] },
  });
  assert.equal(message.suppressed, false);
  assert.equal(message.severity, 'warning');
  assert.equal(message.actionRequired, true);
  assert.match(message.action.label, /commit or ignore.*re-scan/i);
  assert.deepEqual(message.evidence.files, ['src/server.js', 'tests/server.test.mjs']);
});

test('#6309 a genuine push failure remains actionable and names its reason', () => {
  const message = evaluateOperatorMessage({
    kind: 'auto-push-divergence', severity: 'warning',
    whatHappened: 'Orbit could not publish local commits after auto-push recovery.',
    evidenceSummary: 'Branch main against origin/main: ahead=1, behind=1; conflicting paths: src/server.js.',
    actionRequired: true,
    action: { label: 'Resolve the named conflicting paths, then push again.' },
    evidence: { ahead: 1, behind: 1, conflictingPaths: ['src/server.js'] },
  });
  assert.equal(message.suppressed, false);
  assert.equal(message.severity, 'warning');
  assert.match(message.evidenceSummary, /src\/server\.js/);
  assert.match(message.action.label, /resolve the named conflicting paths/i);
});

test('#6309 a synchronized recovery is displayed as informational, not an alarm', () => {
  const record = buildAutoPushRecoveryRecord({ ok: false, ahead: 0, behind: 0, conflictingPaths: [] }, { upstream: 'origin/main' });
  assert.equal(record.status, 'info');
  assert.match(record.summary, /already in sync/i);
});
