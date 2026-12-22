import { spawnSync } from './instrumented-child-process.js';
import { createHash } from 'node:crypto';

import { loadConfig, getProject } from './config.js';
import {
  approvePrompt,
  enqueueBuild,
  getById,
  getDb,
  initQueue,
} from './queue.js';
import {
  ensureConvergenceSchema,
  getConvergenceResult,
  persistConvergenceResult,
  queueConvergenceIteration,
  runConvergenceGate,
  validateConvergenceDispatchTarget,
} from './convergence-gate.js';
import { resolveReviewerTarget, runReviewerCheck, resolveSweepRepoPath } from './sweep-reviewer.js';
import { createSandboxSession } from './sandbox-lifecycle.js';
import { log } from './logger.js';

const FIX_TERMINAL_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
  'failed_setup',
  'launch_failed',
  'cancelled',
  'superseded',
  'replaced',
  'cleared_error',
  'needs_input',
  'stuck',
  'timeout',
  'failed_to_cancel',
  'detachment_failed',
  'orphaned',
  'canceled-by-parent',
]);

export const DEFAULT_FIX_TIMEOUT_MS = 45 * 60 * 1000;
const DEFAULT_INITIAL_WAIT_MS = 500;
const DEFAULT_MAX_WAIT_MS = 10_000;

function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function _notConfiguredVerdict(resolved, projectSlug, targetSlug) {
  return {
    ok: false,
    notConfigured: true,
    target: targetSlug || resolved?.sweepSlug || null,
    reason: resolved?.reason || 'not-configured',
    envelopePath: null,
    projectSlug,
  };
}

function _operationalVerdict(projectSlug, targetSlug, err) {
  return {
    ok: false,
    target: targetSlug || null,
    error: {
      kind: 'sweep_convergence_operational_error',
      message: err?.message || String(err),
    },
    envelopePath: null,
    projectSlug,
  };
}

function _identityPart(value, fallback) {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
}

export function getConvergenceAlertIdentity(result) {
  const source = [
    _identityPart(result?.project, 'unknown-project'),
    _identityPart(result?.target, 'unknown-target'),
    _identityPart(result?.coordinator_id ?? result?.coordinatorId, 'no-coordinator'),
    _identityPart(result?.final_verdict_reference ?? result?.finalVerdictReference, 'no-verdict-reference'),
  ].join('\u0000');
  return `sweep-convergence-alert-${createHash('sha256').update(source).digest('hex').slice(0, 24)}`;
}

function _buildAlertFromResult(result) {
  if (!result?.project || !result?.target) return null;
  return {
    id: getConvergenceAlertIdentity(result),
    type: 'pending-human-merge',
    title: `Sweep convergence ready: ${result.target}`,
    description: `Status ${result.status}${result.reason ? ` (${result.reason})` : ''}; ${Number(result.iterations || 0)} iteration(s).`,
    project: result.project,
    status: result.status,
    reason: result.reason || null,
    iterations: Number(result.iterations || 0),
    target: result.target,
    coordinatorId: result.coordinator_id ?? result.coordinatorId ?? null,
    finalVerdictReference: result.final_verdict_reference || result.finalVerdictReference || null,
  };
}

export function surfacePendingHumanMergeAlert(result, {
  broadcast = null,
} = {}) {
  const alert = _buildAlertFromResult(result);
  if (!alert) return { ok: true, skipped: true, alert: null };
  const action = result?.pendingHumanMerge ? 'upsert' : 'remove';
  if (typeof broadcast === 'function') {
    try { broadcast({ type: 'sweep-convergence-alert', action, alert }); } catch { /* best effort */ }
  }
  return { ok: true, action, alert };
}

function _deserializeConvergenceRow(row) {
  if (!row) return null;
  let details = null;
  try { details = row.details ? JSON.parse(row.details) : null; } catch { details = null; }
  return { ...row, pendingHumanMerge: Number(row.pending_human_merge || 0) === 1, details };
}

export function listPendingHumanMergeAlerts(db = getDb()) {
  ensureConvergenceSchema(db);
  const rows = db.prepare(
    `SELECT * FROM convergence_results
      WHERE pending_human_merge = 1
      ORDER BY updated_at DESC, id DESC`,
  ).all();
  const alerts = new Map();
  for (const row of rows) {
    const result = _deserializeConvergenceRow(row);
    const alert = _buildAlertFromResult(result);
    if (alert && !alerts.has(alert.id)) alerts.set(alert.id, alert);
  }
  return [...alerts.values()];
}

