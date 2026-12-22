// Queue database maintenance that must run before the queue runner's first poll.
// Keep diagnostic text bounded on disk as well as at every writer boundary: old
// installs can contain rows written before those writer boundaries existed.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from './instrumented-child-process.js';

import {
  normalizePreContractVerificationTerminalReason,
  verificationContractApplicability,
  verificationReviewRequiredForState,
} from './completion-report-integrity.js';
import { runGitInWorker } from './git-executor.js';
import { loadConfig } from './config.js';
import { completionVerdictForRow } from './completion-verdict-authority.js';
import {
  getCompletionArchivePath,
  splitCompletionTableRow,
  readCompletionLog,
  normalizeCompletionStatusLabel,
  isCompactFormat,
  mutateCompletionLogContent,
} from './completion-log.js';

export const MAX_PERSISTED_ISOLATION_ERROR_CHARS = 16_384;
export const RELAY_SESSION_RETENTION_MS = 30 * 24 * 60 * 60_000;

const DIAGNOSTIC_COLUMNS = Object.freeze([
  ['worktree_isolation_telemetry', 'detail'],
  ['worktree_isolation_telemetry', 'metadata_json'],
  ['worktree_run_lifecycle', 'cleanup_error'],
  ['runner_launch_claims', 'cleanup_error'],
  ['run_integration_transactions', 'stderr'],
  ['run_integration_transactions', 'push_error'],
  ['prompts', 'terminal_reason'],
  ['prompts', 'stderr'],
]);

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function tableColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all().map(column => column.name));
}

