import {
  PROCESS_IDENTITY_RESULTS,
  verifyProcessIdentity,
} from './process-identity-authority.js';
import { existsSync } from 'node:fs';
import { runGitInWorker, runGitTaskInWorker } from './git-executor.js';
import { filterOrbitManagedPaths, isCompletionLogPath } from './git-exclude.js';
import { syncProjectCanonicalCheckout } from './needs-you-actions.js';
import {
  canonicalCheckoutInstanceKey,
  canonicalDirtyBehindAlarm,
  classifyCanonicalDirtyPaths,
} from './canonical-worktree-sync.js';
import {
  CHECKOUT_STALENESS_WARNING_COMMITS,
  recordCanonicalCheckoutHealthFailure,
  recordCanonicalCheckoutHealthObservation,
} from './canonical-checkout-health.js';
import { resolveGitIndexLockPath } from './git-index-lock-health.js';
import {
  inspectAbandonedNoWorkEvidence,
  inspectAttributedReachableCommit,
} from './mechanical-stall-healer.js';
import { partitionProjectsForInspection } from './project-inspection-authority.js';
import { deriveRunTruth, readStoredRunIntegrationRows } from './run-truth.js';
import { formatBoundedPathPreview } from './bounded-status-path-list.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const DEFAULT_STALL_THRESHOLDS = Object.freeze({
  queueIdleMs: 12 * MINUTE,
  waitingDependencyMs: 3 * MINUTE,
  terminalSlotOwnerMs: 2 * MINUTE,
  blockedIntegrationMs: 2 * MINUTE,
  reachablePartialMs: 2 * MINUTE,
  abandonedNoWorkMs: 10 * MINUTE,
  defaultBranchAheadMs: 10 * MINUTE,
  // These defects block or hide publication immediately; delaying their first
  // alarm would recreate the silent stale-checkout window from Prompt #7385.
  canonicalCheckoutBehindMs: 0,
  canonicalWorktreeDirtyMs: 5 * MINUTE,
  staleGitIndexLockMs: 0,
  verificationUnreportedMs: 15 * MINUTE,
  evidenceIncompleteMs: 15 * MINUTE,
  finalizingBlockedMs: 10 * MINUTE,
  promptRowMaxAgeMs: 7 * DAY,
});

// Fleet Git inspection is diagnostic, not dispatch-critical. A one-minute
// cadence continuously created four Git worker jobs per page even with an
// empty queue. Keep the detector available, but outside the interactive idle
// window; explicit settings can still opt into a tighter diagnostic cadence.
export const DEFAULT_STALL_DETECTOR_INTERVAL_MS = 15 * MINUTE;
export const DEFAULT_STALL_DETECTOR_INITIAL_DELAY_MS = 10 * MINUTE;
export const AUTONOMY_PARTIAL_ROWS_PER_CYCLE = 8;
export const AUTONOMY_PROJECTS_PER_CYCLE = 4;
export const AUTONOMY_DB_ROWS_PER_CYCLE = 100;

const TERMINAL_QUEUE_STATUSES = new Set([
  'completed', 'complete', 'partial', 'failed', 'failed_setup', 'launch_failed',
  'cancelled', 'superseded', 'replaced', 'evidence_incomplete',
  'evidence_conflict', 'complete_unknown', 'cleared_error', 'guard_dead',
  // #7838 — the prompt moved to another node; nothing runs here.
  'moved',
]);
const BLOCKED_INTEGRATION_STATUSES = new Set([
  ...TERMINAL_QUEUE_STATUSES,
  'waiting', 'needs_input', 'awaiting_input', 'stuck', 'stalled',
  'finalizing_blocked',
]);
const ACTIONABLE_QUEUE_STATUSES = Object.freeze(['pending', 'queued', 'retrying', 'approved']);
const ACTIVE_SLOT_STATUSES = Object.freeze(['claimed', 'launching', 'running', 'finalizing']);
const NON_ADVANCING_NO_WORK_STATUSES = new Set([
  'launching', 'running', 'retrying', 'finalizing', 'stuck', 'stalled', 'suspended', 'coordinating',
]);
const JUDGMENT_SIGNAL_RE = /\b(?:merge[- ]?conflict|conflict(?:ed|ing)?|verification[- ]?fail|attribution\s+(?:ambiguous|conflict)|ambiguous\s+attribution)\b/i;

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(db, name) {
  if (!hasTable(db, name)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name));
}