export function getLatestConvergenceResult(project, target, db = getDb()) {
  ensureConvergenceSchema(db);
  const row = db.prepare(
    `SELECT * FROM convergence_results
      WHERE project = ? AND target = ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1`,
  ).get(project, target);
  return _deserializeConvergenceRow(row);
}

// #8518 — pure reads for orbit_sweep_runs_list / orbit_sweep_run_get. Unlike
// the readers above they never run ensureConvergenceSchema (DDL): a database
// that has never run a Sweep convergence simply has no rows to show.
function _convergenceTableExists(db) {
  return Boolean(db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'convergence_results'",
  ).get());
}

export function listConvergenceResultsReadOnly({ project = null, status = null, limit = 20 } = {}, db = getDb()) {
  if (!_convergenceTableExists(db)) return { total: 0, rows: [] };
  const where = [];
  const args = [];
  if (project) { where.push('project = ?'); args.push(project); }
  if (status) { where.push('status = ?'); args.push(status); }
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM convergence_results${clause}`).get(...args)?.c || 0;
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
  const rows = db.prepare(
    `SELECT * FROM convergence_results${clause}
      ORDER BY updated_at DESC, id DESC
      LIMIT ?`,
  ).all(...args, max).map(_deserializeConvergenceRow);
  return { total, rows };
}

export function getConvergenceResultByIdReadOnly(id, db = getDb()) {
  if (!_convergenceTableExists(db)) return null;
  const row = db.prepare('SELECT * FROM convergence_results WHERE id = ?').get(id);
  const result = _deserializeConvergenceRow(row);
  if (!result) return null;
  const alert = _buildAlertFromResult(result);
  return { ...result, alertId: alert?.id ?? null };
}

export async function waitForFixCompletion({
  queueId,
  timeoutMs = DEFAULT_FIX_TIMEOUT_MS,
  initialDelayMs = DEFAULT_INITIAL_WAIT_MS,
  maxDelayMs = DEFAULT_MAX_WAIT_MS,
  getQueueEntry = getById,
  sleep = _sleep,
  now = Date.now,
} = {}) {
  const id = Number(queueId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('waitForFix: queueId is required');
  const started = now();
  let delay = Math.max(50, Number(initialDelayMs) || DEFAULT_INITIAL_WAIT_MS);
  const maxDelay = Math.max(delay, Number(maxDelayMs) || DEFAULT_MAX_WAIT_MS);
  while (true) {
    const row = getQueueEntry(id);
    if (!row) throw new Error(`waitForFix: queue row #${id} disappeared`);
    const status = String(row.status || '').toLowerCase();
    if (FIX_TERMINAL_STATUSES.has(status)) {
      if (status === 'completed' || status === 'partial' || status === 'cleared_error') {
        return { ok: true, status, row };
      }
      throw new Error(`waitForFix: queue row #${id} reached terminal status '${status}'`);
    }
    if (now() - started >= timeoutMs) {
      throw new Error(`waitForFix: queue row #${id} timed out after ${timeoutMs}ms`);
    }
    await sleep(delay);
    delay = Math.min(maxDelay, Math.ceil(delay * 1.5));
  }
}

function _makeDeps({
  config,
  broadcastDeployEvent = null,
  deps = {},
} = {}) {
  const getConfig = () => config || loadConfig();
  return {
    createSandboxSession: deps.createSandboxSession || (async ({ project, name }) => createSandboxSession(
      { project, name },
      { getDb, getConfig, spawnSync, log },
    )),
    queueConvergenceIteration: deps.queueConvergenceIteration || queueConvergenceIteration,
    approvePrompt: deps.approvePrompt || ((queueId) => approvePrompt(queueId)),
    waitForFix: deps.waitForFix || ((args) => waitForFixCompletion(args)),
    runBuild: deps.runBuild || (async ({ projectSlug, target, queueId, coordinatorId, sandboxSessionId, iteration }) => {
      const buildQueueId = enqueueBuild(projectSlug, {
        platform: 'sweep-convergence',
        track: target,
        version: `iteration-${iteration}`,
        buildNumber: iteration,
        content: `Sweep convergence rebuild for ${target}`,
        metadata: {
          source: 'sweep-convergence',
          target,
          queueId,
          coordinatorId,
          sandboxSessionId,
          iteration,
        },
      });
      const db = getDb();
      db.prepare('UPDATE prompts SET sandbox_session_id = ?, coordinator_id = ? WHERE id = ?')
        .run(Number(sandboxSessionId), Number(coordinatorId), Number(buildQueueId));
      return { ok: true, queueId: Number(buildQueueId) };
    }),
    runReviewerCheck: deps.runReviewerCheck || ((args) => runReviewerCheck({
      projectSlug: args.projectSlug,
      getProject,
    })),
    persistConvergenceResult: deps.persistConvergenceResult || ((result) => {
      const persisted = persistConvergenceResult(result);
      const row = getConvergenceResult(result.project, result.target, result.coordinatorId ?? null);
      if (row) surfacePendingHumanMergeAlert(row, { broadcast: broadcastDeployEvent });
      return persisted;
    }),
  };
}

