import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from './process-identity-authority.js';
import { defaultRunGitAsync, releaseTerminalDependencyPoolSlot } from './worktree-run-isolation.js';
import { appendStoredOutcomeLog, deriveRunTruth, readStoredRunIntegrationRows } from './run-truth.js';
import { isCompletionLogOnlyFilePath } from './reported-commit-verification.js';
import { getById } from './queue.js';
import { inspectSlotOwnershipProtection } from './slot-ownership-reconciler.js';
const HASH_RE = /^[0-9a-f]{7,64}$/i;
const FULL_HASH_RE = /^[0-9a-f]{40,64}$/i;
const TERMINAL_SLOT_OWNER_STATUSES = new Set([
  'completed', 'complete', 'partial', 'failed', 'failed_setup', 'launch_failed',
  'cancelled', 'superseded', 'evidence_incomplete', 'evidence_conflict',
  'finalizing_blocked', 'stuck', 'stalled', 'timeout',
]);
const NON_ADVANCING_STATUSES = new Set([
  'launching', 'running', 'retrying', 'finalizing', 'stuck', 'stalled', 'suspended', 'coordinating',
]);
const BLOCKED_DEPENDENCY_STATES = new Set([
  'FAILED', 'CANCELLED', 'EVIDENCE_INCOMPLETE', 'STUCK', 'TIMEOUT', 'NEEDS_INPUT', 'VERIFICATION_FAILED',
]);
const JUDGMENT_SIGNAL_RE = /\b(?:merge[- ]?conflict|conflict(?:ed|ing)?|verification[- ]?fail|attribution\s+(?:ambiguous|conflict)|ambiguous\s+attribution)\b/i;

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function columnSet(db, table) {
  if (!tableExists(db, table)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
}

function json(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function judgmentSignal(...values) {
  return JUDGMENT_SIGNAL_RE.test(values.map(value => typeof value === 'string' ? value : JSON.stringify(value || '')).join('\n'));
}

function iso(now) {
  const parsed = now instanceof Date ? now : new Date(now);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
}

function resultOk(result) {
  return result?.ok === true || result?.status === 0;
}

function resultText(result) {
  return String(result?.stdout || '').trim();
}

export async function defaultMechanicalHealGit(cwd, args, options = {}) {
  return defaultRunGitAsync(cwd, args, { ...options, timeout: options.timeout || options.timeoutMs || 30_000 });
}

export function ensureMechanicalStallHealSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mechanical_stall_heals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      heal_type TEXT NOT NULL,
      project TEXT,
      queue_row_id INTEGER,
      resource_id TEXT,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      notification_json TEXT NOT NULL,
      healed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mechanical_stall_heals_row
      ON mechanical_stall_heals(queue_row_id, healed_at, id);
  `);
  if (tableExists(db, 'worktree_dependency_pool')) {
    const columns = columnSet(db, 'worktree_dependency_pool');
    for (const [name, type] of [
      ['lease_armed_at', 'TEXT'], ['lease_expires_at', 'TEXT'], ['lease_state', 'TEXT'],
      ['released_from_queue_row_id', 'INTEGER'],
    ]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE worktree_dependency_pool ADD COLUMN ${name} ${type}`);
    }
  }
}

function readPrompt(db, id) {
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(id)) || null;
}

function withTransaction(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn)();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* retain the original failure */ }
    throw error;
  }
}

function stableBefore(row, fields) {
  return Object.fromEntries(fields.map(field => [field, row?.[field] ?? null]));
}

