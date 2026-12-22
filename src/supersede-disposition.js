import { execFile } from './managed-child-process.js';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inspectSessionLock, releaseLock } from './spawn-lock.js';
import { isPidAlive } from './pid-utils.js';
import { currentLaunchAttemptBootId } from './launch-attempt-settlement.js';
import {
  PROCESS_IDENTITY_RESULTS,
  verifyProcessIdentity,
} from './process-identity-authority.js';
import { preserveDirtyRunWorktree } from './worktree-run-isolation.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { appendStoredOutcomeLog, readStoredRunIntegrationRows } from './run-truth.js';
import { releaseDependencyPoolSlotToAvailable } from './dependency-pool-slot-release.js';
import { diagnosticText } from './diagnostic-text.js';

const execFileAsync = promisify(execFile);

export const SUPERSEDE_DISPOSITION_STATES = Object.freeze([
  'planned',
  'physical_applying',
  'physical_applied',
  'committed',
  'recovery_required',
]);

export const SUPERSEDE_ACTION_STATES = Object.freeze([
  'pending',
  'applying',
  'applied',
  'recovery_required',
]);

export const SUPERSEDE_LOCK_RULES = Object.freeze({
  orbit_spawn_lock: 'Retire only through the signed Orbit spawn-lock contract after exact owner-process death is verified.',
  git_index_lock: 'Never delete. Git owns index.lock and must classify or clear it through its own operation.',
  git_ref_lock: 'Never delete. Git owns ref locks and must classify or clear them through its own operation.',
  process_ownership: 'Refuse supersession unless PID plus recorded process-start/boot identity proves the owner is dead or the PID was reused.',
  worktree_ownership: 'Preserve dirty bytes under the parent lineage before idempotent worktree cleanup; release DB ownership only in the final transaction.',
});

// This is an ownership declaration, not a name-pattern heuristic. Every known
// prompt-row reference is classified deliberately. The schema guard below uses
// SQLite foreign-key metadata only to discover newly introduced references and
// requires their exact table+column pair to appear here.
export const SUPERSEDE_OWNERSHIP_REGISTRY = Object.freeze([
  { table: 'prompts', column: 'id', disposition: 'retire', resource: 'prompt_execution_claim' },
  { table: 'prompts', column: 'source_queue_id', disposition: 'preserve-history', resource: 'source_lineage' },
  { table: 'prompts', column: 'retry_of_queue_id', disposition: 'preserve-history', resource: 'retry_lineage' },
  { table: 'prompts', column: 'replaced_by_queue_id', disposition: 'preserve-history', resource: 'replacement_lineage' },
  { table: 'prompts', column: 'root_queue_row_id', disposition: 'preserve-history', resource: 'root_lineage' },
  { table: 'prompts', column: 'parent_queue_row_id', disposition: 'preserve-history', resource: 'parent_lineage' },
  { table: 'worktree_dependency_pool', column: 'owner_queue_row_id', disposition: 'retire', resource: 'dependency_pool_slot' },
  { table: 'worktree_run_lifecycle', column: 'queue_row_id', disposition: 'retire', resource: 'worktree_run_lifecycle' },
  { table: 'runner_launch_claims', column: 'queue_row_id', disposition: 'retire', resource: 'antigravity_launch_claim' },
  { table: 'agent_cli_processes', column: 'queue_row_id', disposition: 'retire', resource: 'agent_process' },
  { table: 'chain_members', column: 'member_row_id', disposition: 'preserve-history', resource: 'chain_member' },
  { table: 'chain_workspaces', column: 'lease_holder_row_id', disposition: 'preserve-history', resource: 'chain_workspace_lease' },
  { table: 'chain_member_boundaries', column: 'member_row_id', disposition: 'preserve-history', resource: 'chain_boundary' },
  { table: 'chain_recovery_actions', column: 'member_row_id', disposition: 'preserve-history', resource: 'chain_recovery_audit' },
  { table: 'run_integration_transactions', column: 'queue_row_id', disposition: 'retire', resource: 'integration_transaction' },
  { table: 'subtasks', column: 'queue_entry_id', disposition: 'preserve-history', resource: 'coordinator_subtask' },
  { table: 'relay_sessions', column: 'prompt_id', disposition: 'retire', resource: 'relay_session' },
  { table: 'prompt_recovery_blocked_attempts', column: 'queue_row_id', disposition: 'retire', resource: 'recovery_fence' },
  { table: 'prompt_commit_ownership', column: 'queue_row_id', disposition: 'preserve-history', resource: 'commit_ownership_evidence' },
  { table: 'prompt_commit_ownership', column: 'root_queue_row_id', disposition: 'preserve-history', resource: 'commit_root_evidence' },
  { table: 'prompt_run_commits', column: 'queue_row_id', disposition: 'preserve-history', resource: 'run_commit_identity' },
  { table: 'prompt_run_ledger', column: 'queue_row_id', disposition: 'preserve-history', resource: 'run_ledger' },
  { table: 'prompt_run_ledger', column: 'root_queue_row_id', disposition: 'preserve-history', resource: 'run_ledger_root' },
  { table: 'prompt_run_ledger', column: 'parent_queue_row_id', disposition: 'preserve-history', resource: 'run_ledger_parent' },
  { table: 'prompt_completion_evidence', column: 'queue_row_id', disposition: 'preserve-history', resource: 'completion_evidence' },
  { table: 'prompt_state_transitions', column: 'queue_row_id', disposition: 'preserve-history', resource: 'state_history' },
  { table: 'prompt_verdict_history', column: 'queue_row_id', disposition: 'preserve-history', resource: 'verdict_history' },
  { table: 'prompt_completion_repair_audit', column: 'queue_row_id', disposition: 'preserve-history', resource: 'completion_repair_audit' },
  { table: 'prompt_confirmation_actions', column: 'queue_row_id', disposition: 'preserve-history', resource: 'confirmation_audit' },
  { table: 'prompt_evidence_triage_audit', column: 'queue_row_id', disposition: 'preserve-history', resource: 'evidence_triage_audit' },
  { table: 'prompt_verdict_commit_rederive_audit', column: 'prompt_row_id', disposition: 'preserve-history', resource: 'verdict_rederive_audit' },
  { table: 'prompt_verdict_heal_audit', column: 'prompt_row_id', disposition: 'preserve-history', resource: 'verdict_heal_audit' },
  { table: 'prompt_terminal_records', column: 'queue_row_id', disposition: 'preserve-history', resource: 'terminal_record' },
  { table: 'prompt_terminal_conflicts', column: 'queue_row_id', disposition: 'preserve-history', resource: 'terminal_conflict_audit' },
  { table: 'commit_attribution_corrections', column: 'queue_row_id', disposition: 'preserve-history', resource: 'commit_attribution_correction_audit' },
  { table: 'runtime_reviews', column: 'queue_row_id', disposition: 'retire', resource: 'runtime_review_checkpoint' },
  { table: 'git_truth_checks', column: 'queue_row_id', disposition: 'invalidate', resource: 'git_truth_cache' },
  { table: 'git_truth_correction_events', column: 'row_id', disposition: 'preserve-history', resource: 'git_truth_audit' },
  { table: 'integrity_flags', column: 'queue_row_id', disposition: 'preserve-history', resource: 'integrity_review' },
  { table: 'integrity_overrides', column: 'queue_row_id', disposition: 'preserve-history', resource: 'integrity_override_audit' },
  { table: 'semantic_diff_results', column: 'queue_row_id', disposition: 'invalidate', resource: 'semantic_diff_cache' },
  { table: 'worktree_isolation_telemetry', column: 'queue_row_id', disposition: 'preserve-history', resource: 'worktree_telemetry' },
  { table: 'completion_registrations', column: 'queue_row_id', disposition: 'invalidate', resource: 'completion_registration' },
  { table: 'completion_projection_prompt_rows', column: 'row_id', disposition: 'invalidate', resource: 'completion_prompt_projection' },
  { table: 'completion_projection_commit_rows', column: 'row_id', disposition: 'invalidate', resource: 'completion_commit_projection' },
  { table: 'completion_projection_row_cache', column: 'row_id', disposition: 'invalidate', resource: 'completion_row_cache' },
  { table: 'audits', column: 'linked_fix_queue_id', disposition: 'preserve-history', resource: 'audit_link' },
  { table: 'benchmark_jobs', column: 'prompt_id', disposition: 'preserve-history', resource: 'benchmark_job' },
  { table: 'git_import_entries', column: 'queue_row_id', disposition: 'preserve-history', resource: 'git_import_sentinel' },
  { table: 'unqueued_prompt_drafts', column: 'unqueued_from_row_id', disposition: 'preserve-history', resource: 'unqueued_source' },
  { table: 'unqueued_prompt_drafts', column: 'sent_queue_row_id', disposition: 'preserve-history', resource: 'unqueued_sent_row' },
  { table: 'prompts_archive', column: 'id', disposition: 'preserve-history', resource: 'prompt_archive' },
  { table: 'supersede_disposition_operations', column: 'parent_queue_row_id', disposition: 'preserve-history', resource: 'disposition_parent_manifest' },
  { table: 'supersede_disposition_operations', column: 'child_queue_row_id', disposition: 'preserve-history', resource: 'disposition_child_manifest' },
]);