function sqlTimestampMs(value) {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function rowSinceMs(row) {
  for (const value of [
    row?.state_entered_at,
    row?.finalizing_started_at,
    row?.updated_at,
    row?.started_at,
    row?.created_at,
  ]) {
    const parsed = sqlTimestampMs(value);
    if (parsed != null) return parsed;
  }
  return null;
}

function isRowInInspectionWindow(context, row) {
  const status = String(row?.status || row?.queue_status || '').toLowerCase();
  if (!TERMINAL_QUEUE_STATUSES.has(status)) return true;
  const sinceMs = rowSinceMs(row);
  return sinceMs == null || context.cycleNow - sinceMs <= context.thresholds.promptRowMaxAgeMs;
}

function promptInspectionWindowSql(db) {
  const statuses = [...TERMINAL_QUEUE_STATUSES];
  const columns = tableColumns(db, 'prompts');
  const timestampColumns = ['state_entered_at', 'finalizing_started_at', 'updated_at', 'started_at', 'created_at']
    .filter(column => columns.has(column));
  const timestamp = timestampColumns.length ? `COALESCE(${timestampColumns.join(', ')})` : 'NULL';
  return {
    sql: `(lower(COALESCE(status, '')) NOT IN (${statuses.map(() => '?').join(', ')})
      OR ${timestamp} IS NULL
      OR ((julianday(${timestamp}) - 2440587.5) * 86400000) > ?)`,
    params: context => [...statuses, context.cycleNow - context.thresholds.promptRowMaxAgeMs],
  };
}

function boundedThreshold(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : fallback;
}

function labelForRow(row) {
  const prompt = String(row?.prompt_number || '').trim();
  return `q${Number(row?.id)}${prompt ? ` (Prompt #${prompt})` : ''}`;
}

function dependencyRefs(row) {
  let raw = String(row?.depends_on || '').trim();
  if (!raw) {
    const lines = String(row?.content || '').split(/\r?\n/).slice(0, 10);
    raw = lines.find(line => /^\s*depends_on\s*:/i.test(line))?.replace(/^\s*depends_on\s*:\s*/i, '') || '';
  }
  const seen = new Set();
  const refs = [];
  for (const token of raw.split(',')) {
    const match = token.trim().match(/^(?:([a-z][a-z0-9-]*)\s*#\s*)?#?(\d+(?:[a-z]+|~\d+)?)(?:\s|\(|$)/i);
    if (!match) continue;
    const project = String(match[1] || row?.project || '').trim().toLowerCase();
    const number = String(match[2]).toLowerCase();
    const key = `${project}#${number}`;
    if (!project || seen.has(key)) continue;
    seen.add(key);
    refs.push({ project, number, key });
  }
  return refs;
}

function projectSettings(context, project) {
  return context.projects?.[project] || {};
}

function maxProjectSlots(context, project) {
  const entry = projectSettings(context, project);
  const value = Number(entry?.settings?.maxParallelSessions ?? context.settings?.maxParallelSessions ?? 3);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 3;
}

function queueIdleCandidates(context) {
  const { db } = context;
  if (!hasTable(db, 'prompts')) return [];
  const statusParams = ACTIONABLE_QUEUE_STATUSES.map(() => '?').join(',');
  const pending = db.prepare(`SELECT * FROM prompts WHERE lower(status) IN (${statusParams}) ORDER BY created_at, id`)
    .all(...ACTIONABLE_QUEUE_STATUSES);
  if (!pending.length) return [];

  const activeParams = ACTIVE_SLOT_STATUSES.map(() => '?').join(',');
  const activeCounts = new Map(db.prepare(`SELECT project, COUNT(*) AS count FROM prompts
    WHERE lower(status) IN (${activeParams}) OR lower(COALESCE(launch_state, '')) = 'claimed'
    GROUP BY project`).all(...ACTIVE_SLOT_STATUSES).map(row => [row.project, Number(row.count || 0)]));
  const transitionTable = hasTable(db, 'prompt_state_transitions');
  const candidates = [];
  const firstByProject = new Map();
  for (const row of pending) if (!firstByProject.has(row.project)) firstByProject.set(row.project, row);
  for (const [project, row] of firstByProject) {
    const projectLimit = maxProjectSlots(context, project);
    const projectAvailable = Math.max(0, projectLimit - (activeCounts.get(project) || 0));
    const available = projectAvailable;
    if (available <= 0) continue;
    let lastProgressMs = null;
    if (transitionTable) {
      const progress = db.prepare(`SELECT MAX(transitioned_at) AS at FROM prompt_state_transitions WHERE project = ?`).get(project);
      lastProgressMs = sqlTimestampMs(progress?.at);
    }
    const sinceMs = Math.max(rowSinceMs(row) || 0, lastProgressMs || 0) || null;
    const entity = `${labelForRow(row)} in ${project}`;
    candidates.push({
      instanceKey: `${project}:q${row.id}`,
      project,
      entity,
      observedSinceMs: sinceMs,
      diagnosis: `${entity} has not advanced while ${available}/${projectLimit} project dispatch slots are available. Inspect the queue runner, pause state, and dispatch logs; AU1 made no repair.`,
      clearDiagnosis: `Cleared: ${entity} is no longer the oldest actionable row with idle dispatch capacity; no operator action is needed.`,
      metadata: { queueRowId: Number(row.id), availableSlots: available, maxSlots: projectLimit },
    });
  }
  return candidates;
}

// The recorded dependency-baseline wait names the exact commit a finished
// dependency has not yet published, and the upstream it has not reached.
function unpublishedDependencyCommit(row, ref) {
  let metadata = {};
  try { metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
  const wait = metadata?.dependencyBaselineWait;
  if (!wait || String(wait.code || '').toUpperCase() !== 'DEPENDENCY_BASELINE_BLOCKED') return null;
  const items = Array.isArray(wait.missingDependencies) && wait.missingDependencies.length
    ? wait.missingDependencies
    : (Array.isArray(wait.dependencies) ? wait.dependencies : []);
  const number = String(ref?.number || '').toLowerCase();
  const match = items.find(item => item?.commit && (
    String(item.promptNumber || '').toLowerCase() === number
    || String(item.label || '').toLowerCase().endsWith(`#${number}`)
  ));
  if (!match) return null;
  const upstream = String(wait.upstreamRef || '').trim();
  return {
    commit: String(match.commit),
    target: upstream ? upstream.replace(/^refs\/remotes\//, '') : 'the canonical branch',
  };
}

function waitingDependencyCandidates(context) {
  const { db } = context;
  if (!hasTable(db, 'prompts')) return [];
  const waiting = db.prepare("SELECT * FROM prompts WHERE lower(status) = 'waiting' ORDER BY id").all();
  const lookup = db.prepare(`SELECT id, project, prompt_number, status FROM prompts
    WHERE project = ? AND lower(prompt_number) = ? ORDER BY created_at, id LIMIT 1`);
  const candidates = [];
  for (const row of waiting) {
    if (!isRowInInspectionWindow(context, row)) continue;
    for (const ref of dependencyRefs(row)) {
      const dependency = lookup.get(ref.project, ref.number);
      const dependencyStatus = String(dependency?.status || '').toLowerCase();
      if (dependency && !TERMINAL_QUEUE_STATUSES.has(dependencyStatus)) continue;
      const owner = labelForRow(row);
      const dependencyLabel = `${ref.project} Prompt #${ref.number}`;
      const unpublished = dependency ? unpublishedDependencyCommit(row, ref) : null;
      const diagnosis = unpublished
        // Launches start from origin (2026-09-12): a finished dependency the wait
        // still names is one whose commit has not reached the upstream ref.
        ? `${owner} in ${row.project} is waiting on ${dependencyLabel}, which is ${dependencyStatus}, but its commit ${unpublished.commit.slice(0, 9)} is not on ${unpublished.target} yet. Identify why that commit was not published (its push may have failed); ${owner} launches automatically once ${unpublished.target} contains it. AU1 made no repair.`
        : dependency
          ? `${owner} in ${row.project} is waiting on ${dependencyLabel}, but dependency q${dependency.id} is already terminal (${dependencyStatus}). Inspect dependency resolution and correct or explicitly override the wait; AU1 made no repair.`
          : `${owner} in ${row.project} is waiting on nonexistent dependency ${dependencyLabel}. Correct or explicitly override the dependency reference; AU1 made no repair.`;
      candidates.push({
        instanceKey: `q${row.id}:${ref.key}`,
        project: row.project,
        entity: `${owner} -> ${dependencyLabel}`,
        observedSinceMs: rowSinceMs(row),
        diagnosis,
        clearDiagnosis: `Cleared: ${owner} in ${row.project} is no longer waiting on terminal or missing dependency ${dependencyLabel}.`,
        metadata: { queueRowId: Number(row.id), dependencyQueueRowId: dependency?.id ?? null, dependency: ref.key },
      });
    }
  }
  return candidates;
}

function terminalSlotOwnerCandidates(context) {
  const { db } = context;
  if (!hasTable(db, 'worktree_dependency_pool')) return [];
  const promptColumns = tableColumns(db, 'prompts');
  const promptValue = (name, alias) => promptColumns.has(name) ? `p.${name} AS ${alias}` : `NULL AS ${alias}`;
  const rows = db.prepare(`SELECT s.*, p.status AS queue_status, p.prompt_number,
    ${promptValue('state_entered_at', 'queue_state_entered_at')}, ${promptValue('finalizing_started_at', 'queue_finalizing_started_at')},
    ${promptValue('updated_at', 'queue_updated_at')}, ${promptValue('started_at', 'queue_started_at')}, ${promptValue('created_at', 'queue_created_at')}
    FROM worktree_dependency_pool s LEFT JOIN prompts p ON p.id = s.owner_queue_row_id
    WHERE lower(s.state) = 'owned' ORDER BY s.slug, s.slot_id`).all();
  return rows.filter(row => !row.queue_status || TERMINAL_QUEUE_STATUSES.has(String(row.queue_status).toLowerCase()))
    .filter(row => !row.queue_status || isRowInInspectionWindow(context, {
      status: row.queue_status, state_entered_at: row.queue_state_entered_at,
      finalizing_started_at: row.queue_finalizing_started_at, updated_at: row.queue_updated_at,
      started_at: row.queue_started_at, created_at: row.queue_created_at,
    })).map(row => {
    const owner = row.owner_queue_row_id == null ? 'no queue row' : `q${row.owner_queue_row_id}${row.prompt_number ? ` (Prompt #${row.prompt_number})` : ''}`;
    const ownerState = row.queue_status ? `terminal (${String(row.queue_status).toLowerCase()})` : 'missing';
    return {
      instanceKey: `${row.slug}:slot-${row.slot_id}:q${row.owner_queue_row_id ?? 'missing'}`,
      project: row.slug,
      entity: `${row.slug} dependency-pool slot ${row.slot_id}`,
      observedSinceMs: sqlTimestampMs(row.updated_at || row.created_at),
      diagnosis: `${row.slug} dependency-pool slot ${row.slot_id} is owned by ${owner}, but that owner is ${ownerState}. Inspect the slot ownership record and release it through the recovery workflow; AU1 made no repair.`,
      clearDiagnosis: `Cleared: ${row.slug} dependency-pool slot ${row.slot_id} is no longer owned by terminal or missing ${owner}.`,
      metadata: { slotId: Number(row.slot_id), queueRowId: row.owner_queue_row_id == null ? null : Number(row.owner_queue_row_id) },
    };
  });
}

async function blockedIntegrationCandidates(context) {
  const { db } = context;
  const rows = readStoredRunIntegrationRows(db, 'blocked-candidates');
  const truths = await context.deriveTruth(db, rows, {
    projects: context.projects,
    runGit: context.runTruthGit,
  });
  const truthByRow = new Map(truths.map(truth => [Number(truth.queueRowId), truth]));
  const candidates = [];
  for (const row of rows) {
    const runTruth = truthByRow.get(Number(row.queue_row_id)) || null;
    if (runTruth?.integrated === 'yes') continue;
    const queueRow = {
      status: row.queue_status,
      state_entered_at: row.queue_state_entered_at,
      finalizing_started_at: row.queue_finalizing_started_at,
      updated_at: row.queue_updated_at,
      started_at: row.queue_started_at,
      created_at: row.queue_created_at,
    };
    if (row.queue_status && !isRowInInspectionWindow(context, queueRow)) continue;
    const status = String(row.queue_status || '').toLowerCase();
    let problem = null;
    if (!row.queue_status) problem = 'its queue row is missing';
    else if (BLOCKED_INTEGRATION_STATUSES.has(status)) problem = `its queue row is blocked (${status})`;
    else if (!Number.isInteger(Number(row.worker_pid)) || Number(row.worker_pid) <= 0) problem = 'it has no integration worker owner';
    else {
      const identity = await context.verifyOwner({
        pid: Number(row.worker_pid),
        expectedStartedAt: row.worker_process_started_at || null,
      });
      if ([PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(identity)) {
        problem = `integration worker PID ${row.worker_pid} is ${identity === PROCESS_IDENTITY_RESULTS.PID_REUSED ? 'a reused PID' : 'dead'}`;
      }
    }
    if (!problem) continue;
    const owner = `q${row.queue_row_id}${row.prompt_number ? ` (Prompt #${row.prompt_number})` : ''}`;
    candidates.push({
      instanceKey: `tx${row.id}:q${row.queue_row_id}`,
      project: row.project,
      entity: `integration transaction ${row.id} for ${owner}`,
      observedSinceMs: sqlTimestampMs(row.updated_at || row.created_at),
      diagnosis: `Integration transaction ${row.id} for ${owner} in ${row.project} is still ${row.state}, but ${problem}. Inspect the integration head-of-line record and worker evidence before invoking AU2 recovery; AU1 made no repair.`,
      clearDiagnosis: `Cleared: integration transaction ${row.id} for ${owner} in ${row.project} is no longer in-flight with a dead owner or blocked queue row.`,
      metadata: { transactionId: Number(row.id), queueRowId: Number(row.queue_row_id), state: row.state, workerPid: row.worker_pid ?? null, runTruth },
    });
  }
  return candidates;
}

async function reachablePartialCandidates(context) {
  const { db } = context;
  if (!hasTable(db, 'prompts') || !tableColumns(db, 'prompts').has('commit_verified_hash')) return [];
  const candidates = [];
  const activeQueueRowIds = new Set();
  if (hasTable(db, 'autonomy_stall_incidents')) {
    const window = promptInspectionWindowSql(db);
    for (const incident of db.prepare(`
      SELECT i.metadata_json
        FROM autonomy_stall_incidents i
        JOIN prompts p ON p.id = json_extract(i.metadata_json, '$.queueRowId')
       WHERE i.condition_id = 'reachable-partial-on-default-branch'
         AND i.cleared_at IS NULL
         AND i.suppressed_at IS NULL
         AND ${window.sql}
    `).all(...window.params(context))) {
      try {
        const queueRowId = Number(JSON.parse(incident.metadata_json || '{}')?.queueRowId);
        if (Number.isInteger(queueRowId) && queueRowId > 0) activeQueueRowIds.add(queueRowId);
      } catch { /* malformed incident metadata cannot broaden the scan */ }
    }
  }
  const rowsById = new Map();
  const activePartialRows = [];
  if (activeQueueRowIds.size > 0) {
    const ids = [...activeQueueRowIds];
    const window = promptInspectionWindowSql(db);
    const rows = db.prepare(`SELECT * FROM prompts
      WHERE id IN (${ids.map(() => '?').join(', ')}) AND ${window.sql}`).all(...ids, ...window.params(context));
    for (const row of rows) {
      if (String(row.status || '').toLowerCase() === 'partial') activePartialRows.push(row);
      else rowsById.set(Number(row.id), row); // resolved active incidents clear without Git
    }
  }
  activePartialRows.sort((left, right) => Number(left.id) - Number(right.id));
  const selectedActiveRows = context.rotateRows(
    'reachable-partial-active-incidents',
    activePartialRows,
    AUTONOMY_PARTIAL_ROWS_PER_CYCLE,
  );
  for (const row of selectedActiveRows) {
    rowsById.set(Number(row.id), row);
  }
  const remainingSlots = Math.max(0, AUTONOMY_PARTIAL_ROWS_PER_CYCLE - Math.min(
    selectedActiveRows.length,
    AUTONOMY_PARTIAL_ROWS_PER_CYCLE,
  ));
  if (remainingSlots > 0) {
    for (const row of context.nextPromptBatch(
      'reachable-partial-on-default-branch',
      "lower(status) = 'partial'",
      [],
      remainingSlots,
    )) rowsById.set(Number(row.id), row);
  }
  const reconcileQueueRowIds = new Set(rowsById.keys());
  for (const queueRowId of activeQueueRowIds) {
    if (!activePartialRows.some(row => Number(row.id) === queueRowId)) reconcileQueueRowIds.add(queueRowId);
  }
  for (const row of rowsById.values()) {
    if (!context.inspectProject(row.project)) continue;
    if (!isRowInInspectionWindow(context, row)) continue;
    if (String(row.status || '').toLowerCase() !== 'partial') continue;
    const observedSinceMs = rowSinceMs(row);
    if (observedSinceMs != null && context.cycleNow - observedSinceMs < context.thresholds.reachablePartialMs) continue;
    if (JUDGMENT_SIGNAL_RE.test([row.error, row.stderr, row.terminal_reason, row.verdict_evidence]
      .map(value => String(value || '')).join('\n'))) continue;
    const project = projectSettings(context, row.project);
    const projectRoot = String(project?.path || '').trim();
    if (!projectRoot) continue;
    const branch = String(project?.settings?.worktree?.canonicalBranch || project?.canonicalBranch
      || project?.canonical_branch || project?.defaultBranch || project?.default_branch || '').trim();
    const canonicalRef = branch ? (branch.startsWith('refs/') ? branch : `refs/heads/${branch}`) : 'HEAD';
    const proof = await context.inspectReachableCommit({ db, row, projectRoot, canonicalRef });
    if (!proof.ok) continue;
    const owner = labelForRow(row);
    candidates.push({
      instanceKey: `q${row.id}:${proof.commit}:${proof.canonicalTip}`,
      project: row.project,
      entity: `${owner} in ${row.project}`,
      observedSinceMs: rowSinceMs(row),
      diagnosis: `${owner} in ${row.project} is partial even though its uniquely attributed commit ${proof.commit.slice(0, 12)} is reachable from ${canonicalRef}. Re-verify reachability and correct the mechanical verdict; AU1 made no repair.`,
      clearDiagnosis: `Cleared: ${owner} in ${row.project} is no longer partial with reachable attributed work.`,
      metadata: {
        queueRowId: Number(row.id), commit: proof.commit, canonicalRef,
        canonicalTip: proof.canonicalTip, attribution: proof.attribution,
      },
    });
  }
  return {
    candidates,
    reconcileScope: {
      queueRowIds: reconcileQueueRowIds,
      projects: context.ownedProjectSlugs,
    },
  };
}

async function abandonedNoWorkCandidates(context) {
  const { db } = context;
  if (!hasTable(db, 'prompts')) return [];
  const candidates = [];
  const statuses = [...NON_ADVANCING_NO_WORK_STATUSES];
  const inspectedRows = context.nextPromptBatch(
    'abandoned-non-advancing-no-work',
    `(lower(COALESCE(status, '')) IN (${statuses.map(() => '?').join(',')})
      OR id IN (
        SELECT CAST(json_extract(metadata_json, '$.queueRowId') AS INTEGER)
          FROM autonomy_stall_incidents
         WHERE condition_id = 'abandoned-non-advancing-no-work' AND cleared_at IS NULL
      ))`,
    statuses,
    AUTONOMY_PARTIAL_ROWS_PER_CYCLE,
  );
  const rows = inspectedRows
    .filter(row => NON_ADVANCING_NO_WORK_STATUSES.has(String(row.status || '').toLowerCase()));
  const truths = await context.deriveTruth(db, rows, {
    projects: context.projects,
    runGit: context.runTruthGit,
  });
  const truthByRow = new Map(truths.map(truth => [Number(truth.queueRowId), truth]));
  for (const row of rows) {
    const evidence = await inspectAbandonedNoWorkEvidence({
      db, row, runTruth: truthByRow.get(Number(row.id)) || null, verifyOwner: context.verifyOwner,
    });
    if (!evidence.ok) continue;
    const owner = labelForRow(row);
    candidates.push({
      instanceKey: `q${row.id}:${String(row.updated_at || row.started_at || row.created_at || 'unknown')}`,
      project: row.project,
      entity: `${owner} in ${row.project}`,
      observedSinceMs: rowSinceMs(row),
      diagnosis: `${owner} in ${row.project} is non-advancing with no transaction, slot, commit, non-clean worktree lifecycle, or live owner. Reset this mechanically abandoned attempt for retry; AU1 made no repair.`,
      clearDiagnosis: `Cleared: ${owner} in ${row.project} is no longer a non-advancing row without owned work.`,
      metadata: { queueRowId: Number(row.id), status: row.status, ...evidence },
    });
  }
  return {
    candidates,
    reconcileScope: {
      queueRowIds: new Set(inspectedRows.map(row => Number(row.id))),
      projects: context.ownedProjectSlugs,
    },
  };
}

async function gitResult(_command, args, { cwd, timeoutMs = 5_000 } = {}) {
  const result = await runGitInWorker(cwd, args, {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    env: { GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    label: 'autonomy-stall-detector',
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  };
}

function dirtyStateFromPorcelain(value) {
  const paths = [];
  const trackedPaths = [];
  const untrackedPaths = [];
  const tokens = String(value || '').split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const path = token.slice(3).replace(/\\/g, '/');
    paths.push(path);
    if (xy === '??') untrackedPaths.push(path);
    else if (xy !== '!!') trackedPaths.push(path);
    if (xy[0] === 'R' || xy[0] === 'C') index += 1;
  }
  return {
    dirtyPaths: paths.filter(Boolean),
    trackedDirtyPaths: trackedPaths.filter(Boolean),
    untrackedPaths: untrackedPaths.filter(Boolean),
  };
}

async function inspectOneProject(slug, project, runGit) {
  const cwd = String(project?.path || '').trim();
  if (!cwd) throw new Error(`${slug}: project path is missing`);
  const current = await runGit('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd });
  let branch = String(project?.settings?.worktree?.canonicalBranch || project?.canonicalBranch || '')
    .trim()
    .replace(/^refs\/heads\//, '');
  if (!branch && current.ok) branch = current.stdout.trim();
  if (!branch) {
    for (const fallback of ['master', 'main']) {
      const exists = await runGit('git', ['show-ref', '--verify', '--quiet', `refs/heads/${fallback}`], { cwd });
      if (exists.ok) { branch = fallback; break; }
    }
  }
  if (!branch) throw new Error(`${slug}: canonical/default branch could not be resolved`);

  const [status, upstreamResult, lockPathResult] = await Promise.all([
    runGit('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], { cwd }),
    runGit('git', ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`], { cwd }),
    runGit('git', ['rev-parse', '--git-path', 'index.lock'], { cwd }),
  ]);
  if (!status.ok) throw new Error(`${slug}: git status failed (${status.stderr.trim() || status.status})`);
  let upstream = upstreamResult.ok ? upstreamResult.stdout.trim() : '';
  if (!upstream) {
    const originBranch = await runGit('git', ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd });
    if (originBranch.ok) upstream = `origin/${branch}`;
  }
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const counts = await runGit('git', ['rev-list', '--left-right', '--count', `${branch}...${upstream}`], { cwd });
    if (!counts.ok) throw new Error(`${slug}: ahead/behind query failed (${counts.stderr.trim() || counts.status})`);
    const [rawAhead, rawBehind] = counts.stdout.trim().split(/\s+/);
    ahead = Number.parseInt(rawAhead, 10) || 0;
    behind = Number.parseInt(rawBehind, 10) || 0;
  }
  const dirt = dirtyStateFromPorcelain(status.stdout);
  const lockPath = lockPathResult.ok ? resolveGitIndexLockPath(cwd, lockPathResult.stdout) : null;
  const indexLock = lockPath && existsSync(lockPath)
    ? await runGitTaskInWorker(cwd, 'inspect-git-index-lock', { lockPath }, { label: 'autonomy:inspect-index-lock', timeout: 15_000 })
    : null;
  return {
    slug,
    path: cwd,
    branch,
    currentBranch: current.ok ? current.stdout.trim() : 'detached HEAD',
    upstream: upstream || null,
    ahead,
    behind,
    dirtyPaths: filterOrbitManagedPaths(dirt.dirtyPaths),
    trackedDirtyPaths: filterOrbitManagedPaths(dirt.trackedDirtyPaths),
    untrackedPaths: filterOrbitManagedPaths(dirt.untrackedPaths),
    indexLock,
  };
}

export async function inspectCanonicalProjectStates(projects = {}, {
  runGit = gitResult,
  yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve)),
  getDependencyStatus = () => null,
  getUnpushedRows = () => [],
} = {}) {
  const entries = Object.entries(projects || {}).filter(([, project]) => project?.path);
  const states = [];
  // A fleet-wide Promise.all used to enqueue every project's Git probes at
  // once. On a 30-project node that filled the four-worker executor with 50+
  // jobs while the desktop was still becoming usable. Inspect one project at
  // a time; the two independent probes inside inspectOneProject may still run
  // together, but the fleet can no longer create an unbounded Git backlog.
  for (let index = 0; index < entries.length; index += 1) {
    const [slug, project] = entries[index];
    try {
      const state = await inspectOneProject(slug, project, runGit);
      const observed = recordCanonicalCheckoutHealthObservation({
        ...state,
        dependencyStatus: getDependencyStatus(state.path),
        unpushedRows: getUnpushedRows(slug),
      });
      states.push(observed);
    } catch (error) {
      recordCanonicalCheckoutHealthFailure(slug, error);
    }
    if (index + 1 < entries.length) await yieldToEventLoop();
  }
  return states;
}

export function createProjectInspectionPager({
  pageSize = AUTONOMY_PROJECTS_PER_CYCLE,
  inspect = inspectCanonicalProjectStates,
} = {}) {
  const boundedPageSize = Math.max(1, Number(pageSize) || AUTONOMY_PROJECTS_PER_CYCLE);
  let signature = '';
  let cursor = 0;
  return async function inspectNextProjectPage(projects = {}) {
    const entries = Object.entries(projects || {}).filter(([, project]) => project?.path);
    const nextSignature = JSON.stringify(entries.map(([slug, project]) => [slug, String(project.path)]));
    if (nextSignature !== signature) {
      signature = nextSignature;
      cursor = 0;
    }
    if (!entries.length) return { states: [], complete: true, inspectedProjects: 0, totalProjects: 0 };
    const page = entries.slice(cursor, cursor + boundedPageSize);
    const pageStates = await inspect(Object.fromEntries(page));
    cursor += page.length;
    const complete = cursor >= entries.length;
    if (complete) cursor = 0;
    return {
      states: pageStates || [],
      complete,
      inspectedProjects: page.length,
      totalProjects: entries.length,
    };
  };
}

async function defaultBranchAheadCandidates(context) {
  const observation = await context.gitStates();
  return {
    candidates: observation.states.filter(state => state.upstream && state.ahead > 0).map(state => ({
      instanceKey: `${state.slug}:${state.branch}:${state.upstream}`,
      project: state.slug,
      entity: `${state.slug} branch ${state.branch}`,
      diagnosis: `${state.slug} local default branch ${state.branch} is ${state.ahead} commit${state.ahead === 1 ? '' : 's'} ahead of ${state.upstream}. Inspect the failed auto-push/auth logs and push explicitly if appropriate; AU1 made no repair.`,
      clearDiagnosis: `Cleared: ${state.slug} local default branch ${state.branch} is no longer ahead of ${state.upstream}.`,
      metadata: { branch: state.branch, upstream: state.upstream, ahead: state.ahead, behind: state.behind },
    })),
    reconcileScope: { projects: new Set(observation.states.map(state => String(state.slug))) },
  };
}

// The sync owns the decision about local edits. The running Orbit checkout
// and projects with active runs are still left alone by this periodic check.
async function autoAdvanceCanonicalCheckout(context, state) {
  if (typeof context.syncCanonicalCheckout !== 'function') return false;
  if (state.ahead !== 0) return false;
  const project = context.projects?.[state.slug];
  if (!project?.path) return false;
  if (context.isOrbitOwnCheckout?.(project.path)) return false;
  if (context.projectHasActiveRun?.(state.slug)) return false;
  try {
    const result = await context.syncCanonicalCheckout({
      projectSlug: state.slug,
      project,
      expectedBranch: state.branch,
      expectedUpstream: state.upstream,
      log: context.log,
    });
    if (result?.ok === true) {
      context.log?.(`[autonomy-stall] auto-advanced canonical checkout project=${state.slug} behind=${state.behind} action=${result.lastReconciliationAction || 'unknown'}`);
    }
    return result?.ok === true;
  } catch (error) {
    context.log?.(`[autonomy-stall] auto-advance refused project=${state.slug}: ${error?.message || error}`);
    return false;
  }
}

async function canonicalCheckoutBehindCandidates(context) {
  const observation = await context.gitStates();
  const stillBehind = [];
  for (const state of observation.states) {
    // An unreadable `behind` is not evidence of being behind: `undefined < 1`
    // is false, which used to send an unmeasured checkout straight into both
    // the sync and the alarm ("undefined commits behind").
    const behind = Number(state.behind);
    if (!state.upstream || !Number.isFinite(behind) || behind < CHECKOUT_STALENESS_WARNING_COMMITS) continue;
    if (await autoAdvanceCanonicalCheckout(context, state)) continue;
    stillBehind.push(state);
  }
  const candidates = [];
  for (const state of stillBehind) {
    const untracked = new Set(state.untrackedPaths || []);
    const dirty = [...new Set([...(state.dirtyPaths || []), ...untracked])].filter(Boolean);
    const cleanDiagnosis = `${state.slug} canonical checkout is ${state.behind} commit${state.behind === 1 ? '' : 's'} behind ${state.upstream}. Orbit leaves its own checkout for the operator; other clean project checkouts can auto-advance after integration. Use Sync checkout after preserving any local edits.`;
    let diagnosis = cleanDiagnosis;
    let dirtyMeta = {};
    if (dirty.length) {
      let blockingPaths = dirty.map(path => ({
        path,
        classification: 'unique',
        deleted: false,
        untracked: untracked.has(path),
      }));
      if (existsSync(state.path)) {
        try {
          const classified = await classifyCanonicalDirtyPaths({
            projectRoot: state.path,
            expected: state.branch,
            target: state.upstream,
            entries: blockingPaths.map(entry => entry.untracked
              ? { path: entry.path, x: '?', y: '?' }
              : { path: entry.path, x: ' ', y: 'M' }),
          });
          if (classified?.length) blockingPaths = classified;
        } catch { /* an unreadable history stays unique and still names the paths */ }
      }
      const alarm = canonicalDirtyBehindAlarm({
        project: state.slug,
        projectRoot: state.path,
        branch: state.branch,
        upstream: state.upstream,
        blockingPaths,
      });
      diagnosis = alarm.diagnosis;
      dirtyMeta = {
        preservationReason: 'dirty-behind',
        blockingPaths,
        hasUniqueWork: alarm.metadata.hasUniqueWork,
      };
    }
    candidates.push({
      instanceKey: canonicalCheckoutInstanceKey(state.slug, state.path),
      project: state.slug,
      entity: `${state.slug} canonical checkout (${state.branch})`,
      diagnosis,
      clearDiagnosis: `Cleared: ${state.slug} canonical checkout is current with ${state.upstream}.`,
      metadata: {
        branch: state.branch,
        upstream: state.upstream,
        behind: state.behind,
        ahead: state.ahead,
        dirtyPaths: (state.dirtyPaths || []).slice(0, 20),
        trackedDirtyPaths: (state.trackedDirtyPaths || []).slice(0, 20),
        ...dirtyMeta,
      },
    });
  }
  return {
    candidates,
    reconcileScope: { projects: new Set(observation.states.map(state => String(state.slug))) },
  };
}

async function staleGitIndexLockCandidates(context) {
  const observation = await context.gitStates();
  return {
    candidates: observation.states.filter(state => state.indexLock?.stale === true).map(state => ({
      instanceKey: `${state.slug}:${state.indexLock.path}`,
      project: state.slug,
      entity: `${state.slug} Git index lock`,
      observedSinceMs: context.cycleNow - Math.max(0, Number(state.indexLock.ageMs) || 0),
      diagnosis: `${state.indexLock.message} Git writes and canonical checkout advancement are blocked. Clear stale lock is available because ownership was verified as absent.`,
      clearDiagnosis: `Cleared: ${state.slug} stale Git index lock is no longer present.`,
      metadata: {
        lockPath: state.indexLock.path,
        lockAgeMs: state.indexLock.ageMs,
        lockAge: state.indexLock.age,
        lockSize: state.indexLock.size,
        ownership: state.indexLock.ownership,
        clearable: state.indexLock.clearable,
      },
    })),
    reconcileScope: { projects: new Set(observation.states.map(state => String(state.slug))) },
  };
}

// A standing operator instruction makes every prompt append to COMPLETION_LOG.md,
// and the run that wrote the entry commits it later. A pending append is therefore
// the normal steady state of a canonical checkout, not an autonomy stall — left
// unfiltered it raised a permanent dirty-checkout alarm in every project at once.
// This exemption is deliberately scoped to the alarm: completion-log variants
// stay out of ORBIT_MANAGED_PATHS (asserted by
// tests/orbit-managed-drift-6167.test.mjs) so
// it remains tracked and canonical worktree sync keeps carrying it. An alarm still
// fires when any non-exempt path is dirty alongside it.
// Added 0bfe156e3 (2026-08-25); lost in 47823d9b0 (#7385); restored #7472 after
// cadenze-api and three canaries alarmed on nothing but this file (2026-09-13).
export function isAlarmExemptDirtyPath(value) {
  return isCompletionLogPath(value);
}

async function canonicalWorktreeDirtyCandidates(context) {
  const observation = await context.gitStates();
  return {
    candidates: observation.states
      .map(state => ({ state, alarmPaths: state.dirtyPaths.filter(path => !isAlarmExemptDirtyPath(path)) }))
      .filter(({ alarmPaths }) => alarmPaths.length > 0)
      .map(({ state, alarmPaths }) => {
        const preview = formatBoundedPathPreview(alarmPaths);
        return {
          instanceKey: `${state.slug}:${state.path}`,
          project: state.slug,
          entity: `${state.slug} canonical checkout (${state.currentBranch})`,
          diagnosis: `${state.slug} canonical checkout on ${state.currentBranch} is dirty (${alarmPaths.length} path${alarmPaths.length === 1 ? '' : 's'}: ${preview}). Identify the canonical writer and preserve deliberate human work before recovery; AU1 made no repair.`,
          clearDiagnosis: `Cleared: ${state.slug} canonical checkout on ${state.currentBranch} is clean again.`,
          metadata: {
            branch: state.currentBranch,
            paths: alarmPaths.slice(0, 20),
            trackedPaths: (state.trackedDirtyPaths || state.dirtyPaths || []).filter(path => alarmPaths.includes(path)).slice(0, 20),
            untrackedPaths: (state.untrackedPaths || []).filter(path => alarmPaths.includes(path)).slice(0, 20),
            dirtyCount: alarmPaths.length,
          },
        };
      }),
    reconcileScope: { projects: new Set(observation.states.map(state => String(state.slug))) },
  };
}

function statusCandidates(context, status, action) {
  const { db } = context;
  if (!hasTable(db, 'prompts')) return [];
  const conditionId = status === 'evidence_incomplete' ? 'evidence-incomplete' : 'finalizing-blocked';
  const inspectedRows = context.nextPromptBatch(
    `status:${status}`,
    `(lower(COALESCE(status, '')) = ? OR id IN (
      SELECT CAST(json_extract(metadata_json, '$.queueRowId') AS INTEGER)
        FROM autonomy_stall_incidents
       WHERE condition_id = ? AND cleared_at IS NULL
    ))`,
    [status, conditionId],
    AUTONOMY_DB_ROWS_PER_CYCLE,
  );
  const candidates = inspectedRows.filter(row => String(row.status || '').toLowerCase() === status).map(row => ({
    instanceKey: `q${row.id}:${status}`,
    project: row.project,
    entity: `${labelForRow(row)} in ${row.project}`,
    observedSinceMs: rowSinceMs(row),
    diagnosis: `${labelForRow(row)} in ${row.project} has remained ${status} beyond its threshold. ${action}; AU1 made no repair.`,
    clearDiagnosis: `Cleared: ${labelForRow(row)} in ${row.project} is no longer ${status}.`,
    metadata: { queueRowId: Number(row.id), status },
  }));
  return {
    candidates,
    reconcileScope: {
      queueRowIds: new Set(inspectedRows.map(row => Number(row.id))),
      projects: context.ownedProjectSlugs,
    },
  };
}

function verificationUnreportedCandidates(context) {
  const { db } = context;
  if (!hasTable(db, 'prompts')) return [];
  const inspectedRows = context.nextPromptBatch(
    'verification-unreported',
    `((terminal_reason IS NOT NULL AND json_valid(terminal_reason)
      AND lower(COALESCE(json_extract(terminal_reason, '$.evidence.verificationState'), '')) = 'verification_unreported')
      OR id IN (
        SELECT CAST(json_extract(metadata_json, '$.queueRowId') AS INTEGER)
          FROM autonomy_stall_incidents
         WHERE condition_id = 'verification-unreported' AND cleared_at IS NULL
      ))`,
    [],
    AUTONOMY_DB_ROWS_PER_CYCLE,
  );
  const candidates = inspectedRows.filter(row => {
    try {
      return String(JSON.parse(row.terminal_reason || '{}')?.evidence?.verificationState || '').toLowerCase() === 'verification_unreported';
    } catch {
      return false;
    }
  }).map(row => ({
    instanceKey: `q${row.id}:verification_unreported`,
    project: row.project,
    entity: `${labelForRow(row)} in ${row.project}`,
    observedSinceMs: rowSinceMs(row),
    diagnosis: `${labelForRow(row)} in ${row.project} has remained verification_unreported beyond its threshold. Inspect the completion report and provide explicit PASS/FAIL/NOT-RUN evidence for each verification item; AU1 made no repair.`,
    clearDiagnosis: `Cleared: ${labelForRow(row)} in ${row.project} no longer has verification_unreported evidence.`,
    metadata: { queueRowId: Number(row.id), status: 'verification_unreported' },
  }));
  return {
    candidates,
    reconcileScope: {
      queueRowIds: new Set(inspectedRows.map(row => Number(row.id))),
      projects: context.ownedProjectSlugs,
    },
  };
}

export const STALL_DETECTOR_CONDITIONS = Object.freeze([
  Object.freeze({ id: 'queue-idle-with-capacity', thresholdKey: 'queueIdleMs', detect: queueIdleCandidates }),
  Object.freeze({ id: 'waiting-on-terminal-dependency', thresholdKey: 'waitingDependencyMs', detect: waitingDependencyCandidates }),
  Object.freeze({ id: 'terminal-row-owns-pool-slot', thresholdKey: 'terminalSlotOwnerMs', detect: terminalSlotOwnerCandidates }),
  Object.freeze({ id: 'blocked-integration-transaction', thresholdKey: 'blockedIntegrationMs', detect: blockedIntegrationCandidates }),
  Object.freeze({ id: 'reachable-partial-on-default-branch', thresholdKey: 'reachablePartialMs', detect: reachablePartialCandidates }),
  Object.freeze({ id: 'abandoned-non-advancing-no-work', thresholdKey: 'abandonedNoWorkMs', detect: abandonedNoWorkCandidates }),
  Object.freeze({ id: 'default-branch-ahead', thresholdKey: 'defaultBranchAheadMs', detect: defaultBranchAheadCandidates }),
  Object.freeze({ id: 'canonical-checkout-behind', thresholdKey: 'canonicalCheckoutBehindMs', detect: canonicalCheckoutBehindCandidates }),
  Object.freeze({ id: 'canonical-worktree-dirty', thresholdKey: 'canonicalWorktreeDirtyMs', detect: canonicalWorktreeDirtyCandidates }),
  Object.freeze({ id: 'stale-git-index-lock', thresholdKey: 'staleGitIndexLockMs', detect: staleGitIndexLockCandidates }),
  Object.freeze({ id: 'verification-unreported', thresholdKey: 'verificationUnreportedMs', detect: verificationUnreportedCandidates }),
  Object.freeze({
    id: 'evidence-incomplete', thresholdKey: 'evidenceIncompleteMs',
    detect: context => statusCandidates(context, 'evidence_incomplete', 'Inspect missing completion/commit evidence and report the exact unresolved check'),
  }),
  Object.freeze({
    id: 'finalizing-blocked', thresholdKey: 'finalizingBlockedMs',
    detect: context => statusCandidates(context, 'finalizing_blocked', 'Inspect the row’s terminal reason and perform the named operator decision'),
  }),
]);

// Public vocabulary alias used by operator-surface coverage. Keep the detector
// and its consumers on the same frozen registry object rather than copying IDs.
export const AUTONOMY_STALL_CONDITIONS = STALL_DETECTOR_CONDITIONS;

export function ensureStallIncidentSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS autonomy_stall_incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      condition_id TEXT NOT NULL,
      instance_key TEXT NOT NULL,
      project TEXT,
      entity TEXT NOT NULL,
      diagnosis TEXT NOT NULL,
      clear_diagnosis TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      alarmed_at TEXT,
      cleared_at TEXT,
      suppressed_at TEXT,
      suppressed_by TEXT,
      suppression_reason TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_autonomy_stall_active_instance
      ON autonomy_stall_incidents(condition_id, instance_key)
      WHERE cleared_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_autonomy_stall_incidents_recent
      ON autonomy_stall_incidents(condition_id, last_seen_at DESC);
  `);
  const columns = tableColumns(db, 'autonomy_stall_incidents');
  if (!columns.has('suppressed_at')) db.exec('ALTER TABLE autonomy_stall_incidents ADD COLUMN suppressed_at TEXT');
  if (!columns.has('suppressed_by')) db.exec('ALTER TABLE autonomy_stall_incidents ADD COLUMN suppressed_by TEXT');
  if (!columns.has('suppression_reason')) db.exec('ALTER TABLE autonomy_stall_incidents ADD COLUMN suppression_reason TEXT');
}

export function suppressAutonomyStallIncident(db, {
  incidentId,
  actor = 'dashboard-operator',
  reason = 'Dismissed by operator',
  at = new Date().toISOString(),
} = {}) {
  const id = Number(incidentId);
  if (!db?.prepare || !Number.isInteger(id) || id <= 0) throw new Error('A valid autonomy incident ID is required.');
  ensureStallIncidentSchema(db);
  const row = db.prepare('SELECT * FROM autonomy_stall_incidents WHERE id = ?').get(id);
  if (!row) return { suppressed: false, reason: 'not-found' };
  if (row.cleared_at) return { suppressed: false, reason: 'already-cleared', incident: row };
  if (!row.alarmed_at) return { suppressed: false, reason: 'not-alarmed', incident: row };
  if (row.suppressed_at) return { suppressed: true, alreadySuppressed: true, incident: row };
  const changed = db.prepare(`UPDATE autonomy_stall_incidents
    SET suppressed_at = ?, suppressed_by = ?, suppression_reason = ?
    WHERE id = ? AND cleared_at IS NULL AND suppressed_at IS NULL`).run(
    at, String(actor || 'dashboard-operator').slice(0, 256), String(reason || 'Dismissed by operator').slice(0, 1000), id,
  );
  const incident = db.prepare('SELECT * FROM autonomy_stall_incidents WHERE id = ?').get(id);
  return { suppressed: Number(changed.changes || 0) === 1 || Boolean(incident?.suppressed_at), incident };
}

// Immediate, observe-only AU1 alarm for a safety boundary that already has
// conclusive evidence and must stop now (for example #6119's conflicted push
// integration). This reuses the canonical incident table and event shape so it
// appears in Needs You without inventing a second alert channel.
export function recordImmediateAutonomyAlarm(db, {
  conditionId,
  instanceKey,
  project = null,
  entity,
  diagnosis,
  clearDiagnosis = 'Cleared: the condition no longer requires operator attention.',
  metadata = {},
  at = new Date().toISOString(),
} = {}) {
  if (!db?.prepare || !db?.exec) throw new Error('recordImmediateAutonomyAlarm requires an initialized SQLite database');
  if (!conditionId || !instanceKey || !entity || !diagnosis) throw new Error('recordImmediateAutonomyAlarm requires conditionId, instanceKey, entity, and diagnosis');
  ensureStallIncidentSchema(db);
  const active = db.prepare(`SELECT * FROM autonomy_stall_incidents
    WHERE condition_id = ? AND instance_key = ? AND cleared_at IS NULL`).get(conditionId, instanceKey);
  if (active) {
    db.prepare(`UPDATE autonomy_stall_incidents SET
      project = ?, entity = ?, diagnosis = ?, clear_diagnosis = ?, metadata_json = ?, last_seen_at = ?, alarmed_at = COALESCE(alarmed_at, ?)
      WHERE id = ? AND cleared_at IS NULL`).run(
      project, String(entity), String(diagnosis), String(clearDiagnosis), JSON.stringify(metadata || {}), at, at, active.id,
    );
    return incidentEvent(db.prepare('SELECT * FROM autonomy_stall_incidents WHERE id = ?').get(active.id), 'alarm', at);
  }
  const inserted = db.prepare(`INSERT INTO autonomy_stall_incidents
    (condition_id, instance_key, project, entity, diagnosis, clear_diagnosis, metadata_json, first_seen_at, last_seen_at, alarmed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    conditionId, instanceKey, project, String(entity), String(diagnosis), String(clearDiagnosis), JSON.stringify(metadata || {}), at, at, at,
  );
  return incidentEvent(db.prepare('SELECT * FROM autonomy_stall_incidents WHERE id = ?').get(inserted.lastInsertRowid), 'alarm', at);
}

export function clearImmediateAutonomyAlarm(db, { conditionId, instanceKey, at = new Date().toISOString() } = {}) {
  if (!db?.prepare || !conditionId || !instanceKey) return null;
  // Integration can repair a stale checkout before the periodic detector has
  // ever initialized its tables. Clearing a now-obsolete incident must remain
  // idempotent in that fresh-database state.
  if (db?.exec) ensureStallIncidentSchema(db);
  const row = db.prepare(`SELECT * FROM autonomy_stall_incidents
    WHERE condition_id = ? AND instance_key = ? AND cleared_at IS NULL`).get(conditionId, instanceKey);
  if (!row) return null;
  db.prepare(`UPDATE autonomy_stall_incidents SET cleared_at = ?, last_seen_at = ? WHERE id = ? AND cleared_at IS NULL`).run(at, at, row.id);
  return row.alarmed_at ? incidentEvent({ ...row, cleared_at: at, last_seen_at: at }, 'clear', at) : null;
}

function incidentEvent(row, phase, at) {
  let metadata = {};
  try { metadata = JSON.parse(row.metadata_json || '{}'); } catch { /* keep empty */ }
  return {
    type: phase === 'alarm' ? 'autonomy-stall-alarm' : 'autonomy-stall-clear',
    phase,
    severity: phase === 'alarm' ? 'warning' : 'success',
    conditionId: row.condition_id,
    instanceKey: row.instance_key,
    project: row.project || null,
    entity: row.entity,
    diagnosis: phase === 'alarm' ? row.diagnosis : row.clear_diagnosis,
    detectedAt: row.first_seen_at,
    emittedAt: at,
    metadata,
  };
}

function incidentInReconcileScope(row, reconcileScope = null) {
  if (!reconcileScope) return true;
  if (reconcileScope.projects) {
    const projects = reconcileScope.projects instanceof Set
      ? reconcileScope.projects
      : new Set(reconcileScope.projects);
    if (!projects.has(String(row.project || ''))) return false;
  }
  if (reconcileScope.queueRowIds) {
    const queueRowIds = reconcileScope.queueRowIds instanceof Set
      ? reconcileScope.queueRowIds
      : new Set(reconcileScope.queueRowIds.map(Number));
    let metadata = {};
    try { metadata = JSON.parse(row.metadata_json || '{}') || {}; } catch { metadata = {}; }
    if (!queueRowIds.has(Number(metadata.queueRowId))) return false;
  }
  return true;
}

function reconcileCondition(db, condition, candidates, { now, thresholdMs, reconcileScope = null }) {
  const nowIso = new Date(now).toISOString();
  const unique = new Map();
  for (const candidate of candidates || []) {
    const instanceKey = String(candidate?.instanceKey || '').trim();
    if (!instanceKey || !candidate?.diagnosis || !candidate?.clearDiagnosis) continue;
    unique.set(instanceKey, candidate);
  }
  // Suppressed incidents remain open so dismissal survives subsequent
  // observations. Include them in the identity map; otherwise a still-open
  // suppressed row is invisible here and the next cycle tries to INSERT the
  // same (condition_id, instance_key), violating the partial unique index.
  const openRows = db.prepare(`SELECT * FROM autonomy_stall_incidents
    WHERE condition_id = ? AND cleared_at IS NULL`).all(condition.id);
  const activeRows = openRows.filter(row => !row.suppressed_at);
  const activeByKey = new Map(openRows.map(row => [row.instance_key, row]));
  const events = [];
  const readById = db.prepare('SELECT * FROM autonomy_stall_incidents WHERE id = ?');
  const insert = db.prepare(`INSERT INTO autonomy_stall_incidents
    (condition_id, instance_key, project, entity, diagnosis, clear_diagnosis, metadata_json, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare(`UPDATE autonomy_stall_incidents SET
    project = ?, entity = ?, diagnosis = ?, clear_diagnosis = ?, metadata_json = ?, last_seen_at = ?
    WHERE id = ? AND cleared_at IS NULL`);

  for (const [instanceKey, candidate] of unique) {
    let row = activeByKey.get(instanceKey);
    const observedSince = Number(candidate.observedSinceMs);
    const firstSeenMs = Number.isFinite(observedSince) ? Math.min(now, observedSince) : now;
    const metadataJson = JSON.stringify(candidate.metadata || {});
    if (!row) {
      const inserted = insert.run(
        condition.id, instanceKey, candidate.project || null, String(candidate.entity || instanceKey),
        String(candidate.diagnosis), String(candidate.clearDiagnosis), metadataJson,
        new Date(firstSeenMs).toISOString(), nowIso,
      );
      row = readById.get(inserted.lastInsertRowid);
    } else {
      update.run(candidate.project || null, String(candidate.entity || instanceKey), String(candidate.diagnosis),
        String(candidate.clearDiagnosis), metadataJson, nowIso, row.id);
      row = readById.get(row.id);
    }
    if (!row.suppressed_at && !row.alarmed_at && now - (sqlTimestampMs(row.first_seen_at) ?? now) >= thresholdMs) {
      const changed = db.prepare(`UPDATE autonomy_stall_incidents SET alarmed_at = ?
        WHERE id = ? AND alarmed_at IS NULL AND cleared_at IS NULL`).run(nowIso, row.id);
      if (Number(changed.changes || 0) === 1) events.push(incidentEvent(readById.get(row.id), 'alarm', nowIso));
    }
  }

  for (const row of activeRows) {
    if (unique.has(row.instance_key)) continue;
    if (!incidentInReconcileScope(row, reconcileScope)) continue;
    const changed = db.prepare(`UPDATE autonomy_stall_incidents SET cleared_at = ?, last_seen_at = ?
      WHERE id = ? AND cleared_at IS NULL`).run(nowIso, nowIso, row.id);
    if (Number(changed.changes || 0) === 1 && row.alarmed_at) {
      events.push(incidentEvent({ ...row, cleared_at: nowIso, last_seen_at: nowIso }, 'clear', nowIso));
    }
  }
  return events;
}

function suppressAgedOutTerminalIncidents(db, context) {
  const nowIso = new Date(context.cycleNow).toISOString();
  const window = promptInspectionWindowSql(db);
  const changed = db.prepare(`UPDATE autonomy_stall_incidents
    SET suppressed_at = ?, suppressed_by = ?, suppression_reason = ?
    WHERE id IN (
      SELECT i.id
        FROM autonomy_stall_incidents i
        JOIN prompts p ON p.id = json_extract(i.metadata_json, '$.queueRowId')
       WHERE i.cleared_at IS NULL
         AND i.suppressed_at IS NULL
         AND NOT (${window.sql})
    )`).run(
    nowIso,
    'autonomy-stall-detector',
    'row-outside-inspection-window',
    ...window.params(context),
  );
  return Number(changed.changes || 0);
}

function runImmediateTransaction(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn)();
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

export function createAutonomyStallDetector({
  db,
  projects = {},
  settings = {},
  thresholds = {},
  conditions = STALL_DETECTOR_CONDITIONS,
  emit = () => {},
  log = () => {},
  verifyOwner = verifyProcessIdentity,
  inspectProjects = inspectCanonicalProjectStates,
  inspectReachableCommit = inspectAttributedReachableCommit,
  deriveTruth = deriveRunTruth,
  runTruthGit = async (cwd, args, options = {}) => {
    const result = await runGitInWorker(cwd, args, {
      timeout: options.timeout || options.timeoutMs || 15_000,
      input: options.input,
      maxBuffer: 32 * 1024 * 1024,
      env: { GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      label: 'autonomy-run-truth',
    });
    return { status: result.status, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  },
  nodeId,
  now = () => Date.now(),
  syncCanonicalCheckout = syncProjectCanonicalCheckout,
  orbitProjectRoot = null,
} = {}) {
  if (!db?.prepare || !db?.exec) throw new Error('createAutonomyStallDetector requires an initialized SQLite database');
  ensureStallIncidentSchema(db);
  const resolvedThresholds = Object.fromEntries(Object.entries(DEFAULT_STALL_THRESHOLDS).map(([key, fallback]) => [
    key,
    boundedThreshold(thresholds[key], fallback),
  ]));
  let running = false;
  let interval = null;
  let initialTimer = null;
  const { ownedProjects, skippedProjects } = partitionProjectsForInspection(projects, { nodeId });
  const ownedProjectSlugs = new Set(Object.keys(ownedProjects));
  const promptScanCursors = new Map();
  let cycleNowForPromptScan = 0;
  const rotateRows = (key, rows, limit = 1) => {
    const ordered = [...rows].sort((left, right) => Number(left.id) - Number(right.id));
    const boundedLimit = Math.min(ordered.length, Math.max(1, Number(limit) || 1));
    if (!boundedLimit) return [];
    const lastId = Math.max(0, Number(promptScanCursors.get(key)) || 0);
    let start = ordered.findIndex(row => Number(row.id) > lastId);
    if (start < 0) start = 0;
    const selected = [];
    for (let offset = 0; offset < boundedLimit; offset += 1) {
      selected.push(ordered[(start + offset) % ordered.length]);
    }
    promptScanCursors.set(key, Number(selected.at(-1).id));
    return selected;
  };
  const nextPromptBatch = (key, whereSql, params = [], limit = 1) => {
    const boundedLimit = Math.max(1, Number(limit) || 1);
    const lastId = Math.max(0, Number(promptScanCursors.get(key)) || 0);
    const window = promptInspectionWindowSql(db);
    const inspectionContext = { cycleNow: cycleNowForPromptScan, thresholds: resolvedThresholds };
    const select = (comparison, cursor, count) => db.prepare(`
      SELECT * FROM prompts
       WHERE ${whereSql} AND ${window.sql} AND id ${comparison} ?
       ORDER BY id ASC
       LIMIT ?
    `).all(...params, ...window.params(inspectionContext), cursor, count);
    const rows = select('>', lastId, boundedLimit);
    if (rows.length < boundedLimit && lastId > 0) {
      rows.push(...select('<=', lastId, boundedLimit - rows.length));
    }
    if (rows.length > 0) promptScanCursors.set(key, Number(rows.at(-1).id));
    return rows;
  };

  const cycle = async () => {
    if (running) return { skipped: true, reason: 'cycle-in-flight' };
    running = true;
    const cycleNow = Number(now());
    cycleNowForPromptScan = cycleNow;
    const events = [];
    const errors = [];
    let gitStatePromise = null;
    const context = {
      db,
      projects: ownedProjects,
      deriveTruth,
      runTruthGit,
      settings,
      thresholds: resolvedThresholds,
      verifyOwner,
      inspectReachableCommit,
      nextPromptBatch,
      rotateRows,
      cycleNow,
      ownedProjectSlugs,
      inspectProject: project => ownedProjectSlugs.has(String(project || '')),
      log,
      syncCanonicalCheckout,
      isOrbitOwnCheckout: root => Boolean(orbitProjectRoot)
        && String(root).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          === String(orbitProjectRoot).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
      // Same active statuses the operator Sync checkout endpoint refuses on.
      projectHasActiveRun: slug => hasTable(db, 'prompts') && Boolean(db.prepare(`SELECT 1 FROM prompts
        WHERE project = ? AND lower(COALESCE(status, '')) IN ('claimed','launching','running','finalizing','retrying','awaiting_input','needs_input')
        LIMIT 1`).get(String(slug))),
      gitStates: async () => {
        if (!gitStatePromise) {
          gitStatePromise = Promise.resolve(inspectProjects(ownedProjects)).then(value => (
            Array.isArray(value)
              ? { states: value, complete: true }
              : { states: Array.isArray(value?.states) ? value.states : [], complete: value?.complete === true }
          ));
        }
        return gitStatePromise;
      },
    };
    try {
      const suppressedAgedOut = hasTable(db, 'prompts')
        ? runImmediateTransaction(db, () => suppressAgedOutTerminalIncidents(db, context))
        : 0;
      for (const condition of conditions) {
        try {
          const detected = await condition.detect(context);
          if (detected?.skipReconcile === true) continue;
          const rawCandidates = Array.isArray(detected) ? detected : (detected?.candidates || []);
          const candidates = rawCandidates.filter(candidate => !candidate.project || ownedProjectSlugs.has(String(candidate.project)));
          const conditionEvents = runImmediateTransaction(db, () => reconcileCondition(db, condition, candidates, {
            now: cycleNow,
            thresholdMs: resolvedThresholds[condition.thresholdKey],
            reconcileScope: Array.isArray(detected) ? null : detected?.reconcileScope,
          }));
          events.push(...conditionEvents);
        } catch (error) {
          const detail = error?.message || String(error);
          errors.push({ conditionId: condition.id, error: detail });
          log(`[autonomy-stall] ${condition.id} probe failed: ${detail}`);
          // A failed probe is unknown, not clear. Existing active incidents for
          // this condition remain open until a successful cycle observes recovery.
        }
      }
      for (const event of events) {
        try { await emit(event); } catch (error) {
          log(`[autonomy-stall] notification failed for ${event.conditionId}/${event.instanceKey}: ${error?.message || error}`);
        }
        log(`[autonomy-stall] ${event.phase} condition=${event.conditionId} instance=${event.instanceKey} diagnosis=${event.diagnosis}`);
      }
      return {
        skipped: false,
        alarms: events.filter(event => event.phase === 'alarm'),
        clears: events.filter(event => event.phase === 'clear'),
        errors,
        suppressedAgedOut,
        skippedProjects,
      };
    } finally {
      running = false;
    }
  };

  const stop = () => {
    if (initialTimer) clearTimeout(initialTimer);
    if (interval) clearInterval(interval);
    initialTimer = null;
    interval = null;
  };

  const start = ({
    intervalMs = DEFAULT_STALL_DETECTOR_INTERVAL_MS,
    initialDelayMs = DEFAULT_STALL_DETECTOR_INITIAL_DELAY_MS,
  } = {}) => {
    stop();
    const cadence = Math.max(10_000, Number(intervalMs) || DEFAULT_STALL_DETECTOR_INTERVAL_MS);
    const firstDelay = Math.max(0, Number(initialDelayMs) || 0);
    initialTimer = setTimeout(() => {
      initialTimer = null;
      void cycle();
      interval = setInterval(() => { void cycle(); }, cadence);
      interval.unref?.();
    }, firstDelay);
    initialTimer.unref?.();
    return stop;
  };

  return Object.freeze({ cycle, start, stop, thresholds: Object.freeze({ ...resolvedThresholds }) });
}
