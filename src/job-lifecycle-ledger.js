import { createHash, randomUUID } from 'node:crypto';

export const JOB_LIFECYCLE_EVENT_TYPES = Object.freeze([
  'queue_accepted',
  'runner_preflight',
  'slot_claimed',
  'process_registered',
  'agent_report_captured',
  'agent_report_unavailable',
  'agent_outcome',
  'task_commit_attributed',
  'process_exited',
  'integration_attempt',
  'integration_result',
  'publication_attempt',
  'publication_result',
  'cleanup_attempt',
  'cleanup_result',
  'slot_released',
  'operator_action',
  'restart_process_observed',
  // #6475 — verified ownership and termination evidence events.
  // These are observational only; the ledger remains fail-open.
  'ownership_established',
  'ownership_refused',
  'graceful_stop_requested',
  'forced_stop_requested',
  'exact_identity_mismatch',
  'prior_instance_adopted',
  'prior_instance_terminated',
  'lease_expired',
  'process_gone',
  'ownership_indeterminate',
]);

const EVENT_TYPE_SET = new Set(JOB_LIFECYCLE_EVENT_TYPES);
const MAX_PENDING_EVENTS = 2_048;
// The 11/09 live queue measured 3.5-9.8ms per event in 100-event flushes.
// Four events bounds the measured synchronous work to roughly 14-39.2ms.
const MAX_FLUSH_EVENTS = 4;
const MAX_TEXT_CHARS = 2_000;
const DIAGNOSTIC_INTERVAL_MS = 60_000;
const SENSITIVE_KEY_RE = /(?:raw|prompt(?:_body|_content)?|content|transcript|terminal|environment|env|secret|credential|password|api[_-]?key|access[_-]?token|auth(?:orization)?)/i;

// The Electron supervisor owns the server generation boundary. Passing that
// identity into the child makes every runner ownership grant attributable to
// the exact sidecar generation that launched it. Standalone/headless servers
// retain a process-local UUID.
export const currentShadowServerInstanceId = String(process.env.ORBIT_SERVER_INSTANCE_ID || '').trim() || randomUUID();

let runtime = {
  enabled: false,
  db: null,
  log: () => {},
  serverInstanceId: currentShadowServerInstanceId,
  pending: [],
  scheduled: false,
  lastDiagnosticAt: 0,
  writeFailures: 0,
  statements: null,
};

function boundedText(value) {
  if (value == null) return null;
  const text = String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (!text) return null;
  return text.slice(0, MAX_TEXT_CHARS);
}

function safeInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function sanitizeEvidence(value, depth = 0) {
  if (value == null || depth > 4) return null;
  if (typeof value === 'string') return boundedText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map(item => sanitizeEvidence(item, depth + 1));
  if (typeof value !== 'object') return boundedText(value);
  const result = {};
  for (const [key, item] of Object.entries(value).slice(0, 100)) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    result[key] = sanitizeEvidence(item, depth + 1);
  }
  return result;
}

function serializeEvidence(value) {
  if (value == null) return null;
  try { return JSON.stringify(sanitizeEvidence(value)); }
  catch { return JSON.stringify({ serializationError: true }); }
}

export function hashPromptPayload(content) {
  return createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');
}

export function jobLifecycleIdempotencyKey(namespace, ...facts) {
  const digest = createHash('sha256').update(JSON.stringify(facts.map(value => value == null ? null : String(value))), 'utf8').digest('hex');
  return `${boundedText(namespace) || 'event'}:${digest}`;
}

export function digestAgentReport(report) {
  if (!report) return null;
  const safe = {
    status: boundedText(report.status ?? report.reportedStatus),
    commit: boundedText(report.commit ?? report.commitHash),
    summary: boundedText(report.summary),
    filesChanged: Array.isArray(report.filesChanged) ? report.filesChanged.map(boundedText).filter(Boolean).sort() : [],
    tests: boundedText(report.tests),
    notes: boundedText(report.notes),
  };
  return createHash('sha256').update(JSON.stringify(safe), 'utf8').digest('hex');
}

export function ensureJobLifecycleEventSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_lifecycle_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      project_slug TEXT,
      prompt_label TEXT,
      prompt_payload_hash TEXT,
      run_token TEXT,
      attempt_id TEXT,
      event_type TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      source_subsystem TEXT NOT NULL,
      server_instance_id TEXT NOT NULL,
      process_session_id TEXT,
      process_pid INTEGER,
      process_started_at TEXT,
      requested_provider TEXT,
      requested_model TEXT,
      requested_runner TEXT,
      requested_harness TEXT,
      resolved_provider TEXT,
      resolved_model TEXT,
      resolved_runner TEXT,
      resolved_harness TEXT,
      agent_report_digest TEXT,
      agent_declared_result TEXT,
      task_commit_sha TEXT,
      attribution_method TEXT,
      integration_transaction_id TEXT,
      integration_ref TEXT,
      integration_result TEXT,
      publication_remote TEXT,
      publication_ref TEXT,
      publication_result TEXT,
      slot_id TEXT,
      lease_identity TEXT,
      cleanup_result TEXT,
      reason TEXT,
      evidence_json TEXT,
      occurred_at TEXT NOT NULL,
      inserted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_job_lifecycle_events_job
      ON job_lifecycle_events(queue_row_id, id);
    CREATE INDEX IF NOT EXISTS idx_job_lifecycle_events_process
      ON job_lifecycle_events(process_session_id, process_pid, event_type);
    CREATE INDEX IF NOT EXISTS idx_job_lifecycle_events_server
      ON job_lifecycle_events(server_instance_id, event_type);
    CREATE TRIGGER IF NOT EXISTS job_lifecycle_events_no_update
      BEFORE UPDATE ON job_lifecycle_events
      BEGIN SELECT RAISE(ABORT, 'job_lifecycle_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS job_lifecycle_events_no_delete
      BEFORE DELETE ON job_lifecycle_events
      BEGIN SELECT RAISE(ABORT, 'job_lifecycle_events is append-only'); END;
  `);
}

function diagnoseFailure(error, event = null) {
  runtime.writeFailures += 1;
  const now = Date.now();
  if (now - runtime.lastDiagnosticAt < DIAGNOSTIC_INTERVAL_MS) return;
  runtime.lastDiagnosticAt = now;
  try {
    runtime.log(`[shadow-lifecycle] observation unavailable; execution continues unchanged (event=${event?.eventType || 'unknown'}, failures=${runtime.writeFailures}): ${error?.message || error}`);
  } catch { /* observation diagnostics are also fail-open */ }
}

function normalizeEvent(event) {
  const eventType = boundedText(event?.eventType);
  const queueRowId = safeInteger(event?.queueRowId);
  if (!EVENT_TYPE_SET.has(eventType) || !queueRowId) return null;
  const occurredAt = boundedText(event?.occurredAt) || new Date().toISOString();
  const idempotencyKey = boundedText(event?.idempotencyKey);
  if (!idempotencyKey) return null;
  return {
    queue_row_id: queueRowId,
    project_slug: boundedText(event?.projectSlug),
    prompt_label: boundedText(event?.promptLabel),
    prompt_payload_hash: boundedText(event?.promptPayloadHash),
    run_token: boundedText(event?.runToken),
    attempt_id: boundedText(event?.attemptId),
    event_type: eventType,
    idempotency_key: idempotencyKey,
    source_subsystem: boundedText(event?.sourceSubsystem) || 'unknown',
    server_instance_id: boundedText(event?.serverInstanceId) || runtime.serverInstanceId,
    process_session_id: boundedText(event?.processSessionId),
    process_pid: safeInteger(event?.processPid),
    process_started_at: boundedText(event?.processStartedAt),
    requested_provider: boundedText(event?.requestedProvider),
    requested_model: boundedText(event?.requestedModel),
    requested_runner: boundedText(event?.requestedRunner),
    requested_harness: boundedText(event?.requestedHarness),
    resolved_provider: boundedText(event?.resolvedProvider),
    resolved_model: boundedText(event?.resolvedModel),
    resolved_runner: boundedText(event?.resolvedRunner),
    resolved_harness: boundedText(event?.resolvedHarness),
    agent_report_digest: boundedText(event?.agentReportDigest),
    agent_declared_result: boundedText(event?.agentDeclaredResult),
    task_commit_sha: boundedText(event?.taskCommitSha)?.toLowerCase() || null,
    attribution_method: boundedText(event?.attributionMethod),
    integration_transaction_id: boundedText(event?.integrationTransactionId),
    integration_ref: boundedText(event?.integrationRef),
    integration_result: boundedText(event?.integrationResult),
    publication_remote: boundedText(event?.publicationRemote),
    publication_ref: boundedText(event?.publicationRef),
    publication_result: boundedText(event?.publicationResult),
    slot_id: boundedText(event?.slotId),
    lease_identity: boundedText(event?.leaseIdentity),
    cleanup_result: boundedText(event?.cleanupResult),
    reason: boundedText(event?.reason),
    evidence_json: serializeEvidence(event?.evidence),
    occurred_at: occurredAt,
  };
}

const INSERT_EVENT_SQL = `
  INSERT OR IGNORE INTO job_lifecycle_events (
    queue_row_id, project_slug, prompt_label, prompt_payload_hash, run_token, attempt_id,
    event_type, idempotency_key, source_subsystem, server_instance_id,
    process_session_id, process_pid, process_started_at,
    requested_provider, requested_model, requested_runner, requested_harness,
    resolved_provider, resolved_model, resolved_runner, resolved_harness,
    agent_report_digest, agent_declared_result, task_commit_sha, attribution_method,
    integration_transaction_id, integration_ref, integration_result,
    publication_remote, publication_ref, publication_result,
    slot_id, lease_identity, cleanup_result, reason, evidence_json, occurred_at
  ) VALUES (
    @queue_row_id, @project_slug, @prompt_label, @prompt_payload_hash, @run_token, @attempt_id,
    @event_type, @idempotency_key, @source_subsystem, @server_instance_id,
    @process_session_id, @process_pid, @process_started_at,
    @requested_provider, @requested_model, @requested_runner, @requested_harness,
    @resolved_provider, @resolved_model, @resolved_runner, @resolved_harness,
    @agent_report_digest, @agent_declared_result, @task_commit_sha, @attribution_method,
    @integration_transaction_id, @integration_ref, @integration_result,
    @publication_remote, @publication_ref, @publication_result,
    @slot_id, @lease_identity, @cleanup_result, @reason, @evidence_json, @occurred_at
  )
`;

function scheduleFlush() {
  if (runtime.scheduled || !runtime.enabled) return;
  runtime.scheduled = true;
  const schedule = typeof setImmediate === 'function' ? setImmediate : (fn => setTimeout(fn, 0));
  const handle = schedule(() => {
    runtime.scheduled = false;
    const batch = runtime.pending.splice(0, MAX_FLUSH_EVENTS);
    let transactionStarted = false;
    try {
      runtime.statements ||= {
        findExisting: runtime.db.prepare('SELECT 1 FROM job_lifecycle_events WHERE idempotency_key = ?'),
        insert: runtime.db.prepare(INSERT_EVENT_SQL),
      };
      runtime.db.exec('BEGIN IMMEDIATE');
      transactionStarted = true;
      for (const event of batch) {
        try {
          // INSERT OR IGNORE's hot-only UNIQUE index cannot see an archived key.
          // Preserve idempotency across both tiers before attempting the insert.
          const existing = runtime.statements.findExisting.get(event.idempotency_key);
          if (!existing) runtime.statements.insert.run(event);
        } catch (error) {
          diagnoseFailure(error, { eventType: event.event_type });
        }
      }
      runtime.db.exec('COMMIT');
      transactionStarted = false;
    } catch (error) {
      if (transactionStarted) {
        try { runtime.db.exec('ROLLBACK'); } catch { /* ledger remains fail-open */ }
      }
      diagnoseFailure(error, { eventType: batch[0]?.event_type });
    }
    if (runtime.pending.length) scheduleFlush();
  });
  handle?.unref?.();
}

export function configureShadowJobLifecycleLedger({ db, log = () => {}, serverInstanceId = currentShadowServerInstanceId, enabled = true } = {}) {
  runtime = {
    ...runtime,
    db: db || null,
    log: typeof log === 'function' ? log : () => {},
    serverInstanceId: boundedText(serverInstanceId) || currentShadowServerInstanceId,
    enabled: enabled === true && !!db,
    statements: runtime.db === db ? runtime.statements : null,
  };
  return Object.freeze({ enabled: runtime.enabled, serverInstanceId: runtime.serverInstanceId });
}

export function initializeShadowJobLifecycleLedger(db, options = {}) {
  try {
    ensureJobLifecycleEventSchema(db);
    return configureShadowJobLifecycleLedger({ db, ...options, enabled: options.enabled !== false });
  } catch (error) {
    configureShadowJobLifecycleLedger({ db: null, ...options, enabled: false });
    diagnoseFailure(error, { eventType: 'schema' });
    return Object.freeze({ enabled: false, serverInstanceId: runtime.serverInstanceId, error: error?.message || String(error) });
  }
}

/**
 * Queue an immutable observation. This function deliberately returns a constant
 * and never exposes ledger state to callers, so it cannot become a decision gate.
 */
export function observeJobLifecycleEvent(event) {
  try {
    if (!runtime.enabled) return false;
    const normalized = normalizeEvent(event);
    if (!normalized) return false;
    if (runtime.pending.length >= MAX_PENDING_EVENTS) {
      diagnoseFailure(new Error('bounded observation queue is full'), event);
      return false;
    }
    runtime.pending.push(normalized);
    scheduleFlush();
  } catch (error) {
    diagnoseFailure(error, event);
  }
  return false;
}

export function shadowJobLifecycleDiagnostics() {
  return Object.freeze({
    enabled: runtime.enabled,
    serverInstanceId: runtime.serverInstanceId,
    pending: runtime.pending.length,
    writeFailures: runtime.writeFailures,
  });
}

export async function flushShadowJobLifecycleEventsForTest() {
  while (runtime.pending.length) {
    await new Promise(resolve => setImmediate(resolve));
  }
}
