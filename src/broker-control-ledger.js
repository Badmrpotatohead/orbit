import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { getDatabase } from './db-driver.js';

const require = createRequire(import.meta.url);

const TERMINAL_STATES = new Set(['ACCEPTED', 'REJECTED', 'COMPLETED']);
const SCHEMA_READY = new WeakSet();

export function openBrokerControlDatabase(path) {
  try {
    return getDatabase(path);
  } catch (error) {
    const abiMismatch = error?.code === 'ERR_DLOPEN_FAILED'
      || /NODE_MODULE_VERSION|compiled against a different Node\.js version/i.test(String(error?.message || ''));
    if (!abiMismatch) throw error;
    // Test/CLI Node may intentionally differ from Electron's native ABI. The
    // built-in synchronous driver preserves the same narrow ledger interface
    // without rewriting the linked dependency tree.
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(path);
  }
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

export function canonicalBrokerControlPayload(type, sessionId, brokerGeneration, payload = {}) {
  return JSON.stringify(stableValue({
    brokerGeneration: Number(brokerGeneration),
    payload,
    sessionId: String(sessionId || ''),
    type: String(type || ''),
  }));
}

export function brokerControlPayloadHash(type, sessionId, brokerGeneration, payload = {}) {
  return createHash('sha256')
    .update(canonicalBrokerControlPayload(type, sessionId, brokerGeneration, payload))
    .digest('hex');
}

export function safeControlFingerprint(value, prefix = 'fp') {
  const digest = createHash('sha256').update(String(value || '')).digest('hex').slice(0, 20);
  return `${prefix}:${digest}`;
}

export function brokerGrantFingerprint(grant) {
  const safeIdentity = grant && typeof grant === 'object' ? {
    queueRowId: Number(grant.queueRowId) || null,
    launchAttemptId: String(grant.launchAttemptId || ''),
    sessionId: String(grant.sessionId || ''),
    pid: Number(grant.pid) || null,
    processStartIdentity: String(grant.processStartIdentity || ''),
    serverInstanceId: String(grant.serverInstanceId || ''),
    leaseDeadline: String(grant.leaseDeadline || ''),
    maxAttemptDeadline: String(grant.maxAttemptDeadline || ''),
    runTokenFingerprint: safeControlFingerprint(grant.runToken, 'run'),
    intentTokenFingerprint: safeControlFingerprint(grant.intentToken, 'intent'),
  } : {};
  return safeControlFingerprint(JSON.stringify(stableValue(safeIdentity)), 'grant');
}

/**
 * Persistable ownership evidence for broker-control diagnostics.
 *
 * The two bearer tokens are intentionally replaced with one-way fingerprints;
 * every other value is an identity fence rather than a credential. Keeping the
 * complete non-secret tuple makes a future mismatch diagnosable without giving
 * the control ledger authority to replay a grant.
 */
export function safeOwnershipTupleEvidence(tuple) {
  if (!tuple || typeof tuple !== 'object') return null;
  return {
    queueRowId: Number.isSafeInteger(Number(tuple.queueRowId)) ? Number(tuple.queueRowId) : null,
    project: String(tuple.project || ''),
    runTokenFingerprint: String(tuple.runTokenFingerprint || '')
      || safeControlFingerprint(tuple.runToken, 'run'),
    intentTokenFingerprint: String(tuple.intentTokenFingerprint || '')
      || safeControlFingerprint(tuple.intentToken, 'intent'),
    launchAttemptId: String(tuple.launchAttemptId || ''),
    sessionId: String(tuple.sessionId || ''),
    runnerType: String(tuple.runnerType || ''),
    pid: Number.isSafeInteger(Number(tuple.pid)) ? Number(tuple.pid) : null,
    processStartIdentity: String(tuple.processStartIdentity || ''),
    serverInstanceId: String(tuple.serverInstanceId || ''),
    leaseDeadline: String(tuple.leaseDeadline || ''),
    maxAttemptDeadline: String(tuple.maxAttemptDeadline || ''),
  };
}

export function ensureBrokerControlLedgerSchema(db) {
  if (SCHEMA_READY.has(db)) return;
  try { db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;'); } catch { /* existing runtime policy remains authoritative */ }
  db.exec(`
    CREATE TABLE IF NOT EXISTS broker_control_outcomes (
      request_id TEXT PRIMARY KEY,
      queue_row_id INTEGER,
      launch_attempt_id TEXT,
      broker_session_id TEXT NOT NULL,
      broker_generation INTEGER NOT NULL,
      control_message_type TEXT NOT NULL,
      canonical_payload_hash TEXT NOT NULL,
      pid INTEGER,
      run_token_fingerprint TEXT,
      grant_fingerprint TEXT,
      issued_state TEXT NOT NULL DEFAULT 'ISSUED' CHECK (issued_state = 'ISSUED'),
      terminal_state TEXT CHECK (terminal_state IS NULL OR terminal_state IN ('ACCEPTED', 'REJECTED', 'COMPLETED')),
      accepted INTEGER CHECK (accepted IS NULL OR accepted IN (0, 1)),
      stable_reason_code TEXT,
      result_payload TEXT,
      created_at TEXT NOT NULL,
      settled_at TEXT,
      settled_by_broker_pid INTEGER,
      settlement_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_broker_control_attempt
      ON broker_control_outcomes(queue_row_id, launch_attempt_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_broker_control_session
      ON broker_control_outcomes(broker_session_id, broker_generation, control_message_type);

    CREATE TABLE IF NOT EXISTS broker_control_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL,
      recorded_payload_hash TEXT NOT NULL,
      conflicting_payload_hash TEXT NOT NULL,
      broker_session_id TEXT,
      broker_generation INTEGER,
      stable_reason_code TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_broker_control_conflicts_request
      ON broker_control_conflicts(request_id, recorded_at);
  `);
  SCHEMA_READY.add(db);
}

function iso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

function safeResultPayload(result) {
  if (!result || typeof result !== 'object') return null;
  const safe = {
    accepted: result.accepted === true,
    alreadyTerminated: result.alreadyTerminated === true,
    grantAccepted: result.grantAccepted === true,
    reason: String(result.reason || ''),
    settlement: String(result.settlement || ''),
    ...(result.released === true ? { released: true, eventId: String(result.eventId || '') } : {}),
  };
  if (Array.isArray(result.mismatches)) {
    safe.mismatches = result.mismatches.map(String);
  }
  if (Object.prototype.hasOwnProperty.call(result, 'suppliedOwnership')) {
    safe.suppliedOwnership = safeOwnershipTupleEvidence(result.suppliedOwnership);
  }
  if (Object.prototype.hasOwnProperty.call(result, 'brokerOwnership')) {
    safe.brokerOwnership = safeOwnershipTupleEvidence(result.brokerOwnership);
  }
  return JSON.stringify(safe);
}

export function issueBrokerControlRequest(db, request, { now = new Date() } = {}) {
  ensureBrokerControlLedgerSchema(db);
  const row = {
    requestId: String(request?.requestId || '').trim(),
    queueRowId: Number.isSafeInteger(Number(request?.queueRowId)) ? Number(request.queueRowId) : null,
    launchAttemptId: String(request?.launchAttemptId || '').trim() || null,
    brokerSessionId: String(request?.brokerSessionId || '').trim(),
    brokerGeneration: Number(request?.brokerGeneration),
    controlMessageType: String(request?.controlMessageType || '').trim(),
    canonicalPayloadHash: String(request?.canonicalPayloadHash || '').trim(),
    pid: Number.isSafeInteger(Number(request?.pid)) ? Number(request.pid) : null,
    runTokenFingerprint: String(request?.runTokenFingerprint || '').trim() || null,
    grantFingerprint: String(request?.grantFingerprint || '').trim() || null,
  };
  if (!row.requestId || !row.brokerSessionId || !Number.isSafeInteger(row.brokerGeneration)
    || !row.controlMessageType || !row.canonicalPayloadHash) {
    return { ok: false, reason: 'invalid-broker-control-issue' };
  }
  const existing = readBrokerControlOutcome(db, row.requestId);
  if (existing) {
    if (existing.canonical_payload_hash !== row.canonicalPayloadHash) {
      recordBrokerControlConflict(db, {
        requestId: row.requestId,
        recordedPayloadHash: existing.canonical_payload_hash,
        conflictingPayloadHash: row.canonicalPayloadHash,
        brokerSessionId: row.brokerSessionId,
        brokerGeneration: row.brokerGeneration,
        reasonCode: 'request-id-payload-mismatch',
        now,
      });
      return { ok: false, conflict: true, reason: 'request-id-payload-mismatch', outcome: existing };
    }
    return { ok: true, replayed: true, reason: 'broker-control-request-replayed', outcome: existing };
  }
  db.prepare(`
    INSERT INTO broker_control_outcomes (
      request_id, queue_row_id, launch_attempt_id, broker_session_id,
      broker_generation, control_message_type, canonical_payload_hash, pid,
      run_token_fingerprint, grant_fingerprint, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.requestId,
    row.queueRowId,
    row.launchAttemptId,
    row.brokerSessionId,
    row.brokerGeneration,
    row.controlMessageType,
    row.canonicalPayloadHash,
    row.pid,
    row.runTokenFingerprint,
    row.grantFingerprint,
    iso(now),
  );
  return { ok: true, replayed: false, reason: 'broker-control-request-issued', outcome: readBrokerControlOutcome(db, row.requestId) };
}

export function readBrokerControlOutcome(db, requestId) {
  ensureBrokerControlLedgerSchema(db);
  return db.prepare(`SELECT * FROM broker_control_outcomes WHERE request_id = ?`)
    .get(String(requestId || '').trim()) || null;
}

export function recordBrokerControlConflict(db, {
  requestId,
  recordedPayloadHash,
  conflictingPayloadHash,
  brokerSessionId,
  brokerGeneration,
  reasonCode = 'request-id-payload-mismatch',
  now = new Date(),
} = {}) {
  ensureBrokerControlLedgerSchema(db);
  db.prepare(`
    INSERT INTO broker_control_conflicts (
      request_id, recorded_payload_hash, conflicting_payload_hash,
      broker_session_id, broker_generation, stable_reason_code, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(requestId || ''),
    String(recordedPayloadHash || ''),
    String(conflictingPayloadHash || ''),
    brokerSessionId == null ? null : String(brokerSessionId),
    Number.isSafeInteger(Number(brokerGeneration)) ? Number(brokerGeneration) : null,
    String(reasonCode),
    iso(now),
  );
}

export function settleBrokerControlRequest(db, {
  requestId,
  canonicalPayloadHash,
  terminalState,
  accepted,
  reasonCode,
  result = null,
  brokerPid = process.pid,
  now = new Date(),
} = {}) {
  ensureBrokerControlLedgerSchema(db);
  const id = String(requestId || '').trim();
  const hash = String(canonicalPayloadHash || '').trim();
  const terminal = String(terminalState || '').trim().toUpperCase();
  const reason = String(reasonCode || '').trim();
  const existing = readBrokerControlOutcome(db, id);
  if (!existing) return { ok: false, reason: 'broker-control-request-not-issued', outcome: null };
  if (existing.canonical_payload_hash !== hash) {
    recordBrokerControlConflict(db, {
      requestId: id,
      recordedPayloadHash: existing.canonical_payload_hash,
      conflictingPayloadHash: hash,
      brokerSessionId: existing.broker_session_id,
      brokerGeneration: existing.broker_generation,
      now,
    });
    return { ok: false, conflict: true, reason: 'request-id-payload-mismatch', outcome: existing };
  }
  if (existing.terminal_state) {
    return { ok: true, replayed: true, reason: 'broker-control-outcome-replayed', outcome: existing };
  }
  if (!TERMINAL_STATES.has(terminal) || !reason) return { ok: false, reason: 'invalid-broker-control-settlement', outcome: existing };
  const info = db.prepare(`
    UPDATE broker_control_outcomes
       SET terminal_state = ?, accepted = ?, stable_reason_code = ?,
           result_payload = ?, settled_at = ?, settled_by_broker_pid = ?,
           settlement_count = settlement_count + 1
     WHERE request_id = ? AND canonical_payload_hash = ? AND terminal_state IS NULL
  `).run(
    terminal,
    accepted === true ? 1 : 0,
    reason,
    safeResultPayload(result),
    iso(now),
    Number.isSafeInteger(Number(brokerPid)) ? Number(brokerPid) : null,
    id,
    hash,
  );
  return {
    ok: info.changes === 1,
    replayed: false,
    reason: info.changes === 1 ? 'broker-control-outcome-settled' : 'broker-control-settlement-race',
    outcome: readBrokerControlOutcome(db, id),
  };
}

export function brokerControlOutcomeResult(outcome) {
  if (!outcome) return null;
  let stored = {};
  try { stored = outcome.result_payload ? JSON.parse(outcome.result_payload) : {}; } catch { stored = {}; }
  return {
    requestId: outcome.request_id,
    payloadHash: outcome.canonical_payload_hash,
    accepted: outcome.terminal_state ? outcome.accepted === 1 : null,
    terminalState: outcome.terminal_state || null,
    reason: outcome.stable_reason_code || (outcome.terminal_state ? 'broker-control-settled' : 'broker-control-issued'),
    pending: !outcome.terminal_state,
    ...stored,
  };
}

export function findExactSettledBrokerControl(db, {
  launchAttemptId,
  brokerSessionId,
  pid,
  grantFingerprint,
  controlMessageType,
} = {}) {
  ensureBrokerControlLedgerSchema(db);
  return db.prepare(`
    SELECT * FROM broker_control_outcomes
     WHERE launch_attempt_id = ? AND broker_session_id = ? AND pid = ?
       AND grant_fingerprint = ? AND control_message_type = ?
       AND terminal_state IN ('ACCEPTED', 'COMPLETED') AND accepted = 1
     ORDER BY settled_at DESC LIMIT 1
  `).get(
    String(launchAttemptId || ''),
    String(brokerSessionId || ''),
    Number(pid),
    String(grantFingerprint || ''),
    String(controlMessageType || ''),
  ) || null;
}
