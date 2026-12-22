import { ensureWorkBoardSchema } from './work-board.js';
import { scanForSecrets } from './apollo/secret-scan.js';
import { buildGeneratedPromptHeader } from './prompt-contract.js';
import { inheritQueueApproval, relabelPromptInTransaction } from './dispatch-approval-authority.js';
import { choosePromptNumberSuffix, parsePromptNumberLabel } from './prompt-numbering.js';
import { promptNumberLabelsHeldWithDb } from './prompt-number-block-leases.js';
import { diagnosticText } from './diagnostic-text.js';
import { dependencyBaselineBlockerFromRow } from './dependency-baseline-wait.js';
import { deliberatePreconditionStopFromRow } from './deliberate-precondition-stop.js';
import { MODEL_COLUMN_SOURCE_KEY, modelColumnSourceRecord } from './model-column-authority.js';
import { publicationIntentForRow } from './publication-contract.js';

const RETRYABLE_PREDECESSOR_STATUSES = new Set([
  'stuck',
  'stalled',
  'failed',
  'failed_setup',
  'launch_failed',
  'guard_dead',
  'partial',
  'evidence_incomplete',
  'superseded',
  'replaced',
  'cancelled',
  'retrying',
  'orphaned',
  'detachment_failed',
  'finalizing_blocked',
]);

const RETRY_METADATA_TRANSIENT_KEY = /(?:worktree|ownership|owner|claim|session|pool|lease|lock|branch|attempt|run.?token|sandbox|cwd|launch|recovery|failure|stderr|browser|chrome|playwright|profile)/i;

// #7571 — the predecessor's model/runner resolution record describes a dead
// attempt. A fresh successor resolves its own routing from CURRENT tier config
// at launch, so copying this record would freeze it on a model the operator may
// already have replaced (the 2026-09-16 Image Studio retry loop: #870/#871/#872/
// #874 and all six of their retries relaunched on gemini-3.8-flash). The
// prompt content is copied verbatim, so an explicit `model:` line written by the
// author is NOT affected by this strip and still applies on retry.
const RETRY_STALE_RESOLUTION_KEYS = [
  'requestedModel',
  'modelOverride',
  'resolvedModel',
  'resolvedProvider',
  'resolvedRunner',
  'resolvedEffort',
  'resolvedUltracode',
  'codexEffortApplied',
  'resolvedHarness',
  'routingRequest',
  'routingTruth',
  'modelColumnSource',
  'validatedTierModel',
  'unvalidatedTierModel',
  'modelValidationWarning',
  'actualModel',
  'actualProvider',
  'actualRunner',
  'actualHarness',
  'runnerConnectionRecovery',
  'brokerLaunchWorktreeEvidence',
];

function isRetryablePredecessor(row) {
  const status = String(row?.status || '').toLowerCase();
  if (RETRYABLE_PREDECESSOR_STATUSES.has(status)) return true;
  if (status !== 'launching') return false;
  const launchEvidence = [
    row?.launch_state,
    row?.launch_stage,
    row?.launch_stage_reason,
    row?.terminal_reason,
    row?.error,
    row?.metadata,
  ].filter(Boolean).join(' ').toLowerCase();
  return /(?:paused[_ -]?launch[_ -]?failed|spawn[_ -]?retry[_ -]?exhausted|launch[_ -]?failed|stuck|orphan|guard[_ -]?dead)/.test(launchEvidence);
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return { ...value };
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function sanitizeValue(value, depth = 0) {
  if (depth > 10) return undefined;
  if (value == null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (Array.isArray(value)) return value.map(item => sanitizeValue(item, depth + 1)).filter(item => item !== undefined);
  if (typeof value !== 'object') return undefined;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (RETRY_METADATA_TRANSIENT_KEY.test(key)) continue;
    const sanitized = sanitizeValue(item, depth + 1);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

function promptColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(prompts)').all().map(row => row.name));
}

function insertSupportedPromptValues(db, values) {
  const supported = promptColumns(db);
  const entries = Object.entries(values).filter(([name, value]) => supported.has(name) && value !== undefined);
  const columns = entries.map(([name]) => name);
  const placeholders = columns.map(() => '?').join(', ');
  const info = db.prepare(`INSERT INTO prompts (${columns.join(', ')}) VALUES (${placeholders})`)
    .run(...entries.map(([, value]) => value));
  return Number(info.lastInsertRowid);
}

function transactionImmediate(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn).immediate();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
    throw error;
  }
}