const OWNERSHIP_METADATA_KEYS = Object.freeze([
  'worktreeRunOwnership',
  'worktreeRunIsolation',
  'claim',
  'claims',
  'session',
  'sessionId',
  'pool',
  'lease',
  'lock',
  'branch',
  'attempt',
  'attemptId',
  'launchAttemptId',
  'runToken',
  'owner',
  'ownerPid',
  'ownerBootId',
  'sandboxId',
]);

function nowIso() {
  return new Date().toISOString();
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function columnExists(db, table, column) {
  if (!tableExists(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all().some(item => item.name === column);
}

function parseObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    const emptyObject = {};
    return emptyObject;
  }
}

function parseJsonValue(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return fallback; }
}

function activeMapOwnsRow(activeCodeProcesses, rowId) {
  if (!activeCodeProcesses) return false;
  const entries = activeCodeProcesses instanceof Map
    ? activeCodeProcesses.entries()
    : Object.entries(activeCodeProcesses);
  for (const [key, value] of entries) {
    if (Number(value?.queueRowId ?? value?.queue_row_id) === rowId) return true;
    if (String(key || '').endsWith(`--q${rowId}`)) return true;
  }
  return false;
}

function sanitizeEvidence(value, depth = 0) {
  if (depth > 8) return '[depth-limited]';
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 32_768 ? `${value.slice(0, 32_768)}…` : value;
  if (Array.isArray(value)) return value.map(item => sanitizeEvidence(item, depth + 1));
  const result = {};
  for (const [key, item] of Object.entries(value)) result[key] = sanitizeEvidence(item, depth + 1);
  return result;
}

function rowsForDeclaration(db, declaration, rowId) {
  if (!columnExists(db, declaration.table, declaration.column)) return [];
  return db.prepare(`SELECT * FROM ${quoteIdentifier(declaration.table)} WHERE ${quoteIdentifier(declaration.column)} = ?`).all(rowId);
}

function classifyInventory(declaration, rows) {
  if (rows.length === 0) return 'absent';
  if (declaration.disposition === 'preserve-history') return 'terminal/history';
  if (declaration.disposition === 'invalidate') return 'retire-now';
  if (['dependency_pool_slot', 'worktree_run_lifecycle', 'antigravity_launch_claim'].includes(declaration.resource)) {
    return 'preserve-and-retire';
  }
  return 'retire-now';
}

function operationRow(db, operationId) {
  return db.prepare('SELECT * FROM supersede_disposition_operations WHERE disposition_operation_id = ?').get(operationId) || null;
}

function decodeOperation(row) {
  if (!row) return null;
  return {
    ...row,
    resourceInventory: parseJsonValue(row.resource_inventory_json, []),
    plan: parseJsonValue(row.planned_actions_json, []),
    evidence: parseObject(row.evidence_json),
    error: parseObject(row.error_json),
  };
}