function tableExists(db, table) {
  return Boolean(db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?
  `).get(table));
}

function repairChecklistItems(items) {
  if (!Array.isArray(items)) return { items, changed: false };
  let changed = false;
  let changedCount = 0;
  const repaired = items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const status = String(item.status || '').trim().toLowerCase().replace(/[_\s]+/g, '-');
    const evidence = String(item.evidence || '').trim().toLowerCase();
    if (status !== 'not-run' || evidence !== 'no outcome reported') return item;
    changed = true;
    changedCount += 1;
    return { ...item, status: 'unreported', evidence: 'No outcome reported', answered: false };
  });
  return { items: repaired, changed, changedCount };
}

function parseTerminalReason(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isVerifiedCommitHash(value) {
  return /^[0-9a-f]{7,64}$/i.test(String(value || '').trim());
}

const FULL_COMMIT_HASH_RE = /^[0-9a-f]{40,64}$/i;
const REAL_FAILURE_STATE_RE = /(?:FAILED|FAILURE|TIMEOUT|CANCELLED|STALLED|BLOCKED|NEEDS_RECOVERY|EVIDENCE_(?:INCOMPLETE|CONFLICT)|WORK_NOT_COMMITTED|NEEDS_(?:REBUILD|REPAIR)|NOT_PUSHED|NO_UPSTREAM|REMOTE_STATUS_UNKNOWN|WAITING_ON_YOU|NEVER_RAN|ATTRIBUTION_(?:NONE|AMBIGUOUS|CONFLICT)|SNAPSHOT_(?:MISSING|CORRUPT)|CONCURRENT_CHANGE_UNATTRIBUTED|COMMIT_PATCH_CONTAMINATED|REPORTED_COMMIT_NOT_FOUND)/;

function defaultMaintenanceGit(projectRoot, args) {
  const result = spawnSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  };
}

async function defaultMaintenanceGitAsync(projectRoot, args) {
  try {
    return await runGitInWorker(projectRoot, args, {
      timeout: 15_000,
      label: `queue-db-advisory:${String(args?.[0] || 'git')}`,
    });
  } catch (error) {
    return {
      ok: false,
      status: -1,
      stdout: '',
      stderr: String(error?.message || error || ''),
    };
  }
}

function gitSucceeded(result) {
  return result?.ok === true || result?.status === 0;
}

function projectGitContext(row, { projects, projectRoot, canonicalRef }) {
  const project = projects?.[row.project] || null;
  const root = String(project?.path || projectRoot || '').trim();
  const configuredRef = String(
    project?.settings?.worktree?.canonicalBranch
    || project?.canonicalBranch
    || project?.canonical_branch
    || project?.defaultBranch
    || project?.default_branch
    || project?.git?.canonicalBranch
    || canonicalRef
    || 'HEAD',
  ).trim();
  return { root, canonicalRef: configuredRef || 'HEAD' };
}

function commitReachableFromCanonical(row, options) {
  const hash = String(row.commit_verified_hash || '').trim();
  if (!isVerifiedCommitHash(hash)) return false;
  const { root, canonicalRef } = projectGitContext(row, options);
  if (!root) return false;
  const resolved = options.runGit(root, ['rev-parse', '--verify', `${hash}^{commit}`]);
  const commit = String(resolved?.stdout || '').trim().toLowerCase();
  if (!gitSucceeded(resolved) || !FULL_COMMIT_HASH_RE.test(commit)) return false;
  const tipResult = options.runGit(root, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
  const canonicalTip = String(tipResult?.stdout || '').trim().toLowerCase();
  if (!gitSucceeded(tipResult) || !FULL_COMMIT_HASH_RE.test(canonicalTip)) return false;
  return gitSucceeded(options.runGit(root, ['merge-base', '--is-ancestor', commit, canonicalTip]));
}

async function commitReachableFromCanonicalAsync(row, options) {
  const hash = String(row.commit_verified_hash || '').trim();
  if (!isVerifiedCommitHash(hash)) return false;
  const { root, canonicalRef } = projectGitContext(row, options);
  if (!root) return false;
  const cacheKey = `${root}\0${canonicalRef}\0${hash.toLowerCase()}`;
  if (options.reachabilityCache?.has(cacheKey)) {
    return options.reachabilityCache.get(cacheKey);
  }
  const check = (async () => {
    const resolved = await options.runGit(root, ['rev-parse', '--verify', `${hash}^{commit}`]);
    const commit = String(resolved?.stdout || '').trim().toLowerCase();
    if (!gitSucceeded(resolved) || !FULL_COMMIT_HASH_RE.test(commit)) return false;
    const tipResult = await options.runGit(root, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
    const canonicalTip = String(tipResult?.stdout || '').trim().toLowerCase();
    if (!gitSucceeded(tipResult) || !FULL_COMMIT_HASH_RE.test(canonicalTip)) return false;
    return gitSucceeded(await options.runGit(root, ['merge-base', '--is-ancestor', commit, canonicalTip]));
  })();
  options.reachabilityCache?.set(cacheKey, check);
  return check;
}

function hasRealFailure(reason) {
  const evidence = reason?.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  const states = [
    reason?.state,
    evidence.canonicalVerdict?.terminalState,
  ].filter(state => String(state || '').trim().toUpperCase() !== 'VERIFICATION_FAILED');
  if (states.some(state => REAL_FAILURE_STATE_RE.test(String(state || '').trim().toUpperCase()))) return true;
  return false;
}

function emptyAdvisorySettlementResult() {
  return {
    candidates: 0,
    settled: 0,
    settlements: [],
    skippedUnreachable: 0,
    skippedFailed: 0,
    skippedUnparseable: 0,
    total: 0,
  };
}

/**
 * Build the shipped terminal reason for one eligible row. Shared by both sweep
 * variants so the plan they hand the publisher is byte-identical.
 */
function advisorySettlementReason(reason, commit) {
  const evidence = reason.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  const verificationFailed = String(evidence.verificationState || '').trim().toLowerCase() === 'verification_failed'
    || String(reason.state || '').trim().toUpperCase() === 'VERIFICATION_FAILED';
  const verificationState = verificationFailed ? 'verification_failed' : 'verification_unreported';
  return {
    ...reason,
    state: 'SHIPPED',
    headline: `Shipped · ${commit.slice(0, 8)}`,
    evidence: {
      ...evidence,
      commit,
      verificationReviewRequired: verificationReviewRequiredForState(verificationState),
      verificationAdvisory: true,
      verificationAdvisoryReason: verificationFailed
        ? 'failed verification is recorded evidence and does not block shipping'
        : 'unanswered verification does not block a git-supported verdict',
    },
  };
}

/**
 * This sweep PROPOSES; it does not publish. Its git reachability proof was
 * always sound, but it used to write status and verdict with its own SQL, so a
 * settled row read 'shipped' with verdict_source, verdict_rank, verdict_write_seq
 * and verdict_written_at all null and no verdict-history row — and with no
 * precedence at all, which meant a verdict a human had deliberately set to
 * partial was silently upgraded by a background pass. Board #23 (Chris, 8/20)
 * moved the write to a caller that can reach applyCanonicalVerdict.
 *
 * The caller supplies `publishSettlement({ id, project, commit, terminalReason })`
 * and returns truthy when the gate accepted the write. Without one, the sweep
 * still reports its plan and settles nothing — a miswiring stops settlement
 * rather than quietly resurrecting the bypass.
 */
function warnAboutMissingAdvisoryPublisher(settlements, log) {
  if (!settlements.length) return;
  log(`[queue-db] advisory verification settlement planned ${settlements.length} row(s) but no gate publisher was supplied; nothing was settled`);
}

/**
 * Restore partial rows whose attributed commit is now demonstrably on the
 * project's canonical branch. Git reachability is authoritative; the
 * historical verdict blob is neither required nor trusted as reachability
 * evidence. Verification failures are record-only; unrelated terminal failures
 * still block settlement.
 */
export function settleAdvisoryVerificationRows(db, {
  projects = {},
  projectRoot = null,
  canonicalRef = 'HEAD',
  runGit = defaultMaintenanceGit,
  publishSettlement = null,
  log = () => {},
} = {}) {
  if (!tableExists(db, 'prompts')) return emptyAdvisorySettlementResult();
  const columns = tableColumns(db, 'prompts');
  const required = ['id', 'status', 'verdict', 'terminal_reason', 'commit_verified_hash'];
  if (required.some(column => !columns.has(column))) return emptyAdvisorySettlementResult();
  const projectSelection = columns.has('project') ? 'project' : 'NULL AS project';

  const rows = db.prepare(`
    SELECT id, status, verdict, terminal_reason, commit_verified_hash, ${projectSelection}
      FROM prompts
     WHERE lower(COALESCE(status, '')) = 'partial'
       AND lower(COALESCE(verdict, '')) = 'partial'
       AND commit_verified_hash IS NOT NULL
  `).all();
  const candidates = rows.length;
  const settlements = [];
  let skippedUnreachable = 0;
  let skippedFailed = 0;
  let skippedUnparseable = 0;

  for (const row of rows) {
    const reason = parseTerminalReason(row.terminal_reason);
    if (!reason) {
      skippedUnparseable += 1;
      continue;
    }
    if (!commitReachableFromCanonical(row, { projects, projectRoot, canonicalRef, runGit })) {
      skippedUnreachable += 1;
      continue;
    }
    if (hasRealFailure(reason)) {
      skippedFailed += 1;
      continue;
    }
    const commit = String(row.commit_verified_hash).trim();
    settlements.push({
      id: row.id,
      project: row.project || null,
      commit,
      terminalReason: advisorySettlementReason(reason, commit),
    });
  }

  let settled = 0;
  if (typeof publishSettlement === 'function') {
    for (const settlement of settlements) {
      if (publishSettlement(settlement)) settled += 1;
    }
  } else {
    warnAboutMissingAdvisoryPublisher(settlements, log);
  }

  return { candidates, settled, settlements, skippedUnreachable, skippedFailed, skippedUnparseable, total: settled };
}

/**
 * Async counterpart used by the live server. Repository checks run through the
 * shared Git worker pool, and no SQLite transaction is held while they await.
 */
export async function settleAdvisoryVerificationRowsAsync(db, {
  projects = {},
  projectRoot = null,
  canonicalRef = 'HEAD',
  runGit = defaultMaintenanceGitAsync,
  publishSettlement = null,
  log = () => {},
} = {}) {
  if (!tableExists(db, 'prompts')) return emptyAdvisorySettlementResult();
  const columns = tableColumns(db, 'prompts');
  const required = ['id', 'status', 'verdict', 'terminal_reason', 'commit_verified_hash'];
  if (required.some(column => !columns.has(column))) return emptyAdvisorySettlementResult();
  const projectSelection = columns.has('project') ? 'project' : 'NULL AS project';
  const rows = db.prepare(`
    SELECT id, status, verdict, terminal_reason, commit_verified_hash, ${projectSelection}
      FROM prompts
     WHERE lower(COALESCE(status, '')) = 'partial'
       AND lower(COALESCE(verdict, '')) = 'partial'
       AND commit_verified_hash IS NOT NULL
  `).all();
  if (rows.length === 0) return emptyAdvisorySettlementResult();

  const reachabilityCache = new Map();
  const settlements = [];
  let skippedUnreachable = 0;
  let skippedFailed = 0;
  let skippedUnparseable = 0;
  for (const row of rows) {
    const reason = parseTerminalReason(row.terminal_reason);
    if (!reason) {
      skippedUnparseable += 1;
      continue;
    }
    if (!await commitReachableFromCanonicalAsync(row, {
      projects,
      projectRoot,
      canonicalRef,
      runGit,
      reachabilityCache,
    })) {
      skippedUnreachable += 1;
      continue;
    }
    if (hasRealFailure(reason)) {
      skippedFailed += 1;
      continue;
    }
    const commit = String(row.commit_verified_hash).trim();
    settlements.push({
      id: row.id,
      project: row.project || null,
      commit,
      terminalReason: advisorySettlementReason(reason, commit),
    });
  }

  // Published one row at a time, outside any SQLite transaction: the gate opens
  // its own, and a nested transaction would throw.
  let settled = 0;
  if (typeof publishSettlement === 'function') {
    for (const settlement of settlements) {
      if (await publishSettlement(settlement)) settled += 1;
    }
  } else {
    warnAboutMissingAdvisoryPublisher(settlements, log);
  }

  return {
    candidates: rows.length,
    settled,
    settlements,
    skippedUnreachable,
    skippedFailed,
    skippedUnparseable,
    total: settled,
  };
}

/**
 * Persist only the durable checklist correction requested by #6181. The
 * read-time normalizer remains responsible for rows this sweep does not
 * reach, including rows written by another node after this startup pass.
 */
export function migrateStoredVerificationChecklists(db) {
  if (!tableExists(db, 'prompts')) return { checklistRows: 0, checklistEntries: 0, total: 0 };
  const columns = tableColumns(db, 'prompts');
  if (!columns.has('id') || !columns.has('terminal_reason')) {
    return { checklistRows: 0, checklistEntries: 0, total: 0 };
  }

  const rows = db.prepare(`
    SELECT "id", "terminal_reason"
      FROM "prompts"
     WHERE "terminal_reason" IS NOT NULL
  `).all();
  const update = db.prepare('UPDATE prompts SET terminal_reason = @terminal_reason WHERE id = @id');
  let checklistRows = 0;
  let checklistEntries = 0;

  db.transaction(() => {
    for (const row of rows) {
      let reason;
      try { reason = JSON.parse(String(row.terminal_reason || '')); } catch { continue; }
      if (!reason || typeof reason !== 'object' || Array.isArray(reason)) continue;
      const evidence = reason.evidence && typeof reason.evidence === 'object'
        ? { ...reason.evidence }
        : {};
      const checklist = repairChecklistItems(evidence.verificationChecklist);
      if (!checklist.changed) continue;

      evidence.verificationChecklist = checklist.items;
      update.run({
        id: row.id,
        terminal_reason: JSON.stringify({ ...reason, evidence }),
      });
      checklistRows += 1;
      checklistEntries += checklist.changedCount;
    }
  })();

  return { checklistRows, checklistEntries, total: checklistRows };
}

/**
 * Repair #6173's durable mistakes in place: silence persisted as NOT-RUN, and
 * pre-contract runs demoted by a contract that was not in force yet. The
 * classifier remains in completion-report-integrity.js; this sweep only
 * persists its canonical result so every reader sees the same row truth.
 */
export function repairVerificationContractRows(db) {
  if (!tableExists(db, 'prompts')) return { checklistRows: 0, preContractRows: 0, total: 0 };
  const columns = tableColumns(db, 'prompts');
  if (!columns.has('id') || !columns.has('terminal_reason')) return { checklistRows: 0, preContractRows: 0, total: 0 };
  const wanted = [
    'id', 'status', 'terminal_reason', 'started_at', 'completed_at',
    'report_seen_at', 'report_status', 'report_summary', 'verdict',
  ].filter(column => columns.has(column));
  const rows = db.prepare(`SELECT ${wanted.map(quoteIdentifier).join(', ')} FROM prompts WHERE terminal_reason IS NOT NULL`).all();
  const update = db.prepare('UPDATE prompts SET terminal_reason = @terminal_reason WHERE id = @id');
  let checklistRows = 0;
  let preContractRows = 0;
  const updatedRows = new Set();

  db.transaction(() => {
    for (const row of rows) {
      const repair = repairVerificationContractRow(row);
      if (!repair.changed) continue;
      const { reason, restored, checklistChanged } = repair;
      if (checklistChanged) checklistRows += 1;
      if (restored) preContractRows += 1;

      const params = {
        id: row.id,
        terminal_reason: JSON.stringify(reason),
      };
      update.run(params);
      updatedRows.add(row.id);
    }
  })();
  return { checklistRows, preContractRows, total: updatedRows.size };
}

export function repairVerificationContractRow(row = {}) {
  let reason;
  try { reason = JSON.parse(String(row.terminal_reason || '')); } catch { return { changed: false }; }
  if (!reason || typeof reason !== 'object' || Array.isArray(reason)) return { changed: false };
  const evidence = reason.evidence && typeof reason.evidence === 'object' ? { ...reason.evidence } : {};
  const checklist = repairChecklistItems(evidence.verificationChecklist);
  if (checklist.changed) {
    evidence.verificationChecklist = checklist.items;
    reason = { ...reason, evidence };
  }
  const applicability = verificationContractApplicability(row, reason);
  const normalized = normalizePreContractVerificationTerminalReason(row, reason);
  const restored = applicability.predatesContract
    && normalized && typeof normalized === 'object'
    && String(reason.state || '').toUpperCase() !== String(normalized.state || '').toUpperCase();
  if (restored) reason = normalized;
  return {
    changed: checklist.changed || restored,
    checklistChanged: checklist.changed,
    restored,
    reason,
  };
}

/**
 * Truncate historic oversized diagnostic values in place. This never removes
 * rows or tables, and is deliberately safe to call at every process startup.
 */
export function sweepOversizedQueueDiagnostics(db, { limit = MAX_PERSISTED_ISOLATION_ERROR_CHARS } = {}) {
  const boundedLimit = Math.max(1, Math.floor(Number(limit) || MAX_PERSISTED_ISOLATION_ERROR_CHARS));
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
  const truncated = {};
  let total = 0;

  for (const [table, column] of DIAGNOSTIC_COLUMNS) {
    if (!tables.has(table) || !tableColumns(db, table).has(column)) continue;
    const statement = db.prepare(`UPDATE ${quoteIdentifier(table)}
      SET ${quoteIdentifier(column)} = substr(${quoteIdentifier(column)}, 1, ?)
      WHERE ${quoteIdentifier(column)} IS NOT NULL AND length(${quoteIdentifier(column)}) > ?`);
    const changes = Number(statement.run(boundedLimit, boundedLimit).changes || 0);
    if (changes > 0) truncated[`${table}.${column}`] = changes;
    total += changes;
  }

  return { total, truncated, limit: boundedLimit };
}

/**
 * Remove relay-session history that can no longer participate in reconnect
 * recovery. In-flight rows are deliberately outside this sweep.
 */
export function sweepRelaySessionRetention(db, {
  retentionMs = RELAY_SESSION_RETENTION_MS,
  now = Date.now(),
} = {}) {
  const boundedRetentionMs = Math.max(0, Number(retentionMs) || RELAY_SESSION_RETENTION_MS);
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const cutoff = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) - boundedRetentionMs).toISOString();
  if (!tableExists(db, 'relay_sessions')) return { deleted: 0, cutoff, retentionMs: boundedRetentionMs };

  const result = db.prepare(`
    DELETE FROM relay_sessions
     WHERE status IN ('complete', 'complete_unknown')
       AND julianday(updated_at) < julianday(?)
  `).run(cutoff);
  return { deleted: Number(result.changes || 0), cutoff, retentionMs: boundedRetentionMs };
}

export const VERDICT_HISTORY_DUPLICATE_CLEANUP_MIGRATION_KEY = 'prompt-verdict-history-completion-log-integrity-conflicts-dedup-v1';

function ensureAuditDataMigrationsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_data_migrations (
      migration_key TEXT PRIMARY KEY,
      changed_rows  INTEGER NOT NULL DEFAULT 0,
      applied_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function parseDuplicateVerdictRefusal(row) {
  let message;
  try {
    message = JSON.parse(String(row.message || ''));
  } catch {
    return null;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;

  const evidence = message.evidence && typeof message.evidence === 'object' && !Array.isArray(message.evidence)
    ? message.evidence
    : {};
  const reason = message.reason == null ? null : String(message.reason);
  const attemptedCommit = reason === 'publication-names-a-different-commit'
    && evidence.commit != null
    ? String(evidence.commit).trim().toLowerCase()
    : null;
  return JSON.stringify([
    row.queue_row_id,
    reason,
    message.attemptedVerdict == null ? null : String(message.attemptedVerdict),
    message.attemptedSource == null ? null : String(message.attemptedSource),
    message.recordedVerdict == null ? null : String(message.recordedVerdict),
    message.recordedSource == null ? null : String(message.recordedSource),
    evidence.writer == null ? null : String(evidence.writer),
    attemptedCommit,
  ]);
}

/**
 * Remove only later JSON repeats of a completion-log integrity refusal. The
 * scan is ordered by the durable creation time, then id, so the first row for
 * each identity is the oldest one. Reads are paged and deletes are issued in
 * 5_000 chunks; no enclosing transaction spans the pass.
 * The audit marker is written only after a complete scan, making the migration
 * safe to retry after an interrupted worker without hiding unfinished work.
 */
export function pruneDuplicateCompletionLogIntegrityConflicts(db, {
  batchSize = 5_000,
  maxBatches = 500,
} = {}) {
  if (!tableExists(db, 'prompt_verdict_history')) {
    return { applied: false, complete: true, scanned: 0, deleted: 0 };
  }
  ensureAuditDataMigrationsTable(db);
  if (db.prepare('SELECT 1 FROM audit_data_migrations WHERE migration_key = ?').get(VERDICT_HISTORY_DUPLICATE_CLEANUP_MIGRATION_KEY)) {
    return { applied: false, complete: true, scanned: 0, deleted: 0 };
  }

  const boundedBatchSize = Math.max(1, Math.min(5_000, Number(batchSize) || 5_000));
  const boundedMaxBatches = Math.max(1, Math.min(500, Number(maxBatches) || 500));
  const firstPage = db.prepare(`
    SELECT id, queue_row_id, message, created_at
      FROM prompt_verdict_history
     WHERE event_type = 'completion_log_integrity_conflict'
     ORDER BY created_at ASC, id ASC
     LIMIT ?
  `);
  const nextPage = db.prepare(`
    SELECT id, queue_row_id, message, created_at
      FROM prompt_verdict_history
     WHERE event_type = 'completion_log_integrity_conflict'
       AND (created_at > ? OR (created_at = ? AND id > ?))
     ORDER BY created_at ASC, id ASC
     LIMIT ?
  `);
  const duplicateIds = [];
  const identities = new Set();
  let scanned = 0;
  let cursorCreatedAt = null;
  let cursorId = 0;
  let complete = false;

  for (let batch = 0; batch < boundedMaxBatches; batch++) {
    const rows = batch === 0
      ? firstPage.all(boundedBatchSize)
      : nextPage.all(cursorCreatedAt, cursorCreatedAt, cursorId, boundedBatchSize);
    if (rows.length === 0) {
      complete = true;
      break;
    }
    scanned += rows.length;
    for (const row of rows) {
      const identity = parseDuplicateVerdictRefusal(row);
      if (identity == null) continue;
      if (identities.has(identity)) duplicateIds.push(row.id);
      else identities.add(identity);
    }
    const last = rows[rows.length - 1];
    cursorCreatedAt = last.created_at;
    cursorId = last.id;
    if (rows.length < boundedBatchSize) {
      complete = true;
      break;
    }
  }

  if (!complete) return { applied: false, complete: false, scanned, deleted: 0 };

  let deleted = 0;
  for (let offset = 0; offset < duplicateIds.length; offset += boundedBatchSize) {
    const ids = duplicateIds.slice(offset, offset + boundedBatchSize);
    const placeholders = ids.map(() => '?').join(', ');
    const result = db.prepare(`
      DELETE FROM prompt_verdict_history
       WHERE event_type = 'completion_log_integrity_conflict'
         AND id IN (${placeholders})
    `).run(...ids);
    deleted += Number(result.changes || 0);
  }

  const applied = db.prepare(`
    INSERT OR IGNORE INTO audit_data_migrations (migration_key, changed_rows)
    VALUES (?, ?)
  `).run(VERDICT_HISTORY_DUPLICATE_CLEANUP_MIGRATION_KEY, deleted).changes > 0;
  return { applied, complete: true, scanned, deleted };
}

// Daily totals stay hot; the history mover verifies incremental rollups in the
// same hot transaction as deletion of each fully verified detail batch.
export function ensureApiUsageDailyRollupSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_usage_daily_rollup (
      day TEXT NOT NULL,
      project TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      request_count INTEGER NOT NULL DEFAULT 0,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      imputed_usd REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (day, project, model)
    );
    CREATE INDEX IF NOT EXISTS idx_api_usage_daily_rollup_day ON api_usage_daily_rollup(day);
  `);
}