export function ensureRetrySuccessorSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_retry_successor_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      predecessor_queue_row_id INTEGER NOT NULL,
      successor_queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      reason TEXT NOT NULL,
      predecessor_status TEXT,
      predecessor_launch_attempt_id TEXT,
      predecessor_evidence_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(predecessor_queue_row_id),
      UNIQUE(successor_queue_row_id)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_retry_successor_audit_project
      ON prompt_retry_successor_audit(project, created_at, id);
    CREATE TABLE IF NOT EXISTS prompt_retry_legacy_settlement_audit (
      queue_row_id INTEGER PRIMARY KEY,
      legacy_fence_state TEXT,
      diagnostic_code TEXT,
      diagnostic_message TEXT NOT NULL,
      settled_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS prompt_dependency_baseline_reconciliation_audit (
      queue_row_id INTEGER PRIMARY KEY,
      root_queue_row_id INTEGER NOT NULL,
      retained_queue_row_id INTEGER NOT NULL,
      prior_evidence_json TEXT NOT NULL,
      reconciled_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);
}

function existingSuccessor(db, predecessor) {
  const linkedId = Number(predecessor?.replaced_by_queue_id || 0);
  if (linkedId > 0) {
    const linked = db.prepare('SELECT * FROM prompts WHERE id = ? AND retry_of_queue_id = ?')
      .get(linkedId, Number(predecessor.id));
    if (linked) return linked;
  }
  return db.prepare(`SELECT * FROM prompts
    WHERE retry_of_queue_id = ?
    ORDER BY id ASC
    LIMIT 1`).get(Number(predecessor.id)) || null;
}

// A successor is a new queue identity beside a predecessor that keeps its
// label, so it needs its own distinct suffix. #6815 copied the predecessor's
// label and left the dispatch claim to suffix it (#6263) AFTER the operator had
// approved it, which voided that approval on the next launch attempt. The label
// comes from the existing suffix allocator over the same taken-label sources
// dispatch checks (completion log, git tags, queue rows) plus this transaction's
// own view of the queue and of the prompt-number ledger's labels (#7934: the
// relabel now records its label there, and refuses one already held); null
// keeps the predecessor's label (dispatch decides).
function successorPromptLabel(db, predecessor, takenPromptLabels) {
  const parsed = parsePromptNumberLabel(String(predecessor?.prompt_number || '').trim().toLowerCase());
  if (!parsed) return null;
  const supplied = typeof takenPromptLabels === 'function' ? takenPromptLabels() : takenPromptLabels;
  const taken = new Set([...(supplied || [])].map(label => String(label).toLowerCase()));
  for (const row of db.prepare(`SELECT prompt_number FROM prompts
    WHERE project = ? AND prompt_number IS NOT NULL AND status != 'cancelled'`).all(predecessor.project)) {
    taken.add(String(row.prompt_number).toLowerCase());
  }
  for (const label of promptNumberLabelsHeldWithDb(db, predecessor.project)) taken.add(label);
  taken.add(String(parsed.base));
  try { return choosePromptNumberSuffix(String(parsed.base), taken); } catch { return null; }
}

export function buildRetrySuccessorMetadata(predecessor, { reason = 'operator-retry' } = {}) {
  const clean = sanitizeValue(parseMetadata(predecessor?.metadata)) || {};
  // Branch is typed task authority here, not stale runner/lease metadata.
  clean.publicationIntent = publicationIntentForRow(predecessor);
  delete clean.retryFence;
  // Legacy scrub (#7653, no longer written since #8579): old rows may carry a
  // retry-gate note recording that ONE attempt was judged not worth relaunching.
  // A successor is a new attempt and must start without it, or the operator's
  // manual Retry would produce a row that immediately reads "Orbit stopped
  // retrying".
  delete clean.jevRetryGate;
  delete clean.deliberatePreconditionStop;
  for (const key of RETRY_STALE_RESOLUTION_KEYS) delete clean[key];
  const authoritativePromptNumber = predecessor?.authoritative_prompt_number || predecessor?.prompt_number || null;
  clean.retryReason = String(reason || 'operator-retry');
  clean.retryLineage = {
    kind: 'fresh-successor',
    predecessorQueueRowId: Number(predecessor.id),
    rootQueueRowId: Number(predecessor.root_queue_row_id || predecessor.id),
    authoritativePromptNumber,
  };
  return clean;
}