function actionRows(db, operationId) {
  return db.prepare(`
    SELECT * FROM supersede_disposition_actions
     WHERE disposition_operation_id = ? ORDER BY action_key
  `).all(operationId);
}

export function ensureSupersedeDispositionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS supersede_disposition_operations (
      disposition_operation_id TEXT PRIMARY KEY,
      parent_queue_row_id INTEGER NOT NULL REFERENCES prompts(id),
      child_queue_row_id INTEGER REFERENCES prompts(id),
      project TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('planned','physical_applying','physical_applied','committed','recovery_required')),
      expected_parent_status TEXT NOT NULL,
      expected_parent_updated_at TEXT,
      expected_parent_verdict_write_seq INTEGER NOT NULL,
      resource_inventory_json TEXT NOT NULL,
      planned_actions_json TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      error_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      committed_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_supersede_disposition_parent_active
      ON supersede_disposition_operations(parent_queue_row_id)
      WHERE state IN ('planned','physical_applying','physical_applied');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_supersede_disposition_parent_once
      ON supersede_disposition_operations(parent_queue_row_id);
    CREATE INDEX IF NOT EXISTS idx_supersede_disposition_recovery
      ON supersede_disposition_operations(state, created_at);

    CREATE TABLE IF NOT EXISTS supersede_disposition_actions (
      disposition_operation_id TEXT NOT NULL REFERENCES supersede_disposition_operations(disposition_operation_id),
      action_key TEXT NOT NULL,
      resource_class TEXT NOT NULL,
      classification TEXT NOT NULL CHECK (classification IN ('absent','terminal/history','retire-now','preserve-and-retire','refuse-live')),
      planned_action TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','applying','applied','recovery_required')),
      attempts INTEGER NOT NULL DEFAULT 0,
      completion_evidence_json TEXT,
      error_json TEXT,
      started_at TEXT,
      completed_at TEXT,
      PRIMARY KEY (disposition_operation_id, action_key)
    );
    CREATE TRIGGER IF NOT EXISTS supersede_disposition_plan_immutable
      BEFORE UPDATE OF parent_queue_row_id, project, expected_parent_status,
        expected_parent_updated_at, expected_parent_verdict_write_seq,
        resource_inventory_json, planned_actions_json, evidence_json, created_at
      ON supersede_disposition_operations
      BEGIN
        SELECT RAISE(ABORT, 'supersede disposition plan is immutable');
      END;
    CREATE TRIGGER IF NOT EXISTS supersede_disposition_action_plan_immutable
      BEFORE UPDATE OF action_key, resource_class, classification, planned_action, payload_json
      ON supersede_disposition_actions
      BEGIN
        SELECT RAISE(ABORT, 'supersede disposition action plan is immutable');
      END;
  `);
}

export function assertSupersedeDispositionRegistryComplete(db, registry = SUPERSEDE_OWNERSHIP_REGISTRY) {
  const declared = new Set(registry.map(item => `${item.table}.${item.column}`));
  const validDispositions = new Set(['retire', 'transfer', 'invalidate', 'preserve-history']);
  for (const declaration of registry) {
    if (!validDispositions.has(declaration.disposition)) {
      throw new Error(`SUPERSEDE_DISPOSITION_REGISTRY_INVALID:${declaration.table}.${declaration.column}`);
    }
  }
  const missing = [];
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    for (const fk of db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`).all()) {
      if (fk.table === 'prompts' && fk.to === 'id' && !declared.has(`${name}.${fk.from}`)) {
        missing.push(`${name}.${fk.from}`);
      }
    }
  }
  if (missing.length) {
    throw new Error(`SUPERSEDE_DISPOSITION_REGISTRY_INCOMPLETE:${missing.sort().join(',')}`);
  }
  return { ok: true, declared: registry.length };
}

async function verifyRecordedProcesses(db, rowId, verifyOwner) {
  if (!tableExists(db, 'agent_cli_processes')) return [];
  const rows = db.prepare(`
    SELECT * FROM agent_cli_processes
     WHERE queue_row_id = ? AND exited_at IS NULL AND reaped_at IS NULL
     ORDER BY id
  `).all(rowId);
  const evidence = [];
  for (const processRow of rows) {
    const identity = await verifyOwner({
      pid: processRow.pid,
      expectedStartedAt: processRow.os_start_identity,
      expectedRegistrationToken: processRow.session_id,
    });
    evidence.push({
      processRowId: processRow.id,
      pid: processRow.pid,
      osStartIdentity: processRow.os_start_identity || null,
      identity,
    });
  }
  return evidence;
}

async function verifyOperationalOwners(db, rowId, verifyOwner) {
  const evidence = await verifyRecordedProcesses(db, rowId, verifyOwner);
  const candidates = [];
  if (tableExists(db, 'worktree_run_lifecycle')) {
    const row = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id=? AND owner_pid IS NOT NULL').get(rowId);
    if (row) candidates.push({ source: 'worktree_run_lifecycle', row, token: parseObject(row.ownership_json).runToken });
  }
  if (tableExists(db, 'worktree_dependency_pool')) {
    for (const row of db.prepare('SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id=? AND owner_pid IS NOT NULL').all(rowId)) {
      candidates.push({ source: 'worktree_dependency_pool', row, token: row.owner_run_token });
    }
  }
  if (tableExists(db, 'runner_launch_claims')) {
    const row = db.prepare('SELECT * FROM runner_launch_claims WHERE queue_row_id=? AND owner_pid IS NOT NULL').get(rowId);
    if (row) candidates.push({ source: 'runner_launch_claims', row, token: row.run_token });
  }
  for (const candidate of candidates) {
    const identity = await verifyOwner({
      pid: candidate.row.owner_pid,
      expectedStartedAt: candidate.row.owner_process_started_at,
      expectedRegistrationToken: candidate.token || null,
    });
    evidence.push({
      source: candidate.source,
      pid: candidate.row.owner_pid,
      processStartIdentity: candidate.row.owner_process_started_at || null,
      identity,
    });
  }
  if (tableExists(db, 'prompt_launch_attempts')) {
    for (const attempt of db.prepare(`
      SELECT * FROM prompt_launch_attempts
       WHERE queue_row_id=? AND state IN ('claimed','settling') ORDER BY id
    `).all(rowId)) {
      const sameBoot = String(attempt.owner_boot_id || '') === String(currentLaunchAttemptBootId());
      const pidAlive = Number(attempt.owner_pid) > 0 ? isPidAlive(attempt.owner_pid) : null;
      evidence.push({
        source: 'prompt_launch_attempts',
        launchAttemptId: attempt.launch_attempt_id,
        pid: attempt.owner_pid,
        ownerBootId: attempt.owner_boot_id || null,
        currentBootId: currentLaunchAttemptBootId(),
        identity: sameBoot && pidAlive
          ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
          : (!sameBoot && attempt.owner_boot_id
            ? PROCESS_IDENTITY_RESULTS.PID_REUSED
            : (pidAlive === false ? PROCESS_IDENTITY_RESULTS.DEAD : PROCESS_IDENTITY_RESULTS.UNKNOWN)),
      });
    }
  }
  return evidence;
}

