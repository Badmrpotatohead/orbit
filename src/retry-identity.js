import { managedWorktreeRoots } from './managed-worktree-locations.js';
import { readdirSync, statSync } from 'node:fs';
import { spawn } from './managed-child-process.js';
import { join, resolve } from 'node:path';
import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from './process-identity-authority.js';
import { deriveRunTruth } from './run-truth.js';

export const RETRY_CLASSIFICATIONS = Object.freeze({
  SAME_ROW_NO_WORK: 'same_row_no_work',
  SUPERSEDE_POSSIBLE_WORK: 'supersede_possible_work',
  CHAIN_RECOVERY_REQUIRED: 'chain_recovery_required',
  NOT_RETRYABLE: 'not_retryable',
  RUNNER_SIDE_FAILURE: 'runner_side_failure',
  TASK_SIDE_FAILURE: 'task_side_failure',
});

// q12339 measured an OpenCode PTY launch failure at 17 s with no work product
// or agent report.  Keep the runner-side fast-exit threshold above that failed
// attempt, but below a minute so a brief harness failure is not presented as
// task work the agent never had a chance to perform.
export const RUNNER_SIDE_FAILURE_FAST_EXIT_MS = 60_000;

// These are the existing terminal states eligible for runner-side presentation.
// The evidence and no-work gates below still decide the final class; a state by
// itself is never enough to call an agent's reported task failure a runner fault.
export const RUNNER_SIDE_TERMINAL_STATUSES = Object.freeze([
  'failed',
  'failed_setup',
  'launch_failed',
  'guard_dead',
  'partial',
]);

const RUNNER_SIDE_TERMINAL_STATUS_SET = new Set(RUNNER_SIDE_TERMINAL_STATUSES);
const RUNNER_SIDE_FAILURE_EVIDENCE = /(?:\blaunch(?:ing)?\b|\bharness\b|\bbinary\b|\bspawn\b|\bpty\b|\benoent\b|\bexecutable\b|\bprovider\b|\bauth(?:entication)?\b|\bcredential\b|\bquota\b|\brate[ _-]?limit\b|\bopencode\b|\b(?:401|403)\b)/i;

export const RETRY_RESPONSE_CODES = Object.freeze({
  RETRY_REQUIRES_REQUEUE: 'RETRY_REQUIRES_REQUEUE',
  REQUEUE_REQUIRES_CHAIN_RECOVERY: 'REQUEUE_REQUIRES_CHAIN_RECOVERY',
  ROW_NOT_RETRYABLE: 'ROW_NOT_RETRYABLE',
  RESOURCE_DISPOSITION_UNAVAILABLE: 'RESOURCE_DISPOSITION_UNAVAILABLE',
  ATTRIBUTABLE_COMMIT: 'ATTRIBUTABLE_COMMIT',
  LIVE_SESSION: 'LIVE_SESSION',
  ACTIVE_PROJECT_RUN: 'ACTIVE_PROJECT_RUN',
});

export const RETRYABLE_EXECUTION_STATUSES = Object.freeze([
  'stuck',
  // Claude-auth recovery can time out after a transient credential outage.
  // The operator must be able to restart the same row after signing in.
  'stalled',
  'failed',
  'failed_setup',
  'launch_failed',
  'guard_dead',
  'partial',
  'evidence_incomplete',
  'superseded',
  'cancelled',
  'retrying',
]);

const CLASSIFIABLE_STATUSES = new Set([...RETRYABLE_EXECUTION_STATUSES, 'waiting', 'pending']);
const EVIDENCE_PROBE_NAMES = Object.freeze([
  'commitOwnership',
  'worktree',
  'recoveryArtifacts',
  'openIntegration',
  'chainBoundary',
]);
// These facts are retained for diagnostics, but are not evidence that a run is
// still unsafe to retry. A launch/process registration only says it happened.
const HISTORICAL_PROBE_NAMES = Object.freeze(['launchSucceeded', 'processRegistration']);
const LIVE_SESSION_PROBE_NAME = 'liveSession';

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function rowExists(db, table, sql, ...params) {
  if (!tableExists(db, table)) return false;
  return Boolean(db.prepare(sql).get(...params));
}

function parseObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    throw new Error('retry evidence metadata is not an object');
  } catch (error) {
    throw new Error(`retry evidence metadata is unreadable: ${error?.message || error}`);
  }
}