/** Repo-relative archive path for a repo-relative completion log. */
function relArchive(relLog) {
  const value = String(relLog || 'COMPLETION_LOG.md').split('\\').join('/');
  return value.replace(/\.md$/i, '') + '.archive.md';
}

/**
 * Re-apply a computed repair list against a publication worktree.
 *
 * This is the SAME content mutation the repair used to perform against the
 * registered checkout; it now runs inside the funnel's detached worktree so
 * nothing is written in, or committed on, the canonical checkout (#7607).
 */
export function applyCompletionLogRepairsInWorktree(worktreeRoot, { logRelative = 'COMPLETION_LOG.md', archiveRelative = null, repairs = [] } = {}) {
  if (!Array.isArray(repairs) || repairs.length === 0) return { changed: false, applied: 0 };
  const mainPath = join(worktreeRoot, ...String(logRelative).split('/'));
  const archivePath = join(worktreeRoot, ...String(archiveRelative || relArchive(logRelative)).split('/'));
  let applied = 0;
  let changed = false;

  if (existsSync(mainPath)) {
    let content = readFileSync(mainPath, 'utf8');
    const compact = isCompactFormat(content);
    for (const repair of repairs) {
      const mutation = mutateCompletionLogContent(content, repair.promptNumber, { updates: repair.updates, compactIndex: compact });
      if (mutation.changed) { content = mutation.content; applied += 1; changed = true; }
    }
    if (changed) writeFileSync(mainPath, content, 'utf8');
  }

  if (existsSync(archivePath)) {
    let archive = readFileSync(archivePath, 'utf8');
    let archiveChanged = false;
    for (const repair of repairs) {
      const mutation = mutateCompletionLogContent(archive, repair.promptNumber, { updates: repair.updates });
      if (mutation.changed) { archive = mutation.content; archiveChanged = true; }
    }
    if (archiveChanged) { writeFileSync(archivePath, archive, 'utf8'); changed = true; }
  }

  return { changed, applied };
}