function ownershipFromRow(row) {
  const metadata = parseObject(row?.metadata);
  return parseObject(metadata.worktreeRunOwnership || metadata.worktreeRunIsolation);
}

function physicalActionsForInventory({ db, row, inventory, projectRoot, spawnLock }) {
  const actions = [];
  const seenPaths = new Set();
  const metadataOwnership = ownershipFromRow(row);
  const addWorktree = (resourceClass, source, fallbackOwnership = {}) => {
    const worktreePath = String(source.worktree_path || source.worktreePath || fallbackOwnership.worktreePath || '').trim();
    if (!worktreePath) return;
    const normalized = resolve(worktreePath).toLowerCase();
    if (seenPaths.has(normalized)) return;
    seenPaths.add(normalized);
    const isPool = resourceClass === 'dependency_pool_slot';
    actions.push({
      actionKey: `physical:${resourceClass}:${normalized}`,
      resourceClass,
      classification: 'preserve-and-retire',
      plannedAction: isPool ? 'preserve_and_reset_pool_worktree' : 'preserve_and_remove_worktree',
      payload: {
        projectRoot: resolve(projectRoot),
        queueRowId: Number(row.id),
        worktreePath: resolve(worktreePath),
        poolOwnerMarker: isPool ? join(resolve(worktreePath), '.orbit-pool-owner.json') : null,
        ownership: {
          ...fallbackOwnership,
          worktreePath: resolve(worktreePath),
          baselineCommit: source.canonical_head_at_claim || fallbackOwnership.baselineCommit || row.initial_head || null,
          runBranch: source.execution_branch || fallbackOwnership.runBranch || `run/q${Number(row.id)}`,
          runToken: source.run_token || source.owner_run_token || fallbackOwnership.runToken || null,
          promptNumber: row.prompt_number || row.authoritative_prompt_number || null,
          launchAttemptId: row.launch_attempt_id || fallbackOwnership.launchAttemptId || null,
          ownerPid: source.owner_pid ?? null,
          ownerProcessStartedAt: source.owner_process_started_at ?? null,
        },
      },
    });
  };

  if (tableExists(db, 'worktree_dependency_pool')) {
    for (const pool of db.prepare('SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id = ?').all(row.id)) {
      addWorktree('dependency_pool_slot', pool, metadataOwnership);
    }
  }
  if (tableExists(db, 'runner_launch_claims')) {
    for (const claim of db.prepare('SELECT * FROM runner_launch_claims WHERE queue_row_id = ?').all(row.id)) {
      addWorktree('antigravity_launch_claim', claim, metadataOwnership);
    }
  }
  if (tableExists(db, 'worktree_run_lifecycle')) {
    const lifecycle = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(row.id);
    if (lifecycle) addWorktree('worktree_run_lifecycle', parseObject(lifecycle.ownership_json), metadataOwnership);
  }
  if (spawnLock?.state === 'stale' && spawnLock.verified === true) {
    actions.push({
      actionKey: `physical:orbit_spawn_lock:${row.project}--q${row.id}`,
      resourceClass: 'orbit_spawn_lock',
      classification: 'retire-now',
      plannedAction: 'retire_verified_stale_spawn_lock',
      payload: { sessionId: `${row.project}--q${row.id}`, inspection: spawnLock },
    });
  }
  for (const item of inventory) {
    if (item.classification === 'absent' || item.classification === 'preserve-and-retire') continue;
    actions.push({
      actionKey: `db:${item.table}.${item.column}`,
      resourceClass: item.resource,
      classification: item.classification,
      plannedAction: item.classification === 'terminal/history' ? 'preserve_history' : 'retire_in_final_transaction',
      payload: { table: item.table, column: item.column, rowCount: item.rows.length },
    });
  }
  return actions;
}

function refusal(code, evidence = {}) {
  return { ok: false, code, status: 409, evidence };
}