function createRecorder({ db, dryRun, now, log, notify, result }) {
  return async ({ type, project = null, queueRowId = null, resourceId = null, before, after, evidence, message, dedupeKey }) => {
    const event = {
      type: 'mechanical-stall-healed',
      healType: type,
      project,
      queueRowId: queueRowId == null ? null : Number(queueRowId),
      resourceId,
      message,
      before,
      after,
      evidence,
      dryRun: Boolean(dryRun),
      healedAt: iso(now),
    };
    if (dryRun) {
      result.wouldHeal.push(event);
      log(`[auto-heal][dry-run] ${type} project=${project || '?'} q=${queueRowId || '?'} before=${JSON.stringify(before)} after=${JSON.stringify(after)} evidence=${JSON.stringify(evidence)}`);
      return event;
    }
    ensureMechanicalStallHealSchema(db);
    let auditPersisted = false;
    try {
      const inserted = db.prepare(`INSERT OR IGNORE INTO mechanical_stall_heals
        (dedupe_key, heal_type, project, queue_row_id, resource_id, before_json, after_json,
         evidence_json, notification_json, healed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        dedupeKey,
        type,
        project,
        queueRowId == null ? null : Number(queueRowId),
        resourceId,
        JSON.stringify(before),
        JSON.stringify(after),
        JSON.stringify(evidence),
        JSON.stringify({ type: event.type, message }),
        event.healedAt,
      );
      auditPersisted = Number(inserted.changes || 0) === 1;
    } catch (error) {
      log(`[auto-heal] audit write failed type=${type} q=${queueRowId || '?'} error=${error?.message || error}`);
    }
    event.auditPersisted = auditPersisted;
    result.healed.push(event);
    log(`[auto-heal] ${type} project=${project || '?'} q=${queueRowId || '?'} before=${JSON.stringify(before)} after=${JSON.stringify(after)} evidence=${JSON.stringify(evidence)}`);
    try { await notify(event); } catch (error) {
      log(`[auto-heal] notification failed type=${type} q=${queueRowId || '?'} error=${error?.message || error}`);
    }
    return event;
  };
}

function activeAlarm(db, conditionId, matches) {
  if (!tableExists(db, 'autonomy_stall_incidents')) return null;
  const rows = db.prepare(`SELECT * FROM autonomy_stall_incidents
    WHERE condition_id = ? AND alarmed_at IS NOT NULL AND cleared_at IS NULL
    ORDER BY alarmed_at, id`).all(conditionId);
  for (const row of rows) {
    const metadata = json(row.metadata_json) || {};
    if (!matches(metadata, row)) continue;
    return {
      incidentId: Number(row.id),
      conditionId: row.condition_id,
      instanceKey: row.instance_key,
      alarmedAt: row.alarmed_at,
      firstSeenAt: row.first_seen_at,
      metadata,
    };
  }
  return null;
}

function requireAlarm(context, conditionId, matches, fallback) {
  const alarm = activeAlarm(context.db, conditionId, matches);
  if (alarm) return alarm;
  context.result.alarms.push({ type: 'au1-evidence-not-alarmed', conditionId, ...fallback });
  return null;
}

function operatorTarget(context, type, candidate = {}) {
  const action = context.operatorAction;
  if (!action || action.type !== type) return false;
  if (action.project && String(action.project) !== String(candidate.project || '')) return false;
  if (action.queueRowId != null && Number(action.queueRowId) !== Number(candidate.queueRowId)) return false;
  if (action.resourceId != null && String(action.resourceId) !== String(candidate.resourceId)) return false;
  return true;
}

function repairAuthority(context, type, conditionId, candidate, alarmMatches) {
  if (operatorTarget(context, type, candidate)) {
    return {
      conditionId: 'operator-request',
      actor: String(context.operatorAction.actor || 'dashboard-operator').slice(0, 256),
      requestedAt: iso(context.now),
      confirmedEntity: context.operatorAction.confirmedEntity || null,
    };
  }
  return requireAlarm(context, conditionId, alarmMatches, candidate);
}

function lifecycleOwnership(row) {
  return json(row?.ownership_json) || null;
}

async function healTerminalSlots(context) {
  const { db, dryRun, now, projectRootsBySlug, runGit, record, result, operatorAction, verifyOwner } = context;
  if (!tableExists(db, 'worktree_dependency_pool')) return;
  const lifecycle = tableExists(db, 'worktree_run_lifecycle');
  const poolColumns = columnSet(db, 'worktree_dependency_pool');
  const repairOwner = poolColumns.has('released_from_queue_row_id')
    ? 'COALESCE(s.owner_queue_row_id, s.released_from_queue_row_id)'
    : 's.owner_queue_row_id';
  // An operator request names one project+slot; evaluate only that row instead of
  // sweeping every project's pool and filtering the result (that let an unrelated
  // project's row show up in the refusal for this one).
  const scopeFilters = [];
  const scopeArgs = [];
  if (operatorAction?.type === 'terminal-pool-slot') {
    if (operatorAction.project != null) { scopeFilters.push('s.slug = ?'); scopeArgs.push(String(operatorAction.project)); }
    if (operatorAction.resourceId != null) { scopeFilters.push('s.slot_id = ?'); scopeArgs.push(Number(operatorAction.resourceId)); }
    if (operatorAction.queueRowId != null) { scopeFilters.push(`${repairOwner} = ?`); scopeArgs.push(Number(operatorAction.queueRowId)); }
  }
  const rows = db.prepare(`SELECT s.*,
      ${repairOwner} AS repair_queue_row_id,
      ${lifecycle ? 'l.state AS lifecycle_state, l.ownership_json, l.updated_at AS lifecycle_updated_at' : "NULL AS lifecycle_state, NULL AS ownership_json, NULL AS lifecycle_updated_at"}
    FROM worktree_dependency_pool s
    ${lifecycle ? `LEFT JOIN worktree_run_lifecycle l ON l.queue_row_id = ${repairOwner}` : ''}
    WHERE ${repairOwner} IS NOT NULL
      -- #8368: a failed preparation leaves a terminal row's slot 'unavailable'.
      AND s.state IN ('owned', 'cleanup-pending', 'blocked', 'unavailable')
      ${scopeFilters.map(filter => `AND ${filter}`).join(' ')}
    ORDER BY s.slug, s.slot_id`).all(...scopeArgs);
  for (const slot of rows) {
    const repairQueueRowId = Number(slot.repair_queue_row_id);
    const owner = getById(repairQueueRowId, { db, decorateDispatch: false });
    if (!owner || owner.project !== slot.slug) continue;
    Object.assign(slot, { queue_status: owner.status, queue_error: owner.error,
      queue_stderr: owner.stderr, terminal_reason: owner.terminal_reason });
    const candidate = { project: slot.slug, queueRowId: repairQueueRowId, resourceId: slot.slot_id };
    if (context.operatorAction && !operatorTarget(context, 'terminal-pool-slot', candidate)) continue;
    const status = String(slot.queue_status || '').toLowerCase();
    if (!TERMINAL_SLOT_OWNER_STATUSES.has(status)) continue;
    const manual = operatorTarget(context, 'terminal-pool-slot', candidate);
    if (!manual && judgmentSignal(slot.queue_error, slot.queue_stderr, slot.terminal_reason)) {
      result.alarms.push({ type: 'terminal-slot-judgment-required', queueRowId: repairQueueRowId, project: slot.slug });
      continue;
    }
    const ownership = lifecycleOwnership(slot);
    const projectRoot = projectRootsBySlug?.[slot.slug] || null;
    if (!projectRoot || !ownership || Number(ownership.queueRowId) !== repairQueueRowId
        || Number(ownership.slotId) !== Number(slot.slot_id) || !HASH_RE.test(String(ownership.baselineCommit || ''))) {
      result.alarms.push({ type: 'terminal-slot-ownership-incomplete', queueRowId: repairQueueRowId, project: slot.slug, slotId: slot.slot_id });
      continue;
    }
    const before = stableBefore(slot, ['state', 'owner_queue_row_id', 'released_from_queue_row_id', 'owner_run_token', 'owner_pid', 'owner_process_started_at', 'last_error']);
    const after = { state: 'available', owner_queue_row_id: null, released_from_queue_row_id: null, owner_run_token: null, owner_pid: null, owner_process_started_at: null, last_error: null, lifecycle_state: 'cleaned', detached: true };
    const au1Alarm = manual
      ? repairAuthority(context, 'terminal-pool-slot', 'terminal-row-owns-pool-slot', candidate, metadata =>
        Number(metadata.queueRowId) === repairQueueRowId && Number(metadata.slotId) === Number(slot.slot_id))
      : null;
    const evidence = {
      ...(au1Alarm ? { au1Alarm } : {}),
      queueStatus: status,
      lifecycleState: slot.lifecycle_state,
      ownership,
      branchPreserved: ownership.runBranch || null,
    };
    if (dryRun) {
      await record({ type: 'terminal-pool-slot', project: slot.slug, queueRowId: repairQueueRowId, resourceId: String(slot.slot_id), before, after, evidence,
        message: `Orbit would release dependency-pool slot ${slot.slot_id} from terminal q${repairQueueRowId} and preserve ${ownership.runBranch}.`,
        dedupeKey: `terminal-pool-slot:${slot.slug}:${slot.slot_id}:${repairQueueRowId}` });
      continue;
    }
    const lifecycleRow = lifecycle
      ? db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(repairQueueRowId)
      : null;
    const pid = Number(lifecycleRow?.owner_pid || slot.owner_pid);
    const startedAt = lifecycleRow?.owner_process_started_at || slot.owner_process_started_at;
    if (pid > 0 && (!startedAt || ![PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(
      await verifyOwner({ pid, expectedStartedAt: startedAt, expectedRegistrationToken: ownership.runToken })))) {
      result.alarms.push({ type: 'terminal-slot-owner-not-dead', project: slot.slug, slotId: slot.slot_id });
      continue;
    }
    const protection = await inspectSlotOwnershipProtection({
      candidate: { ...candidate, slug: slot.slug, slot, ownership, lifecycle: lifecycleRow, worktreePath: slot.worktree_path },
      projectRoot, runGit, detectWorktreeProcesses: context.detectWorktreeProcesses,
      detectPersistentServices: context.detectPersistentServices,
    });
    if (protection.rootedService || protection.processDiagnostics.length
        || (protection.dirty && protection.gitDiagnostics.length)) {
      result.alarms.push({ type: 'terminal-slot-protected', project: slot.slug, slotId: slot.slot_id, protection });
      continue;
    }
    const released = await releaseTerminalDependencyPoolSlot({
      db, projectRoot, queueRowId: repairQueueRowId, ownership,
      lifecycle: lifecycleRow, slot, worktreePath: slot.worktree_path, runGit, now,
    });
    if (!released.ok) {
      result.alarms.push({
        type: released.reason === 'terminal-slot-detach-failed'
          ? 'terminal-slot-detach-failed'
          : released.reason === 'dirty-working-tree'
            ? 'terminal-slot-dirty-worktree'
            : 'terminal-slot-preservation-failed',
        queueRowId: repairQueueRowId,
        project: slot.slug,
        slotId: slot.slot_id,
        reason: released.reason,
        preservationReason: released.preservationReason || null,
        paths: released.changedPaths || [],
      });
      continue;
    }
    await record({ type: 'terminal-pool-slot', project: slot.slug, queueRowId: repairQueueRowId, resourceId: String(slot.slot_id), before, after: { ...after, recoveryRef: released.recovery?.recoveryRef || null }, evidence,
      message: `Orbit released dependency-pool slot ${slot.slot_id} from terminal q${repairQueueRowId}; ${ownership.runBranch} and any recovery ref were preserved.`,
      dedupeKey: `terminal-pool-slot:${slot.slug}:${slot.slot_id}:${repairQueueRowId}` });
  }
}

async function healIntegrationTransactions(context) {
  const { db, dryRun, now, verifyOwner, record, result, operatorAction } = context;
  // An operator request names one transaction; fetch only that row instead of every
  // project's stranded transactions so an unrelated project's preserved transaction
  // never rederives truth or shows up as an alarm on this request.
  const scope = operatorAction?.type === 'stranded-integration-transaction'
    ? { transactionId: operatorAction.resourceId, queueRowId: operatorAction.queueRowId }
    : {};
  const rows = readStoredRunIntegrationRows(db, 'healer-candidates', scope);
  const truths = await context.deriveTruth(db, rows, {
    projectRootsBySlug: context.projectRootsBySlug,
    canonicalRefsBySlug: context.canonicalRefsBySlug,
    runGit: context.runGit,
  });
  const truthByRow = new Map(truths.map(truth => [Number(truth.queueRowId), truth]));
  for (const tx of rows) {
    const runTruth = truthByRow.get(Number(tx.queue_row_id)) || null;
    if (runTruth?.integrated !== 'no') {
      result.alarms.push({
        type: runTruth?.integrated === 'yes' ? 'integrated-transaction-preserved' : 'run-truth-unknown-preserved',
        queueRowId: tx.queue_row_id,
        project: tx.project,
        runTruth,
      });
      continue;
    }
    const candidate = { project: tx.project, queueRowId: tx.queue_row_id, resourceId: tx.id };
    if (context.operatorAction && !operatorTarget(context, 'stranded-integration-transaction', candidate)) continue;
    const manual = operatorTarget(context, 'stranded-integration-transaction', candidate);
    if (!manual && judgmentSignal(tx.conflict_files, tx.queue_error, tx.queue_stderr, tx.terminal_reason)) {
      result.alarms.push({ type: 'integration-judgment-required', queueRowId: tx.queue_row_id, project: tx.project });
      continue;
    }
    const blocked = ['finalizing_blocked', 'blocked', 'stuck'].includes(String(tx.queue_status || '').toLowerCase());
    let identity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
    if (Number(tx.worker_pid) > 0 && tx.worker_process_started_at) {
      identity = await verifyOwner({ pid: Number(tx.worker_pid), expectedStartedAt: tx.worker_process_started_at });
    }
    const dead = identity === PROCESS_IDENTITY_RESULTS.DEAD || identity === PROCESS_IDENTITY_RESULTS.PID_REUSED;
    if (!manual && !blocked && !dead) continue;
    const au1Alarm = repairAuthority(context, 'stranded-integration-transaction', 'blocked-integration-transaction', candidate, metadata =>
      Number(metadata.transactionId) === Number(tx.id)
        && Number(metadata.queueRowId) === Number(tx.queue_row_id));
    if (!au1Alarm) continue;
    const before = stableBefore(tx, ['mutex_state', 'logged_state', 'completed_at', 'recovery_settled_at', 'worker_pid', 'worker_process_started_at', 'stderr']);
    const reason = manual
      ? `Operator ${au1Alarm.actor} retired this integration transaction after confirming transaction-${tx.id} q${tx.queue_row_id}.`
      : blocked
        ? `Mechanical auto-heal retired a blocked integration transaction (${tx.queue_status}).`
        : `Mechanical auto-heal retired an integration transaction whose exact worker identity is ${identity}.`;
    const after = { loggedState: 'failed', mutexState: null, completed_at: iso(now), recovery_settled_at: iso(now), worker_pid: null, worker_process_started_at: null, stderr: reason };
    const evidence = { au1Alarm, blocked, queueStatus: tx.queue_status || null, processIdentity: identity, transactionMutexState: tx.mutex_state, priorLoggedState: tx.logged_state, runBranchPreserved: tx.run_branch, runTruth };
    if (!dryRun) {
      const columns = columnSet(db, 'run_integration_transactions');
      const hasLogLockSchema = ['mutex_state', 'state_authority', 'outcome_log'].every(column => columns.has(column));
      const changed = hasLogLockSchema
        ? db.prepare(`UPDATE run_integration_transactions SET state = 'failed',
            mutex_state = NULL, state_authority = 'log', outcome_log = ?,
            completed_at = ?, recovery_settled_at = ?, updated_at = ?, stderr = ?,
            worker_pid = NULL, worker_process_started_at = NULL
          WHERE id = ? AND completed_at IS NULL AND mutex_state = ? AND updated_at = ?`)
          .run(appendStoredOutcomeLog(tx.outcome_log, 'failed', {
            observedAt: iso(now), source: 'mechanical_stall_healer', error: reason,
          }), iso(now), iso(now), iso(now), reason, tx.id, tx.mutex_state, tx.updated_at)
        : db.prepare(`UPDATE run_integration_transactions SET state = 'failed',
            completed_at = ?, recovery_settled_at = ?, updated_at = ?, stderr = ?,
            worker_pid = NULL, worker_process_started_at = NULL
          WHERE id = ? AND completed_at IS NULL AND state = ? AND updated_at = ?`)
          .run(iso(now), iso(now), iso(now), reason, tx.id, tx.legacy_state, tx.updated_at);
      if (Number(changed.changes || 0) !== 1) continue;
    }
    await record({ type: 'stranded-integration-transaction', project: tx.project, queueRowId: tx.queue_row_id, resourceId: String(tx.id), before, after, evidence,
      message: `Orbit retired stranded integration transaction ${tx.id} for q${tx.queue_row_id}; ${tx.run_branch} was preserved.`,
      dedupeKey: `stranded-integration-transaction:${tx.id}:${tx.attempt_number || 1}` });
  }
}

export async function inspectAttributedReachableCommit({ db, row, projectRoot, canonicalRef, reportedCommit = null, runIdentity = null, runGit = defaultMechanicalHealGit }) {
  const raw = [];
  if (HASH_RE.test(String(row.commit_verified_hash || ''))) raw.push({ hash: row.commit_verified_hash, source: 'commit_verified_hash' });
  if (tableExists(db, 'prompt_commit_ownership')) {
    for (const owned of db.prepare(`SELECT * FROM prompt_commit_ownership
      WHERE queue_row_id = ? AND project = ? AND is_task_commit = 1 ORDER BY id DESC`).all(row.id, row.project)) {
      if (HASH_RE.test(String(owned.commit_hash || ''))) raw.push({ hash: owned.commit_hash, source: 'prompt_commit_ownership', owned });
    }
  }
  const resolved = [];
  for (const candidate of raw) {
    // Delivered reports name a commit in this repository. A prompt can also
    // own commits in another repository; those do not establish or disprove
    // ownership of the named commit. The ordinary whole-lineage check remains
    // unchanged for callers without an attempt-bound report.
    if (reportedCommit && (!HASH_RE.test(String(reportedCommit))
        || !String(candidate.hash).toLowerCase().startsWith(String(reportedCommit).toLowerCase()))) continue;
    const probe = await runGit(projectRoot, ['rev-parse', '--verify', `${candidate.hash}^{commit}`], { timeout: 15_000 });
    const fullHash = resultText(probe).toLowerCase();
    if (!resultOk(probe) || !FULL_HASH_RE.test(fullHash)) return { ok: false, reason: 'attribution-unavailable' };
    const files = await runGit(projectRoot, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', fullHash], { timeout: 15_000 });
    if (!resultOk(files)) return { ok: false, reason: 'attribution-unavailable' };
    const changedFiles = resultText(files).split(/\r?\n/).filter(Boolean);
    if (!changedFiles.length || changedFiles.every(isCompletionLogOnlyFilePath)) continue;
    const owner = tableExists(db, 'prompt_commit_ownership')
      ? db.prepare('SELECT * FROM prompt_commit_ownership WHERE project = ? AND commit_hash = ?').get(row.project, fullHash)
      : null;
    if (owner && (Number(owner.queue_row_id) !== Number(row.id) || Number(owner.is_task_commit) !== 1)) {
      return { ok: false, reason: 'ambiguous-attribution' };
    }
    if (reportedCommit) {
      let identity;
      try { identity = JSON.parse(owner?.evidence_json || '{}'); } catch { identity = {}; }
      if (!runIdentity || !owner || identity.project !== runIdentity.project
          || Number(identity.queueRowId) !== Number(runIdentity.queueRowId)
          || identity.launchAttemptId !== runIdentity.launchAttemptId
          || identity.runToken !== runIdentity.runToken) {
        return { ok: false, reason: 'ambiguous-attribution' };
      }
    }
    resolved.push({ ...candidate, owned: owner || candidate.owned, fullHash });
  }
  const hashes = [...new Set(resolved.map(candidate => candidate.fullHash))];
  if (!hashes.length) return { ok: false, reason: 'no-attributable-commit', candidates: resolved };
  if (hashes.length > 1) {
    const identities = new Set();
    for (const hash of hashes) {
      const candidate = resolved.find(entry => entry.fullHash === hash && entry.owned);
      let identity;
      try { identity = JSON.parse(candidate?.owned?.evidence_json || '{}'); } catch { identity = {}; }
      const branch = identity.branch;
      if (!candidate || !branch || !identity.runToken || !identity.launchAttemptId
          || (row.launch_attempt_id && identity.launchAttemptId !== row.launch_attempt_id)
          || (Number(identity.queueRowId) !== Number(row.id)) || identity.project !== row.project) {
        return { ok: false, reason: 'ambiguous-attribution', candidates: resolved };
      }
      identities.add(JSON.stringify([branch, identity.runToken, identity.launchAttemptId, identity.baselineCommit]));
    }
    if (identities.size !== 1) return { ok: false, reason: 'ambiguous-attribution', candidates: resolved };
  }
  const tip = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 15_000 });
  const canonicalTip = resultText(tip).toLowerCase();
  if (!resultOk(tip) || !FULL_HASH_RE.test(canonicalTip)) return { ok: false, reason: 'canonical-unreadable', candidates: resolved };
  let commit = hashes[0];
  for (const hash of hashes) {
    const contains = await runGit(projectRoot, ['merge-base', '--is-ancestor', hash, canonicalTip], { timeout: 15_000 });
    if (!resultOk(contains)) return { ok: false, reason: 'not-reachable', candidates: resolved, canonicalTip };
    if (hash === commit) continue;
    const forward = await runGit(projectRoot, ['merge-base', '--is-ancestor', commit, hash], { timeout: 15_000 });
    if (resultOk(forward)) commit = hash;
    else {
      const backward = await runGit(projectRoot, ['merge-base', '--is-ancestor', hash, commit], { timeout: 15_000 });
      if (!resultOk(backward)) return { ok: false, reason: 'ambiguous-attribution', candidates: resolved };
    }
  }
  return { ok: true, commit, commits: hashes, canonicalTip, canonicalRef, attribution: resolved.map(candidate => candidate.source) };
}

async function healReachablePartials(context) {
  const { db, dryRun, now, projectRootsBySlug, canonicalRefsBySlug, runGit, setVerdict, record, result, operatorAction } = context;
  const columns = columnSet(db, 'prompts');
  if (!columns.has('commit_verified_hash')) return;
  // An operator request names one row; look up only that row instead of every
  // project's partial/evidence-incomplete rows so an unrelated project's row
  // never enters this pass at all.
  const scoped = operatorAction?.type === 'reachable-partial' && operatorAction.queueRowId != null;
  const rows = scoped
    ? db.prepare(`SELECT * FROM prompts WHERE LOWER(status) IN ('partial', 'evidence_incomplete') AND id = ?`).all(Number(operatorAction.queueRowId))
    : db.prepare(`SELECT * FROM prompts WHERE LOWER(status) IN ('partial', 'evidence_incomplete') ORDER BY id`).all();
  for (const row of rows) {
    const candidate = { project: row.project, queueRowId: row.id };
    if (context.operatorAction && !operatorTarget(context, 'reachable-partial', candidate)) continue;
    const manual = operatorTarget(context, 'reachable-partial', candidate);
    if (!manual && judgmentSignal(row.error, row.stderr, row.terminal_reason, row.verdict_evidence)) {
      result.alarms.push({ type: 'partial-judgment-required', queueRowId: row.id, project: row.project });
      continue;
    }
    const projectRoot = projectRootsBySlug?.[row.project] || null;
    if (!projectRoot) continue;
    const canonicalRef = canonicalRefsBySlug?.[row.project] || 'HEAD';
    const proof = await inspectAttributedReachableCommit({ db, row, projectRoot, canonicalRef, runGit });
    if (!proof.ok) {
      if (proof.reason === 'ambiguous-attribution') result.alarms.push({ type: 'partial-ambiguous-attribution', queueRowId: row.id, project: row.project });
      continue;
    }
    const au1Alarm = repairAuthority(context, 'reachable-partial', 'reachable-partial-on-default-branch', candidate, metadata =>
      Number(metadata.queueRowId) === Number(row.id)
        && String(metadata.commit || '').toLowerCase() === proof.commit);
    if (!au1Alarm) continue;
    const before = stableBefore(row, ['status', 'verdict', 'verdict_source', 'commit_verified_hash', 'error', 'stderr', 'terminal_reason']);
    const after = { status: 'completed', verdict: 'shipped', verdict_source: 'git_truth_reconciler', commit_verified_hash: proof.commit, error: null, stderr: null };
    const evidence = { au1Alarm, attributed: true, reachable: true, commit: proof.commit, canonicalRef: proof.canonicalRef, canonicalTip: proof.canonicalTip, attribution: proof.attribution };
    if (!dryRun) {
      const settled = await setVerdict(row.id, 'shipped', {
        source: 'git_truth_reconciler',
        correctionReason: 'mechanical_partial_reachability',
        evidence: { writer: 'mechanical-stall-healer', gitTruthVerification: evidence },
        terminalReason: { state: 'SHIPPED', headline: `Shipped — attributed commit is reachable from ${proof.canonicalRef}`, evidence },
        error: null,
        stderr: null,
      });
      const current = readPrompt(db, row.id);
      if (!(settled?.changed === true || String(current?.verdict || '').toLowerCase() === 'shipped')) continue;
    }
    await record({ type: 'reachable-partial', project: row.project, queueRowId: row.id, before, after, evidence,
      message: `Orbit corrected q${row.id} from ${String(row.status).toLowerCase()} to shipped after re-verifying ${proof.commit.slice(0, 12)} on ${proof.canonicalRef}.`,
      dedupeKey: `reachable-partial:${row.id}:${proof.commit}:${proof.canonicalTip}` });
  }
}

function hasCommitEvidence(db, row) {
  const promptColumns = columnSet(db, 'prompts');
  for (const field of ['commit_verified_hash', 'reported_commit_hash', 'run_commit_hash', 'integrated_commit_hash']) {
    if (promptColumns.has(field) && HASH_RE.test(String(row[field] || ''))) return true;
  }
  if (tableExists(db, 'prompt_commit_ownership')
      && db.prepare('SELECT 1 FROM prompt_commit_ownership WHERE queue_row_id = ? LIMIT 1').get(row.id)) return true;
  if (tableExists(db, 'prompt_run_ledger')
      && db.prepare(`SELECT 1 FROM prompt_run_ledger WHERE queue_row_id = ? AND attributed_commit IS NOT NULL LIMIT 1`).get(row.id)) return true;
  return false;
}

async function hasLiveOrUnknownOwner(db, row, verifyOwner) {
  const candidates = [];
  if (Number(row.owner_pid) > 0) candidates.push({ pid: Number(row.owner_pid), startedAt: row.owner_process_started_at || row.process_started_at || null });
  if (tableExists(db, 'agent_cli_processes')) {
    for (const processRow of db.prepare(`SELECT pid, os_start_identity FROM agent_cli_processes
      WHERE queue_row_id = ? AND exit_code IS NULL AND exited_at IS NULL AND reaped_at IS NULL`).all(row.id)) {
      candidates.push({ pid: Number(processRow.pid), startedAt: processRow.os_start_identity || null });
    }
  }
  for (const candidate of candidates) {
    if (!(candidate.pid > 0) || !candidate.startedAt) return true;
    const identity = await verifyOwner({ pid: candidate.pid, expectedStartedAt: candidate.startedAt });
    if (![PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(identity)) return true;
  }
  return false;
}

export async function inspectAbandonedNoWorkEvidence({ db, row, runTruth = null, verifyOwner = verifyProcessIdentity } = {}) {
  if (judgmentSignal(row?.error, row?.stderr, row?.terminal_reason)) return { ok: false, reason: 'judgment-required' };
  if (hasCommitEvidence(db, row)) return { ok: false, reason: 'commit-evidence' };
  if (!(runTruth?.integrated === 'no' && runTruth?.provenance?.reason === 'no-work-product')) {
    return {
      ok: false,
      reason: runTruth ? 'run-truth-candidate-or-unknown' : 'run-truth-unavailable',
      runTruth,
    };
  }
  if (tableExists(db, 'worktree_dependency_pool')
      && db.prepare('SELECT 1 FROM worktree_dependency_pool WHERE owner_queue_row_id = ? LIMIT 1').get(row.id)) {
    return { ok: false, reason: 'pool-slot' };
  }
  if (tableExists(db, 'worktree_run_lifecycle')
      && db.prepare('SELECT 1 FROM worktree_run_lifecycle WHERE queue_row_id = ? AND state != ? LIMIT 1').get(row.id, 'cleaned')) {
    return { ok: false, reason: 'worktree-lifecycle' };
  }
  if (await hasLiveOrUnknownOwner(db, row, verifyOwner)) return { ok: false, reason: 'live-or-unknown-owner' };
  return { ok: true, noTransaction: true, noSlot: true, noCommits: true, noLiveOwner: true };
}

async function healAbandonedRows(context) {
  const { db, dryRun, now, staleRowMs, verifyOwner, record } = context;
  const columns = columnSet(db, 'prompts');
  const selected = ['id', 'project', 'status', 'error', 'stderr', 'terminal_reason', 'updated_at', 'started_at', 'created_at', 'owner_pid']
    .filter(column => columns.has(column));
  for (const optional of ['prompt_number', 'metadata', 'baseline_commit', 'initial_head', 'integration_base_hash', 'owner_process_started_at', 'process_started_at', 'commit_verified_hash', 'reported_commit_hash', 'run_commit_hash', 'integrated_commit_hash', 'launch_state']) {
    if (columns.has(optional)) selected.push(optional);
  }
  // An operator request names one row; look it up directly instead of scanning
  // every project's prompts and filtering afterward.
  const scopedRowId = context.operatorAction?.type === 'abandoned-no-work-row' && context.operatorAction.queueRowId != null
    ? Number(context.operatorAction.queueRowId)
    : null;
  const rows = (scopedRowId != null
    ? db.prepare(`SELECT ${selected.join(', ')} FROM prompts WHERE id = ?`).all(scopedRowId)
    : db.prepare(`SELECT ${selected.join(', ')} FROM prompts ORDER BY id`).all())
    .filter(row => {
      const candidate = { project: row.project, queueRowId: row.id };
      if (context.operatorAction && !operatorTarget(context, 'abandoned-no-work-row', candidate)) return false;
      if (!NON_ADVANCING_STATUSES.has(String(row.status || '').toLowerCase())) return false;
      const activityMs = Math.max(...[row.updated_at, row.started_at, row.created_at]
        .map(value => Date.parse(value || 0)).filter(Number.isFinite));
      const manual = operatorTarget(context, 'abandoned-no-work-row', candidate);
      return manual || !Number.isFinite(activityMs) || new Date(now).getTime() - activityMs >= staleRowMs;
    });
  const truths = await context.deriveTruth(db, rows, {
    projectRootsBySlug: context.projectRootsBySlug,
    canonicalRefsBySlug: context.canonicalRefsBySlug,
    runGit: context.runGit,
  });
  const truthByRow = new Map(truths.map(truth => [Number(truth.queueRowId), truth]));
  for (const row of rows) {
    const candidate = { project: row.project, queueRowId: row.id };
    const activityMs = Math.max(...[row.updated_at, row.started_at, row.created_at].map(value => Date.parse(value || 0)).filter(Number.isFinite));
    const manual = operatorTarget(context, 'abandoned-no-work-row', candidate);
    const structuralEvidence = await inspectAbandonedNoWorkEvidence({
      db, row, runTruth: truthByRow.get(Number(row.id)) || null, verifyOwner,
    });
    if (!structuralEvidence.ok) {
      if (structuralEvidence.reason === 'run-truth-candidate-or-unknown') {
        context.result.alarms.push({
          type: 'run-truth-candidate-work-preserved', queueRowId: row.id,
          project: row.project, runTruth: structuralEvidence.runTruth,
        });
      }
      continue;
    }
    const au1Alarm = repairAuthority(context, 'abandoned-no-work-row', 'abandoned-non-advancing-no-work', candidate, metadata =>
      Number(metadata.queueRowId) === Number(row.id));
    if (!au1Alarm) continue;
    const before = stableBefore(row, ['status', 'launch_state', 'owner_pid', 'updated_at', 'started_at', 'error', 'stderr']);
    const after = { status: 'pending', launch_state: null, owner_pid: null, started_at: row.started_at || null, error: null, stderr: null };
    const evidence = { au1Alarm, staleForMs: Number.isFinite(activityMs) ? new Date(now).getTime() - activityMs : null, ...structuralEvidence };
    if (!dryRun) {
      const assignments = ["status = 'pending'"];
      for (const [column, value] of [['launch_state', null], ['claimed_by', null], ['lease_started_at', null], ['launch_attempt_id', null], ['owner_pid', null], ['owner_session_id', null], ['state_entered_at', null], ['state_deadline_at', null], ['next_recheck_at', null], ['error', null], ['stderr', null]]) {
        if (columns.has(column)) assignments.push(`${column} = ${value == null ? 'NULL' : '?'}`);
      }
      const changed = db.prepare(`UPDATE prompts SET ${assignments.join(', ')} WHERE id = ? AND status = ?`)
        .run(row.id, row.status);
      if (Number(changed.changes || 0) !== 1) continue;
    }
    await record({ type: 'abandoned-no-work-row', project: row.project, queueRowId: row.id, before, after, evidence,
      message: `Orbit reset abandoned q${row.id} to pending after proving it had no transaction, slot, commit, worktree, or live owner.`,
      dedupeKey: `abandoned-no-work-row:${row.id}:${row.updated_at || row.started_at || row.created_at || 'unknown'}` });
  }
}

async function healWaitingDependencies(context) {
  const { db, dryRun, resolveDependencies, releaseDependency, requireDependencyApproval, record, result, operatorAction } = context;
  if (typeof resolveDependencies !== 'function') return;
  const columns = columnSet(db, 'prompts');
  if (!columns.has('depends_on')) return;
  // An operator request names one row; look it up directly instead of scanning
  // every project's waiting rows and filtering afterward.
  const scopedRowId = operatorAction?.type === 'terminal-dependency-wait' && operatorAction.queueRowId != null
    ? Number(operatorAction.queueRowId)
    : null;
  const rows = scopedRowId != null
    ? db.prepare(`SELECT * FROM prompts WHERE status = 'waiting' AND depends_on IS NOT NULL AND TRIM(depends_on) <> '' AND id = ?`).all(scopedRowId)
    : db.prepare(`SELECT * FROM prompts WHERE status = 'waiting' AND depends_on IS NOT NULL AND TRIM(depends_on) <> '' ORDER BY id`).all();
  for (const row of rows) {
    const candidate = { project: row.project, queueRowId: row.id };
    if (context.operatorAction && !operatorTarget(context, 'terminal-dependency-wait', candidate)) continue;
    const resolution = await resolveDependencies(row, { approved: Number(row.pre_approved) === 1, freeSlotAvailable: true });
    const evaluations = resolution?.evaluations || [];
    if (!evaluations.length) continue;
    const satisfied = evaluations.every(evaluation => evaluation?.satisfied === true);
    const terminalBlocked = !satisfied && evaluations.every(evaluation => evaluation?.satisfied === true
      || BLOCKED_DEPENDENCY_STATES.has(String(evaluation?.resolvedState || '').toUpperCase()));
    if (!satisfied && !terminalBlocked) continue;
    const targetStatus = satisfied && resolution.ready ? 'pending' : 'pending_approval';
    const alarmedDependencies = evaluations.filter(evaluation => evaluation?.satisfied !== true).map(evaluation =>
      activeAlarm(db, 'waiting-on-terminal-dependency', metadata =>
        Number(metadata.queueRowId) === Number(row.id)
          && (!metadata.dependency || String(metadata.dependency).toLowerCase().endsWith(String(evaluation?.dependency || '').toLowerCase()))));
    const au1Alarm = operatorTarget(context, 'terminal-dependency-wait', candidate)
      ? repairAuthority(context, 'terminal-dependency-wait', 'waiting-on-terminal-dependency', candidate, metadata => Number(metadata.queueRowId) === Number(row.id))
      : alarmedDependencies.find(Boolean)
        || activeAlarm(db, 'waiting-on-terminal-dependency', metadata => Number(metadata.queueRowId) === Number(row.id));
    if (!au1Alarm) {
      result.alarms.push({ type: 'au1-evidence-not-alarmed', conditionId: 'waiting-on-terminal-dependency', queueRowId: row.id, project: row.project });
      continue;
    }
    const before = stableBefore(row, ['status', 'pre_approved', 'depends_on', 'error', 'metadata']);
    const after = { status: targetStatus, pre_approved: 0 };
    const evidence = { au1Alarm, evaluations, satisfied, terminalBlocked, decision: targetStatus === 'pending' ? 'retry' : 'operator-approval' };
    if (!dryRun) {
      if (targetStatus === 'pending') await releaseDependency(row, resolution);
      else await requireDependencyApproval(row, resolution, terminalBlocked
        ? 'Dependency is terminal; Orbit released the waiting gate for operator approval.'
        : null);
      if (String(readPrompt(db, row.id)?.status || '') !== targetStatus) continue;
    }
    await record({ type: 'terminal-dependency-wait', project: row.project, queueRowId: row.id, before, after, evidence,
      message: targetStatus === 'pending'
        ? `Orbit released q${row.id} because all dependencies are now shipped.`
        : `Orbit released q${row.id} from its terminal dependency wait and returned it for operator approval.`,
      dedupeKey: `terminal-dependency-wait:${row.id}:${row.depends_on}:${targetStatus}` });
  }
}

// Every stage name doubles as the operator repair type it can satisfy
// (see MECHANICAL_HEAL_STAGES_BY_TYPE, used by runMechanicalStallOperatorAction below).
const MECHANICAL_HEAL_STAGES = [
  ['terminal-pool-slot', healTerminalSlots],
  ['stranded-integration-transaction', healIntegrationTransactions],
  ['reachable-partial', healReachablePartials],
  ['abandoned-no-work-row', healAbandonedRows],
  ['terminal-dependency-wait', healWaitingDependencies],
];

function buildMechanicalHealContext({
  db,
  projectRootsBySlug = {},
  canonicalRefsBySlug = {},
  dryRun = false,
  now = new Date(),
  staleRowMs = 10 * 60_000,
  verifyOwner = verifyProcessIdentity,
  runGit = defaultMechanicalHealGit,
  deriveTruth = deriveRunTruth,
  setVerdict = async () => ({ changed: false }),
  resolveDependencies = null,
  releaseDependency = async () => {},
  requireDependencyApproval = async () => {},
  notify = async () => {},
  log = () => {},
  operatorAction = null,
  detectWorktreeProcesses = undefined,
  detectPersistentServices = undefined,
}) {
  if (!db?.prepare) throw new Error('mechanical stall healer requires a database');
  const result = { dryRun: Boolean(dryRun), healed: [], wouldHeal: [], alarms: [] };
  const record = createRecorder({ db, dryRun, now, log, notify, result });
  const context = {
    db, projectRootsBySlug, canonicalRefsBySlug, dryRun, now, staleRowMs,
    verifyOwner, runGit, deriveTruth, setVerdict, resolveDependencies, releaseDependency,
    requireDependencyApproval, notify, log, record, result, operatorAction,
    detectWorktreeProcesses, detectPersistentServices,
  };
  return { context, result };
}

export async function runMechanicalStallHealSweep(options = {}) {
  const { db, dryRun = false } = options;
  if (!db?.prepare) throw new Error('mechanical stall healer requires a database');
  if (!dryRun) ensureMechanicalStallHealSchema(db);
  const { context, result } = buildMechanicalHealContext(options);
  for (const [stage, heal] of MECHANICAL_HEAL_STAGES) {
    try { await heal(context); } catch (error) {
      throw new Error(`mechanical healer ${stage} failed: ${error?.message || error}`, { cause: error });
    }
  }
  return result;
}

const MECHANICAL_HEAL_STAGES_BY_TYPE = new Map(MECHANICAL_HEAL_STAGES);

// A dashboard operator names one entity (a project's slot, a queue row, a
// transaction). This evaluates only that stage against only that entity —
// never the full cross-project sweep runMechanicalStallHealSweep performs —
// so an unrelated project's preserved state can never surface in, or block,
// this refusal. The periodic background sweep keeps calling
// runMechanicalStallHealSweep directly and stays fully global.
export async function runMechanicalStallOperatorAction(options = {}) {
  const action = options.operatorAction;
  if (!action?.type) throw new Error('operator repair type is required');
  const heal = MECHANICAL_HEAL_STAGES_BY_TYPE.get(action.type);
  if (!heal) throw new Error(`unsupported operator repair '${action.type}'`);
  const { db } = options;
  if (!db?.prepare) throw new Error('mechanical stall healer requires a database');
  ensureMechanicalStallHealSchema(db);
  const { context, result } = buildMechanicalHealContext({ ...options, dryRun: false, operatorAction: action });
  try {
    await heal(context);
  } catch (error) {
    throw new Error(`operator repair '${action.type}' failed: ${error?.message || error}`, { cause: error });
  }
  const repaired = result.healed.find(event => event.healType === action.type) || null;
  if (!repaired && result.alarms.length === 0) {
    // Every stage above only examines the requested entity now, so a lack of
    // alarms would otherwise report "no reason" for a refusal. Name the
    // entity explicitly instead of returning an empty, uninformative alarms array.
    result.alarms.push({
      type: 'operator-target-not-eligible',
      action: action.type,
      project: action.project ?? null,
      queueRowId: action.queueRowId != null ? Number(action.queueRowId) : null,
      resourceId: action.resourceId != null ? String(action.resourceId) : null,
    });
  }
  return { ...result, action: action.type, repaired };
}