export async function startSweepConvergence({
  projectSlug,
  targetSlug = null,
  broadcastDeployEvent = null,
  deps = {},
} = {}) {
  const project = String(projectSlug || '').trim();
  const targetOverride = typeof targetSlug === 'string' && targetSlug.trim() ? targetSlug.trim() : null;
  if (!project) return { ok: false, status: 'error', reason: 'project-required' };
  (deps.initQueue || initQueue)();
  if (deps.ensureConvergenceSchema) deps.ensureConvergenceSchema(deps.db || null);
  else ensureConvergenceSchema(deps.db || getDb());
  const config = deps.config || loadConfig();
  const getProjectFn = deps.getProject || getProject;
  const resolved = deps.resolveReviewerTarget
    ? deps.resolveReviewerTarget({ projectSlug: project, getProject: getProjectFn })
    : resolveReviewerTarget({ projectSlug: project, getProject: getProjectFn });
  const target = targetOverride || resolved?.sweepSlug || null;

  try {
    const sweepRepoPath = resolved?.sweepRepoPath || resolveSweepRepoPath({ getProject: getProjectFn });
    const guard = validateConvergenceDispatchTarget({
      projectSlug: project,
      projectPath: resolved?.projectPath || config.projects?.[project]?.path || null,
      sweepRepoPath,
    });
    if (!guard.ok) throw new Error(guard.reason);

    const initialVerdict = resolved?.configured
      ? await (deps.runReviewerCheck || runReviewerCheck)({ projectSlug: project, getProject: getProjectFn })
      : _notConfiguredVerdict(resolved, project, target);
    const gate = deps.runConvergenceGate || runConvergenceGate;
    const gateResult = await gate({
      projectSlug: project,
      targetSlug: target,
      initialVerdict,
      config,
      projectPath: resolved?.projectPath || config.projects?.[project]?.path || null,
      sweepRepoPath,
      deps: _makeDeps({ config, broadcastDeployEvent, deps }),
    });
    return {
      ok: true,
      flowId: gateResult.queued?.[0]?.coordinatorId || gateResult.convergenceResult?.coordinatorId || null,
      project,
      target: gateResult.convergenceResult?.target || target || initialVerdict?.target || null,
      result: gateResult,
    };
  } catch (err) {
    const verdict = _operationalVerdict(project, target, err);
    let gateResult = null;
    try {
      const gate = deps.runConvergenceGate || runConvergenceGate;
      gateResult = await gate({
        projectSlug: project,
        targetSlug: target || 'unknown',
        initialVerdict: verdict,
        config,
        projectPath: resolved?.projectPath || config.projects?.[project]?.path || null,
        sweepRepoPath: resolved?.sweepRepoPath || resolveSweepRepoPath({ getProject: getProjectFn }),
        deps: _makeDeps({ config, broadcastDeployEvent, deps }),
      });
    } catch (persistErr) {
      gateResult = {
        mode: 'A',
        status: 'bound_hit',
        reason: 'operational_error',
        iterations: 0,
        queued: [],
        convergenceResult: null,
        error: persistErr?.message || String(persistErr),
      };
    }
    return {
      ok: false,
      status: 'operational-error',
      flowId: gateResult.convergenceResult?.coordinatorId || null,
      project,
      target: gateResult.convergenceResult?.target || target || null,
      error: err?.message || String(err),
      result: gateResult,
    };
  }
}