export async function planSupersedeDisposition({
  db,
  parentQueueRowId,
  projectRoot,
  activeCodeProcesses = null,
  verifyOwner = verifyProcessIdentity,
  operationId = randomUUID(),
  crashInjector = null,
} = {}) {
  ensureSupersedeDispositionSchema(db);
  assertSupersedeDispositionRegistryComplete(db);
  const rowId = Number(parentQueueRowId);
  const existing = db.prepare(`
    SELECT * FROM supersede_disposition_operations
     WHERE parent_queue_row_id = ? AND state IN ('planned','physical_applying','physical_applied')
     ORDER BY created_at DESC LIMIT 1
  `).get(rowId);
  if (existing) return { ok: true, operation: decodeOperation(existing), resumed: true };
  const committed = db.prepare(`
    SELECT * FROM supersede_disposition_operations
     WHERE parent_queue_row_id = ? AND state = 'committed'
     ORDER BY committed_at DESC LIMIT 1
  `).get(rowId);
  if (committed) return { ok: true, operation: decodeOperation(committed), resumed: true };
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
  if (!row) return refusal('ROW_NOT_FOUND');
  if (!projectRoot) return refusal('SUPERSEDE_PROJECT_ROOT_REQUIRED');
  if (tableExists(db, 'chain_members')
      && db.prepare('SELECT 1 FROM chain_members WHERE member_row_id = ? LIMIT 1').get(rowId)) {
    return refusal('REQUEUE_REQUIRES_CHAIN_RECOVERY', { chainMember: true });
  }
  if (activeMapOwnsRow(activeCodeProcesses, rowId)) {
    return refusal('SUPERSEDE_REFUSED_LIVE_OWNER', { source: 'activeCodeProcesses' });
  }
  const processEvidence = await verifyOperationalOwners(db, rowId, verifyOwner);
  const unprovedOrLive = processEvidence.filter(item => ![
    PROCESS_IDENTITY_RESULTS.DEAD,
    PROCESS_IDENTITY_RESULTS.PID_REUSED,
  ].includes(item.identity));
  if (unprovedOrLive.length) {
    return refusal('SUPERSEDE_REFUSED_LIVE_OWNER', { processes: unprovedOrLive });
  }
  const applyingIntegration = readStoredRunIntegrationRows(db, 'applying-by-row', { queueRowId: rowId })[0] || null;
  if (applyingIntegration) {
    return refusal('SUPERSEDE_REFUSED_APPLYING_INTEGRATION', { integration: sanitizeEvidence(applyingIntegration) });
  }
  const activeBenchmark = tableExists(db, 'benchmark_jobs')
    ? db.prepare("SELECT * FROM benchmark_jobs WHERE prompt_id = ? AND status IN ('pending','running') LIMIT 1").get(rowId)
    : null;
  if (activeBenchmark) return refusal('SUPERSEDE_REFUSED_LIVE_BENCHMARK', { benchmark: sanitizeEvidence(activeBenchmark) });
  const activeSubtask = tableExists(db, 'subtasks')
    ? db.prepare("SELECT * FROM subtasks WHERE queue_entry_id = ? AND status NOT IN ('completed','failed','skipped','cancelled') LIMIT 1").get(rowId)
    : null;
  if (activeSubtask) return refusal('SUPERSEDE_REFUSED_LIVE_SUBTASK', { subtask: sanitizeEvidence(activeSubtask) });

  const spawnLock = inspectSessionLock(`${row.project}--q${rowId}`);
  if (spawnLock.state === 'live' || spawnLock.state === 'indeterminate') {
    return refusal('SUPERSEDE_REFUSED_LIVE_OWNER', { source: 'orbit_spawn_lock', spawnLock: sanitizeEvidence(spawnLock) });
  }

  const inventory = SUPERSEDE_OWNERSHIP_REGISTRY.map(declaration => {
    const rows = rowsForDeclaration(db, declaration, rowId).map(item => sanitizeEvidence(item));
    return { ...declaration, classification: classifyInventory(declaration, rows), rows };
  });
  const actions = physicalActionsForInventory({ db, row, inventory, projectRoot, spawnLock });
  const createdAt = nowIso();
  const evidence = {
    processEvidence,
    spawnLock: sanitizeEvidence(spawnLock),
    lockRules: SUPERSEDE_LOCK_RULES,
    expectedParent: {
      id: rowId,
      status: row.status,
      updatedAt: row.updated_at || null,
      verdictWriteSeq: Number(row.verdict_write_seq || 0),
      launchAttemptId: row.launch_attempt_id || null,
    },
  };
  const persist = db.transaction(() => {
    const current = db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
    if (!current
        || current.status !== row.status
        || String(current.updated_at || '') !== String(row.updated_at || '')
        || Number(current.verdict_write_seq || 0) !== Number(row.verdict_write_seq || 0)) {
      throw new Error('SUPERSEDE_PARENT_VERSION_CHANGED_BEFORE_PLAN');
    }
    db.prepare(`
      INSERT INTO supersede_disposition_operations (
        disposition_operation_id, parent_queue_row_id, project, state,
        expected_parent_status, expected_parent_updated_at, expected_parent_verdict_write_seq,
        resource_inventory_json, planned_actions_json, evidence_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'planned', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      operationId,
      rowId,
      row.project,
      row.status,
      row.updated_at || null,
      Number(row.verdict_write_seq || 0),
      JSON.stringify(inventory),
      JSON.stringify(actions),
      JSON.stringify(evidence),
      createdAt,
      createdAt,
    );
    const insertAction = db.prepare(`
      INSERT INTO supersede_disposition_actions (
        disposition_operation_id, action_key, resource_class, classification,
        planned_action, payload_json, state
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `);
    for (const action of actions) {
      insertAction.run(
        operationId,
        action.actionKey,
        action.resourceClass,
        action.classification,
        action.plannedAction,
        JSON.stringify(action.payload),
      );
    }
  });
  try {
    persist();
  } catch (error) {
    return refusal(error?.message || 'SUPERSEDE_PLAN_FAILED');
  }
  crashInjector?.('planned', { operationId, parentQueueRowId: rowId });
  return { ok: true, operation: decodeOperation(operationRow(db, operationId)), resumed: false };
}

async function runGit(cwd, args) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout).trim(), stderr: String(stderr).trim() };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout || '').trim(),
      stderr: String(error?.stderr || error?.message || error).trim(),
      code: error?.code || null,
    };
  }
}

async function defaultPhysicalActionExecutor(action) {
  const payload = parseObject(action.payload_json || action.payload);
  if (action.planned_action === 'preserve_history' || action.planned_action === 'retire_in_final_transaction') {
    return { ok: true, mutation: 'none', durablePlanOnly: true };
  }
  if (action.planned_action === 'retire_verified_stale_spawn_lock') {
    const inspection = inspectSessionLock(payload.sessionId);
    if (inspection.state === 'missing') return { ok: true, mutation: 'already_absent' };
    if (inspection.state !== 'stale' || inspection.verified !== true) {
      return { ok: false, code: 'SPAWN_LOCK_NO_LONGER_VERIFIED_STALE', inspection };
    }
    releaseLock(payload.sessionId);
    const after = inspectSessionLock(payload.sessionId);
    return after.state === 'missing'
      ? { ok: true, mutation: 'retired_by_spawn_lock_contract' }
      : { ok: false, code: 'SPAWN_LOCK_RETIREMENT_FAILED', inspection: after };
  }
  if (!['preserve_and_reset_pool_worktree', 'preserve_and_remove_worktree'].includes(action.planned_action)) {
    return { ok: false, code: 'UNKNOWN_SUPERSEDE_PHYSICAL_ACTION' };
  }
  const worktreePath = resolve(payload.worktreePath);
  if (!existsSync(worktreePath)) return { ok: true, mutation: 'already_absent' };
  const preservation = await preserveDirtyRunWorktree({
    db: null,
    projectRoot: payload.projectRoot,
    queueRowId: payload.queueRowId,
    ownership: payload.ownership,
  });
  if (!preservation.ok) return { ok: false, code: 'WORKTREE_PRESERVATION_FAILED', preservation };
  if (action.planned_action === 'preserve_and_reset_pool_worktree') {
    const baseline = String(payload.ownership?.baselineCommit || '').trim();
    if (!baseline) return { ok: false, code: 'POOL_BASELINE_REQUIRED', preservation };
    const reset = await runGit(worktreePath, ['reset', '--hard', baseline]);
    if (!reset.ok) return { ok: false, code: 'POOL_RESET_FAILED', reset, preservation };
    const clean = await runGit(worktreePath, ['clean', '-ffd']);
    if (!clean.ok) return { ok: false, code: 'POOL_CLEAN_FAILED', clean, preservation };
    if (payload.poolOwnerMarker) {
      try { unlinkSync(payload.poolOwnerMarker); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    return { ok: true, mutation: 'pool_reset', preservation };
  }
  const remove = await removeOwnedWorktree({
    projectRoot: payload.projectRoot,
    worktreePath,
    force: true, // preservation completed and the supersede plan owns retirement
    ownership: {
      rowActive: false,
      rowState: 'superseding',
      ownerPid: payload.ownership?.ownerPid ?? null,
      ownerProcessStartedAt: payload.ownership?.ownerProcessStartedAt ?? null,
      ownerRegistrationToken: payload.ownership?.runToken ?? null,
    },
    runGit,
  });
  if (!remove.ok) return { ok: false, code: 'WORKTREE_REMOVE_FAILED', remove, preservation };
  return { ok: true, mutation: 'worktree_removed', preservation };
}

function quarantineOperation(db, operationId, error, actionKey = null) {
  const recordedAt = nowIso();
  const evidence = sanitizeEvidence({
    code: error?.code || 'SUPERSEDE_RECOVERY_REQUIRED',
    message: diagnosticText(error, error?.code || 'SUPERSEDE_RECOVERY_REQUIRED'),
    actionKey,
    detail: error?.detail || error,
  });
  db.transaction(() => {
    if (actionKey) {
      db.prepare(`
        UPDATE supersede_disposition_actions
           SET state = 'recovery_required', error_json = ?, completed_at = ?
         WHERE disposition_operation_id = ? AND action_key = ?
      `).run(JSON.stringify(evidence), recordedAt, operationId, actionKey);
    }
    db.prepare(`
      UPDATE supersede_disposition_operations
         SET state = 'recovery_required', error_json = ?, updated_at = ?
       WHERE disposition_operation_id = ? AND state != 'committed'
    `).run(JSON.stringify(evidence), recordedAt, operationId);
  })();
  return { ok: false, code: 'SUPERSEDE_RECOVERY_REQUIRED', operation: decodeOperation(operationRow(db, operationId)), evidence };
}

export async function applySupersedePhysicalActions({
  db,
  operationId,
  physicalActionExecutor = defaultPhysicalActionExecutor,
  crashInjector = null,
} = {}) {
  ensureSupersedeDispositionSchema(db);
  let operation = operationRow(db, operationId);
  if (!operation) return { ok: false, code: 'SUPERSEDE_OPERATION_NOT_FOUND' };
  if (operation.state === 'committed') return { ok: true, operation: decodeOperation(operation), committed: true };
  if (operation.state === 'recovery_required') return { ok: false, code: 'SUPERSEDE_RECOVERY_REQUIRED', operation: decodeOperation(operation) };
  if (operation.state === 'planned') {
    db.prepare(`
      UPDATE supersede_disposition_operations SET state='physical_applying', updated_at=?
       WHERE disposition_operation_id=? AND state='planned'
    `).run(nowIso(), operationId);
    crashInjector?.('physical_applying', { operationId });
  }
  for (const action of actionRows(db, operationId)) {
    if (action.state === 'applied') continue;
    if (action.state === 'recovery_required') return quarantineOperation(db, operationId, { code: 'ACTION_ALREADY_QUARANTINED' }, action.action_key);
    db.prepare(`
      UPDATE supersede_disposition_actions
         SET state='applying', attempts=attempts+1, started_at=COALESCE(started_at, ?), error_json=NULL
       WHERE disposition_operation_id=? AND action_key=? AND state IN ('pending','applying')
    `).run(nowIso(), operationId, action.action_key);
    let result;
    try {
      result = await physicalActionExecutor({ ...action, payload: parseObject(action.payload_json) });
    } catch (error) {
      return quarantineOperation(db, operationId, error, action.action_key);
    }
    if (!result?.ok) return quarantineOperation(db, operationId, result || { code: 'PHYSICAL_ACTION_FAILED' }, action.action_key);
    crashInjector?.('physical_action_completed_before_record', { operationId, actionKey: action.action_key });
    db.prepare(`
      UPDATE supersede_disposition_actions
         SET state='applied', completion_evidence_json=?, error_json=NULL, completed_at=?
       WHERE disposition_operation_id=? AND action_key=? AND state='applying'
    `).run(JSON.stringify(sanitizeEvidence(result)), nowIso(), operationId, action.action_key);
    crashInjector?.('physical_action_applied', { operationId, actionKey: action.action_key });
  }
  const incomplete = db.prepare(`
    SELECT COUNT(*) AS count FROM supersede_disposition_actions
     WHERE disposition_operation_id=? AND state!='applied'
  `).get(operationId)?.count || 0;
  if (incomplete) return quarantineOperation(db, operationId, { code: 'SUPERSEDE_ACTIONS_INCOMPLETE', incomplete });
  db.prepare(`
    UPDATE supersede_disposition_operations SET state='physical_applied', updated_at=?
     WHERE disposition_operation_id=? AND state='physical_applying'
  `).run(nowIso(), operationId);
  crashInjector?.('physical_applied', { operationId });
  operation = operationRow(db, operationId);
  return { ok: true, operation: decodeOperation(operation) };
}

function stripParentOperationalMetadata(rawMetadata) {
  const metadata = parseObject(rawMetadata);
  for (const key of OWNERSHIP_METADATA_KEYS) delete metadata[key];
  return metadata;
}

function retireOperationalRows(db, parentId, childId) {
  const timestamp = nowIso();
  if (tableExists(db, 'worktree_dependency_pool')) {
    releaseDependencyPoolSlotToAvailable(db, { ownerQueueRowId: parentId, now: timestamp });
  }
  if (tableExists(db, 'worktree_run_lifecycle')) {
    db.prepare(`
      UPDATE worktree_run_lifecycle
         SET state='cleaned', owner_pid=NULL, owner_process_started_at=NULL,
             cleanup_error=NULL, updated_at=? WHERE queue_row_id=?
    `).run(timestamp, parentId);
  }
  if (tableExists(db, 'runner_launch_claims')) {
    db.prepare(`
      UPDATE runner_launch_claims
         SET state='failed', owner_pid=NULL, owner_process_started_at=NULL,
             cleanup_error='retired by supersede disposition', updated_at=?
       WHERE queue_row_id=? AND state NOT IN ('complete','failed','conflict')
    `).run(timestamp, parentId);
  }
  if (tableExists(db, 'agent_cli_processes')) {
    db.prepare(`
      UPDATE agent_cli_processes
         SET reaped_at=COALESCE(reaped_at, ?), reap_reason=COALESCE(reap_reason, 'supersede-disposition'),
             last_seen_at=? WHERE queue_row_id=? AND exited_at IS NULL
    `).run(timestamp, timestamp, parentId);
  }
  if (tableExists(db, 'run_integration_transactions')) {
    const transaction = readStoredRunIntegrationRows(db, 'by-queue-row', { queueRowId: parentId })[0] || null;
    if (transaction?.mutex_state === 'planned') {
      if (columnExists(db, 'run_integration_transactions', 'mutex_state')) {
        const outcomeLog = appendStoredOutcomeLog(transaction.outcome_log, 'failed', {
          observedAt: timestamp,
          source: 'supersede_disposition',
          error: 'retired by supersede disposition',
        });
        db.prepare(`
          UPDATE run_integration_transactions
             SET state='failed', mutex_state=NULL, state_authority='log', outcome_log=?,
                 stderr=COALESCE(stderr, 'retired by supersede disposition'),
                 completed_at=COALESCE(completed_at, ?), recovery_settled_at=COALESCE(recovery_settled_at, ?),
                 worker_pid=NULL, worker_process_started_at=NULL, updated_at=?
           WHERE queue_row_id=? AND mutex_state='planned' AND completed_at IS NULL
        `).run(outcomeLog, timestamp, timestamp, timestamp, parentId);
      } else {
        db.prepare(`
          UPDATE run_integration_transactions
             SET state='failed', stderr=COALESCE(stderr, 'retired by supersede disposition'),
                 completed_at=COALESCE(completed_at, ?), recovery_settled_at=COALESCE(recovery_settled_at, ?),
                 worker_pid=NULL, worker_process_started_at=NULL, updated_at=?
           WHERE queue_row_id=? AND state='planned'
        `).run(timestamp, timestamp, timestamp, parentId);
      }
    }
  }
  if (tableExists(db, 'relay_sessions')) {
    db.prepare("UPDATE relay_sessions SET status='superseded', updated_at=? WHERE prompt_id=? AND status='in_flight'")
      .run(timestamp, String(parentId));
  }
  if (tableExists(db, 'prompt_recovery_blocked_attempts')) {
    db.prepare('DELETE FROM prompt_recovery_blocked_attempts WHERE queue_row_id=?').run(parentId);
  }
  if (tableExists(db, 'completion_registrations') && columnExists(db, 'completion_registrations', 'superseded_by')) {
    db.prepare('UPDATE completion_registrations SET superseded_by=? WHERE queue_row_id=? AND superseded_by IS NULL')
      .run(childId, parentId);
  }
  const parent = db.prepare('SELECT metadata FROM prompts WHERE id=?').get(parentId);
  db.prepare(`
    UPDATE prompts
       SET metadata=?, claimed_by=NULL, lease_started_at=NULL, owner_pid=NULL, owner_session_id=NULL,
           launch_stage=NULL, launch_stage_started_at=NULL, launch_stage_deadline_at=NULL,
           launch_stage_reason=NULL, expected_worktree=NULL
     WHERE id=?
  `).run(JSON.stringify(stripParentOperationalMetadata(parent?.metadata)), parentId);
}

function invalidateDurableCaches(db, parentId, childId) {
  const ids = [Number(parentId), Number(childId)];
  const statements = [
    ['git_truth_checks', 'queue_row_id'],
    ['semantic_diff_results', 'queue_row_id'],
    ['completion_projection_prompt_rows', 'row_id'],
    ['completion_projection_commit_rows', 'row_id'],
    ['completion_projection_row_cache', 'row_id'],
  ];
  db.transaction(() => {
    for (const [table, column] of statements) {
      if (!columnExists(db, table, column)) continue;
      db.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} IN (?, ?)`)
        .run(...ids);
    }
  })();
  return { parentId: ids[0], childId: ids[1], durableCaches: statements.map(([table]) => table) };
}