export const COMPLETION_LOG_TERMINAL_VERDICT_REPAIR_MIGRATION_KEY = 'completion-log-terminal-verdict-repair-7568';

/**
 * One-time repair for existing rows whose compact status/commit disagree with
 * completionVerdictForRow. Rewrites them from the authority in place and commits
 * the repair through git publication.
 *
 * Runs exactly once, recorded in audit_data_migrations.
 * Never rewrites a row the authority cannot resolve.
 */
export function repairCompletionLogTerminalVerdicts(db, {
  projects = {},
  projectRoot = null,
  log = () => {},
  dryRun = false,
  runGit = null,
  // #7607 — the canonical publication funnel, supplied by the caller. Without
  // it the repair reports what it would change and writes nothing; it never
  // falls back to editing the registered checkout.
  publishRepair = null,
} = {}) {
  // Retained for callers that still pass a git runner; the repair itself no
  // longer runs git anywhere (#7607).
  void runGit;
  if (!tableExists(db, 'prompts')) {
    return { applied: false, complete: true, changed: 0, scanned: 0, unresolvable: [] };
  }
  ensureAuditDataMigrationsTable(db);
  if (!dryRun && db.prepare('SELECT 1 FROM audit_data_migrations WHERE migration_key = ?').get(COMPLETION_LOG_TERMINAL_VERDICT_REPAIR_MIGRATION_KEY)) {
    return { applied: false, complete: true, changed: 0, scanned: 0, unresolvable: [] };
  }

  let configured = {};
  try {
    configured = Object.keys(projects).length > 0 ? projects : (loadConfig()?.projects || {});
  } catch {
    configured = {};
  }
  if (projectRoot && !configured.orbit && !Object.values(configured).some(p => p?.path === projectRoot)) {
    configured = { ...configured, orbit: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } };
  }

  let totalScanned = 0;
  let totalChanged = 0;
  const unresolvable = [];
  const changedEntries = [];

  for (const [slug, proj] of Object.entries(configured)) {
    const pPath = proj?.path || (slug === 'orbit' && projectRoot ? projectRoot : null);
    if (!pPath) continue;
    const relLog = proj?.completion_log || 'COMPLETION_LOG.md';
    const logPath = join(pPath, relLog);
    if (!existsSync(logPath)) continue;

    const logSnapshot = readCompletionLog(logPath, { scope: 'family', includeRotated: false });
    const content = logSnapshot.sources[0]?.active?.content;
    if (!content) continue;

    const promptMap = new Map();
    try {
      const rows = db.prepare(`
        SELECT id, prompt_number, project, status, verdict, report_status,
               commit_verified_hash, reported_commit_hash, terminal_reason, verdict_evidence
          FROM prompts
         WHERE (project = ? OR ? = 'orbit' OR project IS NULL)
           AND prompt_number IS NOT NULL AND TRIM(prompt_number) <> ''
         ORDER BY id ASC
      `).all(slug, slug);
      for (const r of rows) {
        const pnum = String(r.prompt_number).replace(/^#/, '').trim().toLowerCase();
        promptMap.set(pnum, r);
      }
    } catch (err) {
      log(`[queue-db-repair] failed reading prompts table for ${slug}: ${err.message}`);
      continue;
    }

    const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const projectRepairs = [];
    let projectChanged = 0;

    for (const line of lines) {
      const meta = splitCompletionTableRow(line);
      if (!meta) continue;
      totalScanned++;
      const promptNum = meta.number;
      const dbRow = promptMap.get(promptNum.toLowerCase());
      if (!dbRow) {
        unresolvable.push({ project: slug, promptNumber: promptNum, reason: 'not_found_in_queue_db' });
        continue;
      }

      const outcome = completionVerdictForRow(dbRow);
      if (!outcome || !outcome.verdict) {
        unresolvable.push({ project: slug, promptNumber: promptNum, reason: 'authority_unresolved' });
        continue;
      }

      const verifiedCommit = outcome.evidence?.integratedCommit
        || outcome.evidence?.runCommit
        || dbRow.commit_verified_hash
        || null;

      let targetStatus;
      let targetCommit;

      if (outcome.verdict === 'shipped') {
        if (!verifiedCommit) {
          unresolvable.push({ project: slug, promptNumber: promptNum, reason: 'shipped_without_verified_commit' });
          continue;
        }
        targetStatus = '✅ Shipped';
        targetCommit = verifiedCommit;
      } else if (outcome.verdict === 'partial') {
        targetStatus = '⚠️ Partial';
        targetCommit = verifiedCommit || 'none';
      } else if (outcome.verdict === 'failed') {
        targetStatus = '❌ Failed';
        targetCommit = verifiedCommit || 'none';
      } else if (outcome.verdict === 'cancelled') {
        targetStatus = '🚫 Cancelled';
        targetCommit = verifiedCommit || 'none';
      } else if (outcome.verdict === 'superseded') {
        targetStatus = '⚠️ Superseded';
        targetCommit = verifiedCommit || 'none';
      } else {
        unresolvable.push({ project: slug, promptNumber: promptNum, reason: `unsupported_verdict_${outcome.verdict}` });
        continue;
      }

      const currentNormStatus = normalizeCompletionStatusLabel(meta.status);
      const currentCommitNorm = String(meta.commit || '').trim().toLowerCase();
      const targetCommitNorm = String(targetCommit || '').trim().toLowerCase();
      const statusDiffers = currentNormStatus !== targetStatus;
      const commitDiffers = currentCommitNorm !== targetCommitNorm && (targetCommitNorm !== 'none' || currentCommitNorm !== 'none');
      if (statusDiffers || commitDiffers) {
        totalChanged++;
        projectChanged++;
        changedEntries.push({ project: slug, promptNumber: promptNum, from: { status: meta.status, commit: meta.commit }, to: { status: targetStatus, commit: targetCommit } });

        if (!dryRun) {
          projectRepairs.push({ promptNumber: promptNum, updates: { status: targetStatus, commit: targetCommit } });
        }
      }
    }

    if (!dryRun && projectChanged > 0) {
      // #7607: the repair no longer writes or commits inside the registered
      // checkout. Before this it called protectedWrite on `pPath` and then
      // `git add` + `git commit` there (1bd9a6e0a, #7568) — exactly the
      // dirty-and-ahead canonical checkout #7589 measured. The caller supplies
      // the canonical publication funnel; the repaired content is rebuilt
      // inside its publication worktree from the same repair list.
      const archivePath = getCompletionArchivePath(logPath);
      const repairs = projectRepairs.slice();
      if (typeof publishRepair !== 'function') {
        log(`[queue-db-repair] ${slug}: ${projectChanged} completion row(s) need repair but no canonical publisher was supplied; nothing was written`);
      } else {
        try {
          void Promise.resolve(publishRepair({
            slug,
            projectPath: pPath,
            project: proj,
            logRelative: relLog,
            archiveRelative: relArchive(relLog),
            repairs,
            message: '[orbit skip] completion log terminal verdict repair',
            apply: (worktreeRoot) => applyCompletionLogRepairsInWorktree(worktreeRoot, {
              logRelative: relLog,
              archiveRelative: relArchive(relLog),
              repairs,
            }),
          })).catch(err => log(`[queue-db-repair] ${slug}: repair publication failed — ${err?.message || err}`));
        } catch (err) {
          log(`[queue-db-repair] ${slug}: repair publication failed — ${err?.message || err}`);
        }
      }
      void archivePath;
    }
  }

  let applied = false;
  if (!dryRun) {
    applied = db.prepare(`
      INSERT OR IGNORE INTO audit_data_migrations (migration_key, changed_rows)
      VALUES (?, ?)
    `).run(COMPLETION_LOG_TERMINAL_VERDICT_REPAIR_MIGRATION_KEY, totalChanged).changes > 0;
  }

  return {
    applied: !dryRun,
    complete: true,
    changed: totalChanged,
    scanned: totalScanned,
    unresolvable,
    changedEntries,
  };
}