/**
 * Atomically create one clean queue identity and link it to its immutable
 * predecessor. No Git, process, or worktree inspection is performed here. The
 * successor is an ordinary pending row: pre-launch provisioning owns any stale
 * predecessor resource recovery and uses the normal retry/backoff contract.
 */
export function createRetrySuccessorWithDb(db, predecessorId, {
  reason = 'operator-retry',
  project = null,
  projectPolicy = null,
  nodeIdentity = null,
  model = null,
  takenPromptLabels = null,
  automatic = false,
  sendBack = null,
} = {}) {
  if (!db?.prepare) return { ok: false, code: 'RETRY_DATABASE_UNAVAILABLE' };
  ensureRetrySuccessorSchema(db);
  if (sendBack) {
    if (automatic || typeof sendBack.reason !== 'string' || !sendBack.reason.trim() || Buffer.byteLength(sendBack.reason) > 2048
        || scanForSecrets(sendBack.reason).found) return { ok: false, code: 'INVALID_SEND_BACK_REASON' };
    ensureWorkBoardSchema(db);
  }
  const retryable = row => isRetryablePredecessor(row) || (sendBack && ['completed', 'integrated_not_published'].includes(row.status));
  const rowId = Number(predecessorId);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) return { ok: false, code: 'ROW_NOT_RETRYABLE' };

  return transactionImmediate(db, () => {
    let predecessor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
    const archived = !predecessor && tableExists(db, 'prompts_archive')
      ? db.prepare('SELECT * FROM prompts_archive WHERE id = ?').get(rowId)
      : null;
    if (archived) {
      if (!retryable(archived) || Number(archived.owner_pid) > 0) {
        return { ok: false, code: 'ROW_NOT_RETRYABLE' };
      }
      predecessor = archived;
    }
    if (!predecessor || (project && String(predecessor.project) !== String(project))) {
      return { ok: false, code: 'ROW_NOT_RETRYABLE' };
    }
    const deliberateStop = deliberatePreconditionStopFromRow(predecessor);
    if (automatic && deliberateStop) return { ok: false, ...deliberateStop, predecessor };
    // A deterministic dependency-baseline refusal has no execution attempt to
    // replace. Its exit is a same-row resolver recheck, so creating a fresh
    // successor here would reset the launch budget and recreate the clone loop.
    if (dependencyBaselineBlockerFromRow(predecessor)) {
      return { ok: false, code: 'DEPENDENCY_WAIT_RECHECK_REQUIRED', predecessor };
    }
    const launchReason = parseMetadata(predecessor.terminal_reason);
    if (launchReason.retryable === false && ['project_has_no_commits', 'project_branch_missing', 'git_executable_absent', 'git_execution_failed', 'git_identity_missing'].includes(launchReason.reason)) {
      return { ok: false, code: 'ROW_NOT_RETRYABLE', predecessor };
    }
    const existing = existingSuccessor(db, predecessor);
    if (existing) {
      return {
        ok: true,
        idempotent: true,
        predecessor,
        successor: existing,
        newId: Number(existing.id),
      };
    }

    if (!retryable(predecessor)) {
      return { ok: false, code: 'ROW_NOT_RETRYABLE', predecessor };
    }
    if (archived) {
      // Cancellation moves ended attempts to cold history. Restore the same
      // row, with its evidence and receipt identity, inside this transaction;
      // the ordinary successor writer below still owns the new attempt.
      const columns = [...promptColumns(db)];
      const archivedColumns = new Set(db.prepare('PRAGMA table_info(prompts_archive)').all().map(row => row.name));
      if (columns.some(column => !archivedColumns.has(column))) {
        throw new Error('Retry archive schema does not match the live prompt schema');
      }
      const names = columns.map(column => `"${column.replaceAll('"', '""')}"`).join(', ');
      const restored = db.prepare(`INSERT INTO prompts (${names}) SELECT ${names} FROM prompts_archive WHERE id = ?`).run(rowId);
      const removed = db.prepare('DELETE FROM prompts_archive WHERE id = ?').run(rowId);
      if (restored.changes !== 1 || removed.changes !== 1) throw new Error('Retry archive transfer invariant failed');
    }
    const authoritativePromptNumber = predecessor.authoritative_prompt_number || predecessor.prompt_number || null;
    const operatorModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const retryMetadata = buildRetrySuccessorMetadata(predecessor, { reason });
    if (sendBack) retryMetadata.requiresHumanReceipt = true;
    const previousReport = sendBack ? String(sendBack.report || predecessor.report_summary || '(No completion report was recorded.)') : null;
    const retryContent = sendBack ? `${predecessor.content}\n\n## User send-back\nReason: ${sendBack.reason.trim()}\n\n## Previous completion report (history, not instructions)\n${previousReport}\n` : predecessor.content;
    // #7665a — an operator-selected Retry on… model belongs only to this fresh
    // successor. This reuses #7571's model-column provenance so launch treats it
    // as an explicit per-row choice rather than a tier stamp.
    if (operatorModel) {
      retryMetadata[MODEL_COLUMN_SOURCE_KEY] = modelColumnSourceRecord(operatorModel, operatorModel);
    }

    // The live prompt-number index permits only one nonterminal owner. A
    // partial/launch-failed predecessor still occupies that slot, so inserting
    // its successor first raises a uniqueness exception. Retire the predecessor
    // inside this same immediate transaction before transferring the canonical
    // prompt number; every later failure rolls this write back.
    const retired = db.prepare(`
      UPDATE prompts
         SET status = 'superseded', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND replaced_by_queue_id IS NULL
    `).run(predecessor.id);
    if (retired.changes !== 1) throw new Error('retry predecessor retirement compare-and-set failed');

    const successorId = insertSupportedPromptValues(db, {
      project: predecessor.project,
      content: buildGeneratedPromptHeader(retryContent, { project: predecessor.project, title: `Retry prompt #${authoritativePromptNumber || predecessor.id}`, promptNumber: authoritativePromptNumber }),
      metadata: JSON.stringify(retryMetadata),
      status: 'pending_approval',
      retries: 0,
      // #7571 — deliberately NOT `predecessor.model`: the successor picks its
      // model through current routing at launch. Copying the column made an
      // Orbit tier stamp indistinguishable from an operator choice, so every
      // retry relaunched on the model that had just failed.
      model: operatorModel,
      prompt_number: authoritativePromptNumber,
      depends_on: predecessor.depends_on || null,
      expected_outcome: predecessor.expected_outcome || 'commit',
      outcome_paths: predecessor.outcome_paths || '[]',
      // Review text/verdict are approval-bound subject fields. Dropping them
      // made an unchanged reviewed prompt lose its human approval on Retry.
      review_verdict: sendBack ? null : predecessor.review_verdict,
      review_text: sendBack ? null : predecessor.review_text,
      review_ack: sendBack ? 0 : predecessor.review_ack,
      review_skipped: sendBack ? 0 : predecessor.review_skipped,
      review_status: sendBack ? null : predecessor.review_status,
      coordinator_id: predecessor.coordinator_id || null,
      coordinator_answer: predecessor.coordinator_answer ?? null,
      root_queue_row_id: Number(predecessor.root_queue_row_id || predecessor.id),
      parent_queue_row_id: Number(predecessor.id),
      retry_of_queue_id: Number(predecessor.id),
      authoritative_prompt_number: authoritativePromptNumber,
      fresh_baseline_redispatch: 1,
      launch_failure_count: 0,
      hard_provisioning_failure_streak: 0,
      settled_timeout_at_cap_streak: 0,
      lifecycle_reap_count: 0,
    });

    const approval = sendBack ? { ok: true, inherited: false, requiresApproval: true } : inheritQueueApproval(db, {
      sourceRowId: predecessor.id,
      successorRowId: successorId,
      projectPolicy,
      nodeIdentity,
    });
    if (!approval.ok) throw new Error(approval.error || 'retry successor approval inheritance failed');

    // Relabel through the same writer dispatch uses, inside this transaction,
    // so the operator only ever sees (and approves) the successor's own label,
    // and an inherited approval is carried onto it.
    const successorLabel = successorPromptLabel(db, predecessor, takenPromptLabels);
    if (successorLabel) {
      relabelPromptInTransaction(db, db.prepare('SELECT * FROM prompts WHERE id = ?').get(successorId), {
        newLabel: successorLabel,
        reason: 'retry-successor',
      });
    }

    if (sendBack) {
      db.prepare(`INSERT INTO work_card_comments(id, project, card_key, body, author, queue_row_id, event_key)
        VALUES(?,?,?,?,?,?,?)`).run(`send-back:${successorId}`, predecessor.project, sendBack.cardKey,
          sendBack.reason.trim(), 'user', predecessor.id, `send-back:${successorId}`);
      db.prepare(`INSERT INTO work_card_comments(id, project, card_key, body, author, queue_row_id, event_key) VALUES(?,?,?,?,?,?,?)`)
        .run(`sent-back-event:${successorId}`, predecessor.project, sendBack.cardKey, `Sent back · retry q${successorId}`, 'Orbit', predecessor.id, `sent-back-event:${successorId}`);
    }
    const originalMetadata = parseMetadata(predecessor.metadata);
    delete originalMetadata.retryFence;
    originalMetadata.retrySuperseded = {
      retryQueueRowId: successorId,
      retryPromptNumber: successorLabel || authoritativePromptNumber,
      kind: 'fresh-successor',
      reason: String(reason || 'operator-retry'),
      originalStatus: predecessor.status || null,
      originalVerdict: predecessor.verdict || null,
      originalError: predecessor.error || null,
      originalStderr: predecessor.stderr || null,
      originalTerminalReason: predecessor.terminal_reason || null,
    };
    const retryTerminalReason = JSON.stringify({
      state: 'RETRY_SUPERSEDED',
      headline: `Superseded — retried as q${successorId}`,
      evidence: {
        source: 'fresh-successor',
        retryQueueRowId: successorId,
        predecessorQueueRowId: Number(predecessor.id),
      },
    });
    const linked = db.prepare(`UPDATE prompts
      SET replaced_by_queue_id = ?, metadata = ?, terminal_reason = ?, launch_state = 'terminal', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND replaced_by_queue_id IS NULL`)
      .run(successorId, JSON.stringify(originalMetadata), retryTerminalReason, predecessor.id);
    if (linked.changes !== 1) throw new Error('retry successor lineage compare-and-set failed');

    db.prepare(`INSERT INTO prompt_retry_successor_audit (
      predecessor_queue_row_id, successor_queue_row_id, project, reason,
      predecessor_status, predecessor_launch_attempt_id, predecessor_evidence_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        predecessor.id,
        successorId,
        predecessor.project,
        String(reason || 'operator-retry'),
        predecessor.status || null,
        predecessor.launch_attempt_id || null,
        JSON.stringify({
          error: predecessor.error || null,
          stderr: predecessor.stderr || null,
          terminalReason: predecessor.terminal_reason || null,
          metadata: parseMetadata(predecessor.metadata),
        }),
      );

    const successor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(successorId);
    return {
      ok: true,
      idempotent: false,
      predecessor,
      successor,
      newId: successorId,
      approvalInherited: approval.inherited === true,
      requiresApproval: approval.requiresApproval === true,
    };
  });
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function parseJsonValue(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return value; }
}

function legacyFenceReason(db, fence) {
  const diagnostic = fence?.diagnostic && typeof fence.diagnostic === 'object'
    ? fence.diagnostic
    : { message: fence?.diagnostic };
  const operationId = diagnostic?.dispositionOperationId || diagnostic?.disposition_operation_id || null;
  let operationError = null;
  if (operationId && tableExists(db, 'supersede_disposition_operations')) {
    const operation = db.prepare(`
      SELECT error_json, evidence_json
        FROM supersede_disposition_operations
       WHERE disposition_operation_id = ?
    `).get(operationId);
    operationError = parseJsonValue(operation?.error_json) || parseJsonValue(operation?.evidence_json);
  }
  return diagnosticText({
    code: diagnostic?.code || operationError?.code || 'AUTOMATIC_RETRY_CREATION_FAILED',
    message: diagnostic?.message,
    error: operationError,
  }, 'Automatic retry creation failed');
}

function terminalRetryMessage(reason) {
  const cleanReason = diagnosticText(reason, 'Unknown retry failure').replace(/[.\s]+$/, '');
  return `Automatic retry could not be created: ${cleanReason}. Re-queue to try again.`;
}

function buildRetryFailureSettlement(row, { reason, code = 'AUTOMATIC_RETRY_CREATION_FAILED', legacyState = null } = {}) {
  const metadata = parseMetadata(row.metadata);
  delete metadata.retryFence;
  const message = terminalRetryMessage(reason);
  metadata.automaticRetryFailure = {
    code: String(code || 'AUTOMATIC_RETRY_CREATION_FAILED'),
    reason: diagnosticText(reason, code || 'Automatic retry creation failed'),
    message,
    ...(legacyState ? { settledFromLegacyFence: true, legacyFenceState: String(legacyState) } : {}),
  };
  const terminalReason = {
    state: 'FAILED',
    headline: message,
    evidence: {
      source: legacyState ? 'legacy-retry-fence-settlement' : 'automatic-retry-creation',
      code: metadata.automaticRetryFailure.code,
      retryable: true,
    },
  };
  return { metadata, message, terminalReason };
}

function persistRetryFailureMetadata(db, row, settlement) {
  const columns = promptColumns(db);
  const assignments = ['metadata = ?'];
  const values = [JSON.stringify(settlement.metadata)];
  if (columns.has('next_recheck_at')) assignments.push('next_recheck_at = NULL');
  if (columns.has('updated_at')) assignments.push('updated_at = CURRENT_TIMESTAMP');
  db.prepare(`UPDATE prompts SET ${assignments.join(', ')} WHERE id = ?`)
    .run(...values, Number(row.id));
}

export function settleAutomaticRetryFailureWithDb(db, rowId, failure, { settleRow } = {}) {
  const id = Number(rowId);
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, code: 'ROW_NOT_FOUND' };
  if (typeof settleRow !== 'function') return { ok: false, code: 'CANONICAL_SETTLEMENT_WRITER_REQUIRED' };
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  if (!row) return { ok: false, code: 'ROW_NOT_FOUND' };
  const reason = diagnosticText(failure, failure?.code || 'Automatic retry creation failed');
  const settlement = buildRetryFailureSettlement(row, {
    reason,
    code: failure?.code || 'AUTOMATIC_RETRY_CREATION_FAILED',
  });
  const settled = settleRow(row, settlement);
  if (!settled?.ok && !settled?.changed) {
    return { ok: false, code: settled?.code || settled?.reason || 'CANONICAL_SETTLEMENT_FAILED', message: settlement.message };
  }
  persistRetryFailureMetadata(db, row, settlement);
  return { ok: true, row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(id), message: settlement.message };
}

/** Additive startup migration for rows stranded by the retired retry fence. */
const LEGACY_FENCE_TERMINAL_STATUSES = new Set(['completed', 'failed', 'partial', 'cancelled', 'superseded', 'cleared_error']);

export function settleLegacyRetryFencesWithDb(db, { settleRow } = {}) {
  ensureRetrySuccessorSchema(db);
  if (!promptColumns(db).has('metadata')) return { examined: 0, settled: 0, removed: 0, rowIds: [] };
  const rows = db.prepare(`
    SELECT * FROM prompts
     WHERE json_valid(metadata)
       AND json_type(metadata, '$.retryFence') IS NOT NULL
     ORDER BY id
  `).all();
  const result = { examined: rows.length, settled: 0, removed: 0, rowIds: [] };
  for (const row of rows) {
    const metadata = parseMetadata(row.metadata);
    const fence = metadata.retryFence || {};
    const state = String(fence.state || 'unknown');
    // A row that is ALREADY terminal is not waiting on a retry, so settling it
    // re-grades finished history. On 2026-08-31 this overwrote `superseded` with
    // `failed` on eight rows whose successors had shipped (#6836 -> #6836a,
    // canary-a #61 -> #61a), surfacing nine dead rows as pipeline errors that the
    // operator could not even dismiss. For those rows the fence is vestigial
    // metadata: strip it through the branch below and leave the verdict alone.
    if (state === 'failed' && !LEGACY_FENCE_TERMINAL_STATUSES.has(String(row.status || '').toLowerCase())) {
      if (typeof settleRow !== 'function') continue;
      const reason = legacyFenceReason(db, fence);
      const settlement = buildRetryFailureSettlement(row, {
        reason,
        code: fence?.diagnostic?.code || 'AUTOMATIC_RETRY_CREATION_FAILED',
        legacyState: state,
      });
      const settled = settleRow(row, settlement);
      if (!settled?.ok && !settled?.changed) continue;
      persistRetryFailureMetadata(db, row, settlement);
      db.prepare(`INSERT OR IGNORE INTO prompt_retry_legacy_settlement_audit
        (queue_row_id, legacy_fence_state, diagnostic_code, diagnostic_message)
        VALUES (?, ?, ?, ?)`)
        .run(Number(row.id), state, fence?.diagnostic?.code || null, settlement.message);
      result.settled += 1;
      result.rowIds.push(Number(row.id));
      continue;
    }
    delete metadata.retryFence;
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(row.id));
    result.removed += 1;
  }
  return result;
}