export async function commitSupersedeDisposition({
  db,
  operationId,
  createAndSettleChild,
  verifyOwner = verifyProcessIdentity,
  activeCodeProcesses = null,
  crashInjector = null,
  afterCommit = null,
} = {}) {
  let operation = operationRow(db, operationId);
  if (!operation) return { ok: false, code: 'SUPERSEDE_OPERATION_NOT_FOUND' };
  if (operation.state === 'committed') {
    return { ok: true, operation: decodeOperation(operation), newId: operation.child_queue_row_id, reused: true };
  }
  if (operation.state !== 'physical_applied') {
    return { ok: false, code: 'SUPERSEDE_PHYSICAL_NOT_APPLIED', operation: decodeOperation(operation) };
  }
  if (activeMapOwnsRow(activeCodeProcesses, operation.parent_queue_row_id)) {
    return quarantineOperation(db, operationId, { code: 'LIVE_OWNER_APPEARED_BEFORE_COMMIT' });
  }
  const processEvidence = await verifyOperationalOwners(db, operation.parent_queue_row_id, verifyOwner);
  if (processEvidence.some(item => ![PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(item.identity))) {
    return quarantineOperation(db, operationId, { code: 'OWNER_IDENTITY_CHANGED_BEFORE_COMMIT', processEvidence });
  }
  if (readStoredRunIntegrationRows(db, 'applying-exists', { queueRowId: operation.parent_queue_row_id })[0]) {
    return quarantineOperation(db, operationId, { code: 'APPLYING_INTEGRATION_APPEARED_BEFORE_COMMIT' });
  }
  let childResult;
  try {
    childResult = db.transaction(() => {
      const current = db.prepare('SELECT * FROM prompts WHERE id=?').get(operation.parent_queue_row_id);
      if (!current
          || current.status !== operation.expected_parent_status
          || String(current.updated_at || '') !== String(operation.expected_parent_updated_at || '')
          || Number(current.verdict_write_seq || 0) !== Number(operation.expected_parent_verdict_write_seq || 0)) {
        throw new Error('SUPERSEDE_PARENT_VERSION_CHANGED');
      }
      const result = createAndSettleChild({ db, parent: current, operation: decodeOperation(operation) });
      if (!result?.ok || !Number(result.newId)) throw new Error(result?.error || 'SUPERSEDE_CHILD_CREATE_FAILED');
      retireOperationalRows(db, operation.parent_queue_row_id, Number(result.newId));
      const changed = db.prepare(`
        UPDATE supersede_disposition_operations
           SET state='committed', child_queue_row_id=?, committed_at=?, updated_at=?, error_json=NULL
         WHERE disposition_operation_id=? AND state='physical_applied'
      `).run(Number(result.newId), nowIso(), nowIso(), operationId).changes;
      if (changed !== 1) throw new Error('SUPERSEDE_MANIFEST_COMMIT_CAS_FAILED');
      return result;
    })();
  } catch (error) {
    return quarantineOperation(db, operationId, error);
  }
  crashInjector?.('committed', { operationId, childId: childResult.newId });
  // Mixed state is no longer possible: durable and in-memory cache invalidation
  // begins only after the final transaction above has committed.
  const invalidation = invalidateDurableCaches(db, operation.parent_queue_row_id, childResult.newId);
  try { await afterCommit?.(invalidation); } catch { /* committed state remains authoritative */ }
  operation = operationRow(db, operationId);
  return { ...childResult, ok: true, operation: decodeOperation(operation), invalidation };
}

export async function executeSupersedeDisposition({
  db,
  parentQueueRowId,
  projectRoot,
  activeCodeProcesses = null,
  verifyOwner = verifyProcessIdentity,
  physicalActionExecutor = defaultPhysicalActionExecutor,
  createAndSettleChild,
  crashInjector = null,
  afterCommit = null,
} = {}) {
  const planned = await planSupersedeDisposition({
    db,
    parentQueueRowId,
    projectRoot,
    activeCodeProcesses,
    verifyOwner,
    crashInjector,
  });
  if (!planned.ok) return planned;
  const operationId = planned.operation.disposition_operation_id;
  const physical = await applySupersedePhysicalActions({
    db,
    operationId,
    physicalActionExecutor,
    crashInjector,
  });
  if (!physical.ok) return physical;
  return commitSupersedeDisposition({
    db,
    operationId,
    createAndSettleChild,
    verifyOwner,
    activeCodeProcesses,
    crashInjector,
    afterCommit,
  });
}

export async function recoverIncompleteSupersedeDispositions({
  db,
  projectRoots = {},
  createAndSettleChild,
  verifyOwner = verifyProcessIdentity,
  physicalActionExecutor = defaultPhysicalActionExecutor,
  afterCommit = null,
} = {}) {
  ensureSupersedeDispositionSchema(db);
  const operations = db.prepare(`
    SELECT * FROM supersede_disposition_operations
     WHERE state IN ('planned','physical_applying','physical_applied')
     ORDER BY created_at, disposition_operation_id
  `).all();
  const resumed = [];
  const quarantined = [];
  for (const operation of operations) {
    const projectRoot = projectRoots[operation.project];
    if (!projectRoot) {
      quarantined.push(quarantineOperation(db, operation.disposition_operation_id, {
        code: 'RECOVERY_PROJECT_ROOT_UNAVAILABLE',
        project: operation.project,
      }));
      continue;
    }
    let physical = { ok: true };
    if (operation.state !== 'physical_applied') {
      physical = await applySupersedePhysicalActions({
        db,
        operationId: operation.disposition_operation_id,
        physicalActionExecutor,
      });
    }
    if (!physical.ok) {
      quarantined.push(physical);
      continue;
    }
    const committed = await commitSupersedeDisposition({
      db,
      operationId: operation.disposition_operation_id,
      createAndSettleChild,
      verifyOwner,
      afterCommit,
    });
    if (committed.ok) resumed.push(committed);
    else quarantined.push(committed);
  }
  return { resumed, quarantined };
}
