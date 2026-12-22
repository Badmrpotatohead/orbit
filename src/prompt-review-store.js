import { createHash, randomUUID } from 'node:crypto';
import { computeApprovalSubjectHash } from './dispatch-approval-authority.js';
import { matchesReviewSchema, REVIEW_RESULT_SCHEMA, INTEGRATION_RESULT_SCHEMA } from './prompt-review-schema.js';

function promptContentHash(content) {
  return createHash('sha256').update(String(content ?? '')).digest('hex');
}

const prepared = new WeakSet();
const editable = new Set(['pending_review', 'pending_approval']);
const waiting = new Set(['awaiting_user_decision', 'awaiting_prompt_approval']);

// Review receipts live beside prompt revisions, so amendment and nonce consumption
// share the queue's transaction. Agent Session process/input authority stays in its
// existing, separate database; cleanup is deliberately not part of this transaction.
export function ensurePromptReviewSchema(db) {
  if (prepared.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_standard_review_invocations (
      prompt_id INTEGER PRIMARY KEY, content_hash TEXT NOT NULL,
      invocation_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
      receipt_json TEXT
    );
    CREATE TABLE IF NOT EXISTS prompt_standard_review_history (
      invocation_id TEXT PRIMARY KEY, prompt_id INTEGER NOT NULL,
      content_hash TEXT NOT NULL, state TEXT NOT NULL, receipt_json TEXT,
      successor_id TEXT NOT NULL, recovery_reason TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prompt_standard_review_attempt_history (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      invocation_id TEXT NOT NULL, prompt_id INTEGER NOT NULL,
      content_hash TEXT NOT NULL, attempt_number INTEGER NOT NULL,
      state TEXT NOT NULL, receipt_json TEXT
    );
    CREATE TABLE IF NOT EXISTS prompt_standard_review_reconciliations (
      invocation_id TEXT PRIMARY KEY, original_state TEXT NOT NULL,
      original_receipt_json TEXT, outcome_receipt_json TEXT NOT NULL, evidence TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prompt_deep_review_sessions (
      id TEXT PRIMARY KEY, prompt_id INTEGER NOT NULL, project TEXT NOT NULL,
      base_hash TEXT NOT NULL, current_hash TEXT NOT NULL,
      runner_id TEXT NOT NULL, model TEXT NOT NULL, auth_source TEXT NOT NULL,
      agent_session_id TEXT UNIQUE, state TEXT NOT NULL,
      disposition TEXT, active INTEGER NOT NULL DEFAULT 1,
      review_json TEXT, integration_json TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS prompt_one_active_deep_review
      ON prompt_deep_review_sessions(prompt_id) WHERE active = 1;
    CREATE TABLE IF NOT EXISTS prompt_deep_review_turns (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, action_key TEXT NOT NULL,
      kind TEXT NOT NULL, base_hash TEXT NOT NULL, state TEXT NOT NULL,
      result_json TEXT, UNIQUE(session_id, action_key)
    );
  `);
  // #7586 — the pipeline card carries the review's own last-change time, so the
  // session row needs one. A session is written from six places (start,
  // transition, recordReview, integrate, close, closed); stamping each of them
  // by hand is six chances to forget, so the stamp is a schema mechanism
  // instead: one insert trigger and one update trigger cover every writer,
  // present and future. A row written before this column existed keeps NULL,
  // which the item reports as an absent time rather than inventing one.
  const sessionColumns = new Set(db.prepare('PRAGMA table_info(prompt_deep_review_sessions)').all().map(column => column.name));
  if (!sessionColumns.has('updated_at')) db.exec('ALTER TABLE prompt_deep_review_sessions ADD COLUMN updated_at TEXT');
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS prompt_deep_review_sessions_stamp_insert
      AFTER INSERT ON prompt_deep_review_sessions
      BEGIN UPDATE prompt_deep_review_sessions SET updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS prompt_deep_review_sessions_touch_update
      AFTER UPDATE ON prompt_deep_review_sessions
      WHEN NEW.updated_at IS OLD.updated_at
      BEGIN UPDATE prompt_deep_review_sessions SET updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = NEW.id; END;
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(prompt_deep_review_turns)').all().map(column => column.name));
  if (!columns.has('expires_at')) db.exec('ALTER TABLE prompt_deep_review_turns ADD COLUMN expires_at INTEGER');
  if (!columns.has('usage_json')) db.exec('ALTER TABLE prompt_deep_review_turns ADD COLUMN usage_json TEXT');
  prepared.add(db);
}

function latestAttemptNumber(db, invocationId) {
  const row = db.prepare(`SELECT MAX(attempt_number) AS attempt_number
    FROM prompt_standard_review_attempt_history WHERE invocation_id = ?`).get(invocationId);
  return Number.isSafeInteger(row?.attempt_number) ? row.attempt_number : 0;
}

function appendAttemptEvent(db, { invocationId, promptId, contentHash, attemptNumber, state, receipt = null }) {
  db.prepare(`INSERT INTO prompt_standard_review_attempt_history
    (invocation_id, prompt_id, content_hash, attempt_number, state, receipt_json)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(invocationId, promptId, contentHash, attemptNumber, state, receipt == null ? null : JSON.stringify(receipt));
}

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function prompt(db, id) {
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  if (!row) fail('PROMPT_NOT_FOUND');
  if (!editable.has(row.status)) fail('PROMPT_NOT_EDITABLE');
  return row;
}

function validateIntegration(original, result) {
  const text = result.finalPrompt;
  if (typeof text !== 'string' || !text.trim() || text.length > 1024 * 1024) fail('INTEGRATION_PROMPT_INVALID');
  const originalLines = original.trim().split(/\r?\n/);
  const revisedLines = text.trim().split(/\r?\n/);
  if (revisedLines[0] !== originalLines[0] || /^\s*```/.test(text)) fail('INTEGRATION_PROMPT_IDENTITY_CHANGED');
  // Routing declarations before the task body are owned by Orbit. Changes require
  // a separate ordinary prompt edit, never reviewer-authorized elevation.
  const headers = lines => lines.slice(1, lines.findIndex((line, i) => i > 0 && /^\s*##\s/.test(line)) < 0 ? 20
    : lines.findIndex((line, i) => i > 0 && /^\s*##\s/.test(line)))
    .filter(line => /^\s*[a-z_][\w-]*\s*:/i.test(line)).map(line => line.trim()).sort();
  if (JSON.stringify(headers(originalLines)) !== JSON.stringify(headers(revisedLines))) fail('INTEGRATION_ROUTING_CHANGED');
  if (!matchesReviewSchema(result, INTEGRATION_RESULT_SCHEMA)) fail('INTEGRATION_RESULT_INVALID');
  for (const key of ['integratedFindingIds', 'unresolvedFindingIds']) {
    if (!Array.isArray(result[key]) || result[key].some(id => typeof id !== 'string')) fail('INTEGRATION_FINDINGS_INVALID');
  }
}

export function claimStandardReview(db, { promptId, content, retryInvocationId }) {
  ensurePromptReviewSchema(db);
  return db.transaction(() => {
    const row = prompt(db, promptId);
    const hash = promptContentHash(content);
    if (hash !== promptContentHash(row.content)) fail('REVIEW_REVISION_CONFLICT');
    const existing = db.prepare('SELECT * FROM prompt_standard_review_invocations WHERE prompt_id = ?').get(promptId);
    if (existing?.state === 'queued' && existing.invocation_id === retryInvocationId) {
      db.prepare("UPDATE prompt_standard_review_invocations SET state = 'claimed' WHERE invocation_id = ? AND state = 'queued'").run(retryInvocationId);
      const attemptNumber = Math.max(1, latestAttemptNumber(db, retryInvocationId));
      appendAttemptEvent(db, { invocationId: retryInvocationId, promptId, contentHash: hash, attemptNumber, state: 'claimed' });
      return { claimed: true, invocationId: retryInvocationId, state: 'claimed' };
    }
    if (existing) return { claimed: false, invocationId: existing.invocation_id, state: existing.state };
    // Existing review evidence is conservatively treated as a spent invocation.
    // Migration must never turn missing historical billing detail into free retries.
    const legacy = Boolean(row.review_text || row.review_verdict || row.review_status === 'reviewing');
    const invocationId = randomUUID();
    db.prepare(`INSERT INTO prompt_standard_review_invocations
      (prompt_id, content_hash, invocation_id, state, receipt_json) VALUES (?, ?, ?, ?, ?)`)
      .run(promptId, hash, invocationId, legacy ? 'legacy_spent' : 'claimed',
        legacy ? JSON.stringify({ verdict: row.review_verdict, text: row.review_text }) : null);
    if (!legacy) appendAttemptEvent(db, { invocationId, promptId, contentHash: hash, attemptNumber: 1, state: 'claimed' });
    return { claimed: !legacy, invocationId, state: legacy ? 'legacy_spent' : 'claimed' };
  })();
}

export function settleStandardReview(db, { invocationId, receipt }) {
  ensurePromptReviewSchema(db);
  const state = isLocalAuthFailure(receipt) ? 'recoverable'
    : receipt?.verdict === 'REVIEW_UNAVAILABLE' ? 'unknown' : 'settled';
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM prompt_standard_review_invocations WHERE invocation_id = ?').get(invocationId);
    if (!row || row.state !== 'claimed') return false;
    const changed = db.prepare(`UPDATE prompt_standard_review_invocations SET state = ?, receipt_json = ?
      WHERE invocation_id = ? AND state = 'claimed'`).run(state, JSON.stringify(receipt), invocationId).changes === 1;
    if (changed) {
      appendAttemptEvent(db, {
        invocationId,
        promptId: row.prompt_id,
        contentHash: row.content_hash,
        attemptNumber: Math.max(1, latestAttemptNumber(db, invocationId)),
        state,
        receipt,
      });
    }
    return changed;
  })();
}

export const MISSING_REVIEW_SESSION = 'OpenAI Sivants path unavailable because no Sivants session is active.';

export function localReviewAuthFailure() {
  return { verdict: 'REVIEW_UNAVAILABLE', reasonCode: 'SIVANTS_SESSION_REQUIRED',
    executionPhase: 'not_dispatched', skipReason: MISSING_REVIEW_SESSION,
    fullText: 'Sign in to resume review. No provider request was sent; your included review is still available.',
    recoveryAction: 'sign_in', reviewState: 'blocked', includedReviewSpent: false };
}

function isLocalAuthFailure(receipt) {
  return receipt?.verdict === 'REVIEW_UNAVAILABLE'
    && receipt.reasonCode === 'SIVANTS_SESSION_REQUIRED' && receipt.executionPhase === 'not_dispatched';
}

export function standardReviewDisposition(saved) {
  const state = saved?.state;
  if (state === 'recoverable') return localReviewAuthFailure();
  if (state === 'unknown' && saved?.receipt?.retryable === true) {
    return {
      ...saved.receipt,
      verdict: 'REVIEW_UNAVAILABLE',
      reviewState: 'blocked',
      recoveryAction: 'retry',
      retryable: true,
      idempotentRetry: true,
      includedReviewSpent: null,
      fullText: saved.receipt.fullText
        || 'Review service temporarily unavailable. Your prompt is safe. Retry the review.',
    };
  }
  if (state === 'unknown' && saved?.receipt?.verdict === 'REVIEW_UNAVAILABLE') {
    return {
      ...saved.receipt,
      reviewState: 'blocked',
      recoveryAction: 'reconcile',
      retryable: false,
      idempotentRetry: false,
    };
  }
  const unknown = state === 'unknown' || (state === 'settled' && saved.receipt?.verdict === 'REVIEW_UNAVAILABLE');
  const reviewState = state === 'queued' ? 'queued'
    : state === 'claimed' ? 'already-running' : unknown ? 'blocked'
      : state === 'settled' && saved.receipt?.verdict !== 'REVIEW_UNAVAILABLE' ? 'finished' : 'already-consumed';
  return { verdict: 'REVIEW_UNAVAILABLE', reviewState,
    reasonCode: unknown ? 'REVIEW_OUTCOME_UNKNOWN' : 'INCLUDED_REVIEW_' + reviewState.toUpperCase().replaceAll('-', '_'),
    recoveryAction: unknown || state === 'claimed' ? 'reconcile' : null,
    includedReviewSpent: true,
    skipReason: unknown ? 'review-outcome-unknown' : 'included-review-already-used',
    fullText: unknown || state === 'claimed' ? 'Review is running or its outcome is unknown. Reconcile the original invocation before retrying.'
        : state === 'queued' ? 'Review retry is queued.' : 'This prompt has already used its included review. Edits do not start another review.' };
}

// Explicit retry replaces the old reset-only route. History is append-only;
// reservation and prompt placement commit together, before enqueue acknowledgement.
export function reserveStandardReviewRetry(db, { promptId, content, hasSession }) {
  ensurePromptReviewSchema(db);
  return db.transaction(() => {
    const row = prompt(db, promptId);
    if (row.content !== content) fail('REVIEW_REVISION_CONFLICT');
    const saved = readStandardReview(db, promptId);
    const retryableUnknown = saved?.state === 'unknown' && saved?.receipt?.retryable === true;
    if (saved?.state !== 'recoverable' && !retryableUnknown) return { queued: false, ...standardReviewDisposition(saved) };
    if (!hasSession) return { queued: false, ...localReviewAuthFailure() };
    if (row.status !== 'pending_approval') return { queued: false, reviewState: 'already-running', fullText: 'Review is already running.' };
    const invocationId = retryableUnknown ? saved.invocation_id : randomUUID();
    if (!retryableUnknown) {
      db.prepare(`INSERT INTO prompt_standard_review_history
        (invocation_id, prompt_id, content_hash, state, receipt_json, successor_id, recovery_reason)
        VALUES (?, ?, ?, ?, ?, ?, 'explicit-local-auth-retry')`)
        .run(saved.invocation_id, promptId, saved.content_hash, saved.state, saved.receipt_json, invocationId);
    }
    db.prepare(`UPDATE prompt_standard_review_invocations
      SET invocation_id = ?, content_hash = ?, state = 'queued', receipt_json = ? WHERE prompt_id = ?`)
      .run(invocationId, promptContentHash(content), retryableUnknown ? saved.receipt_json : null, promptId);
    const attemptNumber = retryableUnknown ? latestAttemptNumber(db, invocationId) + 1 : 1;
    appendAttemptEvent(db, {
      invocationId,
      promptId,
      contentHash: promptContentHash(content),
      attemptNumber,
      state: 'queued',
      receipt: retryableUnknown ? saved.receipt : null,
    });
    db.prepare(`UPDATE prompts SET status = 'pending_review', review_status = 'running',
      review_verdict = NULL, review_text = NULL, review_ack = 0, review_skipped = 0 WHERE id = ?`).run(promptId);
    return {
      queued: true,
      reviewState: 'queued',
      invocationId,
      idempotentRetry: retryableUnknown,
      cancelState: retryableUnknown ? 'unknown' : 'recoverable',
      cancelReceipt: retryableUnknown ? saved.receipt : localReviewAuthFailure(),
    };
  })();
}

export function cancelStandardReviewRetry(db, reservationOrInvocationId) {
  ensurePromptReviewSchema(db);
  const reservation = typeof reservationOrInvocationId === 'object' && reservationOrInvocationId
    ? reservationOrInvocationId
    : { invocationId: reservationOrInvocationId, cancelState: 'recoverable', cancelReceipt: localReviewAuthFailure() };
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM prompt_standard_review_invocations WHERE invocation_id = ?').get(reservation.invocationId);
    if (!row || row.state !== 'queued') return false;
    const cancelState = reservation.cancelState === 'unknown' ? 'unknown' : 'recoverable';
    const cancelReceipt = reservation.cancelReceipt || (cancelState === 'recoverable' ? localReviewAuthFailure() : null);
    const changed = db.prepare("UPDATE prompt_standard_review_invocations SET state = ?, receipt_json = ? WHERE invocation_id = ? AND state = 'queued'")
      .run(cancelState, cancelReceipt == null ? null : JSON.stringify(cancelReceipt), reservation.invocationId).changes === 1;
    if (changed) appendAttemptEvent(db, {
      invocationId: reservation.invocationId,
      promptId: row.prompt_id,
      contentHash: row.content_hash,
      attemptNumber: Math.max(1, latestAttemptNumber(db, reservation.invocationId)),
      state: 'enqueue_failed',
      receipt: cancelReceipt,
    });
    return changed;
  })();
}

// Read-only by design: safe for an explicitly supplied offline database copy.
// Only the exact historical local throw is evidence of zero dispatch, never the verdict alone.
export function reportLegacyReviewRecovery(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'prompt_standard_review_invocations'").get()) return [];
  return db.prepare("SELECT * FROM prompt_standard_review_invocations WHERE state = 'settled'").all().filter(row => {
    try {
      const r = JSON.parse(row.receipt_json);
      return r?.verdict === 'REVIEW_UNAVAILABLE' && r.skipReason === MISSING_REVIEW_SESSION
        && r.fullText === `Review unavailable: ${MISSING_REVIEW_SESSION}`
        && !r.executionPhase && !r.includedReviewSpent;
    } catch { return false; }
  }).map(row => ({ promptId: row.prompt_id, invocationId: row.invocation_id,
    receiptHash: promptContentHash(row.receipt_json), contentHash: row.content_hash,
    reason: 'exact-legacy-local-missing-session' }));
}

export function recoverLegacyReviewReceipt(db, candidate) {
  ensurePromptReviewSchema(db);
  return db.transaction(() => {
    const match = reportLegacyReviewRecovery(db).find(row => row.promptId === candidate.promptId
      && row.invocationId === candidate.invocationId && row.receiptHash === candidate.receiptHash
      && row.contentHash === candidate.contentHash);
    if (!match) fail('REVIEW_RECOVERY_EVIDENCE_CONFLICT');
    const original = readStandardReview(db, match.promptId);
    db.prepare(`INSERT INTO prompt_standard_review_reconciliations
      (invocation_id, original_state, original_receipt_json, outcome_receipt_json, evidence)
      VALUES (?, 'settled', ?, ?, ?)`)
      .run(match.invocationId, original.receipt_json, original.receipt_json, JSON.stringify(match));
    // Keep the original receipt intact; retry archives it with its original invocation id.
    db.prepare(`UPDATE prompts SET review_verdict = 'REVIEW_UNAVAILABLE', review_status = 'failed', review_text = ?
      WHERE id = ? AND status = 'pending_approval'`)
      .run(JSON.stringify({ ...localReviewAuthFailure(), findings: [], patches: [] }), match.promptId);
    return db.prepare("UPDATE prompt_standard_review_invocations SET state = 'recoverable' WHERE invocation_id = ? AND state = 'settled'")
      .run(match.invocationId).changes === 1;
  })();
}

// Operator-supported reconciliation records an independently recovered provider
// result. It never makes another included invocation available or calls a provider.
export function reconcileStandardReviewOutcome(db, { invocationId, contentHash, receipt, evidence }) {
  ensurePromptReviewSchema(db);
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM prompt_standard_review_invocations WHERE invocation_id = ?').get(invocationId);
    if (!row || !['unknown', 'claimed'].includes(row.state) || row.content_hash !== contentHash) fail('REVIEW_RECONCILIATION_CONFLICT');
    if (!['READY', 'NEEDS_FIX', 'NEEDS_CLARIFICATION', 'HIGH_RISK'].includes(receipt?.verdict)
      || typeof evidence !== 'string' || !evidence.trim()) fail('REVIEW_RECONCILIATION_EVIDENCE_REQUIRED');
    const json = JSON.stringify({ ...receipt, includedReviewSpent: true, reviewState: 'finished' });
    db.prepare(`INSERT INTO prompt_standard_review_reconciliations
      (invocation_id, original_state, original_receipt_json, outcome_receipt_json, evidence)
      VALUES (?, ?, ?, ?, ?)`)
      .run(invocationId, row.state, row.receipt_json, json, evidence);
    db.prepare("UPDATE prompt_standard_review_invocations SET state = 'settled', receipt_json = ? WHERE invocation_id = ?").run(json, invocationId);
    return readStandardReview(db, row.prompt_id);
  })();
}

export function readStandardReview(db, promptId) {
  ensurePromptReviewSchema(db);
  const row = db.prepare('SELECT * FROM prompt_standard_review_invocations WHERE prompt_id = ?').get(promptId);
  return row ? { ...row, receipt: row.receipt_json ? JSON.parse(row.receipt_json) : null } : null;
}

export function readStandardReviewAttemptHistory(db, promptId) {
  ensurePromptReviewSchema(db);
  return db.prepare(`SELECT event_id, invocation_id, prompt_id, content_hash, attempt_number, state, receipt_json
    FROM prompt_standard_review_attempt_history WHERE prompt_id = ? ORDER BY event_id`).all(promptId)
    .map(row => ({ ...row, receipt: row.receipt_json ? JSON.parse(row.receipt_json) : null }));
}

export function preserveStandardReviewBeforeEdit(db, row) {
  if (!row.review_text && !row.review_verdict) return;
  ensurePromptReviewSchema(db);
  db.prepare(`INSERT OR IGNORE INTO prompt_standard_review_invocations
    (prompt_id, content_hash, invocation_id, state, receipt_json) VALUES (?, ?, ?, 'legacy_spent', ?)`)
    .run(row.id, promptContentHash(row.content), randomUUID(), JSON.stringify({ verdict: row.review_verdict, text: row.review_text }));
}

export async function runIncludedPromptReview(db, { promptId, content, generate, retryInvocationId }) {
  const claim = claimStandardReview(db, { promptId, content, retryInvocationId });
  if (!claim.claimed) {
    const saved = readStandardReview(db, promptId);
    return { ...standardReviewDisposition(saved), originalReceipt: saved?.receipt || null };
  }
  let receipt;
  try {
    receipt = await generate(claim.invocationId);
  } catch {
    receipt = { verdict: 'REVIEW_UNAVAILABLE', reasonCode: 'REVIEW_OUTCOME_UNKNOWN', recoveryAction: 'reconcile', reviewState: 'blocked',
      fullText: 'The included review outcome is unknown. Reconcile the original invocation before retrying.' };
  }
  if (!receipt || typeof receipt !== 'object' || typeof receipt.verdict !== 'string') receipt = { verdict: 'REVIEW_UNAVAILABLE', fullText: 'Review outcome is unknown; reconcile before retrying.' };
  if (receipt.verdict === 'REVIEW_UNAVAILABLE' && !isLocalAuthFailure(receipt)) {
    const retryable = receipt.retryable === true;
    receipt = {
      ...receipt,
      reasonCode: receipt.reasonCode || 'REVIEW_OUTCOME_UNKNOWN',
      recoveryAction: retryable ? 'retry' : 'reconcile',
      reviewState: 'blocked',
      retryable,
      idempotentRetry: retryable,
      includedReviewSpent: retryable ? null : true,
    };
  } else if (receipt.verdict === 'AI_CHECKS_OFF') {
    // #8581 — skipped for lack of AI access: nothing was sent, nothing was spent.
    receipt = { ...receipt, reviewState: 'finished', includedReviewSpent: false };
  } else if (receipt.verdict !== 'REVIEW_UNAVAILABLE') receipt = { ...receipt, reviewState: 'finished', includedReviewSpent: true };
  settleStandardReview(db, { invocationId: claim.invocationId, receipt });
  return receipt;
}

export function createDeepReviewStore(db, { editPrompt }) {
  ensurePromptReviewSchema(db);
  function read(id) {
    const row = db.prepare('SELECT * FROM prompt_deep_review_sessions WHERE id = ?').get(id);
    if (!row) fail('REVIEW_SESSION_NOT_FOUND');
    return row;
  }
  function transition(id, from, to) {
    const changed = db.prepare('UPDATE prompt_deep_review_sessions SET state = ? WHERE id = ? AND state = ? AND active = 1')
      .run(to, id, from).changes;
    if (changed !== 1) fail('REVIEW_STATE_CONFLICT');
  }
  return {
    read,
    active() { return db.prepare('SELECT * FROM prompt_deep_review_sessions WHERE active = 1').all(); },
    forPrompt(promptId) {
      return db.prepare('SELECT * FROM prompt_deep_review_sessions WHERE prompt_id = ? ORDER BY rowid DESC LIMIT 1').get(promptId) || null;
    },
    turn(turnId) { return db.prepare('SELECT * FROM prompt_deep_review_turns WHERE id = ?').get(turnId) || null; },
    action(id, actionKey) { return db.prepare('SELECT * FROM prompt_deep_review_turns WHERE session_id = ? AND action_key = ?').get(id, actionKey) || null; },
    recordUsage(id, turnId, usage) {
      const counts = {};
      for (const field of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
        if (Number.isSafeInteger(usage?.[field]) && usage[field] >= 0) counts[field] = usage[field];
      }
      return db.prepare('UPDATE prompt_deep_review_turns SET usage_json = ? WHERE id = ? AND session_id = ? AND usage_json IS NULL')
        .run(JSON.stringify({ billingSource: read(id).auth_source, counts }), turnId, id).changes === 1;
    },
    failTurn(id, turnId) {
      return db.transaction(() => {
        const s = read(id);
        if (!s.active || !['reviewing', 'integrating'].includes(s.state)) return false;
        const changed = db.prepare("UPDATE prompt_deep_review_turns SET state = 'failed' WHERE id = ? AND session_id = ? AND state = 'claimed'").run(turnId, id).changes;
        if (changed) db.prepare("UPDATE prompt_deep_review_sessions SET state = 'format_error' WHERE id = ?").run(id);
        return changed === 1;
      })();
    },
    start({ promptId, runnerId, model, authSource }) {
      if (!['subscription', 'byok_api'].includes(authSource)) fail('REVIEW_BILLING_UNAVAILABLE');
      if (!runnerId || !model) fail('REVIEW_RUNNER_REQUIRED');
      return db.transaction(() => {
        const row = prompt(db, promptId);
        const existing = db.prepare('SELECT * FROM prompt_deep_review_sessions WHERE prompt_id = ? AND active = 1').get(promptId);
        if (existing) return { created: false, session: existing };
        const id = randomUUID();
        const hash = promptContentHash(row.content);
        db.prepare(`INSERT INTO prompt_deep_review_sessions
          (id, prompt_id, project, base_hash, current_hash, runner_id, model, auth_source, state)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting')`).run(id, promptId, row.project, hash, hash, runnerId, model, authSource);
        return { created: true, session: read(id) };
      })();
    },
    bindAgentSession(id, agentSessionId) {
      if (!agentSessionId) fail('AGENT_SESSION_REQUIRED');
      const changed = db.prepare(`UPDATE prompt_deep_review_sessions SET agent_session_id = ?
        WHERE id = ? AND state = 'starting' AND agent_session_id IS NULL AND active = 1`).run(agentSessionId, id).changes;
      if (changed !== 1) fail('REVIEW_STATE_CONFLICT');
    },
    claimTurn(id, { actionKey, kind, baseHash }) {
      if (!actionKey || !['review', 'integration', 'reconcile', 'correct_review', 'correct_integration', 'discuss'].includes(kind)) fail('REVIEW_ACTION_INVALID');
      return db.transaction(() => {
        const s = read(id);
        const old = db.prepare('SELECT * FROM prompt_deep_review_turns WHERE session_id = ? AND action_key = ?').get(id, actionKey);
        if (old) {
          if (old.kind !== kind || old.base_hash !== baseHash) fail('REVIEW_ACTION_KEY_CONFLICT');
          return { claimed: false, turn: old };
        }
        if (!s.agent_session_id) fail('AGENT_SESSION_REQUIRED');
        const row = prompt(db, s.prompt_id);
        if (promptContentHash(row.content) !== baseHash) fail('REVIEW_REVISION_CONFLICT');
        const allowed = kind === 'review' ? ['starting'] : kind === 'integration'
          ? ['awaiting_user_decision'] : [...waiting, 'format_error'];
        if (!allowed.includes(s.state)) fail('REVIEW_STATE_CONFLICT');
        if (kind === 'integration' && s.current_hash !== baseHash) fail('REVIEW_REVISION_CONFLICT');
        if (['integration', 'reconcile', 'correct_integration', 'discuss'].includes(kind) && !s.review_json) fail('REVIEW_FINDINGS_REQUIRED');
        const turnId = randomUUID();
        transition(id, s.state, ['integration', 'reconcile', 'correct_integration'].includes(kind) ? 'integrating' : 'reviewing');
        db.prepare(`INSERT INTO prompt_deep_review_turns
          (id, session_id, action_key, kind, base_hash, state, expires_at) VALUES (?, ?, ?, ?, ?, 'claimed', ?)`)
          .run(turnId, id, actionKey, kind, baseHash, Date.now() + 15 * 60 * 1000);
        return { claimed: true, turn: { id: turnId, session_id: id, kind, base_hash: baseHash, state: 'claimed' } };
      })();
    },
    recordReview(id, turnId, result) {
      return db.transaction(() => {
        const s = read(id);
        const turn = db.prepare('SELECT * FROM prompt_deep_review_turns WHERE id = ? AND session_id = ?').get(turnId, id);
        if (!turn || !['review', 'correct_review', 'discuss'].includes(turn.kind)) fail('REVIEW_TURN_INVALID');
        if (turn.state === 'settled') return JSON.parse(turn.result_json);
        if (turn.state !== 'claimed' || s.state !== 'reviewing' || !s.active) fail('REVIEW_STATE_CONFLICT');
        if (!matchesReviewSchema(result, REVIEW_RESULT_SCHEMA)) fail('REVIEW_RESULT_INVALID');
        if (result.reviewedContentHash !== turn.base_hash) fail('REVIEW_RESULT_HASH_INVALID');
        if (!['READY', 'NEEDS_CHANGES'].includes(result.verdict) || !Array.isArray(result.findings)
          || result.findings.length > 100 || result.findings.some(finding => !finding || typeof finding.id !== 'string' || !finding.id.trim())
          || new Set(result.findings.map(finding => finding.id)).size !== result.findings.length) fail('REVIEW_RESULT_INVALID');
        const receipt = JSON.stringify(result);
        db.prepare("UPDATE prompt_deep_review_turns SET state = 'settled', result_json = ? WHERE id = ?").run(receipt, turnId);
        db.prepare("UPDATE prompt_deep_review_sessions SET state = 'awaiting_user_decision', review_json = ? WHERE id = ?").run(receipt, id);
        return result;
      })();
    },
    integrate(id, result) {
      return db.transaction(() => {
        const s = read(id);
        const turn = db.prepare('SELECT * FROM prompt_deep_review_turns WHERE id = ? AND session_id = ?').get(result.integrationNonce, id);
        if (!turn || !['integration', 'reconcile', 'correct_integration'].includes(turn.kind)) fail('INTEGRATION_NONCE_INVALID');
        if (turn.state === 'settled') return JSON.parse(turn.result_json);
        if (turn.state !== 'claimed' || !s.active || s.state !== 'integrating') fail('REVIEW_STATE_CONFLICT');
        if (!turn.expires_at || turn.expires_at < Date.now()) fail('INTEGRATION_NONCE_EXPIRED');
        const row = prompt(db, s.prompt_id);
        if (result.baseContentHash !== turn.base_hash || promptContentHash(row.content) !== turn.base_hash) fail('REVIEW_REVISION_CONFLICT');
        validateIntegration(row.content, result);
        const findings = JSON.parse(s.review_json || '{"findings":[]}').findings;
        const known = new Set(findings.map(finding => finding.id));
        const covered = [...result.integratedFindingIds, ...result.unresolvedFindingIds];
        if (new Set(covered).size !== covered.length || covered.length !== known.size || covered.some(findingId => !known.has(findingId))) fail('INTEGRATION_FINDINGS_INVALID');
        const edited = editPrompt({ id: s.prompt_id, project: s.project, content: result.finalPrompt,
          expectedContentHash: turn.base_hash, actor: 'deep-review', surface: 'dashboard', freshReviewScheduled: false });
        if (!edited.ok) fail(edited.code || 'INTEGRATION_EDIT_REFUSED');
        if (edited.currentContentHash === turn.base_hash) fail('INTEGRATION_NO_CONTENT_CHANGE');
        const receipt = { ...result, finalContentHash: edited.currentContentHash, promptRevision: edited.currentContentRevision };
        const json = JSON.stringify(receipt);
        db.prepare("UPDATE prompt_deep_review_turns SET state = 'settled', result_json = ? WHERE id = ?").run(json, turn.id);
        db.prepare("UPDATE prompt_deep_review_sessions SET state = 'awaiting_prompt_approval', current_hash = ?, integration_json = ? WHERE id = ?")
          .run(edited.currentContentHash, json, id);
        return receipt;
      })();
    },
    close(id, disposition) {
      if (!['approved', 'dismissed', 'cancelled', 'interrupted', 'superseded', 'keep_findings', 'failed'].includes(disposition)) fail('REVIEW_DISPOSITION_INVALID');
      return db.transaction(() => {
        const s = read(id);
        if (!s.active || s.state === 'closing') return s;
        // Approval is observed only after the queue authority has committed it.
        if (disposition === 'approved') {
          const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(s.prompt_id);
          if (!row?.approval_receipt_id || row.approval_subject_hash !== computeApprovalSubjectHash(row)) fail('PROMPT_APPROVAL_NOT_DURABLE');
        }
        db.prepare("UPDATE prompt_deep_review_sessions SET state = 'closing', disposition = ? WHERE id = ?").run(disposition, id);
        db.prepare("UPDATE prompt_deep_review_turns SET state = 'unknown' WHERE session_id = ? AND state = 'claimed'").run(id);
        return read(id);
      })();
    },
    closed(id) {
      return db.prepare("UPDATE prompt_deep_review_sessions SET state = 'closed', active = 0 WHERE id = ? AND state = 'closing'").run(id).changes === 1;
    },
  };
}