function parseObjectSafely(value) {
  try { return parseObject(value); } catch { return {}; }
}

function timestampMs(value) {
  if (value == null || value === '') return null;
  const parsed = new Date(String(value).replace(/^([0-9]{4}-[0-9]{2}-[0-9]{2})\s/, '$1T')).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function terminalFailureDurationMs(row = {}, metadata = {}) {
  for (const value of [row.duration_ms, row.durationMs, row.elapsed_ms, row.elapsedMs]) {
    const duration = Number(value);
    if (Number.isFinite(duration) && duration >= 0) return duration;
  }
  const reportedSeconds = Number(metadata?.reportWorkTiming?.durationSeconds);
  if (Number.isFinite(reportedSeconds) && reportedSeconds >= 0) return reportedSeconds * 1000;
  const started = timestampMs(row.started_at ?? row.startedAt);
  const ended = timestampMs(row.completed_at ?? row.completedAt ?? row.ended_at ?? row.endedAt);
  return started != null && ended != null && ended >= started ? ended - started : null;
}

function hasAgentFailureReport(row = {}) {
  const status = String(row.report_status ?? row.reportStatus ?? '').trim().toLowerCase();
  return Boolean(row.report_seen_at ?? row.reportSeenAt)
    && ['failed', 'partial'].includes(status);
}

function hasWorkProduct(row = {}) {
  return [
    row.commit_verified_hash,
    row.commitVerifiedHash,
    row.reported_commit_hash,
    row.reportedCommitHash,
    row.integrated_commit_hash,
    row.integratedCommitHash,
    row.run_commit_hash,
    row.runCommitHash,
  ].some(value => typeof value === 'string' ? Boolean(value.trim()) : Boolean(value));
}

function runnerFailureDetail(evidence) {
  if (/opencode/i.test(evidence)) return 'OpenCode launch error';
  if (/\b(auth|credential|401|403)\b/i.test(evidence)) return 'Provider authentication error';
  if (/\bquota|rate[ _-]?limit/i.test(evidence)) return 'Provider quota error';
  if (/\b(binary|enoent|executable)\b/i.test(evidence)) return 'Runner binary error';
  if (/\b(harness|pty|spawn|launch)\b/i.test(evidence)) return 'Runner launch error';
  if (/\bprovider\b/i.test(evidence)) return 'Provider error';
  return 'Runner ended before task work started';
}

/**
 * Presentation-only failure class for a completed attempt. It deliberately
 * lives with retry identity classification so every projection consumes the
 * same durable evidence rather than rediscovering failure causes in a card.
 */
export function classifyRetryFailure(row = {}) {
  const status = String(row.status || '').trim().toLowerCase();
  if (!RUNNER_SIDE_TERMINAL_STATUS_SET.has(status)) return null;
  const metadata = parseObjectSafely(row.metadata);
  const terminalReason = parseObjectSafely(row.terminal_reason ?? row.terminalReason);
  const evidence = [
    row.error,
    row.stderr,
    terminalReason.headline,
    terminalReason.reason,
    terminalReason.code,
    terminalReason.failureClass,
    JSON.stringify(terminalReason.evidence || {}),
    metadata.failureReason,
    metadata.failureClass,
    metadata.resolvedProvider,
    metadata.resolvedRunner,
  ].filter(Boolean).join('\n');
  const durationMs = terminalFailureDurationMs(row, metadata);
  const agentReportedFailure = hasAgentFailureReport(row);
  const workProduct = hasWorkProduct(row);
  const runnerEvidence = RUNNER_SIDE_FAILURE_EVIDENCE.test(evidence);
  const fastExit = durationMs != null && durationMs < RUNNER_SIDE_FAILURE_FAST_EXIT_MS;
  const classification = !workProduct && !agentReportedFailure && (runnerEvidence || fastExit)
    ? RETRY_CLASSIFICATIONS.RUNNER_SIDE_FAILURE
    : RETRY_CLASSIFICATIONS.TASK_SIDE_FAILURE;
  const failedProvider = String(metadata.resolvedProvider || row.resolved_provider || row.resolvedProvider || '').trim() || null;
  return {
    classification,
    label: classification === RETRY_CLASSIFICATIONS.RUNNER_SIDE_FAILURE
      ? 'Runner failed before starting'
      : 'Task failed after starting',
    detail: classification === RETRY_CLASSIFICATIONS.RUNNER_SIDE_FAILURE
      ? runnerFailureDetail(evidence)
      : (agentReportedFailure ? 'Agent reported a failed or partial result' : 'Run evidence indicates task-side failure'),
    failedProvider,
    durationMs,
    terminalStatus: status,
  };
}

function addPath(paths, value) {
  const normalized = String(value || '').trim();
  if (normalized) paths.add(resolve(normalized));
}

function ownershipPaths(value, paths) {
  const ownership = parseObject(value);
  for (const key of ['worktreePath', 'worktree_path', 'path', 'cwd', 'expectedWorktree']) {
    addPath(paths, ownership[key]);
  }
}

async function git(projectRoot, args) {
  if (!projectRoot) throw new Error('retry evidence probe requires a project root');
  const result = await retryTruthGit(projectRoot, args, { timeout: 10_000 });
  if (result.status === 0) return String(result.stdout || '');
  const error = new Error(String(result.stderr || result.error?.message || `git exited with status ${result.status}`));
  error.code = result.error?.code || result.status;
  throw error;
}

async function retryTruthGit(projectRoot, args, options = {}) {
  return new Promise(resolveResult => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };
    const child = spawn('git', args, {
      cwd: projectRoot,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish({ status: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on('exit', status => finish({ status: Number(status ?? 1), stdout, stderr }));
    child.on('close', status => finish({ status: Number(status ?? 1), stdout, stderr }));
    child.stdin.end(options.input ?? '');
  });
}

function pathExists(path) {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function salvageContainsRowArtifact(projectRoot, rowId) {
  const salvageRoot = join(projectRoot, '.orbit', 'salvage');
  if (!pathExists(salvageRoot)) return false;
  const wanted = `q${rowId}`.toLowerCase();
  const pending = [{ path: salvageRoot, depth: 0 }];
  let visited = 0;
  while (pending.length) {
    const current = pending.shift();
    const entries = readdirSync(current.path, { withFileTypes: true });
    for (const entry of entries) {
      visited += 1;
      if (visited > 5_000) throw new Error('retry salvage probe exceeded its bounded inventory');
      if (entry.name.toLowerCase() === wanted || entry.name.toLowerCase().includes(`${wanted}-`)) return true;
      if (entry.isDirectory() && current.depth < 5) {
        pending.push({ path: join(current.path, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return false;
}

function collectRegisteredWorktreePaths(db, row) {
  const rowId = Number(row.id);
  const paths = new Set();
  addPath(paths, row.expected_worktree);
  addPath(paths, row.cwd_override);
  const metadata = parseObject(row.metadata);
  ownershipPaths(metadata.worktreeRunOwnership, paths);
  ownershipPaths(metadata.worktreeRunIsolation, paths);

  if (tableExists(db, 'worktree_run_lifecycle')) {
    const lifecycle = db.prepare(`
      SELECT state, ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = ?
    `).get(rowId);
    if (lifecycle && String(lifecycle.state || '').toLowerCase() !== 'cleaned') {
      // A live ownership registration is ambiguous even when provisioning did not
      // finish. Prompt #6038's no-op retirement clears it before same-row retry.
      paths.add(`orbit-registration://worktree-run-lifecycle/q${rowId}`);
      ownershipPaths(lifecycle.ownership_json, paths);
    }
  }
  if (tableExists(db, 'worktree_dependency_pool')) {
    for (const pool of db.prepare(`
      SELECT worktree_path FROM worktree_dependency_pool WHERE owner_queue_row_id = ?
    `).all(rowId)) {
      addPath(paths, pool.worktree_path);
      paths.add(`orbit-registration://dependency-pool/q${rowId}`);
    }
  }
  if (tableExists(db, 'runner_launch_claims')) {
    for (const claim of db.prepare('SELECT worktree_path FROM runner_launch_claims WHERE queue_row_id = ?').all(rowId)) {
      addPath(paths, claim.worktree_path);
      paths.add(`orbit-registration://runner-launch/q${rowId}`);
    }
  }
  if (tableExists(db, 'chain_members') && tableExists(db, 'chain_workspaces')) {
    for (const workspace of db.prepare(`
      SELECT cw.worktree_path
        FROM chain_members cm
        JOIN chain_workspaces cw ON cw.chain_id = cm.chain_id
       WHERE cm.member_row_id = ? AND cw.worktree_path IS NOT NULL
    `).all(rowId)) addPath(paths, workspace.worktree_path);
  }
  return paths;
}

async function worktreeEvidence(db, row, projectRoot) {
  const paths = collectRegisteredWorktreePaths(db, row);
  if (projectRoot) for (const root of managedWorktreeRoots(projectRoot)) addPath(paths, join(root, `run-q${Number(row.id)}`));
  if ([...paths].some(path => path.startsWith('orbit-registration://'))) return true;
  if ([...paths].some(pathExists)) return true;

  const normalizedPaths = new Set([...paths].map(path => path.replace(/\\/g, '/').toLowerCase()));
  const lines = (await git(projectRoot, ['worktree', 'list', '--porcelain'])).split(/\r?\n/);
  const runBranch = `branch refs/heads/run/q${Number(row.id)}`.toLowerCase();
  for (const line of lines) {
    const normalized = line.replace(/\\/g, '/').toLowerCase();
    if (normalized === runBranch) return true;
    if (normalized.startsWith('worktree ') && normalizedPaths.has(normalized.slice('worktree '.length))) return true;
  }
  return false;
}

export function createRetryEvidenceProbes({ db, row, projectRoot, activeCodeProcesses = null, verifyProcess = verifyProcessIdentity, runTruth = null } = {}) {
  if (!db || !row?.id) throw new Error('retry classifier requires a database and queue row');
  const rowId = Number(row.id);
  const probes = {
    chainMembership: () => rowExists(
      db,
      'chain_members',
      'SELECT 1 FROM chain_members WHERE member_row_id = ? LIMIT 1',
      rowId,
    ),
    launchSucceeded: () => rowExists(
      db,
      'prompt_launch_attempts',
      "SELECT 1 FROM prompt_launch_attempts WHERE queue_row_id = ? AND state = 'launch_succeeded' LIMIT 1",
      rowId,
    ),
    unsettledAttempt: () => rowExists(
      db,
      'prompt_launch_attempts',
      "SELECT 1 FROM prompt_launch_attempts WHERE queue_row_id = ? AND state IN ('claimed', 'settling') LIMIT 1",
      rowId,
    ),
    // Registration is historical evidence only. It must never be mistaken for a
    // current session merely because the server that claimed the row is alive.
    processRegistration: () => rowExists(
      db,
      'agent_cli_processes',
      'SELECT 1 FROM agent_cli_processes WHERE queue_row_id = ? LIMIT 1',
      rowId,
    ),
    liveSession: async () => {
      if (!tableExists(db, 'agent_cli_processes')) return false;
      const candidates = db.prepare(`
        SELECT pid, os_start_identity
          FROM agent_cli_processes
         WHERE queue_row_id = ?
           AND exit_code IS NULL
           AND exited_at IS NULL
           AND reaped_at IS NULL
      `).all(rowId);
      for (const candidate of candidates) {
        // A PID without its recorded start identity is intentionally not live
        // evidence: PID existence alone is vulnerable to reuse.
        if (!candidate.os_start_identity) continue;
        const result = await verifyProcess({
          pid: candidate.pid,
          expectedStartedAt: candidate.os_start_identity,
        });
        if (result === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) return true;
      }
      // activeCodeProcesses is deliberately not consulted. It is a server-local
      // bookkeeping map and cannot establish agent process identity on its own.
      void activeCodeProcesses;
      return false;
    },
    commitOwnership: () => rowExists(
      db,
      'prompt_commit_ownership',
      'SELECT 1 FROM prompt_commit_ownership WHERE queue_row_id = ? LIMIT 1',
      rowId,
    ),
    worktree: () => worktreeEvidence(db, row, projectRoot),
    recoveryArtifacts: async () => {
      const recovery = (await git(projectRoot, [
        'for-each-ref', '--format=%(refname)', `refs/orbit/recovery/q${rowId}/`,
      ])).trim();
      const held = (await git(projectRoot, [
        'for-each-ref', '--format=%(refname)', `refs/orbit/held/q${rowId}/`,
      ])).trim();
      return Boolean(recovery || held || salvageContainsRowArtifact(projectRoot, rowId));
    },
    openIntegration: () => !(runTruth?.integrated === 'no' && runTruth?.provenance?.reason === 'no-work-product'),
    chainBoundary: () => rowExists(
      db,
      'chain_member_boundaries',
      'SELECT 1 FROM chain_member_boundaries WHERE member_row_id = ? LIMIT 1',
      rowId,
    ),
  };
  Object.defineProperties(probes, {
    runTruthDb: { value: db },
    runTruthProjectRoot: { value: projectRoot },
  });
  return probes;
}

export async function classifyRetryIdentityAsync({
  row, probes = null, db = null, projectRoot = null, activeCodeProcesses = null, verifyProcess = verifyProcessIdentity,
  runTruth = null, deriveTruth = deriveRunTruth, runTruthGit = retryTruthGit,
} = {}) {
  const status = String(row?.status || '').trim().toLowerCase();
  const metadata = (() => { try { return parseObject(row?.metadata); } catch { return {}; } })();
  const pendingPreRegistrationRecovery = status === 'pending'
    && !row?.launch_attempt_id
    && !row?.owner_pid
    && (
      row?.launch_stage === 'row_preflight_deferred'
      || metadata.launchDeferral
      || metadata.launchPreparation?.registered === false
    );
  if (!row?.id || !CLASSIFIABLE_STATUSES.has(status) || (status === 'pending' && !pendingPreRegistrationRecovery)) {
    return { classification: RETRY_CLASSIFICATIONS.NOT_RETRYABLE, isChainMember: false, unsettledAttempt: false, evidence: [], history: [], probeFailures: [] };
  }

  const truthDb = db || probes?.runTruthDb || null;
  const truthProjectRoot = projectRoot || probes?.runTruthProjectRoot || null;
  const [derived] = runTruth || !truthDb
    ? [runTruth]
    : await deriveTruth(truthDb, [row], { projectRoot: truthProjectRoot, runGit: runTruthGit });
  const baseProbes = probes || createRetryEvidenceProbes({
    db, row, projectRoot, activeCodeProcesses, verifyProcess, runTruth: derived,
  });
  const evidenceProbes = probes && derived
    ? {
      ...baseProbes,
      openIntegration: () => !(derived.integrated === 'no' && derived.provenance?.reason === 'no-work-product'),
    }
    : baseProbes;
  const evidence = [];
  const history = [];
  const probeFailures = [];
  let isChainMember = false;
  let unsettledAttempt = false;
  for (const name of ['chainMembership', 'unsettledAttempt', ...HISTORICAL_PROBE_NAMES, LIVE_SESSION_PROBE_NAME, ...EVIDENCE_PROBE_NAMES]) {
    try {
      const value = Boolean(await evidenceProbes[name]());
      if (name === 'chainMembership') isChainMember = value;
      else if (name === 'unsettledAttempt') unsettledAttempt = value;
      else if (HISTORICAL_PROBE_NAMES.includes(name)) { if (value) history.push(name); }
      else if (value) evidence.push(name);
    } catch (error) {
      probeFailures.push({ probe: name, reason: String(error?.message || error || 'probe failed') });
    }
  }
  const possibleWork = evidence.length > 0 || probeFailures.length > 0;
  const classification = possibleWork
    ? (isChainMember ? RETRY_CLASSIFICATIONS.CHAIN_RECOVERY_REQUIRED : RETRY_CLASSIFICATIONS.SUPERSEDE_POSSIBLE_WORK)
    : RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK;
  return { classification, isChainMember, unsettledAttempt, evidence, history, probeFailures, runTruth: derived || null };
}

// Retain the established export while making identity verification awaitable.
// The legacy synchronous classifier is intentionally private because it cannot
// prove OS process identity.
export const classifyRetryIdentity = classifyRetryIdentityAsync;

// The manual retry route and the unattended janitor must make the same
// identity decision. A preserved run worktree/recovery ref is inspection
// evidence, not proof that execution work landed, so both callers normalize
// that narrow shape in one place.
export function normalizeSameRowRetryIdentity(identity = {}) {
  const preservedEvidence = identity.runTruth?.integrated === 'unknown'
    ? ['worktree', 'recoveryArtifacts', 'openIntegration']
    : ['worktree', 'recoveryArtifacts'];
  const blockingEvidence = (identity.evidence || []).filter(name => !preservedEvidence.includes(name));
  return blockingEvidence.length === 0 && !(identity.probeFailures || []).length
    ? { ...identity, classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK }
    : identity;
}

export function evaluateSameRowRetrySafety({ db, row, identity = {} } = {}) {
  if (identity.evidence?.includes('commitOwnership')) {
    return {
      allowed: false,
      code: RETRY_RESPONSE_CODES.ATTRIBUTABLE_COMMIT,
      reason: 'This run has an attributable commit, so retrying could re-apply landed work.',
    };
  }
  if (identity.evidence?.includes('liveSession')) {
    return {
      allowed: false,
      code: RETRY_RESPONSE_CODES.LIVE_SESSION,
      reason: 'This prompt still has a live session. Stop or settle that session before retrying.',
    };
  }
  const active = db?.prepare?.(`
    SELECT id FROM prompts
     WHERE project = ? AND id <> ?
       AND status IN ('launching', 'running', 'finalizing', 'retrying', 'executing')
     LIMIT 1
  `).get(row?.project, Number(row?.id));
  if (active) {
    return {
      allowed: false,
      code: RETRY_RESPONSE_CODES.ACTIVE_PROJECT_RUN,
      activeQueueRowId: Number(active.id),
      reason: `Project has an active run (queue row ${active.id}); retry reset is unsafe until it settles.`,
    };
  }
  return { allowed: true, code: null, reason: null };
}

function refusal(code, classification, nextAction) {
  return {
    allowed: false,
    status: 409,
    body: {
      ok: false,
      error: code,
      code,
      classification,
      nextAction,
    },
  };
}

export function decideRetryRoute({ route, classification, isChainMember = false, unsettledAttempt = false, status = null } = {}) {
  const action = String(route || '').trim().toLowerCase();
  const kind = String(classification || RETRY_CLASSIFICATIONS.NOT_RETRYABLE);
  if (action === 'force-pending') {
    return String(status || '').toLowerCase() === 'waiting'
      ? { allowed: true, action: 'release_wait', classification: kind }
      : refusal(RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE, kind, 'none');
  }
  if (action === 'requeue' && isChainMember) {
    return refusal(RETRY_RESPONSE_CODES.REQUEUE_REQUIRES_CHAIN_RECOVERY,
      RETRY_CLASSIFICATIONS.CHAIN_RECOVERY_REQUIRED, 'chain_recovery');
  }
  if (kind === RETRY_CLASSIFICATIONS.NOT_RETRYABLE) {
    return refusal(RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE, kind, 'none');
  }
  if (action === 'retry') {
    // A claimed/settling attempt can be an orphan from a killed launcher.  The
    // queue reset settles that attempt to launch_abandoned atomically. Live
    // ownership is gated separately by the route's session/project checks.
    if (kind === RETRY_CLASSIFICATIONS.CHAIN_RECOVERY_REQUIRED) {
      return refusal(RETRY_RESPONSE_CODES.REQUEUE_REQUIRES_CHAIN_RECOVERY, kind, 'chain_recovery');
    }
    if (kind === RETRY_CLASSIFICATIONS.SUPERSEDE_POSSIBLE_WORK) {
      if (unsettledAttempt) {
        return refusal(RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE, kind, 'none');
      }
      return refusal(RETRY_RESPONSE_CODES.RETRY_REQUIRES_REQUEUE, kind, 'requeue');
    }
    return { allowed: true, action: 'retry_same_row', classification: kind };
  }
  if (action === 'requeue') {
    if (kind === RETRY_CLASSIFICATIONS.SUPERSEDE_POSSIBLE_WORK) {
      return { allowed: true, action: 'supersede_disposition', classification: kind };
    }
    if (kind === RETRY_CLASSIFICATIONS.CHAIN_RECOVERY_REQUIRED) {
      return refusal(RETRY_RESPONSE_CODES.REQUEUE_REQUIRES_CHAIN_RECOVERY, kind, 'chain_recovery');
    }
    return refusal(RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE, kind, 'retry');
  }
  return refusal(RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE, kind, 'none');
}

export function executeRetryRouteDecision(decision, {
  retrySameRow = () => ({ ok: false }),
  legacyRequeue = () => ({ ok: false }),
  supersedeDisposition = () => ({ ok: false }),
} = {}) {
  if (!decision?.allowed) return { ...decision, invoked: null };
  if (decision.action === 'retry_same_row') {
    return { ...decision, invoked: 'retry_same_row', result: retrySameRow() };
  }
  if (decision.action === 'supersede_disposition') {
    return { ...decision, invoked: 'supersede_disposition', result: supersedeDisposition() };
  }
  // Legacy row cloning remains intentionally unreachable from retry routes.
  void legacyRequeue;
  return refusal(RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE, decision.classification, 'none');
}