export function runQueueDatabaseStartupMaintenance(db, {
  log = () => {},
  projects = {},
  projectRoot = null,
  canonicalRef = 'HEAD',
  runGitAsync = defaultMaintenanceGitAsync,
  deferAdvisoryVerificationSettlementUntil = null,
  // Board #23: the sweep no longer owns a terminal write. The caller supplies the
  // canonical-gate publisher, which is why the settlement had to move to a pass
  // that runs late enough to reach queue.js.
  publishAdvisorySettlement = null,
  // #7607 — the canonical publication funnel for the one-time completion-log
  // terminal-verdict repair. Supplied by the caller for the same reason the
  // advisory settlement publisher is: this module must not own a terminal
  // write into a registered checkout.
  publishCompletionLogRepair = null,
  now = Date.now(),
} = {}) {
  const verificationChecklists = migrateStoredVerificationChecklists(db);
  if (verificationChecklists.total > 0) {
    log(`[queue-db] repaired stored verification checklists: rows=${verificationChecklists.checklistRows}, entries=${verificationChecklists.checklistEntries}`);
  }
  const terminalVerdictRepair = repairCompletionLogTerminalVerdicts(db, {
    projects,
    projectRoot,
    log,
    publishRepair: publishCompletionLogRepair,
  });
  if (terminalVerdictRepair.applied && terminalVerdictRepair.changed > 0) {
    log(`[queue-db] repaired ${terminalVerdictRepair.changed} completion log row(s) from terminal verdict authority (unresolvable=${terminalVerdictRepair.unresolvable.length})`);
  }
  const advisoryVerificationSettlements = emptyAdvisorySettlementResult();
  const advisoryVerificationSettlementDeferred = deferAdvisoryVerificationSettlementUntil != null;
  if (advisoryVerificationSettlementDeferred) {
    log('[queue-db] advisory verification settlement deferred until dashboard readiness');
    void Promise.resolve(deferAdvisoryVerificationSettlementUntil)
      .then(() => settleAdvisoryVerificationRowsAsync(db, {
        projects,
        projectRoot,
        canonicalRef,
        runGit: runGitAsync,
        publishSettlement: publishAdvisorySettlement,
        log,
      }))
      .then((result) => {
        log(`[queue-db] advisory verification settlement: candidates=${result.candidates}, settled=${result.settled}, skipped-unreachable=${result.skippedUnreachable}, skipped-failed=${result.skippedFailed}, skipped-unparseable=${result.skippedUnparseable}`);
      })
      .catch((error) => {
        log(`[queue-db] deferred advisory verification settlement failed: ${error?.message || error}`);
      });
  }
  const sweep = sweepOversizedQueueDiagnostics(db);
  if (sweep.total > 0) {
    log(`[queue-db] truncated ${sweep.total} oversized diagnostic value(s): ${Object.entries(sweep.truncated).map(([key, count]) => `${key}=${count}`).join(', ')}`);
  }
  const relaySessions = sweepRelaySessionRetention(db, { now });
  if (relaySessions.deleted > 0) {
    log(`[queue-db] deleted ${relaySessions.deleted} expired completed relay session(s) older than 30 days`);
  }
  // Compaction now belongs exclusively to the idle-checked archive child.
  const vacuum = { vacuumed: false, skipped: 'off-thread-storage-maintenance' };
  return {
    // Keep the prior result key for callers that only inspect startup metrics;
    // this startup pass deliberately never persists pre-contract state repairs.
    verificationContracts: {
      checklistRows: verificationChecklists.checklistRows,
      preContractRows: 0,
      total: verificationChecklists.total,
    },
    verificationChecklists,
    advisoryVerificationSettlements,
    advisoryVerificationSettlementDeferred,
    sweep,
    relaySessions,
    vacuum,
  };
}
